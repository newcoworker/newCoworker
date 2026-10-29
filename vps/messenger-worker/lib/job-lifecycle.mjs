// Messenger job lifecycle client for the VPS worker.
//
// Thin wrappers over the exact Supabase calls the central worker makes
// (src/lib/messenger/db.ts), so the VPS worker loop can claim, complete,
// fail, requeue, and reclaim jobs without importing any platform code.
//
// The Supabase client is injected (first argument) instead of imported:
// production passes a @supabase/supabase-js service-role client, tests
// pass a fake. Nothing in this module touches the network on its own.
//
// Claim scoping: claimMessengerJob accepts an optional businessId, passed
// through as p_business_id. That parameter does NOT exist on
// claim_messenger_job yet; it lands in the Phase 1 follow-up migration.
// Until then, callers omit businessId and get today's behavior (any
// tenant, oldest first). Once the migration lands, the VPS worker always
// passes its own BUSINESS_ID and only ever claims its own tenant's jobs.
//
// Guard semantics preserved from the central worker:
//   - fail/requeue only flip jobs still 'processing' under the same
//     claimed_at generation token, so a slow loser can never stamp
//     'error' over a turn a reclaimer committed.
//   - fail truncates code to 100 chars and detail to 500, matching the
//     central column widths.
//   - complete validates the RPC's numeric message id; a non-numeric
//     return is an error, not a silent success.

/**
 * Atomic claim of the next queued job. Returns the claimed row, or null
 * when drained. One job per call; the RPC enforces attempts < 3, the
 * per-conversation processing exclusion, and the FOR UPDATE SKIP LOCKED
 * serialization.
 *
 * @param {object} db - Supabase client (or fake with .rpc).
 * @param {string} workerId - Claimant id, e.g. `vps-messenger-worker:<businessId>`.
 * @param {object} [opts] - Optional { businessId } for scoped claims.
 * @returns {Promise<object|null>} The claimed job row, or null.
 */
export async function claimMessengerJob(db, workerId, opts = {}) {
  const params = { p_worker_id: workerId };
  if (opts.businessId) params.p_business_id = opts.businessId;
  const { data, error } = await db.rpc("claim_messenger_job", params);
  if (error) throw new Error(`claimMessengerJob: ${error.message}`);
  const rows = data ?? [];
  return rows[0] ?? null;
}

/**
 * Commit a reply atomically (assistant message + job done + supersede the
 * queued siblings the reply covered). Returns the assistant message id.
 *
 * @param {object} db - Supabase client (or fake with .rpc).
 * @param {string} jobId - The claimed job's id.
 * @param {string} content - The reply text that was sent.
 * @param {number} historyMaxMessageId - Max message id seen before sending.
 * @returns {Promise<number>} The assistant message id.
 */
export async function completeMessengerJob(db, jobId, content, historyMaxMessageId) {
  const { data, error } = await db.rpc("messenger_job_complete", {
    p_job_id: jobId,
    p_content: content,
    p_history_max_message_id: historyMaxMessageId,
  });
  if (error) throw new Error(`completeMessengerJob: ${error.message}`);
  const msgId = Number(data);
  if (!Number.isFinite(msgId)) {
    throw new Error(`completeMessengerJob: non-numeric message id ${String(data)}`);
  }
  return msgId;
}

/**
 * Flip a claimed job to error. Guarded to this claim generation.
 *
 * @param {object} db - Supabase client (or fake with .from().update().eq()).
 * @param {string} jobId - The claimed job's id.
 * @param {string} code - Terminal error code (truncated to 100 chars).
 * @param {string} detail - Error detail (truncated to 500 chars).
 * @param {string} claimedAt - The claimed_at token from the claim.
 * @param {object} [opts] - Optional { now } for testable timestamps.
 */
export async function failMessengerJob(db, jobId, code, detail, claimedAt, opts = {}) {
  const now = opts.now ?? (() => new Date());
  const { error } = await db
    .from("messenger_jobs")
    .update({
      status: "error",
      error_code: code.slice(0, 100),
      error_detail: detail.slice(0, 500),
      completed_at: now().toISOString(),
    })
    .eq("id", jobId)
    .eq("status", "processing")
    .eq("claimed_at", claimedAt);
  if (error) throw new Error(`failMessengerJob: ${error.message}`);
}

/**
 * Put a claimed job back in the queue after a TRANSIENT failure (Gemini
 * blip, Send API 5xx) so the next worker pass retries it promptly instead
 * of waiting for the stale reclaim. Same claim-generation guard as fail.
 * Attempts were already counted at claim, so the claim RPC's attempts < 3
 * bound still caps total tries.
 *
 * @param {object} db - Supabase client (or fake with .from().update().eq()).
 * @param {string} jobId - The claimed job's id.
 * @param {string} claimedAt - The claimed_at token from the claim.
 */
export async function requeueMessengerJob(db, jobId, claimedAt) {
  const { error } = await db
    .from("messenger_jobs")
    .update({ status: "queued", claimed_by: null, claimed_at: null })
    .eq("id", jobId)
    .eq("status", "processing")
    .eq("claimed_at", claimedAt);
  if (error) throw new Error(`requeueMessengerJob: ${error.message}`);
}

/**
 * Requeue wedged claims (> 10 min). Returns the affected row count;
 * a non-numeric RPC return coerces to 0, matching the central worker.
 *
 * @param {object} db - Supabase client (or fake with .rpc).
 * @returns {Promise<number>} Affected row count.
 */
export async function reclaimStaleMessengerJobs(db) {
  const { data, error } = await db.rpc("messenger_jobs_reclaim_stale");
  if (error) throw new Error(`reclaimStaleMessengerJobs: ${error.message}`);
  const count = Number(data);
  return Number.isFinite(count) ? count : 0;
}
