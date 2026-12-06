/**
 * Read/write helpers for the `dashboard_chat_jobs` table that backs the
 * VPS-side chat worker (Option B). The Vercel route inserts a `queued`
 * job; the worker on the per-tenant VPS claims it via
 * `claim_chat_job()`, calls Rowboat, persists the assistant message,
 * and marks the job `done`. The browser subscribes to
 * `dashboard_chat_messages` Realtime to render the reply when it lands.
 *
 * See:
 *   - supabase/migrations/20260508000000_dashboard_chat_jobs.sql
 *   - vps/chat-worker/worker.mjs
 *
 * Access is service-role only; all callers MUST gate on requireOwner()
 * before invoking, same trust model as the rest of dashboard-chat.ts.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import type { DashboardChatRole } from "@/lib/db/dashboard-chat";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type DashboardChatJobStatus = "queued" | "processing" | "done" | "error";

/**
 * claimed_by for a platform inline turn that is finishing after the HTTP
 * response. claim_chat_job only selects status = 'queued', so a row held
 * under this name is not run a second time on the VPS. reclaim_stale_chat_jobs
 * can still return it to the queue if the function dies.
 */
const INLINE_PLATFORM_JOB_CLAIMED_BY = "vercel-inline";

/**
 * One pre-built Rowboat input message. The Vercel route assembles the
 * full list (system preambles + summary + history tail + new user turn)
 * and stores it on the job row so the worker has zero business logic
 * to duplicate. Schema MUST match what `callRowboat` in the worker
 * forwards to `/api/v1/{projectId}/chat`.
 */
export type DashboardChatJobInputMessage = {
  role: DashboardChatRole;
  content: string;
};

export type DashboardChatJobRow = {
  id: string;
  business_id: string;
  thread_id: string;
  user_message_id: number;
  status: DashboardChatJobStatus;
  attempts: number;
  claimed_by: string | null;
  claimed_at: string | null;
  assistant_message_id: number | null;
  input_messages: DashboardChatJobInputMessage[] | null;
  /**
   * Full-thread input variant. Always built by the route (not only on
   * continuation threads): the worker prefers it whenever present, and it
   * carries the whole thread history at the wider worker transcript
   * budget, so the stateless worker turn never contradicts an earlier turn
   * the bounded primary tail dropped (Nov 18 thread a07561cc). The worker
   * runs every owner turn stateless with an explicit startAgent, so this
   * is effectively the turn's input; `input_messages` is the fallback when
   * this is null (only for rows written before this shape existed).
   */
  stateless_input_messages: DashboardChatJobInputMessage[] | null;
  /**
   * Fail-closed snapshot of the initiating caller's manage_aiflows role
   * bar, computed at enqueue from callerRole (PR #2302 rework round 1).
   * /api/rowboat/tool-call allows dashboard_edit_aiflow and
   * dashboard_undo_aiflow_edit only when the in-flight job for the
   * business carries true. NULL (rows written before the migration, or
   * an insert that omits it) means not permitted. Deliberately NOT
   * exposed to the browser in serializeChatJobStatus.
   */
  can_manage_aiflows: boolean | null;
  rowboat_conversation_id: string | null;
  /**
   * Rowboat client-carried state for the first attempt. Null on fresh
   * threads (Rowboat hasn't issued state yet) and on rows where the
   * previous turn's state was invalidated by a stateless retry.
   * Worker forwards this to Rowboat with the conversationId; the
   * updated state from Rowboat's response is persisted back to
   * dashboard_chat_threads.rowboat_state.
   */
  rowboat_state: unknown | null;
  /**
   * Token of the per-thread turn lease this job holds. Null when the job
   * was inserted without a lease. The finish trigger releases the matching
   * lease when status becomes done or error. Omitted from the insert
   * unless the caller passes it, so a database that does not have the
   * column yet still accepts the row.
   */
  turn_lease_token: string | null;
  error_code: string | null;
  error_detail: string | null;
  /**
   * Creation drafts from a platform inline turn that finished after the
   * HTTP response. Null on worker jobs and on turns with no draft.
   */
  result_drafts: unknown[] | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
};

