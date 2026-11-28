import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serviceDb } from "./harness";

/**
 * Hostinger purchase lock RPCs, against the local stack.
 *
 * A mocked query builder cannot prove the claim is atomic, that an expired
 * lease is reclaimable, or that a stale holder is refused: those are
 * properties of the SQL (the insert-on-conflict WHERE clause, the
 * holder-matched delete, the holder-matched unexpired-only renew), so they
 * are asserted here against the real migration. The store unit tests
 * (tests/hostinger-purchase-locks.test.ts) cover the TS mapping around the
 * same RPCs with a mocked client.
 *
 * The lock is a single account-wide sentinel row (lock_key = 'account'):
 * two concurrent purchases for different businesses serialize on it.
 * Every claim mints a per-claim holder id (uuid) that renew and release
 * must present: a stale attempt whose lease expired cannot renew or
 * release the newer attempt's claim for the same business.
 */

const CLAIM = "try_claim_hostinger_purchase_lock";
const RELEASE = "release_hostinger_purchase_lock";
const RENEW = "renew_hostinger_purchase_lock";

const WRONG_HOLDER = "00000000-0000-4000-8000-000000000000";

async function clearLock(): Promise<void> {
  const db = serviceDb();
  const { error } = await db.from("hostinger_purchase_locks").delete().eq("lock_key", "account");
  if (error) throw new Error(`clear hostinger_purchase_locks: ${error.message}`);
}

async function lockRow(): Promise<{
  business_id: string;
  holder_id: string;
  locked_until: string;
} | null> {
  const db = serviceDb();
  const { data, error } = await db
    .from("hostinger_purchase_locks")
    .select("business_id, holder_id, locked_until")
    .eq("lock_key", "account")
    .maybeSingle();
  if (error) throw new Error(`read hostinger_purchase_locks: ${error.message}`);
  return data as { business_id: string; holder_id: string; locked_until: string } | null;
}

async function expireLock(): Promise<void> {
  const db = serviceDb();
  const { error } = await db
    .from("hostinger_purchase_locks")
    .update({ locked_until: new Date(Date.now() - 60_000).toISOString() })
    .eq("lock_key", "account");
  if (error) throw new Error(`expire hostinger_purchase_locks: ${error.message}`);
}

