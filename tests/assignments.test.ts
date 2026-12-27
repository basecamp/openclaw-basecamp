import { beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeAssignmentTodo } from "../src/inbound/normalize.js";
import type { BasecampAssignmentTodo, ResolvedBasecampAccount } from "../src/types.js";

// ---------------------------------------------------------------------------
// Mock basecamp-client
// ---------------------------------------------------------------------------

const mockClient = {
  todos: { get: vi.fn() },
  cards: { get: vi.fn() },
  cardSteps: { get: vi.fn() },
  events: { list: vi.fn() },
  raw: {
    GET: vi.fn(),
  },
};

vi.mock("../src/basecamp-client.js", () => ({
  getClient: vi.fn(() => mockClient),
  isBasecampError: (err: any) => typeof err?.httpStatus === "number",
  numId: (_label: string, value: string | number) => Number(value),
  rawOrThrow: vi.fn(async (r: any) => {
    if (r?.error) throw new Error("API error");
    return r?.data;
  }),
  BasecampError: class BasecampError extends Error {
    code: string;
    constructor(msg: string, code: string) {
      super(msg);
      this.code = code;
    }
  },
}));

vi.mock("../src/metrics.js", () => ({
  recordUnknownKind: vi.fn(),
}));

vi.mock("../src/outbound/send.js", () => ({
  resolveCircleInfoCached: vi.fn(() => undefined),
}));

import { pollAssignments } from "../src/inbound/assignments.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const mockAccount: ResolvedBasecampAccount = {
  accountId: "test-acct",
  enabled: true,
  personId: "999",
  displayName: "Clawdito",
  attachableSgid: "sgid://bc3/Person/999",
  token: "test-token",
  tokenSource: "config",
  config: { personId: "999", basecampAccountId: "2914079" },
};

function makeTodo(overrides: Partial<BasecampAssignmentTodo> = {}): BasecampAssignmentTodo {
  return {
    id: 100,
    content: "Fix the widget",
    title: "Fix the widget",
    app_url: "https://3.basecamp.com/2914079/buckets/500/todos/100",
    created_at: "2025-01-15T10:00:00Z",
    updated_at: "2025-01-15T12:00:00Z",
    bucket: { id: 500, name: "Test Project" },
    assignees: [{ id: 999, name: "Clawdito" }],
    creator: { id: 42, name: "Alice", email_address: "alice@example.com" },
    ...overrides,
  };
}

/** Helper to set up raw.GET mock for assignments response */
function mockAssignmentsResponse(data: any) {
  mockClient.raw.GET.mockResolvedValue({
    data,
    error: undefined,
    response: { ok: true, headers: new Headers() },
  });
}

const log = {
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
};

// ---------------------------------------------------------------------------
// normalizeAssignmentTodo
// ---------------------------------------------------------------------------

