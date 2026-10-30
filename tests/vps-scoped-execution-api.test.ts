/**
 * Scoped per-business execution API (PR 5): lease, claim, heartbeat,
 * complete, fail, plus the per-business-only auth rule.
 *
 * The core is tested against the in-memory store, so every lease-state
 * transition is proven without a database. Auth is tested through
 * authenticateScopedExecution with an injected resolver, so the
 * cross-business, revoked-token, and platform-credential rejections are
 * proven without a database either. The route itself is a thin wrapper
 * over these two pieces (zod body, auth, then executeScopedOperation).
 */

import { describe, expect, it, vi, afterEach } from "vitest";
import {
  authenticateScopedExecution,
  createMemoryExecutionLeaseStore,
  executeScopedOperation,
  isPlatformCredential,
  leaseDurationMs,
  DEFAULT_LEASE_MS,
  ScopedExecutionError
} from "@/lib/vps/scoped-execution";

const BUSINESS_A = "11111111-1111-4111-8111-111111111111";
const BUSINESS_B = "22222222-2222-4222-8222-222222222222";
const RUN_1 = "33333333-3333-4333-8333-333333333333";
const RUN_2 = "44444444-4444-4444-8444-444444444444";

const T0 = new Date("2026-10-30T00:00:00.000Z");
const plus = (base: Date, ms: number) => new Date(base.getTime() + ms);

function requestWithBearer(token: string): Request {
  return new Request("http://localhost/api/internal/vps-execution", {
    method: "POST",
    headers: token ? { authorization: `Bearer ${token}` } : {}
  });
}

async function expectConflict(
  promise: Promise<unknown>,
  code: string
): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ScopedExecutionError);
    expect((err as ScopedExecutionError).status).toBe(409);
  }
}

describe("lease", () => {
  it("issues a lease that expires at now plus the lease duration", async () => {
    const store = createMemoryExecutionLeaseStore();
    const { lease } = await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A,
      runId: RUN_1,
      runKind: "aiflow"
    }, T0, DEFAULT_LEASE_MS);
    expect(lease.status).toBe("leased");
    expect(lease.businessId).toBe(BUSINESS_A);
    expect(lease.runId).toBe(RUN_1);
    expect(lease.leaseExpiresAt).toBe(plus(T0, DEFAULT_LEASE_MS).toISOString());
  });

  it("replays an existing live lease instead of issuing a second one", async () => {
    const store = createMemoryExecutionLeaseStore();
    const first = await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, T0, DEFAULT_LEASE_MS);
    const second = await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, plus(T0, 1000), DEFAULT_LEASE_MS);
    expect(second.lease.id).toBe(first.lease.id);
    expect(second.alreadyDone).toBe(true);
  });

  it("an expired lease frees the run for a fresh re-lease", async () => {
    const store = createMemoryExecutionLeaseStore();
    const first = await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, T0, DEFAULT_LEASE_MS);
    const second = await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, plus(T0, DEFAULT_LEASE_MS + 1), DEFAULT_LEASE_MS);
    expect(second.lease.id).not.toBe(first.lease.id);
    expect(second.lease.status).toBe("leased");
    expect(second.alreadyDone).toBeUndefined();
  });

  it("refuses to lease an already completed run", async () => {
    const store = createMemoryExecutionLeaseStore();
    await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, T0, DEFAULT_LEASE_MS);
    await executeScopedOperation(store, "complete", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, plus(T0, 1000));
    await expectConflict(
      executeScopedOperation(store, "lease", {
        businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
      }, plus(T0, 2000), DEFAULT_LEASE_MS),
      "RUN_COMPLETED"
    );
  });

  it("allows a re-lease after a failure, so a failed run can retry", async () => {
    const store = createMemoryExecutionLeaseStore();
    await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, T0, DEFAULT_LEASE_MS);
    await executeScopedOperation(store, "fail", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow", failureReason: "boom"
    }, plus(T0, 1000));
    const retry = await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, plus(T0, 2000), DEFAULT_LEASE_MS);
    expect(retry.lease.status).toBe("leased");
  });
});

