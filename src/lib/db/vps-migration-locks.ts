/**
 * In-flight lease for elective hardware migrations (admin migrate-size).
 *
 * Backed by `vps_migration_locks` + the `try_claim_vps_migration` /
 * `release_vps_migration_lock` RPCs (migration 20260731000100). The route
 * claims before dispatching the background migration and refuses with 409
 * when a lease is already held; the background job releases the lease in
 * its terminal path. Leases self-expire (default 60 min, raised Aug 22 2026
 * by migration 20260822012847_raise_vps_migration_lease, double the
 * 1800s sweep `maxDuration` budget with slack) so a crashed job can never
 * wedge a business permanently. The resumable migration renews the lease
 * before each phase, so a multi-tick migration never outruns its lease.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** True when an unexpired hardware-migration lease is held for the business. */
export async function hasActiveVpsMigrationLock(
  businessId: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("vps_migration_locks")
    .select("locked_until")
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(`hasActiveVpsMigrationLock: ${error.message}`);
  if (!data) return false;
  return new Date((data as { locked_until: string }).locked_until).getTime() > Date.now();
}

/**
 * Extend a lease this caller already holds. False when the row is missing,
 * expired, or owned by someone else. An expired row is claimed again with
 * tryClaimVpsMigration, which is the only path that may take it over.
 */
export async function renewVpsMigrationLock(
  businessId: string,
  requestedBy: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.rpc("renew_vps_migration_lock", {
    p_business_id: businessId,
    p_requested_by: requestedBy
  });
  if (error) throw new Error(`renewVpsMigrationLock: ${error.message}`);
  return data === true;
}

/** Returns true when this caller now owns the migration lease. */
export async function tryClaimVpsMigration(
  businessId: string,
  requestedBy: string,
  targetSize: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.rpc("try_claim_vps_migration", {
    p_business_id: businessId,
    p_requested_by: requestedBy,
    p_target_size: targetSize
  });
  if (error) throw new Error(`tryClaimVpsMigration: ${error.message}`);
  return data === true;
}

/**
 * Release the lease. Best-effort by design, a failed release only means
 * the next migration for this business waits out the lease expiry.
 */
export async function releaseVpsMigrationLock(
  businessId: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db.rpc("release_vps_migration_lock", {
    p_business_id: businessId
  });
  if (error) throw new Error(`releaseVpsMigrationLock: ${error.message}`);
}