describe("normalizeAssignmentTodo", () => {
  it("produces a BasecampInboundMessage with correct fields", () => {
    const todo = makeTodo();
    const msg = normalizeAssignmentTodo(todo, mockAccount);

    expect(msg.channel).toBe("basecamp");
    expect(msg.accountId).toBe("test-acct");
    expect(msg.text).toBe("Fix the widget");
    expect(msg.meta.bucketId).toBe("500");
    expect(msg.meta.recordingId).toBe("100");
    expect(msg.meta.recordableType).toBe("Todo");
    expect(msg.meta.eventKind).toBe("assigned");
    expect(msg.meta.assignedToAgent).toBe(true);
    expect(msg.meta.sources).toEqual(["assignments"]);
    expect(msg.meta.assignees).toEqual(["999"]);
    expect(msg.peer).toEqual({ kind: "group", id: "recording:100" });
    expect(msg.parentPeer).toEqual({ kind: "group", id: "bucket:500" });
    expect(msg.sender.id).toBe("42");
    expect(msg.sender.name).toBe("Alice");
    expect(msg.dedupKey).toMatch(/^direct:/);
  });

  it("uses updated_at for createdAt timestamp", () => {
    const todo = makeTodo({ updated_at: "2025-02-01T00:00:00Z" });
    const msg = normalizeAssignmentTodo(todo, mockAccount);
    expect(msg.createdAt).toBe("2025-02-01T00:00:00Z");
  });

  it("falls back to created_at when updated_at is absent", () => {
    const todo = makeTodo({ updated_at: undefined });
    const msg = normalizeAssignmentTodo(todo, mockAccount);
    expect(msg.createdAt).toBe("2025-01-15T10:00:00Z");
  });

  it("refuses to synthesize an assignment with an unknown sender", () => {
    expect(() => normalizeAssignmentTodo(makeTodo({ creator: undefined }), mockAccount)).toThrow(
      "Missing assignment actor",
    );
  });

  it("includes due_on when present", () => {
    const todo = makeTodo({ due_on: "2025-03-01" });
    const msg = normalizeAssignmentTodo(todo, mockAccount);
    expect(msg.meta.dueOn).toBe("2025-03-01");
  });

  it("omits due_on when null", () => {
    const todo = makeTodo({ due_on: null });
    const msg = normalizeAssignmentTodo(todo, mockAccount);
    expect(msg.meta.dueOn).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// pollAssignments
// ---------------------------------------------------------------------------

function change(id: number) {
  return {
    id: 10,
    recording_id: id,
    action: "assignment_changed",
    created_at: "2025-01-15T14:00:00Z",
    creator: { id: 77, name: "Assigner" },
    details: { added_person_ids: [999] },
  };
}
const options = { account: mockAccount, knownIds: new Set<string>(), isBootstrap: false, log };

describe("pollAssignments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.todos.get.mockImplementation(async (id) => ({ ...makeTodo({ id, type: "Todo" }), status: "active" }));
    mockClient.events.list.mockImplementation(async (id) => [change(id)]);
  });

  it("bootstraps on first poll — records IDs, emits nothing", async () => {
    mockAssignmentsResponse({
      priorities: [makeTodo({ id: 1 }), makeTodo({ id: 2 })],
      non_priorities: [makeTodo({ id: 3 })],
    });

    const result = await pollAssignments({
      account: mockAccount,
      knownIds: new Set(),
      isBootstrap: true,
      log,
    });

    expect(result.events).toHaveLength(0);
    expect(mockClient.todos.get).not.toHaveBeenCalled();
    expect(mockClient.events.list).not.toHaveBeenCalled();
    expect(result.knownIds).toEqual(new Set(["1", "2", "3"]));
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("bootstrap: recording 3 existing assignments"));
  });

  it("emits events for newly assigned todos", async () => {
    mockAssignmentsResponse({
      priorities: [makeTodo({ id: 1 }), makeTodo({ id: 2 })],
      non_priorities: [makeTodo({ id: 3 })],
    });

    const result = await pollAssignments({
      account: mockAccount,
      knownIds: new Set(["1"]), // already knew about todo 1
      isBootstrap: false,
      log,
    });

    expect(result.events).toHaveLength(2); // todos 2 and 3 are new
    expect(result.events[0].meta.recordingId).toBe("2");
    expect(result.events[1].meta.recordingId).toBe("3");
    expect(result.knownIds).toEqual(new Set(["1", "2", "3"]));
  });

  it("emits nothing when all todos are already known", async () => {
    mockAssignmentsResponse({
      priorities: [makeTodo({ id: 1 })],
      non_priorities: [],
    });

    const result = await pollAssignments({
      account: mockAccount,
      knownIds: new Set(["1"]),
      isBootstrap: false,
      log,
    });

    expect(result.events).toHaveLength(0);
    expect(result.knownIds).toEqual(new Set(["1"]));
  });

  it("removes completed/unassigned IDs from knownIds", async () => {
    // Previously knew about 1, 2, 3 — now only 1 remains
    mockAssignmentsResponse({
      priorities: [makeTodo({ id: 1 })],
      non_priorities: [],
    });

    const result = await pollAssignments({
      account: mockAccount,
      knownIds: new Set(["1", "2", "3"]),
      isBootstrap: false,
      log,
    });

    expect(result.events).toHaveLength(0); // no new assignments
    expect(result.knownIds).toEqual(new Set(["1"])); // 2 and 3 dropped
  });

  it("handles empty response (no assignments)", async () => {
    mockAssignmentsResponse({ priorities: [], non_priorities: [] });

    const result = await pollAssignments({
      account: mockAccount,
      knownIds: new Set(["1"]),
      isBootstrap: false,
      log,
    });

    expect(result.events).toHaveLength(0);
    expect(result.knownIds).toEqual(new Set());
  });

  it("handles flat array response shape", async () => {
    mockAssignmentsResponse([makeTodo({ id: 10 }), makeTodo({ id: 20 })]);

    const result = await pollAssignments({
      account: mockAccount,
      knownIds: new Set(),
      isBootstrap: false,
      log,
    });

    expect(result.events).toHaveLength(2);
    expect(result.knownIds).toEqual(new Set(["10", "20"]));
  });

  it("continues processing after an unverified item", async () => {
    mockAssignmentsResponse({
      priorities: [
        { id: 1 } as any, // missing bucket
        makeTodo({ id: 2 }),
      ],
      non_priorities: [],
    });

    const result = await pollAssignments({
      account: mockAccount,
      knownIds: new Set(),
      isBootstrap: false,
      log,
    });

    // One failed, one succeeded
    expect(result.events).toHaveLength(1);
    expect(result.events[0].meta.recordingId).toBe("2");
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("skipping unverified assignment id=1"));
  });

  it("all events have assignedToAgent=true", async () => {
    mockAssignmentsResponse({
      priorities: [makeTodo({ id: 1 }), makeTodo({ id: 2 })],
      non_priorities: [],
    });

    const result = await pollAssignments({
      account: mockAccount,
      knownIds: new Set(),
      isBootstrap: false,
      log,
    });

    for (const event of result.events) {
      expect(event.meta.assignedToAgent).toBe(true);
      expect(event.meta.eventKind).toBe("assigned");
    }
  });

  it("flattens nested children into top-level assignments", async () => {
    mockAssignmentsResponse({
      priorities: [
        makeTodo({
          id: 10,
          children: [makeTodo({ id: 11 }), makeTodo({ id: 12, children: [makeTodo({ id: 13 })] })],
        }),
      ],
      non_priorities: [],
    });

    const result = await pollAssignments({
      account: mockAccount,
      knownIds: new Set(),
      isBootstrap: false,
      log,
    });

    // Parent (10) + child (11) + child (12) + grandchild (13)
    expect(result.events).toHaveLength(4);
    const ids = result.events.map((e) => e.meta.recordingId).sort();
    expect(ids).toEqual(["10", "11", "12", "13"]);
    expect(result.knownIds).toEqual(new Set(["10", "11", "12", "13"]));
  });

  it("uses actual type field from API response", async () => {
    const todo = makeTodo({ id: 50, type: "ScheduleEntry" });
    const msg = normalizeAssignmentTodo(todo, mockAccount);
    expect(msg.meta.recordableType).toBe("Schedule::Entry");
  });

  it("attributes a creator-less snapshot to the actual assigner and uses the fresh task body", async () => {
    const item = makeTodo({ type: "todo", content: "Out of date", creator: undefined });
    mockAssignmentsResponse({ priorities: [item], non_priorities: [item] });
    mockClient.events.list.mockResolvedValueOnce([
      { ...change(100), id: 11, details: { added_person_ids: [111] } },
      { ...change(100), id: 1, creator: { id: 22 } },
      change(100),
    ]);
    const result = await pollAssignments(options);
    expect(mockClient.todos.get).toHaveBeenCalledExactlyOnceWith(100);
    expect(mockClient.events.list).toHaveBeenCalledExactlyOnceWith(100);
    expect(result.events).toMatchObject([
      {
        sender: { id: "77", name: "Assigner" },
        text: "Fix the widget",
        createdAt: change(100).created_at,
        meta: { assignmentCreatorId: "42", assignees: ["999"] },
      },
    ]);
  });

  it.each([
    { status: "archived" },
    { completed: true },
    { id: 800 },
    { creator: undefined },
    { bucket: { id: 900 } },
    { assignees: [{ id: 700 }] },
  ])("ignores a stale or incomplete recording %#", async (patch) => {
    mockAssignmentsResponse([makeTodo()]);
    mockClient.todos.get.mockResolvedValueOnce({ ...makeTodo(), status: "active", ...patch });
    expect((await pollAssignments(options)).events).toEqual([]);
    expect(mockClient.events.list).not.toHaveBeenCalled();
  });

  it.each([
    { history: [] },
    { history: [{ ...change(100), creator: undefined }] },
    { history: [change(999)] },
    { history: [change(100), { ...change(100), id: 11, details: { removed_person_ids: [999] } }] },
  ])("does not substitute a task creator for missing or revoked assignment evidence %#", async ({ history }) => {
    mockAssignmentsResponse([makeTodo()]);
    mockClient.events.list.mockResolvedValueOnce(history);
    expect((await pollAssignments(options)).events).toEqual([]);
  });

  it("verifies cards and nested steps independently, without dispatching a grouping parent", async () => {
    const parent = makeTodo({
      type: "card",
      assignees: [],
      children: [makeTodo({ id: 101, type: "step", parent: { id: 100 } })],
    });
    mockAssignmentsResponse([parent, makeTodo({ id: 102, type: "card" })]);
    mockClient.cardSteps.get.mockResolvedValueOnce({
      ...makeTodo({ id: 101, type: "Kanban::Step" }),
      status: "active",
      parent: { id: 100, type: "Kanban::Card" },
    });
    mockClient.cards.get.mockResolvedValueOnce({ ...makeTodo({ id: 102, type: "Kanban::Card" }), status: "active" });
    const result = await pollAssignments(options);
    expect(result.knownIds).toEqual(new Set(["101", "102"]));
    expect(mockClient.cards.get).toHaveBeenCalledExactlyOnceWith(102);
    expect(mockClient.cardSteps.get).toHaveBeenCalledExactlyOnceWith(101);
    expect(result.events).toMatchObject([
      { peer: { id: "recording:100" }, meta: { recordingId: "101", recordableType: "Kanban::Card" } },
      { peer: { id: "recording:102" }, meta: { recordingId: "102", recordableType: "Kanban::Card" } },
    ]);
  });

  it("keeps transient failures eligible and consumes inaccessible items without retrying", async () => {
    mockAssignmentsResponse([makeTodo({ id: 1 }), makeTodo({ id: 2 }), makeTodo({ id: 3 })]);
    mockClient.todos.get.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce({ httpStatus: 403 });
    const result = await pollAssignments(options);
    expect(result.events.map((e) => e.meta.recordingId)).toEqual(["3"]);
    expect(result.knownIds).toEqual(new Set(["2", "3"]));
    const retry = await pollAssignments({ ...options, knownIds: result.knownIds });
    expect(retry.events.map((e) => e.meta.recordingId)).toEqual(["1"]);
  });

  it("rejects an invalid snapshot without treating all assignments as removed", async () => {
    mockAssignmentsResponse(null);
    await expect(pollAssignments(options)).rejects.toThrow("Invalid assignment snapshot");
  });

  it("dedup key includes updated_at to handle reassignment", async () => {
    const todo1 = makeTodo({ id: 100, updated_at: "2025-01-15T12:00:00Z" });
    const todo2 = makeTodo({ id: 100, updated_at: "2025-01-16T08:00:00Z" });
    const msg1 = normalizeAssignmentTodo(todo1, mockAccount);
    const msg2 = normalizeAssignmentTodo(todo2, mockAccount);
    // Same recording ID but different updated_at → different dedup keys
    expect(msg1.dedupKey).not.toBe(msg2.dedupKey);
  });
});
