// ---------------------------------------------------------------------------
// Stuck-queue warning for the chat worker.
//
// A job sitting 'queued' and unclaimed for minutes means the claim path is
// not draining it: claim RPCs failing, the worker wedged, or Realtime +
// sweep both missing it. Before this check the only trace was the claim
// failure rows themselves, which say nothing about whether a visitor or the
// owner is actually waiting on the other end.
//
// The worker runs the check at the end of drain(), after both claim loops
// have had their pass, so a job merely queued behind a long-running turn
// does not warn: by the time the check runs, the loop has either claimed it
// or failed to. The check itself is one bounded query per queue (count +
// oldest created_at of queued rows older than the threshold, both columns
// exist on dashboard_chat_jobs and webchat_jobs), throttled to
// STUCK_JOB_CHECK_INTERVAL_MS, so no migration is needed.
//
// This module is the pure decision half: given a queue snapshot it returns
// the warning to log, or null. Repeat suppression lives here too -- the
// same oldest job re-warns at most once per STUCK_JOB_REPEAT_MS instead of
// every poll, a different oldest job (the previous one finally claimed, the
// next also stuck) warns immediately, and a queue that drains resets so
// the next stuck episode warns promptly.
// ---------------------------------------------------------------------------

/** Queued-and-unclaimed age before a job counts as stuck. */
export const STUCK_JOB_THRESHOLD_MS = 2 * 60 * 1000;

/** Minimum spacing between stuck checks inside drain(). */
export const STUCK_JOB_CHECK_INTERVAL_MS = 60 * 1000;

/** Minimum spacing between repeat warnings for the same oldest job. */
export const STUCK_JOB_REPEAT_MS = 10 * 60 * 1000;

export function createStuckJobWarner({
  thresholdMs = STUCK_JOB_THRESHOLD_MS,
  repeatMs = STUCK_JOB_REPEAT_MS
} = {}) {
  const lastWarned = new Map();
  return {
    /**
     * `snapshot`: { count, oldestCreatedAtMs } for queued rows already
     * filtered to older than the threshold by the caller's query (count 0 /
     * oldestCreatedAtMs null when none). Returns
     * { queue, count, oldestAgeMs, thresholdMs } to log, or null.
     */
    check(queue, snapshot, nowMs = Date.now()) {
      const count = snapshot?.count || 0;
      const oldestCreatedAtMs = snapshot?.oldestCreatedAtMs;
      const oldestAgeMs =
        typeof oldestCreatedAtMs === "number" && Number.isFinite(oldestCreatedAtMs)
          ? nowMs - oldestCreatedAtMs
          : null;
      if (count <= 0 || oldestAgeMs === null || oldestAgeMs <= thresholdMs) {
        // Drained (or only young jobs queued): reset so the next stuck
        // episode is not suppressed by this one's repeat window.
        lastWarned.delete(queue);
        return null;
      }
      const prior = lastWarned.get(queue);
      if (
        prior &&
        prior.oldestCreatedAtMs === oldestCreatedAtMs &&
        nowMs - prior.warnedAtMs < repeatMs
      ) {
        return null;
      }
      lastWarned.set(queue, { oldestCreatedAtMs, warnedAtMs: nowMs });
      return { queue, count, oldestAgeMs, thresholdMs };
    }
  };
}
