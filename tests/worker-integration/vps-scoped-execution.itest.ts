/**
 * Scoped per-business execution RPCs, against the local stack.
 *
 * A fake adapter cannot prove the SQL: the conditional updates, the
 * partial unique index, the claim-path routing, or the expiry racing a
 * heartbeat. These tests call the real RPCs through PostgREST and assert
 * persisted state, so they run only where the local stack exists (CI
 * `worker-integration` job, or `supabase start` locally). They do not
 * tick the edge worker: the RPCs are the API surface, and the central
 * worker's own claim and reclaim behavior is covered by its own itests.
 *
 * What this file proves, and what it deliberately does not: it proves
 * lease goes through claim_ai_flow_runs (a quiet-hour deferred run and
 * a foreign business's run are never leased), proves the run row moves
 * queued to running to done or failed, proves a refreshed lease survives
 * lazy expiry while a stale one does not, and proves the unique index
 * rejects a second active lease. It does not prove the priority lane or
 * the bulk cap: those live in the PR 3 replacement, which is not merged
 * yet, so this stack still runs the fair-claim claim body. Once that
 * replacement merges, the same lease RPC inherits the lane and the cap
 * with no change here, because it calls claim_ai_flow_runs instead of
 * updating a queued run directly.
 */

import { afterEach, describe, expect, it } from "vitest";
import { createFlow, enqueueRun, seedBusiness, serviceDb } from "./harness";

const WORKER_1 = "vps-worker-1";
const WORKER_2 = "vps-worker-2";

type RpcResult = {
  leased?: boolean;
  ok?: boolean;
  reason?: string;
  alreadyDone?: boolean;
  lease?: Record<string, unknown> | null;
  run?: Record<string, unknown> | null;
  existing_lease?: Record<string, unknown> | null;
};

type RunRow = {
  id: string;
  status: string;
  attempt_count: number;
  max_attempts: number;
  claimed_at: string | null;
  last_error: string | null;
};

