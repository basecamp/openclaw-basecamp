/** Turn an assignment snapshot entry into a verified assignment event. */
import type { BasecampClient } from "../basecamp-client.js";
import { getClient, isBasecampError } from "../basecamp-client.js";
import type { BasecampAssignmentTodo, BasecampInboundMessage, ResolvedBasecampAccount } from "../types.js";
import { normalizeAssignmentTodo } from "./normalize.js";

function fetchItem(client: BasecampClient, item: BasecampAssignmentTodo) {
  // /my/assignments uses lower-case names. Older payloads can omit the
  // type for to-dos or use the full recording type.
  switch ((item.type ?? "todo").toLowerCase()) {
    case "todo":
      return client.todos.get(item.id);
    case "card":
    case "kanban_card":
    case "kanban::card":
      return client.cards.get(item.id);
    case "step":
    case "subtask":
    case "kanban_step":
    case "kanban::step":
      return client.cardSteps.get(item.id);
    default:
      return undefined;
  }
}

/** A missing or inaccessible resource is a terminal skip. Transport errors must retry. */
export function assignmentUnavailable(error: unknown): boolean {
  return isBasecampError(error) && (error.httpStatus === 403 || error.httpStatus === 404);
}

export async function resolveAssignment(
  item: BasecampAssignmentTodo,
  account: ResolvedBasecampAccount,
): Promise<BasecampInboundMessage | undefined> {
  const personId = Number(account.personId);
  if (!Number.isSafeInteger(personId) || personId <= 0 || !item.bucket?.id || !item.id) return undefined;
  if (account.scopedBucketId && String(item.bucket.id) !== String(account.scopedBucketId)) return undefined;

  const client = getClient(account);
  const record = await fetchItem(client, item);
  if (
    !record ||
    record.id !== item.id ||
    record.bucket?.id !== item.bucket.id ||
    record.status !== "active" ||
    record.completed ||
    !record.creator?.id ||
    !record.assignees?.some((person) => person.id === personId)
  )
    return undefined;

  // The creator of a to-do is not necessarily the person who assigned it.
  // A later change involving another assignee doesn't supersede our event.
  const history = await client.events.list(record.id);
  if (history.meta?.truncated) throw new Error("Incomplete assignment history");
  const change = history
    .filter(
      (event) =>
        event.recording_id === record.id &&
        event.action === "assignment_changed" &&
        (event.details?.added_person_ids?.includes(personId) || event.details?.removed_person_ids?.includes(personId)),
    )
    .sort((a, b) => b.id - a.id)[0];
  if (
    !change?.creator?.id ||
    !change.details?.added_person_ids?.includes(personId) ||
    change.details.removed_person_ids?.includes(personId) ||
    !change.created_at
  )
    return undefined;

  const step = record.type === "Kanban::Step" || record.type === "Subtask";
  if (step && (!record.parent?.id || (item.parent && record.parent.id !== item.parent.id))) return undefined;
  const msg = normalizeAssignmentTodo(
    {
      id: record.id,
      type: step ? record.parent.type : record.type,
      content: "content" in record ? record.content : record.title,
      title: record.title,
      bucket: { id: record.bucket.id, name: record.bucket.name },
      due_on: record.due_on,
      assignees: record.assignees.map(({ id, name }) => ({ id, name })),
      creator: {
        id: change.creator.id,
        name: change.creator.name,
        email_address: change.creator.email_address ?? undefined,
        avatar_url: change.creator.avatar_url,
      },
      updated_at: change.created_at,
    },
    account,
  );
  msg.meta.assignmentCreatorId = String(record.creator.id);
  if (step) msg.peer.id = `recording:${record.parent.id}`;
  return msg;
}

/** Always check current membership at turn admission, after any earlier turns in this poll. */
export async function assignmentMembersPresent(msg: BasecampInboundMessage, account: ResolvedBasecampAccount) {
  const creator = msg.meta.assignmentCreatorId;
  if (!creator || !msg.meta.assignees?.includes(String(account.personId)) || !/^[1-9]\d*$/.test(msg.sender.id))
    return false;
  try {
    const people = await getClient(account).people.listForProject(Number(msg.meta.bucketId));
    if (people.meta?.truncated) throw new Error("Incomplete project membership");
    const members = new Set(people.map((person) => String(person.id)));
    return members.has(creator) && members.has(msg.sender.id);
  } catch (err) {
    if (assignmentUnavailable(err)) return false;
    throw err;
  }
}
