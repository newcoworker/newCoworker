/**
 * Scoped per-business execution API (PR 5 rework): lease, heartbeat,
 * complete, fail, plus the per-business-only auth rule.
 *
 * The core is tested against a fake RPC adapter, so every result mapping
 * (rollout 403, duplicate-lease 409 with the existing lease, no-live-
 * lease 409, alreadyDone replay, empty-queue lease) is proven without a
 * database. What a fake cannot prove is the SQL itself: the conditional
 * updates, the unique-index rejection, and the expiry racing a
 * heartbeat live in tests/worker-integration/vps-scoped-execution.itest.ts
 * against the real local stack, and CI is the final word for those.
 * Auth is tested through authenticateScopedExecution with an injected
 * resolver, so the cross-business, revoked-token, and platform-
 * credential rejections are proven without a database either. Route
 * shape (zod validation plus the 401, 403, and 409 cases end to end)
 * lives in tests/vps-scoped-execution-route.test.ts.
 */

import { describe, expect, it, vi, afterEach } from "vitest";
import {
  authenticateScopedExecution,
  executeScopedOperation,
  isPlatformCredential,
  leaseDurationMs,
  DEFAULT_LEASE_MS,
  ScopedExecutionError,
  type ScopedExecutionDb
} from "@/lib/vps/scoped-execution";
import { vpsExecutionBodySchema } from "@/app/api/internal/vps-execution/route";

const BUSINESS_A = "11111111-1111-4111-8111-111111111111";
const BUSINESS_B = "22222222-2222-4222-8222-222222222222";
const RUN_1 = "33333333-3333-4333-8333-333333333333";
const WORKER_1 = "vps-worker-1";
const WORKER_2 = "vps-worker-2";

afterEach(() => {
  vi.unstubAllEnvs();
});

function requestWithBearer(token: string): Request {
  return new Request("http://localhost/api/internal/vps-execution", {
    method: "POST",
    headers: token ? { authorization: `Bearer ${token}` } : {}
  });
}

function leaseRow(over: Record<string, unknown> = {}) {
  return {
    id: "lease-1",
    business_id: BUSINESS_A,
    run_id: RUN_1,
    run_kind: "aiflow",
    worker_id: WORKER_1,
    status: "claimed",
    leased_at: "2026-10-30T00:00:00.000Z",
    lease_expires_at: "2026-10-30T00:05:00.000Z",
    claimed_at: "2026-10-30T00:00:00.000Z",
    last_heartbeat_at: "2026-10-30T00:00:00.000Z",
    completed_at: null,
    failed_at: null,
    failure_reason: null,
    ...over
  };
}

function runJson(over: Record<string, unknown> = {}) {
  return {
    id: RUN_1,
    status: "running",
    attempt_count: 1,
    max_attempts: 3,
    ...over
  };
}

function fakeDb(resultByRpc: Record<string, unknown>): ScopedExecutionDb & {
  calls: Array<{ name: string; args: Record<string, unknown> }>;
} {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  return {
    calls,
    async rpc(name, args) {
      calls.push({ name, args });
      const result = resultByRpc[name];
      if (result instanceof Error) return { data: null, error: { message: result.message } };
      return { data: result, error: null };
    }
  };
}

async function expectScopedError(
  promise: Promise<unknown>,
  status: number,
  code: string
): Promise<ScopedExecutionError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ScopedExecutionError);
    expect((err as ScopedExecutionError).status).toBe(status);
    expect((err as ScopedExecutionError).code).toBe(code);
    return err as ScopedExecutionError;
  }
  throw new Error(`expected a ${status} ${code} error`);
}

describe("request body schema", () => {
  it("accepts a lease with a required workerId and defaults runKind to aiflow", () => {
    const body = vpsExecutionBodySchema.parse({
      businessId: BUSINESS_A,
      operation: "lease",
      workerId: WORKER_1
    });
    expect(body.runKind).toBe("aiflow");
    expect(body.workerId).toBe(WORKER_1);
  });

  it("rejects the old separate claim operation", () => {
    expect(() =>
      vpsExecutionBodySchema.parse({
        businessId: BUSINESS_A,
        runId: RUN_1,
        operation: "claim",
        workerId: WORKER_1
      })
    ).toThrow();
  });

  it("rejects a missing workerId on every operation", () => {
    for (const operation of ["lease", "heartbeat", "complete", "fail"] as const) {
      expect(() =>
        vpsExecutionBodySchema.parse({
          businessId: BUSINESS_A,
          runId: RUN_1,
          operation
        })
      ).toThrow();
    }
  });

  it("rejects a runKind other than aiflow", () => {
    expect(() =>
      vpsExecutionBodySchema.parse({
        businessId: BUSINESS_A,
        operation: "lease",
        runKind: "sms",
        workerId: WORKER_1
      })
    ).toThrow();
  });
});