describe("vps scoped execution RPCs", () => {
  const db = serviceDb();
  const businessIds: string[] = [];

  afterEach(async () => {
    if (businessIds.length === 0) return;
    const ids = businessIds.splice(0, businessIds.length);
    const { error } = await db.from("businesses").delete().in("id", ids);
    if (error) throw new Error(`cleanup businesses: ${error.message}`);
  });

  async function business(name: string, rollout: boolean): Promise<string> {
    const id = await seedBusiness(db, name);
    businessIds.push(id);
    if (rollout) {
      const { error } = await db
        .from("vps_execution_rollout")
        .insert({ business_id: id, enabled: true });
      if (error) throw new Error(`enable rollout: ${error.message}`);
    }
    return id;
  }

  async function seedRun(businessId: string, over: Record<string, unknown> = {}): Promise<string> {
    const flowId = await createFlow(db, businessId, { version: 1 });
    return enqueueRun(db, flowId, businessId, { channel: "sms" }, {}, over);
  }

  async function rpc(name: string, args: Record<string, unknown>): Promise<RpcResult> {
    const { data, error } = await db.rpc(name, args);
    if (error) throw new Error(`${name}: ${error.message}`);
    return data as RpcResult;
  }

  async function lease(businessId: string, workerId: string): Promise<RpcResult> {
    return rpc("lease_ai_flow_run", {
      p_business_id: businessId,
      p_worker_id: workerId
    });
  }

  async function getRun(runId: string): Promise<RunRow> {
    const { data, error } = await db
      .from("ai_flow_runs")
      .select("id, status, attempt_count, max_attempts, claimed_at, last_error")
      .eq("id", runId)
      .single();
    if (error) throw new Error(`getRun: ${error.message}`);
    return data as RunRow;
  }

  async function getLeases(runId: string): Promise<Array<Record<string, unknown>>> {
    const { data, error } = await db
      .from("vps_execution_leases")
      .select("*")
      .eq("run_id", runId)
      .order("created_at", { ascending: true });
    if (error) throw new Error(`getLeases: ${error.message}`);
    return (data ?? []) as Array<Record<string, unknown>>;
  }

  async function setLeaseExpiry(runId: string, expiresAt: string): Promise<void> {
    const { error } = await db
      .from("vps_execution_leases")
      .update({ lease_expires_at: expiresAt })
      .eq("run_id", runId)
      .in("status", ["leased", "claimed"]);
    if (error) throw new Error(`setLeaseExpiry: ${error.message}`);
  }

  it("leases the next queued run and moves it to running, then reports an empty queue", async () => {
    const businessId = await business("vps lease", true);
    const first = await seedRun(businessId, { created_at: "2026-10-30T00:00:00.000Z" });
    const second = await seedRun(businessId, { created_at: "2026-10-30T00:01:00.000Z" });

    const one = await lease(businessId, WORKER_1);
    expect(one.leased).toBe(true);
    expect((one.run as Record<string, unknown>).id).toBe(first);
    expect(await getRun(first)).toMatchObject({ status: "running" });
    const leases = await getLeases(first);
    expect(leases).toHaveLength(1);
    expect(leases[0]).toMatchObject({ status: "claimed", worker_id: WORKER_1 });

    const two = await lease(businessId, WORKER_1);
    expect(two.leased).toBe(true);
    expect((two.run as Record<string, unknown>).id).toBe(second);

    const empty = await lease(businessId, WORKER_1);
    expect(empty).toEqual({ leased: false, reason: "no_queued_runs" });
  });

  it("leases through the claim path: deferred and foreign runs are never leased", async () => {
    const businessId = await business("vps claim path", true);
    const otherId = await business("vps claim path other", true);
    await seedRun(businessId, { earliest_claim_at: "2999-01-01T00:00:00.000Z" });
    await seedRun(otherId, {});

    const result = await lease(businessId, WORKER_1);
    expect(result).toEqual({ leased: false, reason: "no_queued_runs" });
  });

  it("refuses a lease when the rollout flag is off", async () => {
    const businessId = await business("vps rollout off", false);
    await seedRun(businessId, {});
    const result = await lease(businessId, WORKER_1);
    expect(result).toEqual({ leased: false, reason: "rollout_disabled" });
  });

  it("never leases the same run twice under concurrent leases", async () => {
    const businessId = await business("vps concurrent lease", true);
    const runId = await seedRun(businessId, {});
    const [one, two] = await Promise.all([lease(businessId, WORKER_1), lease(businessId, WORKER_2)]);
    const leased = [one, two].filter((r) => r.leased);
    expect(leased).toHaveLength(1);
    expect((leased[0].run as Record<string, unknown>).id).toBe(runId);
    expect(await getLeases(runId)).toHaveLength(1);
  });

  it("heartbeat refreshes the lease and the run claimed_at, and rejects a foreign worker", async () => {
    const businessId = await business("vps heartbeat", true);
    const runId = await seedRun(businessId, {});
    const leased = await lease(businessId, WORKER_1);
    expect(leased.leased).toBe(true);

    const foreign = await rpc("heartbeat_vps_execution_lease", {
      p_business_id: businessId,
      p_run_id: runId,
      p_worker_id: WORKER_2
    });
    expect(foreign).toEqual({ ok: false, reason: "no_live_lease" });

    // Shrink the window to 60 seconds past the lease start (derived from
    // the row, not a fixed date, so this stays in the future whenever the
    // suite runs), then prove the heartbeat pushes it back out to the
    // full window.
    const leasedRow = (await getLeases(runId))[0];
    const shortExpiry = new Date(
      new Date(leasedRow.leased_at as string).getTime() + 60_000
    ).toISOString();
    await setLeaseExpiry(runId, shortExpiry);
    const before = await getRun(runId);
    const [first, second] = await Promise.all([
      rpc("heartbeat_vps_execution_lease", {
        p_business_id: businessId,
        p_run_id: runId,
        p_worker_id: WORKER_1
      }),
      rpc("heartbeat_vps_execution_lease", {
        p_business_id: businessId,
        p_run_id: runId,
        p_worker_id: WORKER_1
      })
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const leases = await getLeases(runId);
    expect(leases).toHaveLength(1);
    expect(
      new Date(leases[0].lease_expires_at as string).getTime()
    ).toBeGreaterThan(new Date(shortExpiry).getTime());
    const after = await getRun(runId);
    expect(new Date(after.claimed_at as string).getTime()).toBeGreaterThanOrEqual(
      new Date(before.claimed_at as string).getTime()
    );
  });

  it("expiry racing a heartbeat: a refreshed lease survives, a stale one hands the run back", async () => {
    const businessId = await business("vps expiry race", true);
    const runId = await seedRun(businessId, {});
    await lease(businessId, WORKER_1);

    const refreshed = await rpc("heartbeat_vps_execution_lease", {
      p_business_id: businessId,
      p_run_id: runId,
      p_worker_id: WORKER_1
    });
    expect(refreshed.ok).toBe(true);
    const sweptAlive = await rpc("expire_stale_vps_execution_leases", {
      p_business_id: businessId,
      p_run_id: runId
    });
    expect(sweptAlive).toBe(0);
    expect((await getLeases(runId))[0].status).toBe("claimed");

    await setLeaseExpiry(runId, "2020-01-01T00:00:00.000Z");
    const stale = await rpc("heartbeat_vps_execution_lease", {
      p_business_id: businessId,
      p_run_id: runId,
      p_worker_id: WORKER_1
    });
    expect(stale).toEqual({ ok: false, reason: "no_live_lease" });
    expect((await getLeases(runId))[0].status).toBe("expired");
    expect(await getRun(runId)).toMatchObject({ status: "queued" });

    const reLeased = await lease(businessId, WORKER_1);
    expect(reLeased.leased).toBe(true);
    expect((reLeased.run as Record<string, unknown>).id).toBe(runId);
  });

  it("complete moves the run to done, replays idempotently, and conflicts after expiry", async () => {
    const businessId = await business("vps complete", true);
    const runId = await seedRun(businessId, {});
    await lease(businessId, WORKER_1);

    const done = await rpc("complete_vps_execution_lease", {
      p_business_id: businessId,
      p_run_id: runId,
      p_worker_id: WORKER_1
    });
    expect(done.ok).toBe(true);
    expect(await getRun(runId)).toMatchObject({ status: "done" });

    const replay = await rpc("complete_vps_execution_lease", {
      p_business_id: businessId,
      p_run_id: runId,
      p_worker_id: WORKER_1
    });
    expect(replay).toMatchObject({ ok: true, alreadyDone: true });
    expect(await getRun(runId)).toMatchObject({ status: "done" });

    const secondRun = await seedRun(businessId, {});
    await lease(businessId, WORKER_1);
    await setLeaseExpiry(secondRun, "2020-01-01T00:00:00.000Z");
    const late = await rpc("complete_vps_execution_lease", {
      p_business_id: businessId,
      p_run_id: secondRun,
      p_worker_id: WORKER_1
    });
    expect(late).toEqual({ ok: false, reason: "no_live_lease" });
    expect(await getRun(secondRun)).toMatchObject({ status: "queued" });
  });

  it("fail moves the run to failed terminally, replays for the same worker, and never re-leases", async () => {
    const businessId = await business("vps fail", true);
    const runId = await seedRun(businessId, {});
    await lease(businessId, WORKER_1);

    const failed = await rpc("fail_vps_execution_lease", {
      p_business_id: businessId,
      p_run_id: runId,
      p_worker_id: WORKER_1,
      p_failure_reason: "sms provider rejected"
    });
    expect(failed.ok).toBe(true);
    expect(await getRun(runId)).toMatchObject({ status: "failed", last_error: "sms provider rejected" });

    const replay = await rpc("fail_vps_execution_lease", {
      p_business_id: businessId,
      p_run_id: runId,
      p_worker_id: WORKER_1,
      p_failure_reason: "sms provider rejected"
    });
    expect(replay).toMatchObject({ ok: true, alreadyDone: true });

    const again = await lease(businessId, WORKER_1);
    expect(again).toEqual({ leased: false, reason: "no_queued_runs" });
  });

  it("the unique index rejects a second active lease, and an orphaned lease does not block a re-lease", async () => {
    const businessId = await business("vps duplicate", true);
    const runId = await seedRun(businessId, {});
    await lease(businessId, WORKER_1);

    const { error } = await db.from("vps_execution_leases").insert({
      business_id: businessId,
      run_id: runId,
      run_kind: "aiflow",
      worker_id: WORKER_2,
      status: "claimed",
      lease_expires_at: "2999-01-01T00:00:00.000Z"
    });
    expect(error?.code).toBe("23505");

    // Simulate reclaim: the run returns to queued while the old lease row
    // is still active. The next lease expires that orphan and succeeds.
    const { error: requeueError } = await db
      .from("ai_flow_runs")
      .update({ status: "queued" })
      .eq("id", runId);
    if (requeueError) throw new Error(`requeue: ${requeueError.message}`);
    const reLeased = await lease(businessId, WORKER_2);
    expect(reLeased.leased).toBe(true);
    const leases = await getLeases(runId);
    expect(leases.filter((l) => l.status === "claimed")).toHaveLength(1);
    expect(leases.filter((l) => l.status === "expired")).toHaveLength(1);
  });

  it("a queued run that already used its max attempts is failed, not leased", async () => {
    const businessId = await business("vps max attempts", true);
    const exhausted = await seedRun(businessId, {
      created_at: "2026-10-30T00:00:00.000Z",
      attempt_count: 3
    });
    const fresh = await seedRun(businessId, {
      created_at: "2026-10-30T00:01:00.000Z",
      attempt_count: 2
    });

    const refused = await lease(businessId, WORKER_1);
    expect(refused.reason).toBe("max_attempts_exceeded");
    expect(await getRun(exhausted)).toMatchObject({ status: "failed" });

    const leased = await lease(businessId, WORKER_1);
    expect(leased.leased).toBe(true);
    expect((leased.run as Record<string, unknown>).id).toBe(fresh);
    expect(await getRun(fresh)).toMatchObject({ status: "running", attempt_count: 3 });
  });

  it("runKind is restricted to aiflow and workerId is required at the database level", async () => {
    const businessId = await business("vps constraints", true);
    const runId = await seedRun(businessId, {});
    const badKind = await db.from("vps_execution_leases").insert({
      business_id: businessId,
      run_id: runId,
      run_kind: "sms",
      worker_id: WORKER_1,
      status: "claimed",
      lease_expires_at: "2999-01-01T00:00:00.000Z"
    });
    expect(badKind.error?.code).toBe("23514");
    const noWorker = await db.from("vps_execution_leases").insert({
      business_id: businessId,
      run_id: runId,
      run_kind: "aiflow",
      worker_id: null,
      status: "claimed",
      lease_expires_at: "2999-01-01T00:00:00.000Z"
    });
    expect(noWorker.error?.code).toBe("23502");
  });
});
