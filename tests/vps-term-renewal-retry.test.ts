import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}));

import { logger } from "@/lib/logger";
import type { BusinessRow } from "@/lib/db/businesses";
import type { SubscriptionRow } from "@/lib/db/subscriptions";
import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";
import {
  assessTermRenewalRetry,
  retryFailedTermRenewal,
  type TermRenewalRetryDeps
} from "@/lib/vps/term-renewal-retry";

const BIZ = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-10-17T12:00:00.000Z");
const ENQUEUED = "2026-10-17T11:05:00.000Z";
const OLD_ACQUIRED = "2026-09-18T18:11:00.000Z";
const BEFORE_ENQUEUE = "2026-10-17T10:00:00.000Z";
const AFTER_ENQUEUE = "2026-10-17T11:06:00.000Z";
const PAID_THROUGH = "2026-10-18T18:11:00.000Z";

type Job = Awaited<ReturnType<TermRenewalRetryDeps["getProvisioningJob"]>>;
type Box = Awaited<ReturnType<TermRenewalRetryDeps["listInventoryForBusiness"]>>[number];

function biz(overrides: Partial<BusinessRow> = {}): BusinessRow {
  return {
    id: BIZ,
    name: "BA Fitness",
    owner_email: "owner@example.com",
    tier: "standard",
    status: "online",
    hostinger_vps_id: "1800985",
    vps_provider: "hostinger",
    vps_size: "kvm2",
    vps_size_override: null,
    data_residency_mode: "supabase",
    created_at: "2026-06-01T00:00:00.000Z",
    ...overrides
  } as BusinessRow;
}

function sub(overrides: Partial<SubscriptionRow> = {}): SubscriptionRow {
  return {
    id: "sub-1",
    business_id: BIZ,
    status: "active",
    billing_period: "biennial",
    hostinger_billing_subscription_id: "hbs-old",
    ...overrides
  } as SubscriptionRow;
}

function job(overrides: Partial<NonNullable<Job>> = {}): NonNullable<Job> {
  return {
    business_id: BIZ,
    purpose: "term_renewal",
    status: "failed",
    enqueued_at: ENQUEUED,
    ...overrides
  };
}

function box(overrides: Partial<Box> = {}): Box {
  return {
    vm_id: 1800985,
    acquired_at: OLD_ACQUIRED,
    assigned_business_id: BIZ,
    notes: null,
    ...overrides
  };
}

