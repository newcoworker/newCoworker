import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const afterCallbacks: Array<() => Promise<void> | void> = [];

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    after: (cb: () => Promise<void> | void) => {
      afterCallbacks.push(cb);
    }
  };
});

async function flushAfterCallbacks(): Promise<void> {
  while (afterCallbacks.length > 0) {
    const cb = afterCallbacks.shift();
    if (cb) await cb();
  }
}

vi.mock("@/lib/auth", () => ({ requireAdmin: vi.fn() }));
vi.mock("@/lib/db/businesses", () => ({ getBusiness: vi.fn() }));
vi.mock("@/lib/db/subscriptions", () => ({
  getSubscription: vi.fn(),
  updateSubscription: vi.fn(),
  listSubscriptionTiersForBusiness: vi.fn()
}));
vi.mock("@/lib/db/vps-ssh-keys", () => ({ getActiveVpsSshKey: vi.fn() }));
vi.mock("@/lib/db/vps-migration-locks", () => ({
  tryClaimVpsMigration: vi.fn(),
  releaseVpsMigrationLock: vi.fn()
}));
vi.mock("@/lib/db/vps-inventory", () => ({
  listVpsInventoryForBusiness: vi.fn(),
  releaseVpsToPool: vi.fn(),
  markVpsNeverRenew: vi.fn()
}));
vi.mock("@/lib/provisioning/jobs", () => ({ getProvisioningJob: vi.fn() }));
vi.mock("@/lib/hostinger/data-migration", () => ({
  backupBusinessData: vi.fn(),
  restoreBusinessData: vi.fn()
}));
vi.mock("@/lib/hostinger/client", () => ({
  DEFAULT_HOSTINGER_BASE_URL: "https://api.hostinger.com",
  HostingerClient: class {}
}));
vi.mock("@/lib/provisioning/orchestrate", () => ({ orchestrateProvisioning: vi.fn() }));
vi.mock("@/lib/email/ops-notify", () => ({ sendOpsHardwareMigrationEmail: vi.fn() }));
vi.mock("@/lib/vps/term-renewal-retry", () => ({
  assessTermRenewalRetry: vi.fn(),
  retryFailedTermRenewal: vi.fn()
}));

import { POST } from "@/app/api/admin/vps/[businessId]/retry-term-renewal/route";
import { requireAdmin } from "@/lib/auth";
import { getBusiness } from "@/lib/db/businesses";
import { listSubscriptionTiersForBusiness } from "@/lib/db/subscriptions";
import { listVpsInventoryForBusiness } from "@/lib/db/vps-inventory";
import { getProvisioningJob } from "@/lib/provisioning/jobs";
import { tryClaimVpsMigration, releaseVpsMigrationLock } from "@/lib/db/vps-migration-locks";
import { sendOpsHardwareMigrationEmail } from "@/lib/email/ops-notify";
import {
  assessTermRenewalRetry,
  retryFailedTermRenewal
} from "@/lib/vps/term-renewal-retry";

const BIZ = "11111111-1111-4111-8111-111111111111";

function makeRequest(): Request {
  return new Request(`http://localhost/api/admin/vps/${BIZ}/retry-term-renewal`, {
    method: "POST"
  });
}

function makeCtx(businessId: string = BIZ) {
  return { params: Promise.resolve({ businessId }) };
}

const ready = {
  ok: true as const,
  businessName: "BA Fitness",
  vpsSize: "kvm2" as const,
  fromSize: "kvm2" as const,
  hostingerTerm: "2y" as const,
  servingVmId: 1800985,
  billingSubscriptionId: "hbs-old",
  adoptVmId: null
};

