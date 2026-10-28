// Supabase client wrappers for the VPS coworker worker.
//
// Mirrors the worker-facing subset of src/lib/db/coworker-chat.ts, as plain
// functions over a @supabase/supabase-js client passed in by the caller.
// No globals, no env reads inside these functions: the worker entry point
// owns client construction (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) and
// passes the client down, which keeps these functions unit-testable with
// fakes and keeps secrets out of this module.
//
// Every function here is service-role only in production (RLS on, no
// policies on coworker_jobs / coworker_conversations / coworker_messages).
//
// NOTE: claim() passes p_business_id, which requires the follow-up
// migration adding that parameter to claim_coworker_job. Until that
// migration lands, PostgREST rejects the unknown RPC arg and the worker
// cannot claim; see EXECUTION_PORT_PLAN.md Phase 2a.

/**
 * Atomic claim of the next runnable job for this business, 0 or 1 row.
 * Preserves the central RPC semantics: oldest-first, attempts < 3,
 * per-conversation serialization (no 'processing' sibling in the same
 * conversation), FOR UPDATE SKIP LOCKED. The business filter is what makes
 * this worker per-tenant: it never touches another tenant's jobs.
 */
export async function claimJob(supabase, workerId, businessId) {
  const { data, error } = await supabase.rpc("claim_coworker_job", {
    p_worker_id: workerId,
    p_business_id: businessId,
  });
  if (error) throw new Error(`claimJob: ${error.message}`);
  const rows = data ?? [];
  return rows.length > 0 ? rows[0] : null;
}

/**
 * Atomic completion via RPC: assistant message row + conversation bump +
 * job done + supersede covered queued siblings. Same RPC the central
 * worker uses, so completion behavior is identical by construction.
 */
export async function completeJob(supabase, { jobId, content, historyMaxMessageId, externalTs }) {
  const { error } = await supabase.rpc("coworker_job_complete", {
    p_job_id: jobId,
    p_content: content,
    p_history_max_message_id: historyMaxMessageId,
    p_external_ts: externalTs,
  });
  if (error) throw new Error(`completeJob: ${error.message}`);
}

/**
 * Terminal or retryable failure. Terminal failures (tier gate, switched-off
 * surface, nothing to answer) mark the job error immediately so the
 * stale-reclaim never loops them; retryable ones requeue until the claim
 * RPC's attempts < 3 ceiling holds. Mirrors failCoworkerJob exactly,
 * including clearing the claim on both paths.
 */
export async function failJob(supabase, { jobId, errorCode, errorDetail, terminal }) {
  const { error } = await supabase
    .from("coworker_jobs")
    .update({
      status: terminal ? "error" : "queued",
      error_code: errorCode,
      error_detail: errorDetail ?? null,
      claimed_by: null,
      claimed_at: null,
      ...(terminal ? { completed_at: new Date().toISOString() } : {}),
    })
    .eq("id", jobId);
  if (error) throw new Error(`failJob: ${error.message}`);
}

/**
 * Sweep entry: requeue wedged claims (>10 min), error-out max attempts.
 * Returns the affected row count. The central reclaim RPC is global; the
 * VPS worker calls it as a safety net, and the Phase 2a fallback design
 * keeps central owning reclaim until a per-business reclaim filter exists.
 */
export async function reclaimStaleJobs(supabase) {
  const { data, error } = await supabase.rpc("coworker_jobs_reclaim_stale");
  if (error) throw new Error(`reclaimStaleJobs: ${error.message}`);
  return typeof data === "number" ? data : 0;
}

/** Load one conversation by id (adapter pre-check). Returns null when missing. */
export async function getConversationById(supabase, conversationId) {
  const { data, error } = await supabase
    .from("coworker_conversations")
    .select("*")
    .eq("id", conversationId)
    .maybeSingle();
  if (error) throw new Error(`getConversationById: ${error.message}`);
  return data ?? null;
}

/**
 * The turn's history window, oldest first, bounded. Mirrors
 * listCoworkerMessages: newest-first select, limited, then reversed.
 */
export async function listMessages(supabase, conversationId, limit) {
  const { data, error } = await supabase
    .from("coworker_messages")
    .select("*")
    .eq("conversation_id", conversationId)
    .order("id", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`listMessages: ${error.message}`);
  return (data ?? []).reverse();
}
