/**
 * Composite event fabric orchestrator.
 *
 * Coordinates three polling sources with dedup, cursor persistence,
 * and configurable intervals:
 *
 * - Activity feed (120s default): account-wide timeline events
 * - Readings (60s default): Hey! inbox unreads
 * - Assignments (300s default): set-diff of /my/assignments.json
 *
 * Activity and readings use timestamp cursors (events are streams).
 * Assignments uses an ID-set cursor (API returns current state, not events).
 * On first assignments poll, bootstraps by recording existing IDs without
 * emitting events to avoid flooding agents with stale assignments.
 *
 * Respects AbortSignal for graceful shutdown. Uses exponential
 * backoff on errors (max 5 minutes).
 */

import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getClient, rawOrThrow } from "../basecamp-client.js";
import { CircuitBreaker } from "../circuit-breaker.js";
import {
  listBasecampAccountIds,
  resolveAccountForBucket,
  resolveCircuitBreakerConfig,
  resolvePollingIntervals,
  resolveReconciliationConfig,
  resolveSafetyNetConfig,
} from "../config.js";
import { createStructuredLog } from "../logging.js";
import {
  recordCircuitBreakerState,
  recordPollAttempt,
  recordPollError,
  recordPollSuccess,
  recordReconciliationRun,
} from "../metrics.js";
import { withCircuitBreaker } from "../retry.js";
import type { BasecampInboundMessage, ResolvedBasecampAccount } from "../types.js";
import { withTimeout } from "../util.js";
import { pollActivityFeed } from "./activity.js";
import { pollAssignments } from "./assignments.js";
import { CursorStore } from "./cursors.js";
import { isSelfMessage } from "./normalize.js";
import { pollReadings } from "./readings.js";
import type { PromotionState } from "./reconciliation.js";
import { deserializePromotionState, runReconciliation, serializePromotionState } from "./reconciliation.js";
import type { RecordingIndex } from "./recording-index.js";
import { getRecordingIndex, recordInboundMessageMappings } from "./recording-index.js";
import { getReplayGuard, replaySecondaryKey } from "./replay-guard.js";
import type { DisappearedPending, SafetyNetSnapshot } from "./safety-net.js";
import {
  deserializePending,
  deserializeSnapshot,
  pollSafetyNet,
  serializePending,
  serializeSnapshot,
} from "./safety-net.js";
import { resolvePluginStateDir } from "./state-dir.js";

export interface CompositePollerOptions {
  account: ResolvedBasecampAccount;
  cfg: unknown;
  abortSignal?: AbortSignal;
  onEvent: (msg: BasecampInboundMessage) => Promise<boolean>;
  log?: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    debug?: (msg: string) => void;
    error: (msg: string) => void;
  };
  stateDir?: string;
  /** Projects with active webhook subscriptions. When non-empty, the activity
   *  poll interval is extended (5x) since webhooks provide real-time delivery
   *  and polling becomes a reconciliation mechanism. */
  webhookActiveProjects?: Set<string>;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    function finish() {
      signal?.removeEventListener("abort", finish);
      clearTimeout(timer);
      resolve();
    }
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Save cursors with one retry after 1s delay on failure. */
async function saveCursorsWithRetry(cursors: CursorStore, slog: ReturnType<typeof createStructuredLog>): Promise<void> {
  try {
    await cursors.save();
  } catch (err) {
    slog.warn("cursor_save_failed", { error: String(err), retrying: true });
    await new Promise((r) => setTimeout(r, 1000));
    try {
      await cursors.save();
    } catch (retryErr) {
      slog.error("cursor_save_retry_failed", { error: String(retryErr) });
    }
  }
}

/**
 * Start the composite poller. Long-running; resolves when abort fires.
 */