describe("POST /api/admin/vps/:businessId/retry-term-renewal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    afterCallbacks.length = 0;
    vi.mocked(requireAdmin).mockResolvedValue({
      userId: "admin-1",
      email: "admin@example.com",
      isAdmin: true
    } as never);
    vi.mocked(assessTermRenewalRetry).mockResolvedValue(ready);
    vi.mocked(tryClaimVpsMigration).mockResolvedValue(true);
    vi.mocked(releaseVpsMigrationLock).mockResolvedValue(undefined);
    vi.mocked(retryFailedTermRenewal).mockResolvedValue({ ok: true, detail: "done" });
  });

  it("accepts with 202 and retries only that business in the background", async () => {
    const res = await POST(makeRequest(), makeCtx());
    expect(res.status).toBe(202);
    const json = await res.json();
    expect(json.data).toEqual({
      accepted: true,
      businessId: BIZ,
      fromSize: "kvm2",
      toSize: "kvm2"
    });
    expect(retryFailedTermRenewal).not.toHaveBeenCalled();
    expect(tryClaimVpsMigration).toHaveBeenCalledWith(BIZ, "admin@example.com", "kvm2");

    await flushAfterCallbacks();
    expect(assessTermRenewalRetry).toHaveBeenCalledWith(BIZ, expect.any(Object));
    expect(retryFailedTermRenewal).toHaveBeenCalledWith(
      {
        businessId: BIZ,
        requestedBy: "admin@example.com",
        budgetStartedAtMs: expect.any(Number)
      },
      expect.any(Object)
    );
    const assessDeps = vi.mocked(assessTermRenewalRetry).mock.calls[0]?.[1];
    const retryDeps = vi.mocked(retryFailedTermRenewal).mock.calls[0]?.[1];
    expect(retryDeps).toBe(assessDeps);
    expect(retryDeps).not.toHaveProperty("listBusinesses");
    expect(retryDeps?.getProvisioningJob).toBe(getProvisioningJob);
    expect(retryDeps?.listInventoryForBusiness).toBe(listVpsInventoryForBusiness);
    expect(retryDeps?.listSubscriptionTiers).toBe(listSubscriptionTiersForBusiness);
    expect(retryDeps?.getBusiness).toBe(getBusiness);
    expect(releaseVpsMigrationLock).toHaveBeenCalledWith(BIZ);
  });

  it("falls back to the admin user id when the session has no email", async () => {
    vi.mocked(requireAdmin).mockResolvedValue({
      userId: "admin-1",
      email: null,
      isAdmin: true
    } as never);
    const res = await POST(makeRequest(), makeCtx());
    expect(res.status).toBe(202);
    await flushAfterCallbacks();
    expect(retryFailedTermRenewal).toHaveBeenCalledWith(
      expect.objectContaining({ requestedBy: "admin-1" }),
      expect.any(Object)
    );
  });

  it("409s a conflict and does not claim or dispatch", async () => {
    vi.mocked(assessTermRenewalRetry).mockResolvedValue({
      ok: false,
      detail: "latest provisioning job status is succeeded, not failed",
      businessName: null,
      httpStatus: "conflict"
    });
    const res = await POST(makeRequest(), makeCtx());
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error.message).toContain("not failed");
    expect(afterCallbacks).toHaveLength(0);
    expect(tryClaimVpsMigration).not.toHaveBeenCalled();
    expect(retryFailedTermRenewal).not.toHaveBeenCalled();
  });

  it("404s when the business does not exist", async () => {
    vi.mocked(assessTermRenewalRetry).mockResolvedValue({
      ok: false,
      detail: "business not found",
      businessName: null,
      httpStatus: "not_found"
    });
    const res = await POST(makeRequest(), makeCtx());
    expect(res.status).toBe(404);
    expect(afterCallbacks).toHaveLength(0);
  });

  it("409s when a migration is already in flight and never dispatches", async () => {
    vi.mocked(tryClaimVpsMigration).mockResolvedValue(false);
    const res = await POST(makeRequest(), makeCtx());
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error.message).toContain("already in flight");
    expect(afterCallbacks).toHaveLength(0);
    expect(releaseVpsMigrationLock).not.toHaveBeenCalled();
    expect(retryFailedTermRenewal).not.toHaveBeenCalled();
  });

  it("releases the lease after a background failure outcome", async () => {
    vi.mocked(retryFailedTermRenewal).mockResolvedValue({
      ok: false,
      detail: "provisioning failed: Payment failed: old box untouched and still renewing"
    });
    const res = await POST(makeRequest(), makeCtx());
    expect(res.status).toBe(202);
    await flushAfterCallbacks();
    expect(releaseVpsMigrationLock).toHaveBeenCalledWith(BIZ);
  });

  it("releases the lease when the background retry crashes, and emails the crash", async () => {
    vi.mocked(retryFailedTermRenewal).mockRejectedValue(new Error("boom"));
    const res = await POST(makeRequest(), makeCtx());
    expect(res.status).toBe(202);
    await flushAfterCallbacks();
    expect(releaseVpsMigrationLock).toHaveBeenCalledWith(BIZ);
    expect(sendOpsHardwareMigrationEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "failed",
        businessId: BIZ,
        detail: expect.stringContaining("boom")
      })
    );
  });

  it("reports a non-Error crash and survives a failed lock release", async () => {
    vi.mocked(retryFailedTermRenewal).mockRejectedValue("string crash");
    vi.mocked(releaseVpsMigrationLock).mockRejectedValue(new Error("release down"));
    const res = await POST(makeRequest(), makeCtx());
    expect(res.status).toBe(202);
    await flushAfterCallbacks();
    expect(sendOpsHardwareMigrationEmail).toHaveBeenCalledWith(
      expect.objectContaining({ detail: expect.stringContaining("string crash") })
    );
    expect(releaseVpsMigrationLock).toHaveBeenCalledWith(BIZ);
  });

  it("stringifies a non-Error lock release failure", async () => {
    vi.mocked(releaseVpsMigrationLock).mockRejectedValue("release down");
    const res = await POST(makeRequest(), makeCtx());
    expect(res.status).toBe(202);
    await flushAfterCallbacks();
    expect(releaseVpsMigrationLock).toHaveBeenCalledWith(BIZ);
  });

  it("403s non-admin sessions", async () => {
    vi.mocked(requireAdmin).mockRejectedValue(
      Object.assign(new Error("Admin access required"), { status: 403 })
    );
    const res = await POST(makeRequest(), makeCtx());
    expect(res.status).toBe(403);
  });

  it("validates the businessId param", async () => {
    const res = await POST(makeRequest(), makeCtx("not-a-uuid"));
    expect(res.status).toBe(400);
  });

  it("does not import a fleet business list, and the hardware panel posts here", () => {
    const route = readFileSync(
      join(
        process.cwd(),
        "src",
        "app",
        "api",
        "admin",
        "vps",
        "[businessId]",
        "retry-term-renewal",
        "route.ts"
      ),
      "utf8"
    );
    expect(route).not.toContain("listBusinesses");
    expect(route).toMatch(/maxDuration\s*=\s*1800/);

    const panel = readFileSync(
      join(process.cwd(), "src", "components", "admin", "HardwareSizePanel.tsx"),
      "utf8"
    );
    expect(panel).toContain("Retry failed term-renewal migration");
    expect(panel).toContain("/retry-term-renewal");
  });
});