function makeDeps(overrides: Partial<TermRenewalRetryDeps> = {}): {
  deps: TermRenewalRetryDeps;
  traps: Record<string, ReturnType<typeof vi.fn>>;
} {
  const traps = {
    listBusinesses: vi.fn(),
    listBusinessIdsWithLiveSubscription: vi.fn(),
    listSubscriptionsByBusinessIds: vi.fn(),
    listCatalog: vi.fn()
  };
  const deps = {
    getProvisioningJob: vi.fn(async () => job()),
    listInventoryForBusiness: vi.fn(async () => [
      box(),
      box({
        vm_id: 777,
        acquired_at: AFTER_ENQUEUE,
        assigned_business_id: OTHER,
        notes: "pooled spare"
      })
    ]),
    listSubscriptionTiers: vi.fn(async () => []),
    getBusiness: vi.fn(async () => biz()),
    getSubscription: vi.fn(async () => sub()),
    updateSubscription: vi.fn(async () => ({})),
    getActiveVpsSshKey: vi.fn(async () => ({
      id: "key-1",
      private_key_pem: "PEM",
      public_key: "pub",
      ssh_username: "root"
    })),
    retireVpsSshKeysForVps: vi.fn(async () => 1),
    hostinger: {
      getVirtualMachine: vi.fn(async (id: number) => ({
        id,
        state: "running",
        plan: "KVM 2",
        ipv4: [{ id: 1, address: "1.2.3.4" }],
        subscription_id: "hbs-old"
      })),
      createSnapshot: vi.fn(async () => ({})),
      stopVirtualMachine: vi.fn(async () => ({})),
      listBillingSubscriptions: vi.fn(async () => [
        { id: "hbs-old", expires_at: PAID_THROUGH, resource_id: "1800985" },
        { id: "hbs-new", resource_id: "1900001" }
      ]),
      disableBillingAutoRenewal: vi.fn(async () => ({}))
    },
    backupBusinessData: vi.fn(async () => ({
      storagePath: "backups/biz.tgz",
      sizeBytes: 100,
      sha256: "abc"
    })),
    restoreBusinessData: vi.fn(async () => ({})),
    orchestrateProvisioning: vi.fn(async () => ({
      vpsId: "1900001",
      hostingerBillingSubscriptionId: "hbs-new",
      deploySucceeded: true
    })),
    enqueueProvisioningJob: vi.fn(async () => undefined),
    runProvisioningJob: vi.fn(async (provisionJob, jobDeps) => {
      const tier =
        provisionJob.tier === "starter" || provisionJob.tier === "enterprise"
          ? provisionJob.tier
          : "standard";
      const period =
        provisionJob.billing_period === "monthly" ||
        provisionJob.billing_period === "annual" ||
        provisionJob.billing_period === "biennial"
          ? provisionJob.billing_period
          : null;
      const term =
        provisionJob.hostinger_term === "1m" ||
        provisionJob.hostinger_term === "1y" ||
        provisionJob.hostinger_term === "2y"
          ? provisionJob.hostinger_term
          : null;
      const out = await jobDeps.orchestrate({
        businessId: provisionJob.business_id,
        tier,
        vpsSize: provisionJob.vps_size,
        billingPeriod: period,
        hostingerTerm: term,
        skipPoolAdopt: true,
        suppressOwnerNotify: true
      });
      return {
        hostingerBillingSubscriptionId: out.hostingerBillingSubscriptionId,
        vpsId: out.vpsId ?? "1900001",
        deploySucceeded: out.deploySucceeded
      };
    }),
    markProvisioningJobOutcome: vi.fn(async () => undefined),
    // Hermetic defaults for the resumable migration's persisted state:
    // without these the migrate body calls the production progress readers
    // and hits the real Supabase client (KYP state machine, Nov 27 2026).
    recordProgress: vi.fn(async () => ({}) as never),
    getLatestMigrationStatus: vi.fn(async () => null),
    getLatestProvisioningStatus: vi.fn(async () => null),
    renewVpsMigrationLock: vi.fn(async () => true),
    sendOwnerDecisionEmail: vi.fn(async () => undefined),
    // The verify phase's recovery probe must confirm the new box, the same
    // deploy-complete stub the term-renewal harness uses.
    tryRecoverDeployCompleteNewBox: vi.fn(async () => ({
      vpsId: "1900001",
      hostingerBillingSubscriptionId: "hbs-new"
    })),
    releaseVpsToPool: vi.fn(async () => "pooled" as const),
    markVpsNeverRenew: vi.fn(async () => undefined),
    sendOpsEmail: vi.fn(async () => undefined),
    ...overrides
  };
  Object.assign(deps, traps);
  return { deps: deps as TermRenewalRetryDeps, traps };
}

function expectOnlyTenant(deps: TermRenewalRetryDeps, businessId: string): void {
  const readers = [
    deps.getProvisioningJob,
    deps.listInventoryForBusiness,
    deps.listSubscriptionTiers,
    deps.getBusiness,
    deps.getSubscription
  ];
  for (const reader of readers) {
    for (const call of vi.mocked(reader).mock.calls) {
      expect(call[0]).toBe(businessId);
    }
  }
  for (const call of vi.mocked(deps.enqueueProvisioningJob!).mock.calls) {
    expect(call[0]?.businessId).toBe(businessId);
  }
  for (const call of vi.mocked(deps.orchestrateProvisioning).mock.calls) {
    expect(call[0]?.businessId).toBe(businessId);
  }
}

function expectNoFleetScan(traps: Record<string, ReturnType<typeof vi.fn>>): void {
  for (const [name, fn] of Object.entries(traps)) {
    expect(fn, name).not.toHaveBeenCalled();
  }
}

function expectNoPurchase(deps: TermRenewalRetryDeps): void {
  expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
  expect(deps.enqueueProvisioningJob).not.toHaveBeenCalled();
  expect(deps.hostinger.stopVirtualMachine).not.toHaveBeenCalled();
  expect(deps.hostinger.disableBillingAutoRenewal).not.toHaveBeenCalled();
  expect(deps.releaseVpsToPool).not.toHaveBeenCalled();
  expect(deps.markVpsNeverRenew).not.toHaveBeenCalled();
}

