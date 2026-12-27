/**
 * Basecamp pairing adapter (SPEC §3.6) — built on the SDK text pairing
 * adapter. Allowlist entries are numeric Basecamp person IDs (with
 * `basecamp:`/`bc:` prefixes stripped); pairing/approval notifications are
 * delivered via the Ping's Campfire. Challenge issuance itself lives in the inbound
 * ingress path (dispatch.ts) via createChannelPairingChallengeIssuer.
 */

import { createPairingPrefixStripper, createTextPairingAdapter } from "openclaw/plugin-sdk/channel-pairing";
import { PAIRING_APPROVED_MESSAGE } from "openclaw/plugin-sdk/channel-status";
import { getClient, numId } from "../basecamp-client.js";
import { resolveBasecampAccount } from "../config.js";
import { pingTranscript } from "../ping.js";
import type { ChannelPairingAdapter } from "../sdk-types.js";
import type { ResolvedBasecampAccount } from "../types.js";

/** Post a Ping line to a person. Best-effort delivery for pairing notices. */
export async function sendPairingPing(account: ResolvedBasecampAccount, personId: string, text: string): Promise<void> {
  const client = getClient(account);
  // Basecamp reuses an existing direct Ping and silently omits unreachable
  // people. Only deliver the code to a confirmed one-to-one conversation.
  const ping = await client.pings.create({ userIds: [numId("person", personId)] });
  const transcript = pingTranscript(ping);
  if (!transcript || ping.people.length !== 1 || String(ping.people[0].id) !== personId) {
    throw new Error("Could not confirm the direct Ping recipient");
  }
  await client.campfires.createLine(numId("campfire", transcript), { content: text });
}

export const basecampPairingAdapter: ChannelPairingAdapter = createTextPairingAdapter({
  idLabel: "basecampPersonId",
  message: PAIRING_APPROVED_MESSAGE,
  normalizeAllowEntry: createPairingPrefixStripper(/^(basecamp|bc):/i),
  notify: async ({ cfg, id, message }) => {
    const account = resolveBasecampAccount(cfg);
    try {
      await sendPairingPing(account, String(id), message);
    } catch {
      // Ping delivery is best-effort; the person can check their status
      // via `openclaw pairing list` if they don't receive the message.
    }
  },
});