describe("lease result mapping", () => {
  it("maps a leased RPC result to a lease plus the running run", async () => {
    const db = fakeDb({
      lease_ai_flow_run: { leased: true, lease: leaseRow(), run: runJson() }
    });
    const result = await executeScopedOperation(
      db,
      "lease",
      { businessId: BUSINESS_A, runKind: "aiflow", workerId: WORKER_1 },
      DEFAULT_LEASE_MS
    );
    expect(db.calls[0]).toEqual({
      name: "lease_ai_flow_run",
      args: { p_business_id: BUSINESS_A, p_worker_id: WORKER_1, p_lease_seconds: 300 }
    });
    expect(result.leased).toBe(true);
    expect(result.lease?.id).toBe("lease-1");
    expect(result.lease?.workerId).toBe(WORKER_1);
    expect(result.run).toEqual({ id: RUN_1, status: "running", attemptCount: 1, maxAttempts: 3 });
  });

  it("returns an empty lease, not an error, when the queue is empty", async () => {
    const db = fakeDb({ lease_ai_flow_run: { leased: false, reason: "no_queued_runs" } });
    const result = await executeScopedOperation(
      db,
      "lease",
      { businessId: BUSINESS_A, runKind: "aiflow", workerId: WORKER_1 },
      DEFAULT_LEASE_MS
    );
    expect(result.leased).toBe(false);
    expect(result.reason).toBe("no_queued_runs");
    expect(result.lease).toBeNull();
  });

  it("maps a disabled rollout flag to a 403", async () => {
    const db = fakeDb({ lease_ai_flow_run: { leased: false, reason: "rollout_disabled" } });
    await expectScopedError(
      executeScopedOperation(db, "lease", {
        businessId: BUSINESS_A,
        runKind: "aiflow",
        workerId: WORKER_1
      }),
      403,
      "FORBIDDEN"
    );
  });

  it("maps a duplicate lease to a 409 carrying the existing lease", async () => {
    const existing = leaseRow({ id: "lease-old", worker_id: WORKER_2 });
    const db = fakeDb({
      lease_ai_flow_run: { leased: false, reason: "duplicate_lease", existing_lease: existing }
    });
    const err = await expectScopedError(
      executeScopedOperation(db, "lease", {
        businessId: BUSINESS_A,
        runKind: "aiflow",
        workerId: WORKER_1
      }),
      409,
      "DUPLICATE_LEASE"
    );
    expect((err.data?.existingLease as { id: string } | undefined)?.id).toBe("lease-old");
  });

  it("surfaces a max-attempts refusal with the failed run, not a lease", async () => {
    const db = fakeDb({
      lease_ai_flow_run: {
        leased: false,
        reason: "max_attempts_exceeded",
        run: runJson({ status: "failed", attempt_count: 4 })
      }
    });
    const result = await executeScopedOperation(db, "lease", {
      businessId: BUSINESS_A,
      runKind: "aiflow",
      workerId: WORKER_1
    });
    expect(result.leased).toBe(false);
    expect(result.reason).toBe("max_attempts_exceeded");
    expect(result.run?.status).toBe("failed");
    expect(result.lease).toBeNull();
  });

  it("refuses a lease that names a runId", async () => {
    const db = fakeDb({});
    await expectScopedError(
      executeScopedOperation(db, "lease", {
        businessId: BUSINESS_A,
        runId: RUN_1,
        runKind: "aiflow",
        workerId: WORKER_1
      }),
      400,
      "VALIDATION_ERROR"
    );
    expect(db.calls).toEqual([]);
  });

  it("turns an RPC failure into a plain error for the 500 path", async () => {
    const db = fakeDb({ lease_ai_flow_run: new Error("db down") });
    await expect(
      executeScopedOperation(db, "lease", {
        businessId: BUSINESS_A,
        runKind: "aiflow",
        workerId: WORKER_1
      })
    ).rejects.toThrow("lease_ai_flow_run: db down");
  });
});

