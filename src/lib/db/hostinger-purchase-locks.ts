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

/** Returns true when this caller now owns the account-wide purchase lock. */
export async function tryClaimHostingerPurchaseLock(
  businessId: string,
  leaseMinutes: number = 30,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.rpc("try_claim_hostinger_purchase_lock", {
    p_business_id: businessId,
    p_lease_minutes: leaseMinutes
  });
  if (error) throw new Error(`tryClaimHostingerPurchaseLock: ${error.message}`);
  return data === true;
}

/**
 * Extend a lease this caller already holds. False when the row is missing,
 * expired, or owned by someone else. An expired row is claimed again with
 * tryClaimHostingerPurchaseLock, which is the only path that may take it
 * over.
 */
export async function renewHostingerPurchaseLock(
  businessId: string,
  leaseMinutes: number = 30,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.rpc("renew_hostinger_purchase_lock", {
    p_business_id: businessId,
    p_lease_minutes: leaseMinutes
  });
  if (error) throw new Error(`renewHostingerPurchaseLock: ${error.message}`);
  return data === true;
}

/**
 * Release the lease. Returns true when this caller held it, false when the
 * lease belongs to someone else (a non-holder release is refused and the
 * row survives).
 */
export async function releaseHostingerPurchaseLock(
  businessId: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.rpc("release_hostinger_purchase_lock", {
    p_business_id: businessId
  });
  if (error) throw new Error(`releaseHostingerPurchaseLock: ${error.message}`);
  return data === true;
}

/**
 * The production purchase lock: claim the account-wide lease for a
 * business, heartbeat it while the purchase poll runs, release it when
 * the VM is identified. The handle's release is idempotent (a second call
 * is a no-op) and a failed release stays retryable: the flag is set only
 * after the RPC succeeds.
 */
export function createHostingerPurchaseLockStore(
  client?: SupabaseClient
): HostingerPurchaseLock {
  return {
    acquire: async ({ businessId, ttlMs }) => {
      const leaseMinutes = leaseMinutesFor(ttlMs ?? PURCHASE_LOCK_TTL_MS);
      const claimed = await tryClaimHostingerPurchaseLock(businessId, leaseMinutes, client);
      if (!claimed) return null;
      let released = false;
      const handle: HostingerPurchaseLockHandle = {
        release: async () => {
          if (released) return;
          await releaseHostingerPurchaseLock(businessId, client);
          released = true;
        },
        heartbeat: async () => renewHostingerPurchaseLock(businessId, leaseMinutes, client)
      };
      return handle;
    }
  };
}