/**
 * Insert a fresh `queued` job. Returns the new row so the caller can
 * surface the `id` to the client (the client uses it to subscribe to
 * status updates as a fallback when Realtime can't deliver the
 * assistant message INSERT for some reason).
 *
 * Idempotency: callers MUST pass a fresh `userMessageId` per turn.
 * Re-using the same `userMessageId` for a second job would create a
 * duplicate worker run, there's no unique index on `user_message_id`
 * (deliberately, to keep stateless retries cheap if the route ever
 * needs them) so the schema doesn't catch that mistake.
 */
export async function insertChatJob(
  args: {
    businessId: string;
    threadId: string;
    userMessageId: number;
    inputMessages: DashboardChatJobInputMessage[];
    /**
     * Full-thread input variant. The route always builds it (never null
     * for new rows): the worker prefers it whenever present. Pass null
     * only for rows written before this shape existed, the worker then
     * falls back to `inputMessages` and any error from the single
     * attempt is final.
     */
    statelessInputMessages: DashboardChatJobInputMessage[] | null;
    rowboatConversationId: string | null;
    /**
     * Rowboat client-carried state from the previous turn. Pass null
     * when there is none to forward (fresh thread / cleared by a
     * prior stateless retry).
     */
    rowboatState: unknown | null;
    /**
     * Platform inline turn that will finish in `after()`. Inserted as
     * `processing` under {@link INLINE_PLATFORM_JOB_CLAIMED_BY} so the VPS
     * worker's queued-only claim does not run it in parallel. The browser
     * still polls this row the same way it polls a worker job.
     */
    holdForPlatform?: boolean;
    /**
     * Turn lease token to store on the job. Passed only when this request
     * holds a lease. The column is left out of the insert otherwise.
     */
    turnLeaseToken?: string | null;
    /**
     * Fail-closed snapshot of the initiating caller's manage_aiflows
     * role bar, computed at enqueue from callerRole. Omitted from the
     * insert unless the caller passes it, so a database that does not
     * have the column yet still accepts the row (same pattern as
     * turnLeaseToken). A row without it reads NULL, which the
     * /api/rowboat/tool-call gate treats as not permitted.
     */
    canManageAiflows?: boolean;
  },
  client?: SupabaseClient
): Promise<DashboardChatJobRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const heldAt = new Date().toISOString();
  const { data, error } = await db
    .from("dashboard_chat_jobs")
    .insert({
      business_id: args.businessId,
      thread_id: args.threadId,
      user_message_id: args.userMessageId,
      input_messages: args.inputMessages,
      stateless_input_messages: args.statelessInputMessages,
      rowboat_conversation_id: args.rowboatConversationId,
      rowboat_state: args.rowboatState,
      ...(args.holdForPlatform
        ? {
            status: "processing" as const,
            claimed_by: INLINE_PLATFORM_JOB_CLAIMED_BY,
            claimed_at: heldAt,
            started_at: heldAt,
            attempts: 1
          }
        : {}),
      // Only when the caller holds a lease. Sending the column before that
      // migration is applied makes the insert fail.
      ...(args.turnLeaseToken ? { turn_lease_token: args.turnLeaseToken } : {}),
      // Only when the caller computed the role bar. Sending the column
      // before that migration is applied makes the insert fail.
      ...(args.canManageAiflows !== undefined
        ? { can_manage_aiflows: args.canManageAiflows }
        : {})
    })
    .select("*")
    .single();
  if (error) throw new Error(`insertChatJob: ${error.message}`);
  return data as DashboardChatJobRow;
}

/**
 * Fetch a single job row by id. Used by the polling-fallback endpoint
 * and by tests. Returns null when the id doesn't exist (job ids are
 * UUIDs so a guess is computationally infeasible, but a caller might
 * pass a stale id from a previous session).
 */
export async function getChatJobById(
  jobId: string,
  client?: SupabaseClient
): Promise<DashboardChatJobRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("dashboard_chat_jobs")
    .select("*")
    .eq("id", jobId)
    .maybeSingle();
  if (error) throw new Error(`getChatJobById: ${error.message}`);
  return (data as DashboardChatJobRow | null) ?? null;
}

/**
 * How recent an in-flight (`queued`/`processing`) job must be to count as
 * "the owner is still waiting on this reply" when hydrating the chat UI.
 *
 * Sized just above the worker's absolute worst case (primary attempt +
 * stateless retry = 2 × WORKER_ROWBOAT_TIMEOUT_MS (240s) + DB headroom).
 * A job older than this that's STILL `queued`/`processing` is almost
 * certainly orphaned (worker was down, see the May 11 Realtime/Supabase
 * incident) and reclaim_stale_chat_jobs() will eventually flip or error
 * it; we don't want such a corpse to render a permanent "thinking…"
 * indicator on every page load.
 */
