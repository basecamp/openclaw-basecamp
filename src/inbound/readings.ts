/**
 * Hey! Readings polling source.
 *
 * Polls GET /my/readings.json via the Basecamp API to ingest unread notifications.
 * Processes the `unreads` array — items with new activity the service
 * account hasn't "read" yet.
 */

import { getClient, rawOrThrow } from "../basecamp-client.js";
import type { CircuitBreaker } from "../circuit-breaker.js";
import { withCircuitBreaker } from "../retry.js";
import type { BasecampInboundMessage, BasecampReadingsEntry, ResolvedBasecampAccount } from "../types.js";
import { expandChatReading } from "./chat-readings.js";
import { normalizeReadingsEvent, readingTimestamp } from "./normalize.js";

export interface ReadingsPollResult {
  events: BasecampInboundMessage[];
  /** ISO timestamp of the newest reading (for cursor advancement). */
  newestAt: string | undefined;
  /** Readable SGIDs of all processed entries — passed to the SDK mark-read call in the poller. */
  processedSgids: string[];
  /** Only a valid, empty inbox can establish an empty baseline. */
  empty?: boolean;
}

export interface ReadingsPollerOptions {
  account: ResolvedBasecampAccount;
  /** Initial cursor — only process readings newer than this. */
  since?: string;
  /** Take a snapshot without fetching historical chat content. */
  isBootstrap?: boolean;
  /** Circuit breaker for fail-fast on repeated API failures. */
  circuitBreaker?: { instance: CircuitBreaker; key: string };
  log?: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    debug?: (msg: string) => void;
    error: (msg: string) => void;
  };
}

/**
 * Poll Hey! Readings for unread items.
 */
export async function pollReadings(opts: ReadingsPollerOptions): Promise<ReadingsPollResult> {
  const { account, since, log } = opts;

  log?.debug?.(`[${account.accountId}] polling readings via SDK`);

  const fetchReadings = async () => {
    const client = getClient(account);
    const result = await client.raw.GET("/my/readings.json", {});
    if (result.response.status === 204) return { unreads: [] };
    return rawOrThrow<{ unreads: BasecampReadingsEntry[] }>(result);
  };

  const data = opts.circuitBreaker
    ? await withCircuitBreaker(opts.circuitBreaker.instance, opts.circuitBreaker.key, fetchReadings)
    : await fetchReadings();

  if (data === undefined || data === null) {
    log?.info?.(`[${account.accountId}] readings returned no response body`);
    return { events: [], newestAt: undefined, processedSgids: [] };
  }

  const unreads = data?.unreads;
  if (!Array.isArray(unreads)) {
    log?.warn?.(`[${account.accountId}] readings returned unexpected unreads type: ${typeof unreads}`);
    return { events: [], newestAt: undefined, processedSgids: [] };
  }
  if (unreads.length === 0) {
    log?.debug?.(`[${account.accountId}] readings returned empty unreads array`);
    return { events: [], newestAt: undefined, processedSgids: [], empty: true };
  }

  const events: BasecampInboundMessage[] = [];
  const chatLines = new Map<string, BasecampInboundMessage>();
  const processed = new Set<string>();
  const failed = new Set<string>();
  let newestAt: string | undefined;
  let incomplete = false;

  for (const raw of unreads) {
    try {
      const ts = readingTimestamp(raw);
      if (!Number.isFinite(Date.parse(ts))) throw new Error("Invalid reading timestamp");
      if (since && Date.parse(ts) <= Date.parse(since)) continue;

      const normalized = normalizeReadingsEvent(raw, account);
      if (!normalized && !opts.isBootstrap && (raw.type === "Chat" || raw.type === "Mention" || raw.type === "Ping")) {
        throw new Error("Unresolved chat or mention target");
      }
      if (normalized && !opts.isBootstrap) {
        const type = normalized.meta.recordableType;
        if (type === "Chat::Transcript" || type === "Chat::Line") {
          for (const line of await expandChatReading(raw, normalized, account)) {
            // The same line can appear under Chat and Mention in either order.
            if (!chatLines.has(line.dedupKey) || line.meta.mentionsAgent) chatLines.set(line.dedupKey, line);
          }
        } else {
          events.push(normalized);
        }
      }
      // Continue consuming unsupported kinds, but never acknowledge a failed fetch.
      if (raw.readable_sgid) processed.add(raw.readable_sgid);
      if (!newestAt || Date.parse(ts) > Date.parse(newestAt)) newestAt = ts;
    } catch (err) {
      incomplete = true;
      if (raw.readable_sgid) failed.add(raw.readable_sgid);
      log?.warn?.(`[${account.accountId}] failed to process reading id=${raw.id}: ${String(err)}`);
    }
  }

  for (const sgid of failed) processed.delete(sgid);
  events.push(...chatLines.values());
  events.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return { events, newestAt: incomplete ? undefined : newestAt, processedSgids: [...processed] };
}