describe("term-renewal retry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("retries a failed term_renewal for that tenant only", async () => {
    const { deps, traps } = makeDeps();
    const assessment = await assessTermRenewalRetry(BIZ, deps, { now: NOW });
    expect(assessment).toMatchObject({
      ok: true,
      businessName: "BA Fitness",
      vpsSize: "kvm2",
      fromSize: "kvm2",
      hostingerTerm: "2y",
      servingVmId: 1800985,
      billingSubscriptionId: "hbs-old",
      adoptVmId: null
    });

    const result = await retryFailedTermRenewal(
      {
        businessId: BIZ,
        requestedBy: "admin@example.com",
        budgetStartedAtMs: 1_700_000_000_000,
        now: NOW
      },
      deps
    );
    expect(result.ok).toBe(true);
    expect(deps.enqueueProvisioningJob).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        purpose: "term_renewal",
        hostingerTerm: "2y",
        skipPoolAdopt: true,
        suppressOwnerNotify: true
      })
    );
    expect(deps.orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        hostingerTerm: "2y",
        skipPoolAdopt: true,
        adoptVmId: null,
        deployBudgetStartedAtMs: 1_700_000_000_000
      })
    );
    expect(deps.releaseVpsToPool).toHaveBeenCalledWith(
      expect.objectContaining({ vmId: 1800985, expiresAt: PAID_THROUGH })
    );
    expect(deps.hostinger.stopVirtualMachine).toHaveBeenCalledWith(1800985);
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "started",
        businessId: BIZ,
        detail: expect.stringContaining("purchase cooldown is bypassed")
      })
    );
    expectOnlyTenant(deps, BIZ);
    expectNoFleetScan(traps);
    expect(vi.mocked(deps.getProvisioningJob).mock.calls).toEqual([[BIZ], [BIZ]]);
    expect(vi.mocked(deps.listInventoryForBusiness).mock.calls).toEqual([[BIZ], [BIZ]]);
  });

  it("uses the current clock and route budget when the caller omits them", async () => {
    const nowMs = Date.now();
    const { deps, traps } = makeDeps({
      getProvisioningJob: vi.fn(async () =>
        job({ enqueued_at: new Date(nowMs - 60 * 60 * 1000).toISOString() })
      ),
      listInventoryForBusiness: vi.fn(async () => [
        box({ acquired_at: new Date(nowMs - 40 * 24 * 60 * 60 * 1000).toISOString() })
      ])
    });
    const result = await retryFailedTermRenewal(
      { businessId: BIZ, requestedBy: "admin@example.com" },
      deps
    );
    expect(result.ok).toBe(true);
    expectOnlyTenant(deps, BIZ);
    expectNoFleetScan(traps);
  });

  it("refuses when there is no provisioning job", async () => {
    const { deps } = makeDeps({ getProvisioningJob: vi.fn(async () => null) });
    const assessment = await assessTermRenewalRetry(BIZ, deps, { now: NOW });
    expect(assessment).toMatchObject({
      ok: false,
      httpStatus: "conflict",
      businessName: null,
      detail: "no provisioning job for this business"
    });
    const result = await retryFailedTermRenewal(
      { businessId: BIZ, requestedBy: "admin@example.com", now: NOW },
      deps
    );
    expect(result).toEqual({ ok: false, detail: "no provisioning job for this business" });
    expectNoPurchase(deps);
    expect(deps.listInventoryForBusiness).not.toHaveBeenCalled();
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({ businessName: BIZ, phase: "failed" })
    );
  });

  it("does not follow a job row that belongs to someone else", async () => {
    const { deps } = makeDeps({
      getProvisioningJob: vi.fn(async () => job({ business_id: OTHER }))
    });
    const assessment = await assessTermRenewalRetry(BIZ, deps, { now: NOW });
    expect(assessment.ok).toBe(false);
    if (!assessment.ok) {
      expect(assessment.detail).toContain("different business");
      expect(assessment.httpStatus).toBe("conflict");
    }
    const result = await retryFailedTermRenewal(
      { businessId: BIZ, requestedBy: "admin@example.com", now: NOW },
      deps
    );
    expect(result.ok).toBe(false);
    expectNoPurchase(deps);
    expect(deps.getBusiness).not.toHaveBeenCalled();
    expectOnlyTenant(deps, BIZ);
  });

  it.each(["migrate_size", "contract_upgrade", "signup"])(
    "refuses a %s job",
    async (purpose) => {
      const { deps } = makeDeps({
        getProvisioningJob: vi.fn(async () => job({ purpose }))
      });
      const assessment = await assessTermRenewalRetry(BIZ, deps, { now: NOW });
      expect(assessment.ok).toBe(false);
      if (!assessment.ok) {
        expect(assessment.detail).toContain(purpose);
        expect(assessment.detail).toContain("not term_renewal");
      }
      const result = await retryFailedTermRenewal(
        { businessId: BIZ, requestedBy: "admin@example.com", now: NOW },
        deps
      );
      expect(result.ok).toBe(false);
      expectNoPurchase(deps);
      expect(deps.getBusiness).not.toHaveBeenCalled();
    }
  );

  it.each(["succeeded", "running", "queued"])(
    "refuses a term_renewal job whose status is %s",
    async (status) => {
      const { deps } = makeDeps({
        getProvisioningJob: vi.fn(async () => job({ status }))
      });
      const assessment = await assessTermRenewalRetry(BIZ, deps, { now: NOW });
      expect(assessment.ok).toBe(false);
      if (!assessment.ok) {
        expect(assessment.detail).toContain(status);
        expect(assessment.detail).toContain("not failed");
        expect(assessment.httpStatus).toBe("conflict");
      }
      const result = await retryFailedTermRenewal(
        { businessId: BIZ, requestedBy: "admin@example.com", now: NOW },
        deps
      );
      expect(result.ok).toBe(false);
      expectNoPurchase(deps);
    }
  );

  it("adopts the one non-serving box bought inside the purchase cooldown", async () => {
    const { deps } = makeDeps({
      listInventoryForBusiness: vi.fn(async () => [
        box(),
        box({
          vm_id: 999,
          acquired_at: BEFORE_ENQUEUE,
          assigned_business_id: BIZ,
          notes: null
        })
      ])
    });
    const assessment = await assessTermRenewalRetry(BIZ, deps, { now: NOW });
    expect(assessment).toMatchObject({ ok: true, adoptVmId: 999, businessName: "BA Fitness" });
    const result = await retryFailedTermRenewal(
      { businessId: BIZ, requestedBy: "admin@example.com", now: NOW },
      deps
    );
    expect(result.ok).toBe(true);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, adoptVmId: 999, skipPoolAdopt: true })
    );
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "started",
        businessName: "BA Fitness",
        detail: expect.stringContaining("Adopting already-paid vm 999")
      })
    );
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.stringContaining("No new box is purchased")
      })
    );
    expectOnlyTenant(deps, BIZ);
  });

  it("allows that same box when it is outside a shorter cooldown", async () => {
    const { deps } = makeDeps({
      listInventoryForBusiness: vi.fn(async () => [
        box(),
        box({ vm_id: 999, acquired_at: BEFORE_ENQUEUE, assigned_business_id: BIZ })
      ])
    });
    const result = await retryFailedTermRenewal(
      {
        businessId: BIZ,
        requestedBy: "admin@example.com",
        now: NOW,
        cooldownHours: 1
      },
      deps
    );
    expect(result.ok).toBe(true);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, adoptVmId: null })
    );
    expectOnlyTenant(deps, BIZ);
  });

  it("adopts a box acquired at or after the failed enqueue", async () => {
    const { deps } = makeDeps({
      listInventoryForBusiness: vi.fn(async () => [
        box(),
        box({ vm_id: 999, acquired_at: AFTER_ENQUEUE, assigned_business_id: BIZ })
      ])
    });
    const assessment = await assessTermRenewalRetry(BIZ, deps, { now: NOW });
    expect(assessment).toMatchObject({ ok: true, adoptVmId: 999 });
    const result = await retryFailedTermRenewal(
      { businessId: BIZ, requestedBy: "admin@example.com", now: NOW },
      deps
    );
    expect(result.ok).toBe(true);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({ adoptVmId: 999, skipPoolAdopt: true })
    );
    expectOnlyTenant(deps, BIZ);
  });

  it("refuses when more than one paid box is tied to the business", async () => {
    const { deps } = makeDeps({
      listInventoryForBusiness: vi.fn(async () => [
        box(),
        box({ vm_id: 999, acquired_at: AFTER_ENQUEUE, assigned_business_id: BIZ }),
        box({ vm_id: 1000, acquired_at: BEFORE_ENQUEUE, assigned_business_id: BIZ })
      ])
    });
    const assessment = await assessTermRenewalRetry(BIZ, deps, { now: NOW });
    expect(assessment.ok).toBe(false);
    if (!assessment.ok) {
      expect(assessment.detail).toContain("vm 999, 1000");
      expect(assessment.detail).toContain("not choosing one");
      expect(assessment.businessName).toBe("BA Fitness");
    }
    const result = await retryFailedTermRenewal(
      { businessId: BIZ, requestedBy: "admin@example.com", now: NOW },
      deps
    );
    expect(result.ok).toBe(false);
    expectNoPurchase(deps);
  });

  it("refuses when the serving box itself was acquired for this failed attempt", async () => {
    const { deps } = makeDeps({
      listInventoryForBusiness: vi.fn(async () => [box({ acquired_at: ENQUEUED })])
    });
    const assessment = await assessTermRenewalRetry(BIZ, deps, { now: NOW });
    expect(assessment.ok).toBe(false);
    if (!assessment.ok) expect(assessment.detail).toContain("vm 1800985");
  });

  it("adopts a notes-tagged purchase that is no longer assigned", async () => {
    const { deps } = makeDeps({
      listInventoryForBusiness: vi.fn(async () => [
        box(),
        box({
          vm_id: 999,
          acquired_at: BEFORE_ENQUEUE,
          assigned_business_id: null,
          notes: `orphaned purchase reconciled for ${BIZ}`
        })
      ])
    });
    const assessment = await assessTermRenewalRetry(BIZ, deps, { now: NOW });
    expect(assessment).toMatchObject({ ok: true, adoptVmId: 999 });
  });

  it("adopts a cooldown box when the job has no enqueue time", async () => {
    const { deps } = makeDeps({
      getProvisioningJob: vi.fn(async () => job({ enqueued_at: null })),
      listInventoryForBusiness: vi.fn(async () => [
        box(),
        box({ vm_id: 999, acquired_at: BEFORE_ENQUEUE, assigned_business_id: BIZ })
      ])
    });
    const assessment = await assessTermRenewalRetry(BIZ, deps, { now: NOW });
    expect(assessment).toMatchObject({ ok: true, adoptVmId: 999 });
  });

  it("ignores an unparseable enqueue time and still allows the old serving box", async () => {
    const { deps } = makeDeps({
      getProvisioningJob: vi.fn(async () => job({ enqueued_at: "nope" })),
      listInventoryForBusiness: vi.fn(async () => [box()])
    });
    const assessment = await assessTermRenewalRetry(BIZ, deps, { now: NOW });
    expect(assessment.ok).toBe(true);
  });

  it("allows a retry when inventory has no rows at all", async () => {
    const { deps } = makeDeps({
      listInventoryForBusiness: vi.fn(async () => [])
    });
    const assessment = await assessTermRenewalRetry(BIZ, deps, { now: NOW });
    expect(assessment.ok).toBe(true);
  });

  it("refuses a tied box with no usable acquired_at that is not the serving vm", async () => {
    const { deps } = makeDeps({
      listInventoryForBusiness: vi.fn(async () => [
        box(),
        box({ vm_id: 999, acquired_at: null, assigned_business_id: BIZ })
      ])
    });
    const assessment = await assessTermRenewalRetry(BIZ, deps, { now: NOW });
    expect(assessment.ok).toBe(false);
    if (!assessment.ok) expect(assessment.detail).toContain("no usable acquired_at");
  });

  it("allows the serving box when its acquired_at will not parse", async () => {
    const { deps } = makeDeps({
      listInventoryForBusiness: vi.fn(async () => [box({ acquired_at: "nope" })])
    });
    const assessment = await assessTermRenewalRetry(BIZ, deps, { now: NOW });
    expect(assessment.ok).toBe(true);
  });

  it("404s a missing business and refuses wiped, residency, shared, and no-VM tenants", async () => {
    const missing = makeDeps({ getBusiness: vi.fn(async () => null) });
    const missingAssessment = await assessTermRenewalRetry(BIZ, missing.deps, { now: NOW });
    expect(missingAssessment).toMatchObject({ ok: false, httpStatus: "not_found" });

    const wiped = makeDeps({
      getBusiness: vi.fn(async () => biz({ status: "wiped" }))
    });
    const wipedAssessment = await assessTermRenewalRetry(BIZ, wiped.deps, { now: NOW });
    expect(wipedAssessment.ok).toBe(false);
    if (!wipedAssessment.ok) expect(wipedAssessment.detail).toContain("wiped");

    const residency = makeDeps({
      getBusiness: vi.fn(async () => biz({ data_residency_mode: "vps" }))
    });
    const residencyAssessment = await assessTermRenewalRetry(BIZ, residency.deps, { now: NOW });
    expect(residencyAssessment.ok).toBe(false);
    if (!residencyAssessment.ok) expect(residencyAssessment.detail).toContain("data_residency_mode");

    const shared = makeDeps({
      getProvisioningJob: vi.fn(async () => job({ business_id: HQ_BUSINESS_ID })),
      getBusiness: vi.fn(async () => biz({ id: HQ_BUSINESS_ID }))
    });
    const sharedAssessment = await assessTermRenewalRetry(HQ_BUSINESS_ID, shared.deps, {
      now: NOW
    });
    expect(sharedAssessment.ok).toBe(false);
    if (!sharedAssessment.ok) expect(sharedAssessment.detail).toContain("shared hardware");
    expect(shared.deps.orchestrateProvisioning).not.toHaveBeenCalled();

    const noVm = makeDeps({
      getBusiness: vi.fn(async () => biz({ hostinger_vps_id: null }))
    });
    const noVmAssessment = await assessTermRenewalRetry(BIZ, noVm.deps, { now: NOW });
    expect(noVmAssessment.ok).toBe(false);
    if (!noVmAssessment.ok) expect(noVmAssessment.detail).toContain("no Hostinger VM");
  });

  it("refuses without an active subscription or a billing period", async () => {
    const none = makeDeps({ getSubscription: vi.fn(async () => null) });
    const noneAssessment = await assessTermRenewalRetry(BIZ, none.deps, { now: NOW });
    expect(noneAssessment.ok).toBe(false);
    if (!noneAssessment.ok) expect(noneAssessment.detail).toContain("no active subscription");

    const canceled = makeDeps({
      getSubscription: vi.fn(async () => sub({ status: "canceled" }))
    });
    const canceledAssessment = await assessTermRenewalRetry(BIZ, canceled.deps, { now: NOW });
    expect(canceledAssessment.ok).toBe(false);
    if (!canceledAssessment.ok) expect(canceledAssessment.detail).toContain("no active subscription");

    const noPeriod = makeDeps({
      getSubscription: vi.fn(async () => sub({ billing_period: null }))
    });
    const noPeriodAssessment = await assessTermRenewalRetry(BIZ, noPeriod.deps, { now: NOW });
    expect(noPeriodAssessment.ok).toBe(false);
    if (!noPeriodAssessment.ok) {
      expect(noPeriodAssessment.detail).toContain("no billing_period");
    }
  });

  it("a second payment failure leaves the old box running and renewing", async () => {
    const { deps, traps } = makeDeps({
      orchestrateProvisioning: vi.fn(async () => {
        throw new Error("Hostinger API HTTP 422 [Billing:422] Payment failed");
      }),
      // The payment failed, so no box was bought and the recovery probe
      // must find nothing: a deploy-complete stub here would lie and the
      // migration would cut over onto a box that does not exist.
      tryRecoverDeployCompleteNewBox: vi.fn(async () => null)
    });
    const result = await retryFailedTermRenewal(
      { businessId: BIZ, requestedBy: "admin@example.com", now: NOW },
      deps
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.detail).toContain("Payment failed");
      expect(result.detail).toContain("old box untouched and still renewing");
    }
    expect(deps.enqueueProvisioningJob).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, purpose: "term_renewal" })
    );
    expect(deps.backupBusinessData).toHaveBeenCalled();
    expect(deps.hostinger.stopVirtualMachine).not.toHaveBeenCalled();
    expect(deps.hostinger.disableBillingAutoRenewal).not.toHaveBeenCalled();
    expect(deps.releaseVpsToPool).not.toHaveBeenCalled();
    expect(deps.markVpsNeverRenew).not.toHaveBeenCalled();
    expect(deps.markProvisioningJobOutcome).toHaveBeenCalledWith(
      BIZ,
      "failed",
      expect.stringContaining("Payment failed"),
      undefined,
      { onlyInFlightPurpose: "term_renewal" }
    );
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalledWith(BIZ, "succeeded");
    expectOnlyTenant(deps, BIZ);
    expectNoFleetScan(traps);
  });

  it("keeps going when the billing list fails, with unknown paid-through", async () => {
    const { deps } = makeDeps();
    vi.mocked(deps.hostinger.listBillingSubscriptions).mockRejectedValue(new Error("list down"));
    const result = await retryFailedTermRenewal(
      { businessId: BIZ, requestedBy: "admin@example.com", now: NOW },
      deps
    );
    expect(result.ok).toBe(true);
    expect(deps.releaseVpsToPool).toHaveBeenCalledWith(
      expect.objectContaining({ expiresAt: null })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "term-renewal retry: billing list failed",
      expect.objectContaining({ businessId: BIZ, error: "list down" })
    );
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "started",
        detail: expect.stringContaining("Paid through: unknown")
      })
    );
  });

  it("stringifies a non-Error billing list failure", async () => {
    const { deps } = makeDeps();
    vi.mocked(deps.hostinger.listBillingSubscriptions).mockRejectedValue("list down");
    const result = await retryFailedTermRenewal(
      { businessId: BIZ, requestedBy: "admin@example.com", now: NOW },
      deps
    );
    expect(result.ok).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "term-renewal retry: billing list failed",
      expect.objectContaining({ error: "list down" })
    );
  });

  it("leaves paid-through empty when the billing list has no matching subscription", async () => {
    const { deps } = makeDeps();
    vi.mocked(deps.hostinger.listBillingSubscriptions).mockResolvedValue([
      { id: "someone-else", expires_at: "2026-12-01T00:00:00.000Z" }
    ] as never);
    const result = await retryFailedTermRenewal(
      { businessId: BIZ, requestedBy: "admin@example.com", now: NOW },
      deps
    );
    expect(result.ok).toBe(true);
    expect(deps.releaseVpsToPool).toHaveBeenCalledWith(
      expect.objectContaining({ expiresAt: null })
    );
  });

  it("reads the billing id from the VM when the subscription row has none", async () => {
    const { deps } = makeDeps({
      getSubscription: vi.fn(async () => sub({ hostinger_billing_subscription_id: null }))
    });
    vi.mocked(deps.hostinger.getVirtualMachine).mockImplementation(async (id: number) => ({
      id,
      state: "running" as const,
      ipv4: [{ id: 1, address: "1.2.3.4" }],
      subscription_id: "hbs-from-vm"
    }));
    vi.mocked(deps.hostinger.listBillingSubscriptions).mockResolvedValue([
      { id: "hbs-from-vm", expires_at: PAID_THROUGH }
    ] as never);
    const result = await retryFailedTermRenewal(
      { businessId: BIZ, requestedBy: "admin@example.com", now: NOW },
      deps
    );
    expect(result.ok).toBe(true);
    expect(deps.releaseVpsToPool).toHaveBeenCalledWith(
      expect.objectContaining({ expiresAt: PAID_THROUGH })
    );
  });

  it("does not invent a billing id when the VM has none", async () => {
    const { deps } = makeDeps({
      getSubscription: vi.fn(async () => sub({ hostinger_billing_subscription_id: null }))
    });
    vi.mocked(deps.hostinger.getVirtualMachine).mockImplementation(async (id: number) => ({
      id,
      state: "running" as const,
      ipv4: [{ id: 1, address: "1.2.3.4" }]
    }));
    const result = await retryFailedTermRenewal(
      { businessId: BIZ, requestedBy: "admin@example.com", now: NOW },
      deps
    );
    expect(result.ok).toBe(true);
    expect(deps.releaseVpsToPool).toHaveBeenCalledWith(
      // The pool row's billing id is resolved from the billing list by
      // resource id (hbs-old), not invented; its paid-through is now
      // derived from the same billing-list entry instead of null, so the
      // pool knows the old box's runway immediately.
      expect.objectContaining({
        hostingerBillingSubscriptionId: "hbs-old",
        expiresAt: PAID_THROUGH
      })
    );
  });

  it("leaves the old box in place when the VM lookup throws", async () => {
    const { deps } = makeDeps({
      getSubscription: vi.fn(async () => sub({ hostinger_billing_subscription_id: null }))
    });
    vi.mocked(deps.hostinger.getVirtualMachine).mockRejectedValue("vm down");
    const result = await retryFailedTermRenewal(
      { businessId: BIZ, requestedBy: "admin@example.com", now: NOW },
      deps
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.detail).toContain("renew stays ON");
    expect(deps.hostinger.stopVirtualMachine).not.toHaveBeenCalled();
    expect(deps.releaseVpsToPool).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "term-renewal retry: billing id lookup failed",
      expect.objectContaining({ businessId: BIZ, error: "vm down" })
    );
  });
});