describe("heartbeat, complete, and fail result mapping", () => {
  it("maps a heartbeat success to the refreshed lease", async () => {
    const db = fakeDb({
      heartbeat_vps_execution_lease: { ok: true, lease: leaseRow() }
    });
    const result = await executeScopedOperation(
      db,
      "heartbeat",
      { businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow", workerId: WORKER_1 },
      DEFAULT_LEASE_MS
    );
    expect(result.lease?.id).toBe("lease-1");
    expect(db.calls[0].args.p_lease_seconds).toBe(300);
  });

  it("maps heartbeat, complete, and fail without a live lease to a 409", async () => {
    for (const operation of ["heartbeat", "complete", "fail"] as const) {
      const rpc =
        operation === "heartbeat"
          ? "heartbeat_vps_execution_lease"
          : operation === "complete"
            ? "complete_vps_execution_lease"
            : "fail_vps_execution_lease";
      const db = fakeDb({ [rpc]: { ok: false, reason: "no_live_lease" } });
      await expectScopedError(
        executeScopedOperation(db, operation, {
          businessId: BUSINESS_A,
          runId: RUN_1,
          runKind: "aiflow",
          workerId: WORKER_1,
          failureReason: "boom"
        }),
        409,
        "NO_LEASE"
      );
    }
  });

  it("replays a completed run with alreadyDone and no second side effect", async () => {
    const db = fakeDb({
      complete_vps_execution_lease: {
        ok: true,
        alreadyDone: true,
        lease: leaseRow({ status: "completed", completed_at: "2026-10-30T00:01:00.000Z" })
      }
    });
    const result = await executeScopedOperation(db, "complete", {
      businessId: BUSINESS_A,
      runId: RUN_1,
      runKind: "aiflow",
      workerId: WORKER_1
    });
    expect(result.alreadyDone).toBe(true);
    expect(result.lease?.status).toBe("completed");
  });

  it("replays a same-worker fail with alreadyDone", async () => {
    const db = fakeDb({
      fail_vps_execution_lease: {
        ok: true,
        alreadyDone: true,
        lease: leaseRow({ status: "failed", failure_reason: "boom" })
      }
    });
    const result = await executeScopedOperation(db, "fail", {
      businessId: BUSINESS_A,
      runId: RUN_1,
      runKind: "aiflow",
      workerId: WORKER_1,
      failureReason: "boom"
    });
    expect(result.alreadyDone).toBe(true);
    expect(result.lease?.failureReason).toBe("boom");
  });

  it("requires runId for heartbeat, complete, and fail without touching the database", async () => {
    for (const operation of ["heartbeat", "complete", "fail"] as const) {
      const db = fakeDb({});
      await expectScopedError(
        executeScopedOperation(db, operation, {
          businessId: BUSINESS_A,
          runKind: "aiflow",
          workerId: WORKER_1
        }),
        400,
        "VALIDATION_ERROR"
      );
      expect(db.calls).toEqual([]);
    }
  });
});

describe("lease duration configurability", () => {
  it("defaults to 5 minutes and honors VPS_EXECUTION_LEASE_MS", () => {
    expect(DEFAULT_LEASE_MS).toBe(5 * 60 * 1000);
    expect(leaseDurationMs()).toBe(5 * 60 * 1000);
    vi.stubEnv("VPS_EXECUTION_LEASE_MS", "60000");
    expect(leaseDurationMs()).toBe(60000);
    vi.stubEnv("VPS_EXECUTION_LEASE_MS", "not-a-number");
    expect(leaseDurationMs()).toBe(5 * 60 * 1000);
  });
});

describe("scoped authentication", () => {
  const resolveFor = (businessId: string | null) => async () =>
    businessId ? { businessId } : null;

  it("accepts a per-business token for its own business", async () => {
    const result = await authenticateScopedExecution(
      requestWithBearer("token-for-a"),
      BUSINESS_A,
      resolveFor(BUSINESS_A)
    );
    expect(result).toEqual({ ok: true, businessId: BUSINESS_A });
  });

  it("rejects cross-business access: business A's token cannot touch business B's runs", async () => {
    const result = await authenticateScopedExecution(
      requestWithBearer("token-for-a"),
      BUSINESS_B,
      resolveFor(BUSINESS_A)
    );
    expect(result).toEqual({
      ok: false,
      status: 403,
      message: "Token does not belong to this business"
    });
  });

  it("rejects revoked tokens: a resolver returning null is a 401", async () => {
    const result = await authenticateScopedExecution(
      requestWithBearer("revoked-token"),
      BUSINESS_A,
      resolveFor(null)
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(401);
  });

  it("rejects unknown tokens and missing bearers", async () => {
    const unknown = await authenticateScopedExecution(
      requestWithBearer("no-such-token"),
      BUSINESS_A,
      resolveFor(null)
    );
    expect(unknown.ok).toBe(false);
    const missing = await authenticateScopedExecution(
      requestWithBearer(""),
      BUSINESS_A,
      resolveFor(BUSINESS_A)
    );
    expect(missing.ok).toBe(false);
  });

  it("rejects unscoped platform credentials even if a resolver would accept them", async () => {
    vi.stubEnv("ROWBOAT_GATEWAY_TOKEN", "shared-platform-secret");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-role-secret");
    vi.stubEnv("INTERNAL_CRON_SECRET", "cron-secret");
    expect(isPlatformCredential("shared-platform-secret")).toBe(true);
    expect(isPlatformCredential("service-role-secret")).toBe(true);
    expect(isPlatformCredential("cron-secret")).toBe(true);
    expect(isPlatformCredential("token-for-a")).toBe(false);
    // The platform check runs before resolution, so even a resolver that
    // would bind the shared secret to business A cannot authorize it.
    const shared = await authenticateScopedExecution(
      requestWithBearer("shared-platform-secret"),
      BUSINESS_A,
      resolveFor(BUSINESS_A)
    );
    expect(shared).toEqual({
      ok: false,
      status: 401,
      message: "Unscoped platform credential rejected"
    });
    const serviceRole = await authenticateScopedExecution(
      requestWithBearer("service-role-secret"),
      BUSINESS_A,
      resolveFor(BUSINESS_A)
    );
    expect(serviceRole.ok).toBe(false);
    if (!serviceRole.ok) expect(serviceRole.status).toBe(401);
  });
});