export const IN_FLIGHT_CHAT_JOB_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * Latest still-running job for a thread, used to re-attach the
 * "your coworker is thinking…" indicator after a refresh / navigation.
 *
 * Only `queued`/`processing` rows newer than {@link IN_FLIGHT_CHAT_JOB_MAX_AGE_MS}
 * qualify, see that constant for why stale rows are excluded. Returns the
 * newest match (a thread should only ever have one live job, but ordering
 * newest-first is belt-and-suspenders if a reclaim race ever leaves two).
 */
export async function getInFlightChatJobForThread(
  threadId: string,
  client?: SupabaseClient
): Promise<DashboardChatJobRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const freshSince = new Date(Date.now() - IN_FLIGHT_CHAT_JOB_MAX_AGE_MS).toISOString();
  const { data, error } = await db
    .from("dashboard_chat_jobs")
    .select("*")
    .eq("thread_id", threadId)
    .in("status", ["queued", "processing"])
    .gte("created_at", freshSince)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`getInFlightChatJobForThread: ${error.message}`);
  return (data as DashboardChatJobRow | null) ?? null;
}

/**
 * Why the refusal reason is a value, not a boolean: the Rowboat tool
 * webhook must tell the model WHY the edit did not go through. Only a
 * false bit means the turn's initiator lacks the role; every other
 * refusal (no job, a NULL bit, several jobs in flight, a stale claim,
 * a read error) fails closed for a reason that has nothing to do with
 * the initiator's role, so the route answers those with honest
 * fail-closed copy instead of claiming a missing role.
 *
 * Kept module-private: the only production consumer (the route) reads
 * the reason off the result object and compares literals, so exporting
 * it would trip the dead-export ratchet (an export only tests call).
 */
type InFlightChatJobEditGateReason =
  | "allowed"
  | "role"
  | "no_job"
  | "null_bit"
  | "multiple_jobs"
  | "stale_claim"
  | "read_error";

export type InFlightChatJobEditGateResult = {
  allowed: boolean;
  reason: InFlightChatJobEditGateReason;
};

/**
 * Fail-closed role gate for the Rowboat worker path (PR #2302 rework
 * round 1; reason split round 4). The Rowboat tool webhook carries no
 * caller identity and no job id, so the only way /api/rowboat/tool-call
 * can know who started the turn is the in-flight job row: the worker
 * claims it (status processing, claimed_at = now) before it calls
 * Rowboat, and the tool call lands while that claim is live.
 *
 * Returns allowed true ONLY when exactly one fresh processing job for
 * the business exists and it carries can_manage_aiflows = true.
 * Everything else fails closed, with the reason:
 *   - no_job (no processing worker job at all: a tool call with no
 *     turn behind it),
 *   - null_bit (pre-migration row, or an insert that omitted it),
 *   - role (a false bit: staff-initiated turn),
 *   - multiple_jobs (more than one worker-claimed job: the caller
 *     cannot be attributed to one of them),
 *   - stale_claim (a processing job exists but its claim is stale:
 *     the worker is gone; a live turn re-claims),
 *   - read_error (a DB blip must not open the gate).
 *
 * Platform-held inline jobs (claimed_by "vercel-inline") never produce
 * a webhook tool call, the inline path edits through the core directly,
 * so they are excluded from the count instead of making a worker turn
 * ambiguous.
 *
 * Job-scoped lookup (options.jobId): the rowboat fork sends the
 * in-flight job id on the webhook (POST body, JWT-verified; see
 * /api/rowboat/tool-call). When it names a fresh processing job for
 * THIS business, the gate resolves against that one row only, so two
 * overlapping worker chats in one business no longer collapse into
 * multiple_jobs: each chat's permission resolves against its own job.
 * When the id names no such row (unknown id, another business's job,
 * a queued/done/error job, an inline-held job, or a stale claim) the
 * gate falls back to the business-level lookup below, so a request
 * without a valid jobId behaves exactly as it did before the fork
 * shipped. A DB error on the scoped lookup fails closed as
 * read_error, it does not fall back.
 */