export async function startCompositePoller(opts: CompositePollerOptions): Promise<void> {
  const { account, cfg, abortSignal, onEvent, log } = opts;
  const slog = createStructuredLog(log, { accountId: account.accountId, source: "poller" });

  const intervals = resolvePollingIntervals(cfg);
  const webhookActive = opts.webhookActiveProjects && opts.webhookActiveProjects.size > 0;
  // When webhooks are active, activity polling becomes reconciliation — extend interval 5x
  const WEBHOOK_RECONCILIATION_MULTIPLIER = 5;
  const activityIntervalMs = webhookActive
    ? intervals.activityIntervalMs * WEBHOOK_RECONCILIATION_MULTIPLIER
    : intervals.activityIntervalMs;
  const readingsIntervalMs = intervals.readingsIntervalMs;
  const assignmentsIntervalMs = intervals.assignmentsIntervalMs;

  const stateDir = opts.stateDir ?? resolvePluginStateDir();

  // Validate state directory
  const { mkdir, access } = await import("node:fs/promises");
  const { constants } = await import("node:fs");
  try {
    await mkdir(stateDir, { recursive: true });
    await access(stateDir, constants.W_OK);
    slog.info("state_directory", { path: stateDir });
  } catch (err) {
    slog.error("state_directory_not_writable", { path: stateDir, error: String(err) });
    throw err;
  }

  // Shared replay guard — claim/commit dedup persisted in the OpenClaw
  // plugin-state store (per-account namespace, survives gateway restarts).
  const guard = getReplayGuard();

  // Recording→bucket index so outbound cold sends can resolve recordings
  // seen by any poller source (SPEC §2.15). Best-effort: a failed open
  // degrades outbound target resolution, never inbound delivery.
  let recordingIndex: RecordingIndex | undefined;
  try {
    recordingIndex = await getRecordingIndex(account.accountId, stateDir);
  } catch (err) {
    slog.warn("recording_index_unavailable", { error: String(err) });
  }

  /**
   * Guarded event processing: claim (primary + optional cross-source
   * secondary key) → self-filter + dispatch → commit. Failures release the
   * claim so a later source or poll can retry the event.
   */
  async function processGuardedEvent(
    feed: string,
    event: BasecampInboundMessage,
    opts2: { crossSource: boolean },
  ): Promise<"dispatched" | "dropped" | "deduped" | "self" | "error"> {
    const secondaryKey =
      opts2.crossSource && event.meta.recordingId
        ? replaySecondaryKey(event.meta.recordingId, event.meta.eventKind, event.createdAt)
        : undefined;
    if (recordingIndex) recordInboundMessageMappings(recordingIndex, event);
    try {
      const result = await guard.processGuarded(
        { accountId: account.accountId, primaryKey: event.dedupKey, secondaryKey },
        async () => {
          if (isSelfMessage(event.sender.id, account)) return "self" as const;
          return (await onEvent(event)) ? ("dispatched" as const) : ("dropped" as const);
        },
      );
      if (result.kind === "inflight") return "error";
      return result.kind === "processed" ? result.value : "deduped";
    } catch (err) {
      slog.error("dispatch_error", { feed, key: event.dedupKey, error: String(err) });
      return "error";
    }
  }

  const cursors = new CursorStore(stateDir, account.accountId);

  try {
    await cursors.load();
    const c = cursors.get();
    slog.info("cursors_loaded", { activity: c.activitySince ?? "none", readings: c.readingsSince ?? "none" });
  } catch (err) {
    slog.warn("cursors_load_failed", { error: String(err) });
  }

  // Bootstrap flags for activity and readings: when cursors are absent
  // (first run or cleared state), the first poll records the cursor
  // without emitting events — same pattern as assignmentsBootstrapped.
  let activityBootstrapped = cursors.get().activitySince !== undefined;
  let readingsBootstrapped = cursors.get().readingsSince !== undefined;

  // Circuit breaker: fail fast when Basecamp API is persistently down.
  // One CB instance per account; separate keys per polling source.
  const cbConfig = resolveCircuitBreakerConfig(cfg as any);
  const cb = new CircuitBreaker({ threshold: cbConfig.threshold, cooldownMs: cbConfig.cooldownMs });

  /** Sync a circuit breaker key's state to the metrics registry. */
  function syncCircuitBreakerMetrics(key: string): void {
    const state = cb.getState(key);
    if (!state) return;
    let derived: "closed" | "open" | "half-open" = "closed";
    if (state.trippedAt != null) {
      derived = Date.now() - state.trippedAt >= cbConfig.cooldownMs ? "half-open" : "open";
    }
    recordCircuitBreakerState(account.accountId, key, {
      state: derived,
      failures: state.failures,
      trippedAt: state.trippedAt,
    });
  }

  let activityBackoff = 0;
  let readingsBackoff = 0;
  let assignmentsBackoff = 0;
  const MAX_BACKOFF_MS = 5 * 60 * 1000;

  let lastActivityPoll = 0;
  let lastReadingsPoll = 0;
  let lastAssignmentsPoll = 0;

  // Assignments poller: set-diff cursor (known todo IDs, not timestamps).
  // If the cursor has no stored IDs, the first poll is a bootstrap (snapshot only).
  const storedIds = cursors.getCustom("assignmentIds");
  let assignmentKnownIds: Set<string> = new Set();
  let assignmentsBootstrapped = false;
  if (storedIds !== undefined) {
    try {
      const parsed = JSON.parse(storedIds);
      if (Array.isArray(parsed)) {
        assignmentKnownIds = new Set(parsed as string[]);
        assignmentsBootstrapped = true;
      }
    } catch {
      slog.warn("corrupt_assignment_cursor");
    }
  }

  // ----- Safety net state -----
  const snConfig = resolveSafetyNetConfig(cfg as OpenClawConfig);
  const rcConfig = resolveReconciliationConfig(cfg as OpenClawConfig);

  // Resolve safety-net projects scoped to this account
  const allSnProjects = snConfig.projects;
  const accountSnProjects: number[] = [];
  if (allSnProjects.length > 0) {
    const concreteAccountIds = listBasecampAccountIds(cfg as OpenClawConfig);
    const isSingleAccount = concreteAccountIds.length <= 1;
    for (const pid of allSnProjects) {
      const owner = resolveAccountForBucket(cfg as OpenClawConfig, pid);
      if (owner) {
        if (owner === account.accountId) accountSnProjects.push(Number(pid));
      } else if (isSingleAccount) {
        accountSnProjects.push(Number(pid));
      } else {
        slog.warn("unmapped_safetynet_project", { projectId: pid });
      }
    }
  }

  const safetyNetIntervalMs = snConfig.intervalMs;
  const DEEP_CRAWL_EVERY = 6;
  let safetyNetCycleCount = 0;
  let lastSafetyNetPoll = 0;
  let safetyNetBackoff = 0;

  // Load stored snapshot
  let safetyNetSnapshot: SafetyNetSnapshot | undefined;
  let safetyNetPending: DisappearedPending | undefined;
  const storedSnap = cursors.getCustom("safetyNetSnapshot");
  if (storedSnap) safetyNetSnapshot = deserializeSnapshot(storedSnap);
  const storedPending = cursors.getCustom("safetyNetPending");
  if (storedPending) safetyNetPending = deserializePending(storedPending);

  // Load promotion state for reconciliation
  let promotionState: PromotionState | undefined;
  const storedPromotion = cursors.getCustom("reconciliation:promotions");
  if (storedPromotion) promotionState = deserializePromotionState(storedPromotion);

  let lastReconciliationPoll = 0;

  slog.info("started", {
    activityMs: activityIntervalMs,
    readingsMs: readingsIntervalMs,
    assignmentsMs: assignmentsIntervalMs,
    ...(webhookActive
      ? { mode: "reconciliation", webhookProjects: opts.webhookActiveProjects!.size }
      : { mode: "primary" }),
  });

  /** Mark processed readings as read via the Basecamp API. */
  async function markReadingsRead(sgids: string[]): Promise<void> {
    if (sgids.length === 0) return;
    const markRead = async () => {
      const client = getClient(account);
      await rawOrThrow(
        await client.raw.PUT("/my/unreads.json" as any, {
          body: { readables: sgids } as any,
        }),
      );
    };
    await withCircuitBreaker(cb, "readings:mark-read", markRead);
  }

  while (!abortSignal?.aborted) {
    const now = Date.now();
    const activityDue = now - lastActivityPoll >= activityIntervalMs + activityBackoff;
    const readingsDue = now - lastReadingsPoll >= readingsIntervalMs + readingsBackoff;

    // Poll activity feed
    if (activityDue) {
      lastActivityPoll = now;
      recordPollAttempt(account.accountId, "activity");
      try {
        const result = await pollActivityFeed({
          account,
          since: cursors.get().activitySince,
          circuitBreaker: { instance: cb, key: "activity" },
          log,
        });

        if (!activityBootstrapped) {
          // First run / cleared cursor: record cursor without emitting events.
          // Mark the fetched events as seen so reconciliation doesn't report
          // the bootstrap window as a permanent gap.
          for (const event of result.events) {
            await guard.record({
              accountId: account.accountId,
              primaryKey: event.dedupKey,
              secondaryKey: event.meta.recordingId
                ? replaySecondaryKey(event.meta.recordingId, event.meta.eventKind, event.createdAt)
                : undefined,
            });
          }
          // An empty first page is a successful snapshot too. Use the epoch
          // so clock skew cannot hide the first real event after a restart.
          const baseline = result.newestAt ?? (result.empty ? new Date(0).toISOString() : undefined);
          if (baseline) {
            cursors.setActivitySince(baseline);
            await saveCursorsWithRetry(cursors, slog);
            activityBootstrapped = true;
            slog.info("poll_bootstrap", { feed: "activity", fetched: result.events.length, cursor: baseline });
          } else {
            slog.info("poll_bootstrap_empty", { feed: "activity", fetched: result.events.length });
          }
          recordPollSuccess(account.accountId, "activity", 0, 0);
        } else {
          let dispatched = 0;
          let dropped = 0;
          let deduped = 0;
          let failed = false;
          for (const event of result.events) {
            const outcome = await processGuardedEvent("activity", event, { crossSource: true });
            if (outcome === "dispatched") dispatched++;
            else if (outcome === "dropped") dropped++;
            else if (outcome === "deduped") deduped++;
            else if (outcome === "error") failed = true;
          }
          if (failed) throw new Error("Incomplete activity dispatch, retaining cursor for retry");

          if (result.newestAt) {
            cursors.setActivitySince(result.newestAt);
            await saveCursorsWithRetry(cursors, slog);
          }

          if (result.events.length > 0) {
            slog.info("poll_cycle", { feed: "activity", fetched: result.events.length, dispatched, dropped, deduped });
          }

          recordPollSuccess(account.accountId, "activity", dispatched, dropped);
        }

        syncCircuitBreakerMetrics("activity");
        activityBackoff = 0;
      } catch (err) {
        activityBackoff = clamp(
          activityBackoff === 0 ? activityIntervalMs : activityBackoff * 2,
          activityIntervalMs,
          MAX_BACKOFF_MS,
        );
        recordPollError(account.accountId, "activity", String(err), activityBackoff);
        syncCircuitBreakerMetrics("activity");
        slog.error("poll_error", { feed: "activity", backoff: activityBackoff, error: String(err) });
      }
    }

    // Poll readings
    if (readingsDue) {
      lastReadingsPoll = now;
      recordPollAttempt(account.accountId, "readings");
      try {
        const result = await pollReadings({
          account,
          since: cursors.get().readingsSince,
          isBootstrap: !readingsBootstrapped,
          circuitBreaker: { instance: cb, key: "readings" },
          log,
        });

        if (!readingsBootstrapped) {
          // First run / cleared cursor: advance cursor and mark-read without emitting events
          try {
            await markReadingsRead(result.processedSgids);
          } catch (err) {
            slog.warn("readings_mark_read_failed", { error: String(err) });
          }
          // An empty first page is a successful snapshot too. Use the epoch
          // so clock skew cannot hide the first real event after a restart.
          const baseline = result.newestAt ?? (result.empty ? new Date(0).toISOString() : undefined);
          if (baseline) {
            cursors.setReadingsSince(baseline);
            await saveCursorsWithRetry(cursors, slog);
            readingsBootstrapped = true;
            slog.info("poll_bootstrap", { feed: "readings", fetched: result.events.length, cursor: baseline });
          } else {
            slog.info("poll_bootstrap_empty", { feed: "readings", fetched: result.events.length });
          }
          recordPollSuccess(account.accountId, "readings", 0, 0);
        } else {
          let dispatched = 0;
          let dropped = 0;
          let deduped = 0;
          let failed = false;
          for (const event of result.events) {
            const outcome = await processGuardedEvent("readings", event, { crossSource: true });
            if (outcome === "dispatched") dispatched++;
            else if (outcome === "dropped") dropped++;
            else if (outcome === "deduped") deduped++;
            else if (outcome === "error") failed = true;
          }
          if (failed) throw new Error("Incomplete readings dispatch, retaining cursor for retry");

          // On a failed PUT retry this batch. Committed replay keys protect
          // successful turns, even if the gateway restarts between attempts.
          await markReadingsRead(result.processedSgids);

          if (result.newestAt) {
            cursors.setReadingsSince(result.newestAt);
            await saveCursorsWithRetry(cursors, slog);
          }

          if (result.events.length > 0) {
            slog.info("poll_cycle", { feed: "readings", fetched: result.events.length, dispatched, dropped, deduped });
          }

          recordPollSuccess(account.accountId, "readings", dispatched, dropped);
        }
        syncCircuitBreakerMetrics("readings");
        readingsBackoff = 0;
      } catch (err) {
        readingsBackoff = clamp(
          readingsBackoff === 0 ? readingsIntervalMs : readingsBackoff * 2,
          readingsIntervalMs,
          MAX_BACKOFF_MS,
        );
        recordPollError(account.accountId, "readings", String(err), readingsBackoff);
        syncCircuitBreakerMetrics("readings");
        slog.error("poll_error", { feed: "readings", backoff: readingsBackoff, error: String(err) });
      }
    }

    // Poll assignments (set-diff: detect newly assigned todos)
    const assignmentsDue = now - lastAssignmentsPoll >= assignmentsIntervalMs + assignmentsBackoff;
    if (assignmentsDue) {
      lastAssignmentsPoll = now;
      recordPollAttempt(account.accountId, "assignments");
      try {
        const result = await pollAssignments({
          account,
          knownIds: assignmentKnownIds,
          isBootstrap: !assignmentsBootstrapped,
          circuitBreaker: { instance: cb, key: "assignments" },
          log,
        });

        let dispatched = 0;
        let dropped = 0;
        let deduped = 0;
        for (const event of result.events) {
          const outcome = await processGuardedEvent("assignments", event, { crossSource: false });
          if (outcome === "dispatched") dispatched++;
          else if (outcome === "dropped") dropped++;
          else if (outcome === "deduped") deduped++;
        }

        // Persist updated known-ID set
        assignmentKnownIds = result.knownIds;
        assignmentsBootstrapped = true;
        cursors.setCustom("assignmentIds", JSON.stringify([...result.knownIds]));
        await saveCursorsWithRetry(cursors, slog);

        if (result.events.length > 0) {
          slog.info("poll_cycle", { feed: "assignments", fetched: result.events.length, dispatched, dropped, deduped });
        }

        recordPollSuccess(account.accountId, "assignments", dispatched, dropped);
        syncCircuitBreakerMetrics("assignments");
        assignmentsBackoff = 0;
      } catch (err) {
        assignmentsBackoff = clamp(
          assignmentsBackoff === 0 ? assignmentsIntervalMs : assignmentsBackoff * 2,
          assignmentsIntervalMs,
          MAX_BACKOFF_MS,
        );
        recordPollError(account.accountId, "assignments", String(err), assignmentsBackoff);
        syncCircuitBreakerMetrics("assignments");
        slog.error("poll_error", { feed: "assignments", backoff: assignmentsBackoff, error: String(err) });
      }
    }

    // ----- Safety net poll -----
    if (accountSnProjects.length > 0) {
      const snDue = now - lastSafetyNetPoll >= safetyNetIntervalMs + safetyNetBackoff;
      if (snDue) {
        lastSafetyNetPoll = now;
        safetyNetCycleCount++;
        const isDeepCrawl = safetyNetCycleCount % DEEP_CRAWL_EVERY === 0;
        recordPollAttempt(account.accountId, "safetyNet");

        try {
          const client = getClient(account);
          const result = await withCircuitBreaker(cb, "safetyNet", () =>
            pollSafetyNet({
              account,
              client,
              projectIds: accountSnProjects,
              previousSnapshot: safetyNetSnapshot,
              previousPending: safetyNetPending,
              isDeepCrawl,
              log,
            }),
          );

          let dispatched = 0;
          let dropped = 0;
          for (const event of result.events) {
            const outcome = await processGuardedEvent("safetyNet", event, { crossSource: false });
            if (outcome === "dispatched") dispatched++;
            else if (outcome === "dropped") dropped++;
          }

          safetyNetSnapshot = result.snapshot;
          safetyNetPending = result.pending;
          cursors.setCustom("safetyNetSnapshot", serializeSnapshot(result.snapshot));
          cursors.setCustom("safetyNetPending", serializePending(result.pending));
          await saveCursorsWithRetry(cursors, slog);

          if (dispatched > 0 || dropped > 0) {
            slog.info("poll_dispatched", {
              feed: "safetyNet",
              total: result.events.length,
              dispatched,
              dropped,
              deep: isDeepCrawl,
            });
          }

          recordPollSuccess(account.accountId, "safetyNet", dispatched, dropped);
          syncCircuitBreakerMetrics("safetyNet");
          safetyNetBackoff = 0;
        } catch (err) {
          safetyNetBackoff = clamp(
            safetyNetBackoff === 0 ? safetyNetIntervalMs : safetyNetBackoff * 2,
            safetyNetIntervalMs,
            MAX_BACKOFF_MS,
          );
          recordPollError(account.accountId, "safetyNet", String(err), safetyNetBackoff);
          syncCircuitBreakerMetrics("safetyNet");
          slog.error("poll_error", { feed: "safetyNet", backoff: safetyNetBackoff, error: String(err) });
        }
      }
    }

    // ----- Reconciliation pass -----
    if (rcConfig.enabled) {
      const rcDue = now - lastReconciliationPoll >= rcConfig.intervalMs;
      if (rcDue) {
        try {
          const client = getClient(account);
          const result = await runReconciliation({
            account,
            client,
            guard,
            maxItems: 250,
            gapThreshold: rcConfig.gapThreshold,
            promotionState,
            log,
          });

          lastReconciliationPoll = now;

          promotionState = {
            promotions: result.promotions,
            previousGaps: result.gapsByType,
          };
          cursors.setCustom("reconciliation:promotions", serializePromotionState(result.promotions, result.gapsByType));
          await saveCursorsWithRetry(cursors, slog);

          recordReconciliationRun(account.accountId, {
            replayed: result.replayed,
            unseen: result.unseen,
            promotedTypes: result.promotions.map((p) => p.type),
          });
        } catch (err) {
          // Don't update lastReconciliationPoll — retry on next loop iteration
          slog.error("reconciliation_error", { error: String(err) });
        }
      }
    }
    // Promotions are observability-only: persisted to cursor state and metrics
    // for operator visibility. Frequency escalation (tier-2) deferred.

    // Sleep until next poll
    const nextActivityDue = lastActivityPoll + activityIntervalMs + activityBackoff - Date.now();
    const nextReadingsDue = lastReadingsPoll + readingsIntervalMs + readingsBackoff - Date.now();
    const nextAssignmentsDue = lastAssignmentsPoll + assignmentsIntervalMs + assignmentsBackoff - Date.now();
    const sleepCandidates = [nextActivityDue, nextReadingsDue, nextAssignmentsDue];
    if (accountSnProjects.length > 0) {
      sleepCandidates.push(lastSafetyNetPoll + safetyNetIntervalMs + safetyNetBackoff - Date.now());
    }
    if (rcConfig.enabled) {
      sleepCandidates.push(lastReconciliationPoll + rcConfig.intervalMs - Date.now());
    }
    const sleepMs = Math.max(1000, Math.min(...sleepCandidates));

    // Persist recording-index updates accumulated this cycle (no-op when clean)
    await recordingIndex?.flush().catch((err) => {
      slog.warn("recording_index_flush_failed", { error: String(err) });
    });

    await abortableSleep(sleepMs, abortSignal);
  }

  try {
    // Cursor save is async (fs/promises.writeFile) — timeout-protect it.
    const saveResult = await withTimeout(
      saveCursorsWithRetry(cursors, slog).then(() => "saved" as const),
      5000,
      `${account.accountId} poller cursor save`,
      { warn: (msg: string) => slog.warn(msg) },
    );
    if (saveResult === "saved") {
      slog.info("stopped");
    } else {
      // Prevent any belated background write from overwriting newer cursors
      // saved by a restarted poller instance.
      cursors.abandon();
      slog.warn("stopped_with_cursor_save_timeout");
    }
  } catch (err) {
    slog.warn("final_state_save_failed", { error: String(err) });
  }

  await recordingIndex?.flush().catch((err) => {
    slog.warn("recording_index_flush_failed", { error: String(err) });
  });
}
