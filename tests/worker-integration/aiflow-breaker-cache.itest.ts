import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { seedBusiness, serviceDb } from "./harness";

/**
 * Central scheduling part 2, PR 4 replacement, against the local
 * stack: the table-backed circuit breaker and calendar snapshot
 * cache RPCs from the PR 4 replacement migration.
 *
 * Proves in Postgres, which the unit suite cannot:
 *   - breaker record counts terminal failures and transient requeues
 *     toward the same threshold and trips at it, for one business
 *     only, with a claim check that refuses while open;
 *   - failures recorded while open never extend the cooldown, and an
 *     expired open breaker becomes a trial on the next claim, which
 *     re-trips immediately on another failure and resumes on success;
 *   - cache set and get round-trip a booked/clear read keyed by
 *     business plus a SHA-256 lead hash, never leak a snapshot across
 *     businesses, never store a raw phone number or email, expire a
 *     row past its TTL, drop a row on invalidate, and prune expired
 *     rows through the sweep RPC.
 *
 * The breaker-skip attempt accounting (every skip undoes its claim
 * bump, so repeated skips never reach MAX_ATTEMPTS) is proven in
 * tests/aiflow-central-scheduling-part2-tables.test.ts, because the
 * worker serve loop itself needs the served worker, not just the
 * RPCs, and the accounting is a pure function of the claimed row.
 */

const PHONE = "4155550132";
const EMAIL = "lead@example.com";

type BreakerClaimRow = {
  allowed: boolean;
  breaker_state: string;
  consecutive_failures: number;
  cooldown_until: string | null;
};

type BreakerRecordRow = {
  breaker_state: string;
  consecutive_failures: number;
  cooldown_until: string | null;
};

