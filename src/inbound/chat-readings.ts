/** Hey! may only name a chat. Use its actual lines for content, authorship and reply routing. */
import { randomUUID } from "node:crypto";
import type { CampfireLine } from "@37signals/basecamp";
import { getClient, numId } from "../basecamp-client.js";
import { extractAttachmentSgids, htmlToPlainText, mentionsAgent } from "../mentions/parse.js";
import { resolveCircleInfoCached } from "../outbound/send.js";
import type { BasecampInboundMessage, BasecampReadingsEntry, ResolvedBasecampAccount } from "../types.js";
import { parseRecordingIdFromIdentifier, resolveBasecampPeer } from "./normalize.js";
import { replayPrimaryKey } from "./replay-guard.js";

export async function expandChatReading(
  raw: BasecampReadingsEntry,
  reading: BasecampInboundMessage,
  account: ResolvedBasecampAccount,
): Promise<BasecampInboundMessage[]> {
  const { bucketId } = reading.meta;
  const isPing = reading.peer.id.startsWith("ping:");
  const lineId = reading.meta.messageId;
  const client = getClient(account);
  const circle = isPing ? await resolveCircleInfoCached(bucketId, account) : undefined;
  const participantCount = raw.participants ? raw.participants.length + 1 : circle?.participantCount;
  if (isPing && participantCount === undefined) throw new Error("Missing Ping participants");

  // A Circle may return 204. A Chat's readable is its transcript, but an
  // anchored Mention targets a line. Never substitute a notification ID.
  let transcript = isPing ? circle?.transcriptId : undefined;
  transcript ??= /\/chats\/(\d+)(?=[/@.]|$)/.exec(raw.app_url?.split(/[?#]/, 1)[0] ?? "")?.[1];
  if (!transcript && !lineId && (raw.type === "Chat" || raw.type === "Ping" || raw.type === "Chat::Transcript")) {
    transcript = parseRecordingIdFromIdentifier(raw.readable_identifier ?? "");
  }
  if (!transcript && lineId) {
    const record = await client.recordings.get(numId("line", lineId));
    if (
      String(record.id) === lineId &&
      String(record.bucket.id) === bucketId &&
      record.parent?.type === "Chat::Transcript"
    ) {
      transcript = String(record.parent.id);
    }
  }
  if (!transcript) throw new Error("Missing chat transcript");
  const chatId = numId("campfire", transcript);
  const count = Math.max(1, raw.unread_count ?? 1);
  const lines: CampfireLine[] = lineId
    ? [await client.campfires.getLine(chatId, numId("line", lineId))]
    : await client.campfires.listLines(chatId, { sort: "created_at", direction: "desc", maxItems: count });
  if (!lines.length) throw new Error("No lines for unread chat");

  return lines.map((line) => {
    const id = String(line.id);
    if (
      !line.id ||
      (line.status && line.status !== "active") ||
      !line.creator?.id ||
      !Number.isFinite(Date.parse(line.created_at)) ||
      (lineId && id !== lineId) ||
      String(line.parent?.id) !== transcript ||
      String(line.bucket?.id) !== bucketId ||
      (line.bucket.type && (line.bucket.type === "Circle") !== isPing)
    ) {
      throw new Error("Line does not match its chat reading");
    }
    const html = line.content ?? "";
    // A coalesced Chat must not turn unrelated lines into directed mentions.
    const directed = !!lineId && (raw.type === "Mention" || raw.section === "mentions");
    return {
      ...reading,
      correlationId: randomUUID(),
      peer: resolveBasecampPeer({
        recordableType: "Chat::Line",
        recordingId: id,
        parentRecordingId: transcript,
        bucketId,
        isPing,
        participantCount,
      }),
      sender: {
        id: String(line.creator.id),
        name: line.creator.name,
        email: line.creator.email_address ?? undefined,
        avatarUrl: line.creator.avatar_url,
      },
      text: html ? htmlToPlainText(html) : line.title,
      html,
      meta: {
        ...reading.meta,
        recordableType: "Chat::Line",
        recordingId: id,
        messageId: id,
        transcriptId: transcript,
        mentions: extractAttachmentSgids(html),
        mentionsAgent: directed || mentionsAgent(html, account.attachableSgid, account.personId),
        attachments: (line.attachments ?? []).map((a) => ({
          sgid: "",
          url: a.download_url ?? a.url,
          filename: a.filename,
          contentType: a.content_type,
          byteSize: a.byte_size,
        })),
      },
      dedupKey: replayPrimaryKey("reading", `line:${id}`),
      createdAt: line.created_at,
    };
  });
}
