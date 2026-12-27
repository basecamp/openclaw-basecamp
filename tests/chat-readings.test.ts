/** Exercise both directions through the installed Basecamp SDK with a local HTTP fixture. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendPairingPing } from "../src/adapters/pairing.js";
import { clearClients } from "../src/basecamp-client.js";
import { dispatchBasecampEvent } from "../src/dispatch.js";
import { pollReadings } from "../src/inbound/readings.js";
import { circleInfoCache, postReplyToEvent } from "../src/outbound/send.js";
import { clearBasecampRuntime, setBasecampRuntime } from "../src/runtime.js";
import type { BasecampReadingsEntry, ResolvedBasecampAccount } from "../src/types.js";

const account: ResolvedBasecampAccount = {
  accountId: "123",
  enabled: true,
  token: "test",
  tokenSource: "config",
  personId: "99",
  config: { personId: "99" },
};
const chat: BasecampReadingsEntry = {
  id: 900,
  type: "Chat",
  title: "Chat",
  created_at: "2026-09-02T11:00:00Z",
  unread_at: "2026-09-03T12:00:00Z",
  updated_at: "2026-09-03T12:00:02Z",
  app_url: "https://3.basecamp.com/123/circles/10",
  section: "pings",
  participants: [{ id: 88, name: "A" }],
  readable_sgid: "read-chat",
  unread_count: 2,
  readable_identifier: Buffer.from("gid://bc3/Recording/20").toString("base64url"),
};
const ping = {
  id: 10,
  people: chat.participants,
  links: { lines: "https://3.basecampapi.com/123/buckets/10/chats/20/lines.json" },
};
function line(id: number, type = "Circle") {
  return {
    id,
    created_at: `2026-09-03T12:00:0${id % 10}Z`,
    content: `<div>Line ${id}</div>`,
    type: "Chat::Lines::RichText",
    parent: { id: 20, type: "Chat::Transcript" },
    bucket: { id: 10, type },
    creator: { id: 88, name: "A" },
  };
}

const requests: { path: string; body?: unknown }[] = [];
let responses: Record<string, unknown>;

beforeEach(() => {
  requests.length = 0;
  responses = {
    "GET /123/my/readings.json": { unreads: [chat] },
    "GET /123/circles/10.json": ping,
    "GET /123/chats/20/lines.json": [line(32), line(31), line(30)],
    "GET /123/chats/20/lines/31.json": line(31),
    "POST /123/chats/20/lines.json": line(33),
    "POST /123/circles.json": ping,
  };
  vi.stubGlobal("fetch", async (req: Request) => {
    const path = `${req.method} ${new URL(req.url).pathname}`;
    requests.push({ path, body: req.body ? await req.json() : undefined });
    if (!(path in responses)) return Response.json({ error: "unexpected route" }, { status: 404 });
    const response = responses[path];
    return response === null ? new Response(null, { status: 204 }) : Response.json(response);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  circleInfoCache.clear();
  clearClients();
});

describe("Basecamp chat delivery", () => {
  it("accepts an explicit 204 as an empty first inbox", async () => {
    responses["GET /123/my/readings.json"] = null;
    expect((await pollReadings({ account, isBootstrap: true })).empty).toBe(true);
  });

  it("passes a Ping through OpenClaw's turn kernel and sends the reply via the verified transcript", async () => {
    const dir = mkdtempSync(join(tmpdir(), "basecamp-ping-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", dir);
    const cfg = {
      channels: { basecamp: { dmPolicy: "allowlist", allowFrom: ["88"], accounts: { "123": account.config } } },
    };
    setBasecampRuntime({
      channel: {
        routing: {
          resolveAgentRoute: () => ({
            accountId: "123",
            agentId: "helper",
            matchedBy: "binding.peer",
            sessionKey: "agent:helper:basecamp:direct:ping:10",
          }),
        },
        pairing: { readAllowFromStore: async () => [] },
      },
    } as any);
    try {
      responses["GET /123/circles/10.json"] = null;
      const { events } = await pollReadings({ account });
      const dispatchReplyFromConfig = vi.fn(async ({ dispatcher, ctx }) => {
        expect(ctx).toMatchObject({ Body: "Line 31", From: "basecamp:88", ChatType: "direct" });
        dispatcher.sendFinalReply({ text: "Thanks" });
        return { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
      });
      expect(await dispatchBasecampEvent(events[0], { cfg, account, dispatchReplyFromConfig })).toBe(true);
      expect(dispatchReplyFromConfig).toHaveBeenCalledOnce();
      expect(requests.at(-1)).toMatchObject({
        path: "POST /123/chats/20/lines.json",
        body: { content: expect.stringContaining("Thanks") },
      });
    } finally {
      clearBasecampRuntime();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("can look up an anchored Ping line's parent when the Circle has no body", async () => {
    responses["GET /123/circles/10.json"] = null;
    responses["GET /123/my/readings.json"] = { unreads: [{ ...chat, type: "Mention", app_url: `${chat.app_url}@31` }] };
    responses["GET /123/recordings/31.json"] = line(31);
    expect((await pollReadings({ account })).events).toMatchObject([
      {
        peer: { id: "ping:10" },
        meta: { recordingId: "31", transcriptId: "20", mentionsAgent: true },
      },
    ]);
  });

  it.each([200, 204])("uses the real author and transcript after a %i Circle lookup", async (status) => {
    if (status === 204) responses["GET /123/circles/10.json"] = null;
    const result = await pollReadings({ account, since: "2026-09-03T08:00:01-04:00" });
    expect(result.events.map((e) => e.text)).toEqual(["Line 31", "Line 32"]);
    expect(result.newestAt).toEqual(chat.updated_at);
    const first = result.events[0];
    expect(first).toMatchObject({
      peer: { kind: "dm", id: "ping:10" },
      sender: { id: "88" },
      dedupKey: "reading:line:31",
      meta: { transcriptId: "20", recordingId: "31", messageId: "31", recordableType: "Chat::Line" },
    });
    expect(result.processedSgids).toEqual(["read-chat"]);
    const sent = await postReplyToEvent({ ...first.meta, account, peerId: first.peer.id, content: "<p>Reply</p>" });
    expect(sent).toMatchObject({ ok: true, messageId: "33" });
    expect(requests.map((r) => r.path)).toEqual([
      "GET /123/my/readings.json",
      "GET /123/circles/10.json",
      "GET /123/chats/20/lines.json",
      "POST /123/chats/20/lines.json",
    ]);
    expect(requests.at(-1)?.body).toMatchObject({ content: "<p>Reply</p>", content_type: "text/html" });
  });

  it("selects the exact project line for a Mention without fetching other lines", async () => {
    const mention = {
      ...chat,
      type: "Mention",
      section: "mentions",
      app_url: "https://3.basecamp.com/123/buckets/10/chats/20@31",
    };
    responses["GET /123/my/readings.json"] = { unreads: [mention] };
    responses["GET /123/chats/20/lines/31.json"] = line(31, "Project");
    const result = await pollReadings({ account });
    expect(result.events).toMatchObject([
      {
        peer: { kind: "group", id: "recording:20" },
        parentPeer: { id: "bucket:10" },
        text: "Line 31",
        meta: { mentionsAgent: true, messageId: "31" },
      },
    ]);
    expect(requests.map((r) => r.path)).toEqual(["GET /123/my/readings.json", "GET /123/chats/20/lines/31.json"]);
  });

  it.each([true, false])("collapses duplicate chat and mention lines, mention first=%s", async (first) => {
    const group = { ...chat, participants: [...(chat.participants ?? []), { id: 87, name: "B" }] };
    const mention = {
      ...group,
      id: 901,
      type: "Mention",
      section: "mentions",
      app_url: `${chat.app_url}@31`,
      readable_sgid: "read-mention",
    };
    responses["GET /123/my/readings.json"] = { unreads: first ? [mention, group] : [group, mention] };
    const result = await pollReadings({ account });
    expect(result.events.map((e) => [e.peer.kind, e.meta.messageId, e.meta.mentionsAgent])).toEqual([
      ["group", "31", true],
      ["group", "32", false],
    ]);
    expect(result.processedSgids.sort()).toEqual(["read-chat", "read-mention"]);
  });

  it("leaves failed chat fetches unread even beside a later successful entry", async () => {
    const later = {
      ...chat,
      id: 902,
      updated_at: "2026-09-03T12:00:03Z",
      type: "Todo",
      section: "inbox",
      app_url: "https://3.basecamp.com/123/buckets/15/todos/55",
      readable_sgid: "read-todo",
    };
    responses["GET /123/my/readings.json"] = { unreads: [chat, later] };
    delete responses["GET /123/chats/20/lines.json"];
    const result = await pollReadings({ account });
    expect(result.events).toMatchObject([{ meta: { recordingId: "55" } }]);
    expect(result.processedSgids).toEqual(["read-todo"]);
    expect(result.newestAt).toBeUndefined();
  });

  it.each([
    [],
    [{ ...line(31), bucket: { id: 888, type: "Circle" } }],
    [{ ...line(31), parent: { id: 555 } }],
    [{ ...line(31), creator: null }],
  ])("leaves unresolved or mismatched lines pending (case %#)", async (...lines) => {
    responses["GET /123/chats/20/lines.json"] = lines;
    const result = await pollReadings({ account });
    expect(result.events).toEqual([]);
    expect(result.processedSgids).toEqual([]);
    expect(result.newestAt).toBeUndefined();
  });

  it("does not consume a new Mention before its target can be identified", async () => {
    responses["GET /123/my/readings.json"] = { unreads: [{ ...chat, type: "Mention", app_url: undefined }] };
    const result = await pollReadings({ account });
    expect(result.processedSgids).toEqual([]);
    expect(result.newestAt).toBeUndefined();
  });

  it("does not use the notification ID as the transcript on a 204", async () => {
    responses["GET /123/circles/10.json"] = null;
    responses["GET /123/my/readings.json"] = { unreads: [{ ...chat, readable_identifier: undefined }] };
    const result = await pollReadings({ account });
    expect(result.processedSgids).toEqual([]);
    expect(requests).toHaveLength(2);
  });

  it("takes a startup snapshot without fetching historical lines", async () => {
    const result = await pollReadings({ account, isBootstrap: true });
    expect(result.events).toEqual([]);
    expect(result.processedSgids).toEqual(["read-chat"]);
    expect(result.newestAt).toBe(chat.updated_at);
    expect(requests).toHaveLength(1);
  });

  it("uses the documented create-or-reuse Ping and line endpoints for pairing", async () => {
    await sendPairingPing(account, "88", "pairing notice");
    expect(requests).toEqual([
      { path: "POST /123/circles.json", body: { user_ids: [88] } },
      { path: "POST /123/chats/20/lines.json", body: { content: "pairing notice" } },
    ]);
  });
});
