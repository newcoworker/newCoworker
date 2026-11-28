import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serviceDb } from "./harness";

/**
 * Hostinger purchase lock RPCs, against the local stack.
 *
 * A mocked query builder cannot prove the claim is atomic, that an expired
 * lease is reclaimable, or that a non-holder release is refused: those are
 * properties of the SQL (the insert-on-conflict WHERE clause, the
 * holder-matched delete, the unexpired-only renew), so they are asserted
 * here against the real migration. The store unit tests
 * (tests/hostinger-purchase-locks.test.ts) cover the TS mapping around the
 * same RPCs with a mocked client.
 *
 * The lock is a single account-wide sentinel row (lock_key = 'account'):
 * two concurrent purchases for different businesses serialize on it.
 */

const CLAIM = "try_claim_hostinger_purchase_lock";
const RELEASE = "release_hostinger_purchase_lock";
const RENEW = "renew_hostinger_purchase_lock";

async function clearLock(): Promise<void> {
  const db = serviceDb();
  const { error } = await db.from("hostinger_purchase_locks").delete().eq("lock_key", "account");
  if (error) throw new Error(`clear hostinger_purchase_locks: ${error.message}`);
}

async function lockRow(): Promise<{ business_id: string; locked_until: string } | null> {
  const db = serviceDb();
  const { data, error } = await db
    .from("hostinger_purchase_locks")
    .select("business_id, locked_until")
    .eq("lock_key", "account")
    .maybeSingle();
  if (error) throw new Error(`read hostinger_purchase_locks: ${error.message}`);
  return data as { business_id: string; locked_until: string } | null;
}

async function expireLock(): Promise<void> {
  const db = serviceDb();
  const { error } = await db
    .from("hostinger_purchase_locks")
    .update({ locked_until: new Date(Date.now() - 60_000).toISOString() })
    .eq("lock_key", "account");
  if (error) throw new Error(`expire hostinger_purchase_locks: ${error.message}`);
}

describe("hostinger purchase lock RPCs", () => {
  beforeEach(async () => {
    await clearLock();
  });

  afterEach(async () => {
    await clearLock();
  });

  it("two concurrent claims serialize: exactly one wins", async () => {
    const db = serviceDb();
    const [first, second] = await Promise.all([
      db.rpc(CLAIM, { p_business_id: "biz-a", p_lease_minutes: 30 }),
      db.rpc(CLAIM, { p_business_id: "biz-b", p_lease_minutes: 30 })
    ]);
    expect(first.error).toBeNull();
    expect(second.error).toBeNull();
    const wins = [first, second].filter((r) => r.data === true);
    expect(wins).toHaveLength(1);
    const row = await lockRow();
    expect(row).not.toBeNull();
    expect(["biz-a", "biz-b"]).toContain(row!.business_id);
  });

  it("an expired lock is reclaimable by another holder", async () => {
    const db = serviceDb();
    const claimed = await db.rpc(CLAIM, { p_business_id: "biz-a", p_lease_minutes: 30 });
    expect(claimed.error).toBeNull();
    expect(claimed.data).toBe(true);

    await expireLock();

    const reclaimed = await db.rpc(CLAIM, { p_business_id: "biz-b", p_lease_minutes: 30 });
    expect(reclaimed.error).toBeNull();
    expect(reclaimed.data).toBe(true);
    const row = await lockRow();
    expect(row!.business_id).toBe("biz-b");
  });

  it("release by a non-holder is refused and the row survives", async () => {
    const db = serviceDb();
    const claimed = await db.rpc(CLAIM, { p_business_id: "biz-a", p_lease_minutes: 30 });
    expect(claimed.data).toBe(true);

    const refused = await db.rpc(RELEASE, { p_business_id: "biz-b" });
    expect(refused.error).toBeNull();
    expect(refused.data).toBe(false);
    const row = await lockRow();
    expect(row).not.toBeNull();
    expect(row!.business_id).toBe("biz-a");
  });

  it("release by the holder frees the lock", async () => {
    const db = serviceDb();
    const claimed = await db.rpc(CLAIM, { p_business_id: "biz-a", p_lease_minutes: 30 });
    expect(claimed.data).toBe(true);

    const released = await db.rpc(RELEASE, { p_business_id: "biz-a" });
    expect(released.error).toBeNull();
    expect(released.data).toBe(true);
    expect(await lockRow()).toBeNull();

    const next = await db.rpc(CLAIM, { p_business_id: "biz-b", p_lease_minutes: 30 });
    expect(next.error).toBeNull();
    expect(next.data).toBe(true);
  });

  it("renew by a non-holder fails, renew by the holder extends", async () => {
    const db = serviceDb();
    const claimed = await db.rpc(CLAIM, { p_business_id: "biz-a", p_lease_minutes: 30 });
    expect(claimed.data).toBe(true);
    const before = (await lockRow())!.locked_until;

    const refused = await db.rpc(RENEW, { p_business_id: "biz-b", p_lease_minutes: 30 });
    expect(refused.error).toBeNull();
    expect(refused.data).toBe(false);
    expect((await lockRow())!.locked_until).toBe(before);

    const renewed = await db.rpc(RENEW, { p_business_id: "biz-a", p_lease_minutes: 60 });
    expect(renewed.error).toBeNull();
    expect(renewed.data).toBe(true);
    expect(new Date((await lockRow())!.locked_until).getTime()).toBeGreaterThan(
      new Date(before).getTime()
    );
  });

  it("renew of an expired lease fails", async () => {
    const db = serviceDb();
    const claimed = await db.rpc(CLAIM, { p_business_id: "biz-a", p_lease_minutes: 30 });
    expect(claimed.data).toBe(true);

    await expireLock();

    const renewed = await db.rpc(RENEW, { p_business_id: "biz-a", p_lease_minutes: 30 });
    expect(renewed.error).toBeNull();
    expect(renewed.data).toBe(false);
  });
});
