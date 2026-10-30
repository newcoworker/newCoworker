import { Client } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { createFlow, enqueueRun, seedBusiness, serviceDb } from "./harness";

/**
 * Fair claim for ai_flow_runs, against the local stack.
 *
 * A mocked query builder cannot prove the round-robin, the quiet-hour
 * filter, or the lock recheck. The ranked CTE is materialized from the
 * statement snapshot. After another worker commits, SKIP LOCKED no longer
 * skips that row, and the engine rechecks only the locking select's own
 * WHERE (EvalPlanQual). The race tests hold that CTE open until a rival
 * commits, which is the window a bulk backlog makes wide in production.
 */

const PRED = "and (r.earliest_claim_at is null or r.earliest_claim_at <= now())";
const WAIT_LOCK = "20261028163937";
const T0 = Date.parse("2020-01-01T00:00:00.000Z");

type ClaimedRun = {
  id: string;
  business_id: string;
  status: string;
  attempt_count: number;
  earliest_claim_at: string | null;
};

function dbUrl(): string {
  const url = process.env.ITEST_DB_URL;
  if (!url) {
    throw new Error(
      "ITEST_DB_URL is not set. The fair-claim race opens a second session " +
        "and takes an advisory lock, so it needs the session-mode database URL " +
        "from supabase status (port 54322). CI exports this before the suite."
    );
  }
  return url;
}

function at(offsetMs: number): string {
  return new Date(T0 + offsetMs).toISOString();
}

function assertRechecks(def: string): void {
  const joinAt = def.indexOf("join ranked k on k.id = r.id");
  const lockAt = def.indexOf("for update of r skip locked");
  const updateAt = def.indexOf("where r.id = claimed.id");
  if (joinAt < 0 || lockAt < 0 || updateAt < 0 || !(joinAt < lockAt && lockAt < updateAt)) {
    throw new Error(
      "claim_ai_flow_runs is not the fair-claim body. Apply migrations with supabase db reset (supabase start reuses the old volume)."
    );
  }
  const locking = def.slice(joinAt, lockAt);
  const updating = def.slice(updateAt);
  if (!locking.includes("r.status = 'queued'") || !locking.includes(PRED)) {
    throw new Error("locking select does not recheck status and earliest_claim_at");
  }
  if (!updating.includes("r.status = 'queued'") || !updating.includes(PRED)) {
    throw new Error("update does not recheck status and earliest_claim_at");
  }
  const first = def.indexOf(PRED);
  if (first < 0 || first > joinAt) {
    throw new Error("ranked CTE eligibility predicate is not the first copy");
  }
}

function injectGate(def: string): string {
  const at = def.indexOf(PRED);
  return (
    def.slice(0, at + PRED.length) +
    "\n      and public.itest_aiflow_claim_gate(r.id)" +
    def.slice(at + PRED.length)
  );
}

