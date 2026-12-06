/**
 * Account-wide Hostinger purchase lock.
 *
 * Two concurrent purchases for different businesses can each attribute the
 * same freshly created VM to themselves: the pending-order poll matches an
 * unbuilt box by plan + creation window, and nothing in that window says
 * whose purchase created it. Serializing purchases at the account level
 * closes the race instead of refusing on overlap (a 4 AM signup plus a
 * term renewal must both land, not one stall the other).
 *
 * The lock is a single non-blocking claim (`acquire` returns a handle or
 * null); `acquirePurchaseLockWithWait` retries it for a bounded wait and
 * returns null on timeout so the caller can YIELD (see
 * {@link HostingerPurchaseLockYieldError}) instead of failing the tenant:
 * the resumable flow retries, and no charge was made, so there is nothing
 * to reconcile.
 *
 * The production store is `src/lib/db/hostinger-purchase-locks.ts`
 * (migration 20261128065050, a lock table with an atomic claim RPC, modeled
 * on `vps_migration_locks`): `vps_migration_locks` is keyed by business_id,
 * so no account-wide sentinel row can live there, and no other existing
 * table can hold a cross-business lease. Both production call sites wire
 * it, and the provisioner fails closed when it is absent, so the
 * warning-only fallback is gone. This module is the interface, the
 * wait/yield logic, and the tests for it.
 */
import { logger } from "@/lib/logger";

/**
 * How long a second purchaser waits for the account-wide purchase lock
 * before yielding. Five minutes covers a full pending-order poll window
 * (25 min is the poll timeout, but the lock frees the moment the first
 * purchaser's VM is identified, which is seconds after its box appears).
 */
export const PURCHASE_LOCK_WAIT_MS = 5 * 60 * 1000;

/**
 * Minimum post-purchase poll window. A purchase whose ready budget has
 * shrunk below this after the lock wait is not started: the POST would
 * charge and the poll would time out, leaving a paid box to the
 * reconciler. Yield instead, so the next tick retries with a fresh
 * chunk budget. Three minutes covers the pending-order poll plus the
 * ready wait for a box that is already building.
 */
export const MIN_POST_PURCHASE_POLL_MS = 3 * 60 * 1000;

/**
 * How long a claimed lock lives without a heartbeat before another
 * purchaser may take it. Thirty minutes covers the 25-minute poll window
 * with slack; the holder heartbeats every poll iteration, so a live
 * holder never loses its lease to the TTL.
 */
export const PURCHASE_LOCK_TTL_MS = 30 * 60 * 1000;

/** A held purchase lock: release it, and prove it is still held. */
export type HostingerPurchaseLockHandle = {
  /** Release the lock. Idempotent: a second call is a no-op. */
  release: () => Promise<void>;
  /**
   * True while this handle still holds the lease. False means the lease
   * expired or another purchaser claimed it, and the holder must fail
   * closed instead of attributing a box it can no longer claim.
   * A transient failure throws; the caller treats a throw as "unknown,
   * keep polling under the TTL" and only false as "lost".
   */
  heartbeat: () => Promise<boolean>;
};

/**
 * Account-wide purchase lock store. One non-blocking claim attempt:
 * a handle when the lock was free, null when another purchaser holds it.
 * The claim must be atomic in the store (a single conditional write),
 * or two purchasers can both observe "free" and both buy.
 */
export type HostingerPurchaseLock = {
  acquire: (opts: { businessId: string; ttlMs?: number }) => Promise<HostingerPurchaseLockHandle | null>;
};

/**
 * Thrown when the bounded lock wait expires. NOT a purchase failure: no
 * purchase POST ran, so no charge was made and there is nothing to
 * reconcile. The resumable flow retries. `acquireVps` rethrows this
 * before the fail-but-charge branch for exactly that reason.
 */
export class HostingerPurchaseLockYieldError extends Error {
  constructor(businessId: string, waitMs: number) {
    super(
      `Hostinger purchase lock: ${businessId} waited ${waitMs}ms for the account-wide ` +
        "purchase lock and is yielding so the resumable flow retries; no purchase was " +
        "attempted and no charge was made"
    );
    this.name = "HostingerPurchaseLockYieldError";
  }
}

/**
 * True when `err` is a purchase-lock yield, including one thrown across a
 * module boundary where the class identity differs (route bundles can
 * load duplicate module instances). Duck-typed on `name`, the same way
 * the repo already duck-types HostingerApiError, so a missed yield can
 * never become a failed mark plus a fail-but-charge reconcile plus an
 * ops alert for a purchase that never posted.
 */
export function isHostingerPurchaseLockYieldError(err: unknown): err is HostingerPurchaseLockYieldError {
  return (
    err instanceof HostingerPurchaseLockYieldError ||
    (err instanceof Error && err.name === "HostingerPurchaseLockYieldError")
  );
}

/**
 * Retry a non-blocking lock claim until it succeeds or the bounded wait
 * expires. Returns the handle, or null on timeout (the caller yields).
 * `retryMs` is the sleep between attempts; production callers pass the
 * provision poll interval so the wait costs one sleep per poll tick.
 */
export async function acquirePurchaseLockWithWait(
  lock: HostingerPurchaseLock,
  opts: {
    businessId: string;
    /** Bounded wait; defaults to {@link PURCHASE_LOCK_WAIT_MS}. */
    waitMs?: number;
    /** Sleep between claim attempts; defaults to 1000ms. */
    retryMs?: number;
    /** Lease TTL for the claim; defaults to {@link PURCHASE_LOCK_TTL_MS}. */
    ttlMs?: number;
    sleep: (ms: number) => Promise<void>;
    now?: () => number;
  }
): Promise<HostingerPurchaseLockHandle | null> {
  /* c8 ignore next -- production default; tests inject a fake clock */
  const now = opts.now ?? Date.now;
  const waitMs = opts.waitMs ?? PURCHASE_LOCK_WAIT_MS;
  const retryMs = opts.retryMs ?? 1000;
  const deadline = now() + waitMs;
  for (;;) {
    const handle = await lock.acquire({
      businessId: opts.businessId,
      ttlMs: opts.ttlMs ?? PURCHASE_LOCK_TTL_MS
    });
    if (handle) return handle;
    if (now() >= deadline) {
      logger.warn("Hostinger purchase lock wait expired; yielding", {
        businessId: opts.businessId,
        waitMs
      });
      return null;
    }
    await opts.sleep(retryMs);
  }
}
