/**
 * Account-wide Hostinger purchase lock store.
 *
 * Backed by `hostinger_purchase_locks` + the
 * `try_claim_hostinger_purchase_lock` / `release_hostinger_purchase_lock` /
 * `renew_hostinger_purchase_lock` RPCs (migration 20261128065050). The lock
 * is a single sentinel row (lock_key = 'account'): two concurrent purchases
 * for different businesses serialize on it, so the pending-order poll can
 * never attribute the same fresh box twice. Leases self-expire (default
 * 30 min, the purchase poll window with slack) so a crashed purchaser can
 * never wedge the account permanently; the holder heartbeats every poll
 * iteration, so a live holder never loses its lease to the TTL.
 *
 * Every claim mints a per-claim holder id (uuid) that renew and release
 * must present: a stale attempt whose lease expired cannot renew or
 * release a newer attempt's claim for the same business.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  PURCHASE_LOCK_TTL_MS,
  type HostingerPurchaseLock,
  type HostingerPurchaseLockHandle
} from "@/lib/hostinger/purchase-lock";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Lease minutes for a ttlMs claim, floored at one minute. */
function leaseMinutesFor(ttlMs: number): number {
  return Math.max(1, Math.ceil(ttlMs / 60000));
}

/**
 * Try to claim the account-wide purchase lock. Returns the per-claim
 * holder id (uuid) when the lease is granted, null when another purchaser
 * holds a live lease. The holder id is the lease's identity: renew and
 * release must present it, so a stale attempt whose lease expired cannot
 * renew or release a newer attempt's claim for the same business.
 */
export async function tryClaimHostingerPurchaseLock(
  businessId: string,
  leaseMinutes: number = 30,
  client?: SupabaseClient
): Promise<string | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.rpc("try_claim_hostinger_purchase_lock", {
    p_business_id: businessId,
    p_lease_minutes: leaseMinutes
  });
  if (error) throw new Error(`tryClaimHostingerPurchaseLock: ${error.message}`);
  return typeof data === "string" && data.length > 0 ? data : null;
}

/**
 * Extend a lease this holder already owns. False when the row is missing,
 * expired, or owned by another holder. An expired row is claimed again
 * with tryClaimHostingerPurchaseLock, which is the only path that may take
 * it over.
 */
export async function renewHostingerPurchaseLock(
  businessId: string,
  holderId: string,
  leaseMinutes: number = 30,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.rpc("renew_hostinger_purchase_lock", {
    p_business_id: businessId,
    p_holder_id: holderId,
    p_lease_minutes: leaseMinutes
  });
  if (error) throw new Error(`renewHostingerPurchaseLock: ${error.message}`);
  return data === true;
}

/**
 * Release the lease. Returns true when this holder held it, false when
 * the lease belongs to a newer claim (a stale release is refused and the
 * row survives).
 */
export async function releaseHostingerPurchaseLock(
  businessId: string,
  holderId: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.rpc("release_hostinger_purchase_lock", {
    p_business_id: businessId,
    p_holder_id: holderId
  });
  if (error) throw new Error(`releaseHostingerPurchaseLock: ${error.message}`);
  return data === true;
}

/**
 * The production purchase lock: claim the account-wide lease for a
 * business, heartbeat it while the purchase poll runs, release it when
 * the VM is identified. The handle closes over the per-claim holder id
 * it was granted, so its heartbeat and release can only ever touch its
 * own claim. The handle's release is idempotent (a second call is a
 * no-op) and a failed release stays retryable: the flag is set only
 * after the RPC succeeds.
 */
export function createHostingerPurchaseLockStore(
  client?: SupabaseClient
): HostingerPurchaseLock {
  return {
    acquire: async ({ businessId, ttlMs }) => {
      const leaseMinutes = leaseMinutesFor(ttlMs ?? PURCHASE_LOCK_TTL_MS);
      const holderId = await tryClaimHostingerPurchaseLock(businessId, leaseMinutes, client);
      if (!holderId) return null;
      let released = false;
      const handle: HostingerPurchaseLockHandle = {
        release: async () => {
          if (released) return;
          await releaseHostingerPurchaseLock(businessId, holderId, client);
          released = true;
        },
        heartbeat: async () => renewHostingerPurchaseLock(businessId, holderId, leaseMinutes, client)
      };
      return handle;
    }
  };
}