describe("claim_ai_flow_runs fair lease", () => {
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

  async function seedRuns(
    businessId: string,
    rows: Array<{ createdAt: string; earliest?: string; urgent?: boolean }>
  ): Promise<string[]> {
    const flowId = await createFlow(db, businessId, { version: 1 });
    const ids: string[] = [];
    for (const row of rows) {
      ids.push(
        await enqueueRun(db, flowId, businessId, { channel: "sms" }, {}, {
          created_at: row.createdAt,
          ...(row.earliest ? { earliest_claim_at: row.earliest } : {}),
          ...(row.urgent ? { is_urgent: true } : {})
        })
      );
    }
    return ids;
  }

  async function claim(limit: number): Promise<ClaimedRun[]> {
    const { data, error } = await db.rpc("claim_ai_flow_runs", { p_limit: limit });
    if (error) throw new Error(`claim_ai_flow_runs: ${error.message}`);
    return (data ?? []) as ClaimedRun[];
  }

  async function claimCapped(limit: number, cap: number | null): Promise<ClaimedRun[]> {
    const { data, error } = await db.rpc("claim_ai_flow_runs", {
      p_limit: limit,
      p_max_in_flight_per_business: cap
    });
    if (error) throw new Error(`claim_ai_flow_runs: ${error.message}`);
    return (data ?? []) as ClaimedRun[];
  }

  async function drainQueued(): Promise<void> {
    for (let i = 0; i < 40; i += 1) {
      const batch = await claim(100);
      if (batch.length === 0) return;
    }
    throw new Error("queued ai_flow_runs did not drain");
  }

  async function runRow(id: string): Promise<{
    status: string;
    attempt_count: number;
    earliest_claim_at: string | null;
  }> {
    const { data, error } = await db
      .from("ai_flow_runs")
      .select("status, attempt_count, earliest_claim_at")
      .eq("id", id)
      .single();
    if (error) throw new Error(`read run: ${error.message}`);
    return data as { status: string; attempt_count: number; earliest_claim_at: string | null };
  }

  it("round-robins a bulk backlog and leaves a future quiet-hour run queued", async () => {
    await drainQueued();
    const bulk = await business("Fair claim bulk");
    const other = await business("Fair claim other");
    const deferred = await business("Fair claim deferred");
    const bulkIds = await seedRuns(bulk, [
      { createdAt: at(0) },
      { createdAt: at(1_000) },
      { createdAt: at(2_000) },
      { createdAt: at(3_000) }
    ]);
    const [otherId] = await seedRuns(other, [
      { createdAt: at(60_000), earliest: new Date(Date.now() - 60_000).toISOString() }
    ]);
    const [deferredId] = await seedRuns(deferred, [
      {
        createdAt: at(-86_400_000),
        earliest: new Date(Date.now() + 86_400_000).toISOString()
      }
    ]);

    const first = await claim(3);
    expect(new Set(first.map((row) => row.id))).toEqual(
      new Set([bulkIds[0], otherId, bulkIds[1]])
    );
    expect(first.every((row) => row.status === "running" && row.attempt_count === 1)).toBe(true);
    expect(first.every((row) => row.earliest_claim_at === null)).toBe(true);

    const second = await claim(3);
    expect(new Set(second.map((row) => row.id))).toEqual(new Set([bulkIds[2], bulkIds[3]]));

    const parked = await runRow(deferredId);
    expect(parked.status).toBe("queued");
    expect(parked.attempt_count).toBe(0);
    expect(parked.earliest_claim_at).not.toBeNull();

    const leased = await runRow(bulkIds[0]);
    expect(leased.status).toBe("running");
    expect(leased.attempt_count).toBe(1);
  });

  it("claims urgent runs before non-urgent runs, round-robin within each priority", async () => {
    await drainQueued();
    const bulk = await business("Priority bulk non-urgent");
    const urgentA = await business("Priority urgent A");
    const urgentB = await business("Priority urgent B");
    const bulkIds = await seedRuns(bulk, [
      { createdAt: at(0) },
      { createdAt: at(1_000) },
      { createdAt: at(2_000) }
    ]);
    const [urgentAId] = await seedRuns(urgentA, [{ createdAt: at(60_000), urgent: true }]);
    const [urgentBId] = await seedRuns(urgentB, [{ createdAt: at(61_000), urgent: true }]);
    // The bulk business's non-urgent runs are oldest, but the priority
    // lane must still take both urgent runs first.
    const first = await claim(4);
    expect(new Set(first.map((row) => row.id))).toEqual(
      new Set([urgentAId, urgentBId, bulkIds[0], bulkIds[1]])
    );
    expect(first.every((row) => row.status === "running")).toBe(true);
  });

  it("round-robins urgent runs across businesses instead of draining one business", async () => {
    await drainQueued();
    const urgentA = await business("Priority fairness A");
    const urgentB = await business("Priority fairness B");
    const aIds = await seedRuns(urgentA, [
      { createdAt: at(0), urgent: true },
      { createdAt: at(1_000), urgent: true }
    ]);
    const bIds = await seedRuns(urgentB, [
      { createdAt: at(2_000), urgent: true },
      { createdAt: at(3_000), urgent: true }
    ]);
    const first = await claim(3);
    expect(new Set(first.map((row) => row.id))).toEqual(
      new Set([aIds[0], bIds[0], aIds[1]])
    );
  });

  it("claims nothing for a business at its bulk cap while another business below its cap still claims", async () => {
    await drainQueued();
    const capped = await business("Bulk cap capped");
    const free = await business("Bulk cap free");
    const flowId = await createFlow(db, capped, { version: 1 });
    // Two runs already in flight for the capped business, plus queued work.
    for (let i = 0; i < 2; i += 1) {
      await db.from("ai_flow_runs").insert({
        flow_id: flowId,
        business_id: capped,
        status: "running",
        context: { trigger: { channel: "sms" }, vars: {} },
        created_at: at(10_000 + i)
      });
    }
    const cappedIds = await seedRuns(capped, [
      { createdAt: at(0) },
      { createdAt: at(1_000) }
    ]);
    const [freeId] = await seedRuns(free, [{ createdAt: at(2_000) }]);
    const first = await claimCapped(10, 2);
    expect(first.map((row) => row.id)).toEqual([freeId]);
    expect(first.map((row) => row.id)).not.toContain(cappedIds[0]);
    // Under the default cap (10) the capped business is claimable again.
    const second = await claim(10);
    expect(new Set(second.map((row) => row.id))).toEqual(new Set(cappedIds));
  });

  it("claims an urgent run for a business at its bulk cap while its non-urgent runs stay queued", async () => {
    await drainQueued();
    const capped = await business("Bulk cap urgent exemption");
    const flowId = await createFlow(db, capped, { version: 1 });
    // Two runs already in flight, both non-urgent, so the business sits
    // exactly at cap 2 for non-urgent work.
    for (let i = 0; i < 2; i += 1) {
      await db.from("ai_flow_runs").insert({
        flow_id: flowId,
        business_id: capped,
        status: "running",
        context: { trigger: { channel: "sms" }, vars: {} },
        created_at: at(10_000 + i)
      });
    }
    const [urgentId] = await seedRuns(capped, [{ createdAt: at(0), urgent: true }]);
    const [plainId] = await seedRuns(capped, [{ createdAt: at(1_000) }]);
    const first = await claimCapped(10, 2);
    expect(first.map((row) => row.id)).toEqual([urgentId]);
    // The non-urgent run is still capped on the next claim too.
    const second = await claimCapped(10, 2);
    expect(second.map((row) => row.id)).toEqual([]);
    expect((await runRow(plainId)).status).toBe("queued");
  });

  it("does not count running urgent runs against the non-urgent bulk cap", async () => {
    await drainQueued();
    const biz = await business("Bulk cap urgent running");
    const flowId = await createFlow(db, biz, { version: 1 });
    // Two runs already in flight, both urgent: the non-urgent cap sees
    // zero running non-urgent runs, so queued non-urgent work claims.
    for (let i = 0; i < 2; i += 1) {
      await db.from("ai_flow_runs").insert({
        flow_id: flowId,
        business_id: biz,
        status: "running",
        is_urgent: true,
        context: { trigger: { channel: "sms" }, vars: {} },
        created_at: at(10_000 + i)
      });
    }
    const queuedIds = await seedRuns(biz, [
      { createdAt: at(0) },
      { createdAt: at(1_000) }
    ]);
    const first = await claimCapped(10, 2);
    expect(new Set(first.map((row) => row.id))).toEqual(new Set(queuedIds));
  });

  it("does not lease a run another worker committed while this claim was ranking", async () => {
    await drainQueued();
    const taken = await business("Fair claim rival");
    const waiting = await business("Fair claim still queued");
    const [targetId] = await seedRuns(taken, [{ createdAt: at(0) }]);
    const [otherId] = await seedRuns(waiting, [{ createdAt: at(1_000) }]);

    const outcome = await race(targetId, async (rival) => {
      const updated = await rival.query(
        `update public.ai_flow_runs
         set status = 'running',
             claimed_at = now(),
             attempt_count = attempt_count + 1,
             earliest_claim_at = null
         where id = $1::uuid and status = 'queued'`,
        [targetId]
      );
      expect(updated.rowCount).toBe(1);
    });

    expect(outcome.ids).not.toContain(targetId);
    expect(outcome.ids).toContain(otherId);
    const stored = await runRow(targetId);
    expect(stored.status).toBe("running");
    expect(stored.attempt_count).toBe(1);
    const other = await runRow(otherId);
    expect(other.status).toBe("running");
    expect(other.attempt_count).toBe(1);
  });

  it("does not clear a quiet-hour deferral another worker committed while this claim was ranking", async () => {
    await drainQueued();
    const parkedBiz = await business("Fair claim deferral race");
    const [targetId] = await seedRuns(parkedBiz, [{ createdAt: at(0) }]);

    const outcome = await race(targetId, async (rival) => {
      const updated = await rival.query(
        `update public.ai_flow_runs
         set earliest_claim_at = now() + interval '1 day'
         where id = $1::uuid and status = 'queued'`,
        [targetId]
      );
      expect(updated.rowCount).toBe(1);
    });

    expect(outcome.ids).not.toContain(targetId);
    const stored = await runRow(targetId);
    expect(stored.status).toBe("queued");
    expect(stored.attempt_count).toBe(0);
    expect(stored.earliest_claim_at).not.toBeNull();
    expect(new Date(stored.earliest_claim_at ?? "").getTime()).toBeGreaterThan(Date.now());
  });
});

