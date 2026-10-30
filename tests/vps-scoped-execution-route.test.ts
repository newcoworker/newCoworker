/**
 * POST /api/internal/vps-execution route shape: zod validation plus the
 * 401, 403, and 409 cases end to end. The lib module is mocked, following
 * the repo's route-test pattern; the lib's own result mapping is proven
 * in tests/vps-scoped-execution-api.test.ts and the SQL in the itest.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/vps/scoped-execution", () => {
  class ScopedExecutionError extends Error {
    code: string;
    status: number;
    data?: Record<string, unknown>;
    constructor(code: string, message: string, status: number, data?: Record<string, unknown>) {
      super(message);
      this.name = "ScopedExecutionError";
      this.code = code;
      this.status = status;
      this.data = data;
    }
  }
  return {
    authenticateScopedExecution: vi.fn(),
    createSupabaseScopedExecutionDb: vi.fn(() => ({})),
    executeScopedOperation: vi.fn(),
    ScopedExecutionError
  };
});

import { POST } from "@/app/api/internal/vps-execution/route";
import {
  authenticateScopedExecution,
  executeScopedOperation,
  ScopedExecutionError
} from "@/lib/vps/scoped-execution";

const BUSINESS_A = "11111111-1111-4111-8111-111111111111";
const RUN_1 = "33333333-3333-4333-8333-333333333333";
const WORKER_1 = "vps-worker-1";

function post(body: Record<string, unknown>, token = "token-for-a"): Request {
  return new Request("http://localhost/api/internal/vps-execution", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

beforeEach(() => {
  vi.mocked(authenticateScopedExecution).mockReset();
  vi.mocked(executeScopedOperation).mockReset();
  vi.mocked(authenticateScopedExecution).mockResolvedValue({
    ok: true,
    businessId: BUSINESS_A
  });
});

describe("POST /api/internal/vps-execution validation", () => {
  it("rejects a non-uuid businessId with a 400", async () => {
    const res = await POST(post({ businessId: "not-a-uuid", operation: "lease", workerId: WORKER_1 }));
    expect(res.status).toBe(400);
    expect(executeScopedOperation).not.toHaveBeenCalled();
  });

  it("rejects the old separate claim operation with a 400", async () => {
    const res = await POST(
      post({ businessId: BUSINESS_A, runId: RUN_1, operation: "claim", workerId: WORKER_1 })
    );
    expect(res.status).toBe(400);
  });

  it("rejects a missing workerId with a 400", async () => {
    const res = await POST(post({ businessId: BUSINESS_A, operation: "lease" }));
    expect(res.status).toBe(400);
  });

  it("rejects a fail without failureReason with a 400", async () => {
    const res = await POST(
      post({ businessId: BUSINESS_A, runId: RUN_1, operation: "fail", workerId: WORKER_1 })
    );
    expect(res.status).toBe(400);
  });

  it("rejects a lease that names a runId with a 400", async () => {
    const res = await POST(
      post({ businessId: BUSINESS_A, runId: RUN_1, operation: "lease", workerId: WORKER_1 })
    );
    expect(res.status).toBe(400);
    expect(executeScopedOperation).not.toHaveBeenCalled();
  });

  it("rejects a complete without runId with a 400", async () => {
    const res = await POST(post({ businessId: BUSINESS_A, operation: "complete", workerId: WORKER_1 }));
    expect(res.status).toBe(400);
  });
});

describe("POST /api/internal/vps-execution auth and status mapping", () => {
  it("returns 401 when auth fails and never touches the executor", async () => {
    vi.mocked(authenticateScopedExecution).mockResolvedValue({
      ok: false,
      status: 401,
      message: "Missing bearer token"
    });
    const res = await POST(post({ businessId: BUSINESS_A, operation: "lease", workerId: WORKER_1 }));
    expect(res.status).toBe(401);
    expect(executeScopedOperation).not.toHaveBeenCalled();
  });

  it("returns 403 when the token belongs to another business", async () => {
    vi.mocked(authenticateScopedExecution).mockResolvedValue({
      ok: false,
      status: 403,
      message: "Token does not belong to this business"
    });
    const res = await POST(post({ businessId: BUSINESS_A, operation: "lease", workerId: WORKER_1 }));
    expect(res.status).toBe(403);
  });

  it("returns 200 with the lease and run on a successful lease", async () => {
    vi.mocked(executeScopedOperation).mockResolvedValue({
      lease: {
        id: "lease-1",
        businessId: BUSINESS_A,
        runId: RUN_1,
        runKind: "aiflow",
        workerId: WORKER_1,
        status: "claimed",
        leasedAt: "2026-10-30T00:00:00.000Z",
        leaseExpiresAt: "2026-10-30T00:05:00.000Z",
        claimedAt: "2026-10-30T00:00:00.000Z",
        lastHeartbeatAt: "2026-10-30T00:00:00.000Z",
        completedAt: null,
        failedAt: null,
        failureReason: null
      },
      run: { id: RUN_1, status: "running", attemptCount: 1, maxAttempts: 3 },
      leased: true
    });
    const res = await POST(post({ businessId: BUSINESS_A, operation: "lease", workerId: WORKER_1 }));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.leased).toBe(true);
    expect(body.data.runId).toBe(RUN_1);
  });

  it("returns 200 with leased false on an empty queue", async () => {
    vi.mocked(executeScopedOperation).mockResolvedValue({
      lease: null,
      run: null,
      leased: false,
      reason: "no_queued_runs"
    });
    const res = await POST(post({ businessId: BUSINESS_A, operation: "lease", workerId: WORKER_1 }));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.leased).toBe(false);
    expect(body.data.reason).toBe("no_queued_runs");
  });

  it("returns 403 when the rollout flag is off", async () => {
    vi.mocked(executeScopedOperation).mockRejectedValue(
      new ScopedExecutionError("FORBIDDEN", "Scoped execution is not enabled for this business", 403)
    );
    const res = await POST(post({ businessId: BUSINESS_A, operation: "lease", workerId: WORKER_1 }));
    expect(res.status).toBe(403);
  });

  it("returns 409 when no live lease matches", async () => {
    vi.mocked(executeScopedOperation).mockRejectedValue(
      new ScopedExecutionError("NO_LEASE", "No live lease for this run; cannot complete it", 409)
    );
    const res = await POST(
      post({ businessId: BUSINESS_A, runId: RUN_1, operation: "complete", workerId: WORKER_1 })
    );
    expect(res.status).toBe(409);
  });

  it("returns 409 carrying the existing lease on a duplicate lease", async () => {
    vi.mocked(executeScopedOperation).mockRejectedValue(
      new ScopedExecutionError("DUPLICATE_LEASE", "An active lease already exists for this run", 409, {
        existingLease: { id: "lease-old" }
      })
    );
    const res = await POST(post({ businessId: BUSINESS_A, operation: "lease", workerId: WORKER_1 }));
    const body = await res.json();
    expect(res.status).toBe(409);
    expect(body.data.existingLease.id).toBe("lease-old");
  });

  it("returns 500 when the executor throws unexpectedly", async () => {
    vi.mocked(executeScopedOperation).mockRejectedValue(new Error("db down"));
    const res = await POST(post({ businessId: BUSINESS_A, operation: "lease", workerId: WORKER_1 }));
    expect(res.status).toBe(500);
  });
});
