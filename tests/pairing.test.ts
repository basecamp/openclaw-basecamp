/**
 * Tests: basecampPairingAdapter
 *
 * Validates allowlist entry normalization and approval notification.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("openclaw/plugin-sdk/channel-status", () => ({
  PAIRING_APPROVED_MESSAGE: "You have been approved!",
}));

const mockClient = {
  pings: { create: vi.fn() },
  campfires: { createLine: vi.fn() },
};

vi.mock("../src/basecamp-client.js", () => ({
  getClient: vi.fn(() => mockClient),
  rawOrThrow: vi.fn(async (result: any) => result?.data),
  numId: (_label: string, value: string | number) => Number(value),
}));

vi.mock("../src/config.js", () => ({
  resolveBasecampAccount: vi.fn(() => ({
    accountId: "default",
    personId: "99",
    token: "tok",
    tokenSource: "config",
    enabled: true,
    config: { personId: "99" },
  })),
}));

import { basecampPairingAdapter } from "../src/adapters/pairing.js";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("basecampPairingAdapter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("normalizeAllowEntry", () => {
    it("strips 'basecamp:' prefix", () => {
      expect(basecampPairingAdapter.normalizeAllowEntry("basecamp:12345")).toBe("12345");
    });

    it("strips 'BC:' prefix (case-insensitive)", () => {
      expect(basecampPairingAdapter.normalizeAllowEntry("BC:67890")).toBe("67890");
      expect(basecampPairingAdapter.normalizeAllowEntry("bc:67890")).toBe("67890");
    });

    it("strips 'Basecamp:' mixed case", () => {
      expect(basecampPairingAdapter.normalizeAllowEntry("Basecamp:42")).toBe("42");
    });

    it("passes plain numeric ID through", () => {
      expect(basecampPairingAdapter.normalizeAllowEntry("99999")).toBe("99999");
    });

    it("trims whitespace", () => {
      expect(basecampPairingAdapter.normalizeAllowEntry("basecamp:  111 ")).toBe("111");
    });
  });

  describe("notifyApproval", () => {
    it("calls SDK client to post a Ping message", async () => {
      mockClient.pings.create.mockResolvedValue({
        id: 1,
        people: [{ id: 42 }],
        links: { lines: "https://3.basecampapi.com/5/buckets/1/chats/225/lines.json" },
      });
      await basecampPairingAdapter.notifyApproval!({ cfg: {} as any, id: "42" });
      expect(mockClient.pings.create).toHaveBeenCalledWith({ userIds: [42] });
      expect(mockClient.campfires.createLine).toHaveBeenCalledWith(225, { content: "You have been approved!" });
    });

    it.each([[], [{ id: 9 }], [{ id: 42 }, { id: 9 }]].map((people) => ({ people })))(
      "does not send a code when the Ping does not confirm one recipient ($people)",
      async ({ people }) => {
        mockClient.pings.create.mockResolvedValue({ id: 1, people, room_url: "/buckets/1/chats/225.json" });
        await basecampPairingAdapter.notifyApproval!({ cfg: {} as any, id: "42" });
        expect(mockClient.campfires.createLine).not.toHaveBeenCalled();
      },
    );

    it("swallows errors silently", async () => {
      mockClient.pings.create.mockRejectedValue(new Error("network error"));

      // Should not throw
      await expect(basecampPairingAdapter.notifyApproval!({ cfg: {} as any, id: "42" })).resolves.toBeUndefined();
    });
  });
});