const GATE_SQL = `
create or replace function public.itest_aiflow_claim_gate(p_id uuid)
returns boolean
language plpgsql
volatile
set search_path = pg_catalog, public
as $gate$
declare
  target text := pg_catalog.current_setting('itest.aiflow_claim_target', true);
  lock_key bigint := pg_catalog.current_setting('itest.aiflow_claim_lock', true)::bigint;
begin
  if target is null or target = '' or lower(p_id::text) is distinct from lower(target) then
    return true;
  end if;
  perform pg_catalog.pg_advisory_lock(lock_key);
  perform pg_catalog.pg_advisory_unlock(lock_key);
  return true;
end;
$gate$;
`;

async function openAdmin(): Promise<Client> {
  const client = new Client({ connectionString: dbUrl() });
  try {
    await client.connect();
  } catch (err) {
    const safeUrl = dbUrl().replace(/:[^:@/]+@/, ":***@");
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `fair-claim race test could not open the local database (${safeUrl}): ${message}. ` +
        "Set ITEST_DB_URL to the session-mode URL from supabase status (port 54322)."
    );
  }
  return client;
}

/**
 * Run claim_ai_flow_runs on one session, paused inside the ranked CTE on
 * `targetId`, while `rivalAct` commits on another session. Restores the
 * real function body before returning.
 */
