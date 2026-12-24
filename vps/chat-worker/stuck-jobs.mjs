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
// have had their pass. That alone is not enough to call a job stuck: the
// dashboard loop runs BEFORE the webchat loop, so a dashboard job arriving
// during a long webchat turn ages past the threshold without the dashboard
// claim path ever seeing it. stuckJobCutoffMs therefore also requires the
// job to predate the queue's last claim attempt -- a job only counts once
// a claim attempt that could have taken it has come and gone. A wedged
// claim loop keeps attempting (and failing) every drain, so its cutoff
// keeps advancing and genuinely stuck jobs still warn, including on the
// drain-error path. The check itself is one bounded query per queue
// (count + oldest created_at of queued rows older than the cutoff, both
// columns exist on dashboard_chat_jobs and webchat_jobs), throttled to
// STUCK_JOB_CHECK_INTERVAL_MS, so no migration is needed.
//
// The webchat queue has one more false-positive source: claim_webchat_job
// deliberately skips tenants whose chat_widget_settings.reply_engine is
// 'gemini' (the platform engine answers those), so their queued rows are
// expected to sit. shouldRunWebchatStuckCheck gates the webchat half on
// that setting; anything other than a confirmed 'gemini' (including a
// failed lookup or no settings row) keeps checking, matching the claim
// RPC's default of 'vps'.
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

/**
 * Newest created_at (epoch ms) a queued job may have and still count as
 * stuck at `nowMs`: it must be older than the threshold AND predate the
 * queue's last claim attempt (`lastClaimAttemptAtMs`, stamped when the
 * claim RPC is issued), so a job that arrived while the OTHER queue's
 * long turn was running -- never yet seen by its own claim loop -- does
 * not warn. With no claim attempt recorded yet (0/null: worker just
 * started, or drain keeps failing before the loops), fall back to the
 * plain age threshold so a wedged-from-the-start claim path still warns.
 */
export function stuckJobCutoffMs(nowMs, thresholdMs, lastClaimAttemptAtMs) {
  const ageCutoffMs = nowMs - thresholdMs;
  if (
    typeof lastClaimAttemptAtMs !== "number" ||
    !Number.isFinite(lastClaimAttemptAtMs) ||
    lastClaimAttemptAtMs <= 0
  ) {
    return ageCutoffMs;
  }
  return Math.min(ageCutoffMs, lastClaimAttemptAtMs);
}

/**
 * Whether the webchat stuck check applies for this tenant's
 * chat_widget_settings.reply_engine. Only a confirmed 'gemini' skips it:
 * claim_webchat_job never claims those tenants' jobs, so queued rows
 * there are expected. 'vps', a missing settings row, and a failed lookup
 * (null/undefined) all keep checking.
 */
export function shouldRunWebchatStuckCheck(replyEngine) {
  return replyEngine !== "gemini";
}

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