describe("claim", () => {
  it("claims only under a valid lease for the same business", async () => {
    const store = createMemoryExecutionLeaseStore();
    await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, T0, DEFAULT_LEASE_MS);
    // Business B holds no lease for this run, so its claim fails even
    // though a lease exists for business A.
    await expectConflict(
      executeScopedOperation(store, "claim", {
        businessId: BUSINESS_B, runId: RUN_1, runKind: "aiflow"
      }, plus(T0, 1000), DEFAULT_LEASE_MS),
      "NO_LEASE"
    );
    const claimed = await executeScopedOperation(store, "claim", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, plus(T0, 1000), DEFAULT_LEASE_MS);
    expect(claimed.lease.status).toBe("claimed");
    expect(claimed.lease.claimedAt).toBe(plus(T0, 1000).toISOString());
  });

  it("refuses a claim with no lease at all, and a claim under an expired lease", async () => {
    const store = createMemoryExecutionLeaseStore();
    await expectConflict(
      executeScopedOperation(store, "claim", {
        businessId: BUSINESS_A, runId: RUN_2, runKind: "aiflow"
      }, T0, DEFAULT_LEASE_MS),
      "NO_LEASE"
    );
    await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, T0, DEFAULT_LEASE_MS);
    await expectConflict(
      executeScopedOperation(store, "claim", {
        businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
      }, plus(T0, DEFAULT_LEASE_MS + 1), DEFAULT_LEASE_MS),
      "NO_LEASE"
    );
    // The expired lease was flipped to expired, so the run is free again.
    const reLeased = await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, plus(T0, DEFAULT_LEASE_MS + 2), DEFAULT_LEASE_MS);
    expect(reLeased.lease.status).toBe("leased");
  });

  it("replays an already claimed run instead of double-claiming", async () => {
    const store = createMemoryExecutionLeaseStore();
    await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, T0, DEFAULT_LEASE_MS);
    const first = await executeScopedOperation(store, "claim", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, plus(T0, 1000), DEFAULT_LEASE_MS);
    const second = await executeScopedOperation(store, "claim", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, plus(T0, 2000), DEFAULT_LEASE_MS);
    expect(second.lease.id).toBe(first.lease.id);
    expect(second.alreadyDone).toBe(true);
  });
});

describe("heartbeat", () => {
  it("refreshes liveness to now plus the lease duration", async () => {
    const store = createMemoryExecutionLeaseStore();
    await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, T0, DEFAULT_LEASE_MS);
    await executeScopedOperation(store, "claim", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, plus(T0, 1000), DEFAULT_LEASE_MS);
    const beatAt = plus(T0, 4 * 60 * 1000);
    const { lease } = await executeScopedOperation(store, "heartbeat", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, beatAt, DEFAULT_LEASE_MS);
    expect(lease.lastHeartbeatAt).toBe(beatAt.toISOString());
    expect(lease.leaseExpiresAt).toBe(plus(beatAt, DEFAULT_LEASE_MS).toISOString());
  });

  it("a lapsed heartbeat expires the lease and frees the run", async () => {
    const store = createMemoryExecutionLeaseStore();
    await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, T0, DEFAULT_LEASE_MS);
    await executeScopedOperation(store, "claim", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, plus(T0, 1000), DEFAULT_LEASE_MS);
    // Past the claim-refreshed expiry, with no heartbeat in between.
    await expectConflict(
      executeScopedOperation(store, "heartbeat", {
        businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
      }, plus(T0, 1000 + DEFAULT_LEASE_MS + 1), DEFAULT_LEASE_MS),
      "NO_LEASE"
    );
    const reLeased = await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, plus(T0, 1000 + DEFAULT_LEASE_MS + 2), DEFAULT_LEASE_MS);
    expect(reLeased.lease.status).toBe("leased");
  });
});

describe("complete", () => {
  it("is idempotent: a second complete succeeds with no double side effects", async () => {
    const store = createMemoryExecutionLeaseStore();
    await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, T0, DEFAULT_LEASE_MS);
    await executeScopedOperation(store, "claim", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, plus(T0, 1000), DEFAULT_LEASE_MS);
    const first = await executeScopedOperation(store, "complete", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, plus(T0, 2000));
    const second = await executeScopedOperation(store, "complete", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, plus(T0, 3000));
    expect(second.lease.id).toBe(first.lease.id);
    expect(second.lease.status).toBe("completed");
    expect(second.lease.completedAt).toBe(first.lease.completedAt);
    expect(second.alreadyDone).toBe(true);
  });

  it("refuses to complete a run with no live lease", async () => {
    const store = createMemoryExecutionLeaseStore();
    await expectConflict(
      executeScopedOperation(store, "complete", {
        businessId: BUSINESS_A, runId: RUN_2, runKind: "aiflow"
      }, T0),
      "NO_LEASE"
    );
  });
});

describe("fail", () => {
  it("records the failure reason on the lease", async () => {
    const store = createMemoryExecutionLeaseStore();
    await executeScopedOperation(store, "lease", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow"
    }, T0, DEFAULT_LEASE_MS);
    const { lease } = await executeScopedOperation(store, "fail", {
      businessId: BUSINESS_A, runId: RUN_1, runKind: "aiflow",
      failureReason: "provider timeout on step 3"
    }, plus(T0, 1000));
    expect(lease.status).toBe("failed");
    expect(lease.failureReason).toBe("provider timeout on step 3");
    expect(lease.failedAt).toBe(plus(T0, 1000).toISOString());
  });
});

describe("lease duration configurability", () => {
  afterEach(() => {
    delete process.env.VPS_EXECUTION_LEASE_MS;
    vi.unstubAllEnvs();
  });

  it("defaults to 5 minutes and honors VPS_EXECUTION_LEASE_MS", () => {
    delete process.env.VPS_EXECUTION_LEASE_MS;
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
    vi.unstubAllEnvs();
  });
});
