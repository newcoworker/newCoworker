/**
 * Exclusive in-flight assistant turn for one dashboard chat thread.
 *
 * Backed by `dashboard_chat_turn_leases` and the
 * `claim_dashboard_chat_turn` / `release_dashboard_chat_turn` RPCs
 * (migration 20261008230526). POST claims before it reads history or
 * runs the model. Null from the claim means another turn is still in
 * flight: the route answers 409 JSON and does not store the new message.
 *
 * Inline turns release after the assistant reply is stored, so the next
 * accepted turn's history read sees that reply. A worker job keeps the
 * token on the job row; the finish trigger releases it when the job
 * reaches done or error, and `claim_chat_job` extends the same lease on
 * every claim. A background runner that does not use a job must call
 * {@link releaseDashboardChatTurn} when its work ends or its budget
 * expires, and must not release on the way out of the HTTP handler.
 *
 * A holder that crashes never releases. `locked_until` is
 * {@link DASHBOARD_CHAT_TURN_LEASE_SECONDS} after the claim (and after
 * each worker refresh), so the thread accepts a new turn on its own.
 * Release matches the token: a late release cannot clear a newer holder.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/**
 * How long a claimed turn holds the thread if the holder never releases.
 *
 * Must outlive a turn that is still allowed to run:
 * - inline requests may run for the route's `maxDuration` (300s)
 * - a background completion budget is about 240s
 * - a dead worker's claim is reclaimed after 300s, and the sweep that
 *   re-claims the job runs every 30s
 *
 * 360s covers that reclaim sweep with slack. The holder releases as soon
 * as the turn finishes, so a normal reply does not block the thread for
 * the whole window. A crashed holder frees it when the window passes.
 */
export const DASHBOARD_CHAT_TURN_LEASE_SECONDS = 360;

/** Shown on the JSON 409 when a second send arrives during a live turn. */
export const DASHBOARD_CHAT_TURN_BUSY_MESSAGE =
  "A reply is already in progress for this conversation. Wait for it to finish, then send again.";

export type DashboardChatTurnLease = {
  threadId: string;
  token: string;
};

/**
 * Claim the thread's turn lease.
 *
 * Returns the lease when this caller now owns it. Returns null when a
 * live lease is already held (the caller must not start a turn). Throws
 * when the database call itself fails, so a lock outage is not treated
 * as "nobody is running".
 */
export async function claimDashboardChatTurn(
  threadId: string,
  leaseSeconds: number = DASHBOARD_CHAT_TURN_LEASE_SECONDS,
  client?: SupabaseClient
): Promise<DashboardChatTurnLease | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.rpc("claim_dashboard_chat_turn", {
    p_thread_id: threadId,
    p_lease_seconds: leaseSeconds
  });
  if (error) throw new Error(`claimDashboardChatTurn: ${error.message}`);
  if (typeof data !== "string") return null;
  return { threadId, token: data };
}

/**
 * Release a lease this caller still holds. Best-effort for the route: a
 * failed release only means the next send waits out the expiry. Returns
 * false when the token no longer matches (already released, or a newer
 * turn took over after expiry).
 */
export async function releaseDashboardChatTurn(
  lease: DashboardChatTurnLease,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.rpc("release_dashboard_chat_turn", {
    p_thread_id: lease.threadId,
    p_token: lease.token
  });
  if (error) throw new Error(`releaseDashboardChatTurn: ${error.message}`);
  return data === true;
}
