// Dependency-injected port of processCoworkerJobs
// (src/lib/coworker-channels/worker.ts) for the VPS coworker worker.
//
// The loop is channel-independent on purpose: it owns the stale reclaim,
// the bounded batch, and turning an unexpected throw into a retryable
// failure instead of a lost job. Everything channel-specific lives behind
// the adapter seam (see adapters.mjs), exactly as in the central worker.
//
// Contract preserved from the central worker, line for line in behavior:
//   - Reclaim is best effort: a failure logs and the drain continues.
//   - At most MAX_JOBS_PER_RUN jobs per pass; a claim failure breaks the
//     pass (jobs are not failed on a claim error).
//   - A job whose channel has no registered adapter fails TERMINALLY
//     (unknown_channel): retrying cannot conjure an adapter, and the job
//     would block every later message in its conversation.
//   - adapter.runJob returns true when the speaker got an answer, false
//     otherwise. False is batch accounting, NOT an error: an honest
//     no-reply termination (surface off, tenant over cap and told so)
//     counts as failed for the summary but is a normal outcome.
//   - A throw from runJob becomes a RETRYABLE failure (worker_crash).
//   - Result shape: { reclaimed, processed, failed }.
//   - businessId is passed to claim on every call: the VPS worker only
//     ever claims its own tenant's jobs (requires the p_business_id claim
//     migration; see EXECUTION_PORT_PLAN.md Phase 2a).

/** Claim ceiling per pass; the 2s poll handles the common case. */
export const MAX_JOBS_PER_RUN = 8;

function defaultLogger() {
  return {
    warn: (msg, meta) => console.warn(`[coworker-worker] ${msg}`, meta ?? ""),
    error: (msg, meta) => console.error(`[coworker-worker] ${msg}`, meta ?? ""),
  };
}

/**
 * @param deps.reclaim  () => Promise<number> — stale reclaim, best effort.
 * @param deps.claim    (workerId, businessId) => Promise<job|null>
 * @param deps.fail     ({jobId, errorCode, errorDetail, terminal}) => Promise<void>
 * @param deps.adapterFor (channel) => adapter|null; adapter = { runJob(job) => Promise<boolean> }
 * @param deps.businessId  this VPS's business; only its jobs are claimed.
 * @param deps.logger   { warn, error } (defaults to console).
 */
export async function processCoworkerJobs(deps) {
  const logger = deps.logger ?? defaultLogger();
  const workerId = `coworker-worker-${Math.random().toString(36).slice(2, 10)}`;

  let reclaimed = 0;
  try {
    reclaimed = await deps.reclaim();
  } catch (err) {
    // Best effort. A reclaim that fails costs wedged jobs a minute later;
    // refusing to drain the queue over it costs every waiting reply.
    logger.warn("stale reclaim failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  let processed = 0;
  let failed = 0;
  for (let i = 0; i < MAX_JOBS_PER_RUN; i += 1) {
    let job;
    try {
      job = await deps.claim(workerId, deps.businessId);
    } catch (err) {
      logger.error("claim failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      break;
    }
    if (!job) break;

    const adapter = deps.adapterFor(job.channel);
    if (!adapter) {
      failed += 1;
      logger.error("no adapter for channel", { jobId: job.id, channel: job.channel });
      await deps
        .fail({
          jobId: job.id,
          errorCode: "unknown_channel",
          errorDetail: job.channel,
          // Terminal: a retry cannot conjure an adapter, and this job sits
          // at the head of its conversation blocking every later message.
          terminal: true,
        })
        .catch(() => undefined);
      continue;
    }

    try {
      const answered = await adapter.runJob(job);
      if (answered) processed += 1;
      else failed += 1;
    } catch (err) {
      failed += 1;
      logger.error("job crashed", {
        jobId: job.id,
        channel: job.channel,
        error: err instanceof Error ? err.message : String(err),
      });
      await deps
        .fail({
          jobId: job.id,
          errorCode: "worker_crash",
          errorDetail: err instanceof Error ? err.message : String(err),
          terminal: false,
        })
        .catch(() => undefined);
    }
  }
  return { reclaimed, processed, failed };
}