describe("table-backed circuit breaker and calendar snapshot cache", () => {
  const db = serviceDb();
  const businessIds: string[] = [];

  afterEach(async () => {
    if (businessIds.length === 0) return;
    const ids = businessIds.splice(0, businessIds.length);
    const { error } = await db.from("businesses").delete().in("id", ids);
    if (error) throw new Error(`cleanup businesses: ${error.message}`);
  });

  async function business(name: string): Promise<string> {
    const id = await seedBusiness(db, name);
    businessIds.push(id);
    return id;
  }

  async function claim(businessId: string): Promise<BreakerClaimRow> {
    const { data, error } = await db.rpc("aiflow_breaker_claim", {
      p_business_id: businessId
    });
    if (error) throw new Error(`aiflow_breaker_claim: ${error.message}`);
    const rows = data as BreakerClaimRow[];
    if (!rows || rows.length !== 1) throw new Error("aiflow_breaker_claim returned no row");
    return rows[0] as BreakerClaimRow;
  }

  async function record(
    businessId: string,
    kind: "failure" | "transient_requeue" | "success",
    threshold = 5,
    cooldownSeconds = 900
  ): Promise<BreakerRecordRow> {
    const { data, error } = await db.rpc("aiflow_breaker_record", {
      p_business_id: businessId,
      p_kind: kind,
      p_failure_threshold: threshold,
      p_cooldown_seconds: cooldownSeconds
    });
    if (error) throw new Error(`aiflow_breaker_record: ${error.message}`);
    const rows = data as BreakerRecordRow[];
    if (!rows || rows.length !== 1) throw new Error("aiflow_breaker_record returned no row");
    return rows[0] as BreakerRecordRow;
  }

  function leadHash(businessId: string, phone: string, email: string): string {
    return createHash("sha256")
      .update(`${businessId}|${phone}|${email}|`)
      .digest("hex");
  }

  it("trips on terminal failures for one business only", async () => {
    const a = await business("Breaker A");
    const b = await business("Breaker B");
    expect((await claim(a)).allowed).toBe(true);
    for (let i = 0; i < 4; i += 1) {
      const row = await record(a, "failure");
      expect(row.breaker_state).toBe("closed");
      expect(row.consecutive_failures).toBe(i + 1);
    }
    const tripped = await record(a, "failure");
    expect(tripped.breaker_state).toBe("open");
    expect(tripped.consecutive_failures).toBe(5);
    expect(tripped.cooldown_until).not.toBeNull();
    expect((await claim(a)).allowed).toBe(false);
    expect((await claim(b)).allowed).toBe(true);
  });

  it("trips on transient requeues alone, the Oct 28 pattern", async () => {
    const a = await business("Breaker Transient");
    for (let i = 0; i < 5; i += 1) {
      await record(a, "transient_requeue");
    }
    const checked = await claim(a);
    expect(checked.allowed).toBe(false);
    expect(checked.breaker_state).toBe("open");
    expect(checked.consecutive_failures).toBe(5);
  });

  it("never extends an open cooldown, then trials and resumes or re-trips", async () => {
    const a = await business("Breaker Cooldown");
    for (let i = 0; i < 5; i += 1) {
      await record(a, "failure", 5, 3600);
    }
    const before = await claim(a);
    expect(before.allowed).toBe(false);
    const cooldownBefore = before.cooldown_until;
    const whileOpen = await record(a, "failure", 5, 3600);
    expect(whileOpen.breaker_state).toBe("open");
    expect(whileOpen.cooldown_until).toBe(cooldownBefore);
    const past = new Date(Date.now() - 60_000).toISOString();
    const { error: moveError } = await db
      .from("ai_flow_business_breakers")
      .update({ cooldown_until: past })
      .eq("business_id", a);
    if (moveError) throw new Error(`move cooldown: ${moveError.message}`);
    const trial = await claim(a);
    expect(trial.allowed).toBe(true);
    expect(trial.breaker_state).toBe("half_open");
    const retripped = await record(a, "failure", 5, 3600);
    expect(retripped.breaker_state).toBe("open");
    const { error: moveError2 } = await db
      .from("ai_flow_business_breakers")
      .update({ cooldown_until: past })
      .eq("business_id", a);
    if (moveError2) throw new Error(`move cooldown again: ${moveError2.message}`);
    expect((await claim(a)).allowed).toBe(true);
    const resumed = await record(a, "success");
    expect(resumed.breaker_state).toBe("closed");
    expect(resumed.consecutive_failures).toBe(0);
    expect((await claim(a)).allowed).toBe(true);
  });

  it("caches per business and lead hash, never stores raw identifiers, and expires", async () => {
    const a = await business("Cache A");
    const b = await business("Cache B");
    const hash = leadHash(a, PHONE, EMAIL);
    const { error: setError } = await db.rpc("aiflow_calendar_snapshot_set", {
      p_business_id: a,
      p_lead_key_hash: hash,
      p_snapshot: { kind: "booked" },
      p_ttl_seconds: 300
    });
    if (setError) throw new Error(`cache set: ${setError.message}`);
    const { data: got, error: getError } = await db.rpc("aiflow_calendar_snapshot_get", {
      p_business_id: a,
      p_lead_key_hash: hash
    });
    if (getError) throw new Error(`cache get: ${getError.message}`);
    expect(got).toEqual({ kind: "booked" });
    const { data: otherBusiness } = await db.rpc("aiflow_calendar_snapshot_get", {
      p_business_id: b,
      p_lead_key_hash: hash
    });
    expect(otherBusiness).toBeNull();
    const { data: rows, error: rowsError } = await db
      .from("ai_flow_calendar_snapshot_cache")
      .select("business_id, lead_key_hash, snapshot")
      .eq("business_id", a);
    if (rowsError) throw new Error(`cache rows: ${rowsError.message}`);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(PHONE);
    expect(JSON.stringify(rows)).not.toContain(EMAIL);
    const past = new Date(Date.now() - 60_000).toISOString();
    const { error: expireError } = await db
      .from("ai_flow_calendar_snapshot_cache")
      .update({ expires_at: past })
      .eq("business_id", a)
      .eq("lead_key_hash", hash);
    if (expireError) throw new Error(`expire row: ${expireError.message}`);
    const { data: expired } = await db.rpc("aiflow_calendar_snapshot_get", {
      p_business_id: a,
      p_lead_key_hash: hash
    });
    expect(expired).toBeNull();
  });

  it("invalidates on demand and prunes expired rows through the sweep", async () => {
    const a = await business("Cache Prune");
    const hash = leadHash(a, PHONE, EMAIL);
    const { error: setError } = await db.rpc("aiflow_calendar_snapshot_set", {
      p_business_id: a,
      p_lead_key_hash: hash,
      p_snapshot: { kind: "clear" },
      p_ttl_seconds: 300
    });
    if (setError) throw new Error(`cache set: ${setError.message}`);
    const { error: invError } = await db.rpc("aiflow_calendar_snapshot_invalidate", {
      p_business_id: a,
      p_lead_key_hash: hash
    });
    if (invError) throw new Error(`cache invalidate: ${invError.message}`);
    const { data: afterInvalidate } = await db.rpc("aiflow_calendar_snapshot_get", {
      p_business_id: a,
      p_lead_key_hash: hash
    });
    expect(afterInvalidate).toBeNull();
    const { error: setError2 } = await db.rpc("aiflow_calendar_snapshot_set", {
      p_business_id: a,
      p_lead_key_hash: hash,
      p_snapshot: { kind: "clear" },
      p_ttl_seconds: 300
    });
    if (setError2) throw new Error(`cache set again: ${setError2.message}`);
    const past = new Date(Date.now() - 60_000).toISOString();
    await db
      .from("ai_flow_calendar_snapshot_cache")
      .update({ expires_at: past })
      .eq("business_id", a)
      .eq("lead_key_hash", hash);
    const { data: pruned, error: pruneError } = await db.rpc(
      "prune_aiflow_calendar_snapshot_cache"
    );
    if (pruneError) throw new Error(`cache prune: ${pruneError.message}`);
    expect(pruned).toBeGreaterThanOrEqual(1);
    const { data: remaining } = await db
      .from("ai_flow_calendar_snapshot_cache")
      .select("lead_key_hash")
      .eq("business_id", a);
    expect(remaining).toHaveLength(0);
  });
});