export async function checkInFlightChatJobEditGate(
  businessId: string,
  client?: SupabaseClient,
  options?: { jobId?: string }
): Promise<InFlightChatJobEditGateResult> {
  const db = client ?? (await createSupabaseServiceClient());
  const freshSince = new Date(Date.now() - IN_FLIGHT_CHAT_JOB_MAX_AGE_MS).toISOString();
  if (options?.jobId) {
    const scoped = await checkScopedChatJobEditGate(db, businessId, options.jobId, freshSince);
    // A definitive scoped verdict (allowed / role / null_bit) or a DB
    // blip (read_error) is the answer. Null means the id did not name
    // a fresh processing job for this business, fall through to the
    // business-level lookup so the request behaves exactly as before.
    if (scoped) return scoped;
  }
  return checkBusinessChatJobEditGate(db, businessId, freshSince);
}

/**
 * Job-scoped half of the edit gate. Returns a verdict only when the id
 * names a fresh processing worker job for this business; null otherwise
 * (caller falls back to the business-level lookup). A DB error returns
 * read_error instead of null, a blip must not open the gate and must
 * not silently downgrade to the ambiguous business lookup either.
 */
async function checkScopedChatJobEditGate(
  db: SupabaseClient,
  businessId: string,
  jobId: string,
  freshSince: string
): Promise<InFlightChatJobEditGateResult | null> {
  let row: {
    can_manage_aiflows: boolean | null;
    status: DashboardChatJobStatus;
    claimed_by: string | null;
    claimed_at: string | null;
  } | null;
  try {
    const { data, error } = await db
      .from("dashboard_chat_jobs")
      .select("can_manage_aiflows, status, claimed_by, claimed_at")
      .eq("id", jobId)
      .eq("business_id", businessId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    row = (data as typeof row | null) ?? null;
  } catch (err) {
    logger.warn("dashboard chat: flow-edit gate job lookup failed, refusing (fail closed)", {
      businessId,
      jobId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { allowed: false, reason: "read_error" };
  }
  if (!row) return null;
  if (row.status !== "processing") return null;
  if (row.claimed_by === INLINE_PLATFORM_JOB_CLAIMED_BY) return null;
  if (!row.claimed_at || Date.parse(row.claimed_at) < Date.parse(freshSince)) return null;
  if (row.can_manage_aiflows === true) return { allowed: true, reason: "allowed" };
  if (row.can_manage_aiflows === false) return { allowed: false, reason: "role" };
  return { allowed: false, reason: "null_bit" };
}

/** Business-level half of the edit gate: the pre-fork lookup, unchanged. */
async function checkBusinessChatJobEditGate(
  db: SupabaseClient,
  businessId: string,
  freshSince: string
): Promise<InFlightChatJobEditGateResult> {
  let rows: Array<{ can_manage_aiflows: boolean | null }> | null;
  try {
    const { data, error } = await db
      .from("dashboard_chat_jobs")
      .select("can_manage_aiflows")
      .eq("business_id", businessId)
      .eq("status", "processing")
      // Platform-held inline jobs never produce a webhook tool call, so
      // they are excluded here rather than in code: with the limit(2)
      // below, an inline row must not crowd out a second worker row and
      // hide the ambiguity. Processing rows always carry a claimed_by
      // (claim_chat_job sets it, the inline hold sets it), so the neq
      // drops no worker row.
      .neq("claimed_by", INLINE_PLATFORM_JOB_CLAIMED_BY)
      .gte("claimed_at", freshSince)
      .order("claimed_at", { ascending: false })
      .limit(2);
    if (error) throw new Error(error.message);
    rows = (data as Array<{ can_manage_aiflows: boolean | null }> | null) ?? null;
  } catch (err) {
    logger.warn("dashboard chat: flow-edit gate lookup failed, refusing (fail closed)", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { allowed: false, reason: "read_error" };
  }
  const workerJobs = rows ?? [];
  if (workerJobs.length > 1) return { allowed: false, reason: "multiple_jobs" };
  if (workerJobs.length === 1) {
    const bit = workerJobs[0].can_manage_aiflows;
    if (bit === true) return { allowed: true, reason: "allowed" };
    if (bit === false) return { allowed: false, reason: "role" };
    return { allowed: false, reason: "null_bit" };
  }
  // No fresh worker claim. A processing job with a stale claim is a
  // different failure from no job at all, so a second lookup (same
  // filters, no freshness floor) tells them apart: a row here means
  // the turn existed but its worker is gone. Any row this lookup finds
  // is stale by construction: a fresh one would have matched the
  // first query.
  let staleRows: Array<{ id: string }> | null;
  try {
    const { data, error } = await db
      .from("dashboard_chat_jobs")
      .select("id")
      .eq("business_id", businessId)
      .eq("status", "processing")
      .neq("claimed_by", INLINE_PLATFORM_JOB_CLAIMED_BY)
      .order("claimed_at", { ascending: false })
      .limit(1);
    if (error) throw new Error(error.message);
    staleRows = (data as Array<{ id: string }> | null) ?? null;
  } catch (err) {
    logger.warn("dashboard chat: flow-edit gate stale-claim lookup failed, refusing (fail closed)", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { allowed: false, reason: "read_error" };
  }
  if ((staleRows ?? []).length > 0) return { allowed: false, reason: "stale_claim" };
  return { allowed: false, reason: "no_job" };
}

/**
 * Project the worker-internal job row to the JSON envelope returned to
 * the browser. We deliberately drop:
 *   - claimed_by / claimed_at        (worker-internal accounting)
 *   - input_messages                 (already shown to the user as their
 *                                      typed message + system preambles
 *                                      that the user shouldn't see)
 *   - stateless_input_messages       (worker-internal fallback variant;
 *                                      contains the same content the
 *                                      user already sees inline)
 *   - rowboat_conversation_id        (Rowboat-internal)
 *   - attempts                       (worker-internal)
 *   - turn_lease_token               (thread lock; not a client concern)
 *
 * What survives is the minimum the client needs to render "thinking…"
 * vs "done" vs "error", and on error to surface a friendly message.
 */
export function serializeChatJobStatus(row: DashboardChatJobRow) {
  return {
    id: row.id,
    threadId: row.thread_id,
    userMessageId: row.user_message_id,
    status: row.status,
    assistantMessageId: row.assistant_message_id,
    errorCode: row.error_code,
    errorDetail: row.error_detail,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    drafts: row.result_drafts ?? null
  };
}

/**
 * Update a job this process inserted as a platform hold. The claimed_by
 * and status filters refuse to touch a row the worker has since taken.
 * Returns false when no row matched (the caller logs and moves on).
 */
async function updateHeldPlatformJob(
  jobId: string,
  patch: Record<string, unknown>,
  op: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("dashboard_chat_jobs")
    .update(patch)
    .eq("id", jobId)
    .eq("status", "processing")
    .eq("claimed_by", INLINE_PLATFORM_JOB_CLAIMED_BY)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`${op}: ${error.message}`);
  return data !== null;
}

/** Stamp the held job done after the assistant message is inserted. */
export async function completeChatJob(
  jobId: string,
  args: { assistantMessageId: number; drafts: unknown[] | null },
  client?: SupabaseClient
): Promise<boolean> {
  return updateHeldPlatformJob(
    jobId,
    {
      status: "done",
      assistant_message_id: args.assistantMessageId,
      result_drafts: args.drafts,
      completed_at: new Date().toISOString(),
      error_code: null,
      error_detail: null
    },
    "completeChatJob",
    client
  );
}

/**
 * Hand a held job to the VPS worker. The browser is already polling this
 * id, so the worker's completion is the reply the owner sees.
 */
export async function releaseHeldChatJob(
  jobId: string,
  client?: SupabaseClient
): Promise<boolean> {
  return updateHeldPlatformJob(
    jobId,
    {
      status: "queued",
      claimed_by: null,
      claimed_at: null
    },
    "releaseHeldChatJob",
    client
  );
}

/** Terminal error so the poll stops instead of waiting out its timeout. */
export async function failHeldChatJob(
  jobId: string,
  errorCode: string,
  errorDetail: string,
  client?: SupabaseClient
): Promise<boolean> {
  return updateHeldPlatformJob(
    jobId,
    {
      status: "error",
      error_code: errorCode,
      error_detail: errorDetail.slice(0, 500),
      completed_at: new Date().toISOString()
    },
    "failHeldChatJob",
    client
  );
}