function expectHolderId(value: unknown): string {
  expect(typeof value).toBe("string");
  expect(value as string).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  return value as string;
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
    const wins = [first, second].filter((r) => typeof r.data === "string");
    expect(wins).toHaveLength(1);
    expectHolderId(wins[0]!.data);
    const row = await lockRow();
    expect(row).not.toBeNull();
    expect(["biz-a", "biz-b"]).toContain(row!.business_id);
    expect(row!.holder_id).toBe(wins[0]!.data);
  });

  it("an expired lock is reclaimable by another holder", async () => {
    const db = serviceDb();
    const claimed = await db.rpc(CLAIM, { p_business_id: "biz-a", p_lease_minutes: 30 });
    expect(claimed.error).toBeNull();
    const holderA = expectHolderId(claimed.data);

    await expireLock();

    const reclaimed = await db.rpc(CLAIM, { p_business_id: "biz-b", p_lease_minutes: 30 });
    expect(reclaimed.error).toBeNull();
    const holderB = expectHolderId(reclaimed.data);
    expect(holderB).not.toBe(holderA);
    const row = await lockRow();
    expect(row!.business_id).toBe("biz-b");
    expect(row!.holder_id).toBe(holderB);
  });

  it("release by a non-holder is refused and the row survives", async () => {
    const db = serviceDb();
    const claimed = await db.rpc(CLAIM, { p_business_id: "biz-a", p_lease_minutes: 30 });
    const holderA = expectHolderId(claimed.data);

    // Same business, wrong holder: the stale-attempt case.
    const refused = await db.rpc(RELEASE, {
      p_business_id: "biz-a",
      p_holder_id: WRONG_HOLDER
    });
    expect(refused.error).toBeNull();
    expect(refused.data).toBe(false);
    const row = await lockRow();
    expect(row).not.toBeNull();
    expect(row!.business_id).toBe("biz-a");
    expect(row!.holder_id).toBe(holderA);

    // A different business with a made-up holder is refused too.
    const refusedOther = await db.rpc(RELEASE, {
      p_business_id: "biz-b",
      p_holder_id: WRONG_HOLDER
    });
    expect(refusedOther.error).toBeNull();
    expect(refusedOther.data).toBe(false);
    expect((await lockRow())!.holder_id).toBe(holderA);
  });

  it("release by the holder frees the lock", async () => {
    const db = serviceDb();
    const claimed = await db.rpc(CLAIM, { p_business_id: "biz-a", p_lease_minutes: 30 });
    const holderA = expectHolderId(claimed.data);

    const released = await db.rpc(RELEASE, {
      p_business_id: "biz-a",
      p_holder_id: holderA
    });
    expect(released.error).toBeNull();
    expect(released.data).toBe(true);
    expect(await lockRow()).toBeNull();

    const next = await db.rpc(CLAIM, { p_business_id: "biz-b", p_lease_minutes: 30 });
    expect(next.error).toBeNull();
    const holderB = expectHolderId(next.data);
    expect(holderB).not.toBe(holderA);
  });

  it("renew by a non-holder fails, renew by the holder extends", async () => {
    const db = serviceDb();
    const claimed = await db.rpc(CLAIM, { p_business_id: "biz-a", p_lease_minutes: 30 });
    const holderA = expectHolderId(claimed.data);
    const before = (await lockRow())!.locked_until;

    const refused = await db.rpc(RENEW, {
      p_business_id: "biz-a",
      p_holder_id: WRONG_HOLDER,
      p_lease_minutes: 30
    });
    expect(refused.error).toBeNull();
    expect(refused.data).toBe(false);
    expect((await lockRow())!.locked_until).toBe(before);

    const renewed = await db.rpc(RENEW, {
      p_business_id: "biz-a",
      p_holder_id: holderA,
      p_lease_minutes: 60
    });
    expect(renewed.error).toBeNull();
    expect(renewed.data).toBe(true);
    expect(new Date((await lockRow())!.locked_until).getTime()).toBeGreaterThan(
      new Date(before).getTime()
    );
  });

  it("renew of an expired lease fails", async () => {
    const db = serviceDb();
    const claimed = await db.rpc(CLAIM, { p_business_id: "biz-a", p_lease_minutes: 30 });
    const holderA = expectHolderId(claimed.data);

    await expireLock();

    const renewed = await db.rpc(RENEW, {
      p_business_id: "biz-a",
      p_holder_id: holderA,
      p_lease_minutes: 30
    });
    expect(renewed.error).toBeNull();
    expect(renewed.data).toBe(false);
  });

  it("a stale attempt cannot renew or release the newer claim for the same business", async () => {
    const db = serviceDb();
    // Attempt 1 claims the lock for biz-a.
    const first = await db.rpc(CLAIM, { p_business_id: "biz-a", p_lease_minutes: 30 });
    const holderA = expectHolderId(first.data);

    // Its lease expires and attempt 2 claims the same business.
    await expireLock();
    const second = await db.rpc(CLAIM, { p_business_id: "biz-a", p_lease_minutes: 30 });
    const holderB = expectHolderId(second.data);
    expect(holderB).not.toBe(holderA);
    expect((await lockRow())!.holder_id).toBe(holderB);

    // The stale attempt's renew and release are refused; the newer claim survives.
    const staleRenew = await db.rpc(RENEW, {
      p_business_id: "biz-a",
      p_holder_id: holderA,
      p_lease_minutes: 30
    });
    expect(staleRenew.error).toBeNull();
    expect(staleRenew.data).toBe(false);
    const staleRelease = await db.rpc(RELEASE, {
      p_business_id: "biz-a",
      p_holder_id: holderA
    });
    expect(staleRelease.error).toBeNull();
    expect(staleRelease.data).toBe(false);
    expect((await lockRow())!.holder_id).toBe(holderB);

    // The current holder can still renew and release.
    const renewed = await db.rpc(RENEW, {
      p_business_id: "biz-a",
      p_holder_id: holderB,
      p_lease_minutes: 30
    });
    expect(renewed.data).toBe(true);
    const released = await db.rpc(RELEASE, {
      p_business_id: "biz-a",
      p_holder_id: holderB
    });
    expect(released.data).toBe(true);
    expect(await lockRow()).toBeNull();
  });
});