async function race(
  targetId: string,
  rivalAct: (rival: Client) => Promise<void>
): Promise<{ ids: string[] }> {
  const rival = await openAdmin();
  const claimant = await openAdmin();
  let original = "";
  let claimDone: Promise<unknown> = Promise.resolve();
  try {
    const def = await rival.query<{ def: string }>(
      "select pg_get_functiondef('public.claim_ai_flow_runs(integer, uuid, integer)'::regprocedure) as def"
    );
    original = def.rows[0]?.def ?? "";
    if (!original) throw new Error("pg_get_functiondef returned an empty body");
    assertRechecks(original);
    await rival.query(GATE_SQL);
    await rival.query(injectGate(original));
    await rival.query("select pg_advisory_unlock_all()");
    await rival.query("select pg_advisory_lock($1::bigint)", [WAIT_LOCK]);

    await claimant.query("select set_config('itest.aiflow_claim_target', $1, false)", [targetId]);
    await claimant.query("select set_config('itest.aiflow_claim_lock', $1, false)", [WAIT_LOCK]);
    await claimant.query("set statement_timeout = '15s'");
    const pidResult = await claimant.query<{ pid: number }>("select pg_backend_pid() as pid");
    const pid = Number(pidResult.rows[0]?.pid);
    const claimPromise = claimant.query<{ id: string }>(
      "select id::text as id from public.claim_ai_flow_runs(5, NULL)"
    );
    claimDone = claimPromise;

    const sawWait = await waitForAdvisory(rival, pid);
    if (!sawWait) {
      await rival.query("select pg_advisory_unlock($1::bigint)", [WAIT_LOCK]);
      await claimPromise;
      throw new Error(
        "claimant never waited inside the ranked CTE, so the committed-claim race did not happen"
      );
    }

    await rivalAct(rival);
    await rival.query("select pg_advisory_unlock($1::bigint)", [WAIT_LOCK]);
    const claimed = await claimPromise;
    return { ids: claimed.rows.map((row) => row.id) };
  } finally {
    await ignore(rival.query("select pg_advisory_unlock_all()"));
    await ignore(claimDone);
    try {
      if (original) await rival.query(original);
      await rival.query("drop function if exists public.itest_aiflow_claim_gate(uuid)");
    } finally {
      await ignore(rival.end());
      await ignore(claimant.end());
    }
  }
}

async function waitForAdvisory(rival: Client, pid: number): Promise<boolean> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const waiting = await rival.query(
      `select 1 from pg_stat_activity
       where pid = $1 and wait_event_type = 'Lock' and wait_event = 'advisory'`,
      [pid]
    );
    if (waiting.rows.length > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

async function ignore(p: Promise<unknown>): Promise<void> {
  try {
    await p;
  } catch (err) {
    // Cleanup after a failed race: the session may already be closed.
    void err;
  }
}
