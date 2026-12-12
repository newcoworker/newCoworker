import { beforeEach, describe, expect, it, vi } from "vitest";

const { loggerWarnMock, loggerInfoMock, loggerErrorMock } = vi.hoisted(() => ({
  loggerWarnMock: vi.fn(),
  loggerInfoMock: vi.fn(),
  loggerErrorMock: vi.fn()
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    warn: loggerWarnMock,
    info: loggerInfoMock,
    error: loggerErrorMock,
    debug: vi.fn()
  }
}));

const { sendOwnerEmailMock } = vi.hoisted(() => ({
  sendOwnerEmailMock: vi.fn()
}));

vi.mock("@/lib/email/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/email/client")>();
  return {
    ...actual,
    sendOwnerEmail: sendOwnerEmailMock
  };
});

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import {
  catalogFirstPeriodCents,
  renewalSavingsRatio,
  meetsRenewalSavingsThreshold,
  findCatalogFirstPeriodCents,
  isWithinPurchaseCooldown,
  isWithinRenewalWindow,
  latestPurchaseStamp,
  isPartialTermCutover,
  migrateTenantToFreshBox,
  resumeMigration,
  runTermRenewalSweep,
  type TermRenewalSweepDeps
} from "@/lib/vps/term-renewal-sweep";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import type { BusinessRow } from "@/lib/db/businesses";
import type { SubscriptionRow } from "@/lib/db/subscriptions";
import type { CatalogItem } from "@/lib/hostinger/client";
import { HostingerApiError } from "@/lib/hostinger/client";
import { HostingerPurchaseLockYieldError } from "@/lib/hostinger/purchase-lock";
import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";

const BIZ = "11111111-2222-3333-4444-555555555555";
const NOW = new Date("2026-07-20T12:00:00.000Z");

function biz(overrides: Partial<BusinessRow> & { id?: string } = {}): BusinessRow {
  return {
    id: BIZ,
    name: "Amy's Bakery",
    owner_email: "amy@example.com",
    tier: "standard",
    status: "online",
    hostinger_vps_id: "1800985",
    vps_provider: "hostinger",
    vps_size: "kvm2",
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

function catalogKvm2Biennial(firstPeriodCents: number, renewalLikePrice = 5000): CatalogItem[] {
  return [
    {
      id: "hostingercom-vps-kvm2",
      name: "KVM 2",
      category: "VPS",
      prices: [
        {
          id: "hostingercom-vps-kvm2-usd-2y",
          name: "2y",
          currency: "USD",
          price: renewalLikePrice,
          first_period_price: firstPeriodCents,
          period: 2,
          period_unit: "year"
        }
      ]
    }
  ];
}

function makeDeps(overrides: Partial<TermRenewalSweepDeps> = {}): TermRenewalSweepDeps {
  // 24 hours out, i.e. inside the 36-hour default window and on the run the
  // cron would actually catch a real box on.
  const nextBillingAt = "2026-07-21T12:00:00.000Z";
  return {
    listBusinesses: vi.fn(async () => [biz()]),
    listBusinessIdsWithLiveSubscription: vi.fn(async (ids: string[]) => ({
      stripeBacked: new Set(ids),
      stripeless: new Set<string>(),
      cancelAtPeriodEnd: new Set<string>()
    })),
    listSubscriptionsByBusinessIds: vi.fn(async () => new Map([[BIZ, sub()]])),
    listSubscriptionTiersByBusinessIds: vi.fn(async () => new Map()),
    listCatalog: vi.fn(async () => catalogKvm2Biennial(3500, 5000)),
    listBillingSubscriptions: vi.fn(async () => [
      {
        id: "hbs-old",
        status: "active",
        renewal_price: 5000,
        next_billing_at: nextBillingAt
      }
    ]),
    hasActiveVpsMigrationLock: vi.fn(async () => false),
    // No prior term purchase on record, so the cooldown never fires unless a
    // test opts into it.
    getLastTermPurchaseAt: vi.fn(async () => null),
    tryClaimVpsMigration: vi.fn(async () => true),
    releaseVpsMigrationLock: vi.fn(async () => undefined),
    getBusiness: vi.fn(async () => biz()),
    getSubscription: vi.fn(async () => sub()),
    updateSubscription: vi.fn(async () => ({})),
    getActiveVpsSshKey: vi.fn(async () =>
      ({
        id: "key-1",
        private_key_pem: "PEM",
        public_key: "pub",
        ssh_username: "root"
      }) as never
    ),
    retireVpsSshKeysForVps: vi.fn(async () => 1),
    hostinger: {
      getVirtualMachine: vi.fn(async (id: number) => ({
        id,
        state: "running",
        plan: "KVM 2",
        ipv4: [{ id: 1, address: "1.2.3.4" }],
        subscription_id: "hbs-old"
      })),
      createSnapshot: vi.fn(async () => ({}) as never),
      stopVirtualMachine: vi.fn(async () => ({}) as never),
      listBillingSubscriptions: vi.fn(async () => [
        { id: "hbs-new", resource_id: "1900001" },
        { id: "hbs-old", resource_id: "1800985" }
      ] as never),
      disableBillingAutoRenewal: vi.fn(async () => ({}) as never)
    },
    backupBusinessData: vi.fn(async (_input, opts) => {
      await opts?.sshKeyLookup?.(BIZ);
      return {
        storagePath: "backups/biz.tgz",
        sizeBytes: 100,
        sha256: "abc"
      };
    }),
    restoreBusinessData: vi.fn(async () => ({})),
    orchestrateProvisioning: vi.fn(async () => ({
      vpsId: "1900001",
      hostingerBillingSubscriptionId: "hbs-new"
    })),
    enqueueProvisioningJob: vi.fn(async () => undefined),
    runProvisioningJob: vi.fn(async (job, jobDeps) => {
      const tier =
        job.tier === "starter" || job.tier === "enterprise" ? job.tier : "standard";
      const out = await jobDeps.orchestrate({
        businessId: job.business_id,
        tier,
        vpsSize: (job.vps_size as "kvm1" | "kvm2" | "kvm4" | "kvm8" | null) ?? "kvm2",
        billingPeriod:
          job.billing_period === "monthly" ||
          job.billing_period === "annual" ||
          job.billing_period === "biennial"
            ? job.billing_period
            : null,
        skipPoolAdopt: job.skip_pool_adopt === true ? true : undefined,
        suppressOwnerNotify: job.suppress_owner_notify === true ? true : undefined
      });
      // Mirrors the real runProvisioningJob, which returns the orchestrate
      // result unchanged. Dropping deploySucceeded here would hide the very
      // case the cutover guard exists for. readyWaitingVmId is forwarded
      // the same way: it is how a still-building box yields instead of
      // failing the job.
      return {
        hostingerBillingSubscriptionId: out.hostingerBillingSubscriptionId,
        vpsId: out.vpsId ?? "1900001",
        deploySucceeded: out.deploySucceeded,
        readyWaitingVmId: (out as { readyWaitingVmId?: number }).readyWaitingVmId
      };
    }),
    markProvisioningJobOutcome: vi.fn(async () => undefined),
    releaseVpsToPool: vi.fn(async () => "pooled" as const),
    markVpsNeverRenew: vi.fn(async () => undefined),
    sendOpsEmail: vi.fn(async () => undefined),
    // Resumable-migration defaults: no persisted state, no mid-deploy
    // progress, a held lock, and a deploy-complete new box for the
    // verify probe, so the pre-resume tests keep their old behavior.
    recordProgress: vi.fn(async () => ({}) as never),
    getLatestMigrationStatus: vi.fn(async () => null),
    getLatestProvisioningStatus: vi.fn(async () => null),
    renewVpsMigrationLock: vi.fn(async () => true),
    sendOwnerDecisionEmail: vi.fn(async () => undefined),
    nowMs: () => NOW.getTime(),
    tryRecoverDeployCompleteNewBox: vi.fn(async () => ({
      vpsId: "1900001",
      hostingerBillingSubscriptionId: "hbs-new"
    })),
    ...overrides
  };
}

describe("term-renewal sweep economics helpers", () => {
  it("catalogFirstPeriodCents prefers first_period_price", () => {
    expect(catalogFirstPeriodCents({ price: 5000, first_period_price: 3500 })).toBe(3500);
    expect(catalogFirstPeriodCents({ price: 5000 })).toBe(5000);
  });

  it("renewalSavingsRatio and meetsRenewalSavingsThreshold", () => {
    expect(renewalSavingsRatio(5000, 3500)).toBeCloseTo(0.3);
    expect(renewalSavingsRatio(0, 100)).toBe(0);
    expect(meetsRenewalSavingsThreshold(5000, 3500)).toBe(true);
    expect(meetsRenewalSavingsThreshold(5000, 4600)).toBe(false);
    expect(meetsRenewalSavingsThreshold(5000, 4500, 0.1)).toBe(true);
  });

  it("findCatalogFirstPeriodCents resolves by price item id", () => {
    expect(findCatalogFirstPeriodCents(catalogKvm2Biennial(3500), "kvm2", "biennial")).toBe(3500);
    expect(findCatalogFirstPeriodCents([], "kvm2", "biennial")).toBeNull();
  });

  it("findCatalogFirstPeriodCents skips catalog items without a matching price id", () => {
    const catalog: CatalogItem[] = [
      {
        id: "other",
        name: "Other",
        category: "VPS",
        prices: [{ id: "other-price", name: "x", currency: "USD", price: 100, period: 1, period_unit: "month" }]
      },
      ...catalogKvm2Biennial(3500)
    ];
    expect(findCatalogFirstPeriodCents(catalog, "kvm2", "biennial")).toBe(3500);
  });

  it("isWithinRenewalWindow respects an explicit horizon", () => {
    expect(isWithinRenewalWindow("2026-07-21T12:00:00.000Z", NOW, 30)).toBe(true);
    expect(isWithinRenewalWindow("2026-06-01T00:00:00.000Z", NOW, 30)).toBe(false);
    expect(isWithinRenewalWindow("2026-07-21T20:00:00.000Z", NOW, 30)).toBe(false);
    expect(isWithinRenewalWindow("not-a-date", NOW, 30)).toBe(false);
  });

  // The default is what the cron actually runs with, so pin it directly: a
  // freshly bought monthly box (~30 days out) must be out of range.
  it("isWithinRenewalWindow defaults to a 36-hour horizon", () => {
    expect(isWithinRenewalWindow("2026-07-21T00:00:00.000Z", NOW)).toBe(true);
    expect(isWithinRenewalWindow("2026-07-22T00:00:00.000Z", NOW)).toBe(true);
    expect(isWithinRenewalWindow("2026-07-22T00:00:01.000Z", NOW)).toBe(false);
    expect(isWithinRenewalWindow("2026-08-18T12:00:00.000Z", NOW)).toBe(false);
  });

  // The reason the window is 36 hours and not 24. The sweep runs `0 11 * * *`,
  // and every box it buys is bought BY that cron, so the box's renewal
  // anniversary is pinned about a minute AFTER the cron fires: KYP's real
  // next_billing_at is 11:01:08Z. At a 24h window the run one day earlier
  // lands just outside and the only qualifying run is 68 seconds before the
  // charge, which cannot finish a 10-30 minute migration. 36 hours catches it
  // a full day out.
  it("catches a box whose renewal is pinned just past the 24-hour mark", () => {
    const cronFireTime = new Date("2026-08-30T11:00:00.000Z");
    const renewalOneDayLater = "2026-08-31T11:01:08.000Z";
    expect(isWithinRenewalWindow(renewalOneDayLater, cronFireTime, 24)).toBe(false);
    expect(isWithinRenewalWindow(renewalOneDayLater, cronFireTime)).toBe(true);
  });

  it("isWithinPurchaseCooldown gates on how long ago the last box was bought", () => {
    expect(isWithinPurchaseCooldown(new Date("2026-07-18T12:00:00.000Z"), NOW)).toBe(true);
    expect(isWithinPurchaseCooldown(new Date("2026-07-13T12:00:00.000Z"), NOW)).toBe(true);
    expect(isWithinPurchaseCooldown(new Date("2026-07-13T11:00:00.000Z"), NOW)).toBe(false);
    expect(isWithinPurchaseCooldown(new Date("2026-07-19T12:00:00.000Z"), NOW, 12)).toBe(false);
  });

  // No record of a purchase must never read as "cooled down", or a first
  // migration could never start.
  it("isWithinPurchaseCooldown treats no known purchase as not cooled down", () => {
    expect(isWithinPurchaseCooldown(null, NOW)).toBe(false);
  });

  // A stamp in the future is a clock disagreement between us and Hostinger,
  // not permission to buy. Fail closed.
  it("isWithinPurchaseCooldown fails closed on a future stamp", () => {
    expect(isWithinPurchaseCooldown(new Date("2026-07-21T12:00:00.000Z"), NOW)).toBe(true);
  });

  // The cooldown reads two stamps because each can go missing on its own: the
  // provisioning_jobs row is overwritten by a later enqueue of a different
  // purpose, and the vps_inventory write is best-effort after the purchase
  // returns. One surviving stamp has to be enough.
  it("latestPurchaseStamp takes whichever stamp survived, or the later of both", () => {
    const older = new Date("2026-07-18T11:00:00.000Z");
    const newer = new Date("2026-07-19T11:00:00.000Z");
    expect(latestPurchaseStamp(older, newer)).toEqual(newer);
    expect(latestPurchaseStamp(newer, older)).toEqual(newer);
    expect(latestPurchaseStamp(null, older)).toEqual(older);
    expect(latestPurchaseStamp(older, null)).toEqual(older);
    expect(latestPurchaseStamp(null, null)).toBeNull();
    expect(latestPurchaseStamp(older, older)).toEqual(older);
  });
});

describe("runTermRenewalSweep", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns empty when no stripe-backed candidates are in the renewal window", async () => {
    const deps = makeDeps({
      listBillingSubscriptions: vi.fn(async () => [
        { id: "hbs-old", status: "active", renewal_price: 5000, next_billing_at: "2026-12-01T00:00:00.000Z" }
      ])
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result).toEqual({ checked: 0, skippedEconomics: 0, migrated: 0, findings: [], failures: [] });
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
  });

  // A monthly Hostinger box is never more than ~30 days from its next bill, so
  // a 30-day window re-qualified a box the sweep had just bought. Observed in
  // production: KYP was migrated 2026-07-29 11:01 UTC, Scar Fairy 2026-07-30,
  // and KYP again 2026-07-31, one purchase per daily run. The window is the
  // first of two gates: migrate only when the renewal is actually imminent.
  // The second is the purchase cooldown below, which covers the case the
  // window cannot see, a purchase that happened and then failed to cut over.
  it("leaves a box 29 days from renewal alone", async () => {
    const deps = makeDeps({
      listBillingSubscriptions: vi.fn(async () => [
        {
          id: "hbs-old",
          status: "active",
          renewal_price: 5000,
          next_billing_at: "2026-08-18T12:00:00.000Z"
        }
      ])
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result).toEqual({ checked: 0, skippedEconomics: 0, migrated: 0, findings: [], failures: [] });
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
  });

  // The hole the window cannot close. A run buys a box and then fails before
  // orchestrate repoints businesses.hostinger_vps_id, so nothing the sweep
  // reads has changed: same old box, same renewal date, still inside the
  // window. #1041 made this concrete by refusing cutover on a failed deploy
  // and leaving the paid box behind. Without a cooldown the next daily run
  // buys another, and skipPoolAdopt means it will not reuse the paid one.
  it("does not buy again for a tenant we bought a box for two days ago", async () => {
    const deps = makeDeps({
      getLastTermPurchaseAt: vi.fn(async () => new Date("2026-07-18T11:00:00.000Z"))
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(0);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    // Checked before the lease claim, so a cooled-down tenant does not burn it.
    expect(deps.tryClaimVpsMigration).not.toHaveBeenCalled();
    expect(result.findings).toEqual([
      expect.objectContaining({
        kind: "skipped_cooldown",
        businessId: BIZ,
        detail: expect.stringContaining("2026-07-18T11:00:00.000Z")
      })
    ]);
  });

  it("buys again once the purchase cooldown has elapsed", async () => {
    const deps = makeDeps({
      getLastTermPurchaseAt: vi.fn(async () => new Date("2026-07-12T11:00:00.000Z"))
    });
    expect((await runTermRenewalSweep(deps, { now: NOW })).migrated).toBe(1);
  });

  it("honours an explicit purchase cooldown horizon", async () => {
    const deps = makeDeps({
      getLastTermPurchaseAt: vi.fn(async () => new Date("2026-07-18T11:00:00.000Z"))
    });
    const result = await runTermRenewalSweep(deps, { now: NOW, purchaseCooldownHours: 12 });
    expect(result.migrated).toBe(1);
  });

  // #999 disabled Hostinger auto-renew for these tenants on purpose so the box
  // lapses. Buying them a fresh term box undoes that and leaves the new box
  // renewing.
  it("skips a tenant whose subscription is already cancelling at period end", async () => {
    const deps = makeDeps({
      listBusinessIdsWithLiveSubscription: vi.fn(async (ids: string[]) => ({
        stripeBacked: new Set(ids),
        stripeless: new Set<string>(),
        cancelAtPeriodEnd: new Set(ids)
      }))
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(0);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
  });

  it("skips economics when savings are below threshold", async () => {
    const deps = makeDeps({
      listCatalog: vi.fn(async () => catalogKvm2Biennial(4800, 5000))
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(0);
    expect(result.skippedEconomics).toBe(1);
    expect(result.findings[0]).toEqual(
      expect.objectContaining({ kind: "skipped_economics", businessId: BIZ })
    );
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
  });

  it("migrates assigned never_renew boxes (they are the migration signal)", async () => {
    // never_renew on a live tenant box is why billing-posture nags; the sweep
    // must migrate them, not skip them.
    const deps = makeDeps();
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(deps.markProvisioningJobOutcome).toHaveBeenCalledWith(BIZ, "succeeded");
  });

  it("still counts a migration when the post-cutover ledger mark throws", async () => {
    const deps = makeDeps({
      markProvisioningJobOutcome: vi.fn(async () => {
        throw "ledger string fail";
      })
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      expect.stringContaining("markProvisioningJobOutcome"),
      expect.objectContaining({ error: "ledger string fail" })
    );

    const deps2 = makeDeps({
      markProvisioningJobOutcome: vi.fn(async () => {
        throw new Error("ledger down");
      })
    });
    const result2 = await runTermRenewalSweep(deps2, { now: NOW });
    expect(result2.migrated).toBe(1);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      expect.stringContaining("markProvisioningJobOutcome"),
      expect.objectContaining({ error: "ledger down" })
    );
  });

  it("skips when a migration lease is already held", async () => {
    const deps = makeDeps({
      hasActiveVpsMigrationLock: vi.fn(async () => true)
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.findings[0]?.kind).toBe("skipped_in_flight");
    expect(deps.tryClaimVpsMigration).not.toHaveBeenCalled();
  });

  it("skips shared-hardware and residency tenants", async () => {
    const sharedDeps = makeDeps({
      listBusinesses: vi.fn(async () => [biz({ id: HQ_BUSINESS_ID, hostinger_vps_id: "1800985" })]),
      listSubscriptionsByBusinessIds: vi.fn(
        async () => new Map([[HQ_BUSINESS_ID, sub({ business_id: HQ_BUSINESS_ID })]])
      )
    });
    const sharedResult = await runTermRenewalSweep(sharedDeps, { now: NOW });
    expect(sharedResult.findings[0]?.kind).toBe("skipped_guard");

    const residencyDeps = makeDeps({
      listBusinesses: vi.fn(async () => [biz({ data_residency_mode: "box" as never })])
    });
    const residencyResult = await runTermRenewalSweep(residencyDeps, { now: NOW });
    expect(residencyResult.findings[0]?.kind).toBe("skipped_guard");
  });

  it("skips partial cutovers where VM billing id disagrees with the subscription row", async () => {
    expect(
      isPartialTermCutover(
        { hostinger_billing_subscription_id: "old-billing" },
        { subscription_id: "new-billing" }
      )
    ).toBe(true);
    expect(
      isPartialTermCutover(
        { hostinger_billing_subscription_id: "same" },
        { subscription_id: "same" }
      )
    ).toBe(false);

    const deps = makeDeps({
      hostinger: {
        getVirtualMachine: vi.fn(async () => ({
          id: 1800985,
          subscription_id: "billing-on-new-vm",
          ipv4: [{ address: "1.2.3.4" }]
        })),
        listBillingSubscriptions: vi.fn(async () => []),
        createSnapshot: vi.fn(),
        stopVirtualMachine: vi.fn(),
        disableBillingAutoRenewal: vi.fn()
      } as never,
      listSubscriptionsByBusinessIds: vi.fn(
        async () =>
          new Map([
            [
              BIZ,
              sub({ hostinger_billing_subscription_id: "billing-still-on-old-row" })
            ]
          ])
      )
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.findings[0]?.kind).toBe("skipped_guard");
    expect(result.findings[0]?.detail).toMatch(/partial cutover/);
    expect(deps.tryClaimVpsMigration).not.toHaveBeenCalled();
  });

  it("migrates at most one tenant per run (soonest renewal first)", async () => {
    const biz2 = "22222222-2222-3333-4444-555555555555";
    const deps = makeDeps({
      listBusinesses: vi.fn(async () => [
        biz({ id: biz2, name: "Later", hostinger_vps_id: "1800999" }),
        biz({ id: BIZ, name: "Sooner", hostinger_vps_id: "1800985" })
      ]),
      listBusinessIdsWithLiveSubscription: vi.fn(async (ids: string[]) => ({
        stripeBacked: new Set(ids),
        stripeless: new Set<string>(),
        cancelAtPeriodEnd: new Set<string>()
      })),
      listSubscriptionsByBusinessIds: vi.fn(
        async () =>
          new Map([
            [BIZ, sub()],
            [biz2, sub({ id: "sub-2", business_id: biz2, hostinger_billing_subscription_id: "hbs-2" })]
          ])
      ),
      listBillingSubscriptions: vi.fn(async () => [
        { id: "hbs-old", status: "active", renewal_price: 5000, next_billing_at: "2026-07-21T00:00:00.000Z" },
        { id: "hbs-2", status: "active", renewal_price: 5000, next_billing_at: "2026-07-21T18:00:00.000Z" }
      ]),
      hostinger: {
        getVirtualMachine: vi.fn(async (id: number) => ({
          id,
          state: "running",
          plan: "KVM 2",
          ipv4: [{ id: 1, address: "1.2.3.4" }],
          subscription_id: id === 1800985 ? "hbs-old" : "hbs-2"
        })),
        createSnapshot: vi.fn(async () => ({}) as never),
        stopVirtualMachine: vi.fn(async () => ({}) as never),
        listBillingSubscriptions: vi.fn(async () => [] as never),
        disableBillingAutoRenewal: vi.fn(async () => ({}) as never)
      }
    });

    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(result.findings.filter((f) => f.kind === "migrated")).toHaveLength(1);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledTimes(1);
    expect(deps.getBusiness).toHaveBeenCalledWith(BIZ);
  });

  it("migrates a later tier resize before an earlier same-size renewal", async () => {
    const later = "22222222-2222-3333-4444-555555555555";
    const deps = makeDeps({
      listBusinesses: vi.fn(async () => [
        biz({ id: BIZ, name: "Sooner same size", hostinger_vps_id: "1800985", tier: "standard", vps_size: "kvm2" }),
        biz({
          id: later,
          name: "Later resize",
          hostinger_vps_id: "1800999",
          tier: "starter",
          vps_size: "kvm2"
        })
      ]),
      listBusinessIdsWithLiveSubscription: vi.fn(async (ids: string[]) => ({
        stripeBacked: new Set(ids),
        stripeless: new Set<string>(),
        cancelAtPeriodEnd: new Set<string>()
      })),
      listSubscriptionsByBusinessIds: vi.fn(
        async () =>
          new Map([
            [BIZ, sub()],
            [later, sub({ id: "sub-later", business_id: later, hostinger_billing_subscription_id: "hbs-later" })]
          ])
      ),
      listSubscriptionTiersByBusinessIds: vi.fn(
        async () => new Map<string, Array<"starter" | "standard" | "enterprise">>([[later, ["standard", "starter"]]])
      ),
      listCatalog: vi.fn(async () => [
        ...catalogKvm2Biennial(3500, 5000),
        {
          id: "hostingercom-vps-kvm1",
          name: "KVM 1",
          category: "VPS",
          prices: [
            {
              id: "hostingercom-vps-kvm1-usd-2y",
              name: "2y",
              currency: "USD",
              price: 2000,
              first_period_price: 1600,
              period: 2,
              period_unit: "year"
            }
          ]
        }
      ]),
      listBillingSubscriptions: vi.fn(async () => [
        { id: "hbs-old", status: "active", renewal_price: 5000, next_billing_at: "2026-07-21T00:00:00.000Z" },
        { id: "hbs-later", status: "active", renewal_price: 5000, next_billing_at: "2026-07-21T18:00:00.000Z" }
      ]),
      hostinger: {
        getVirtualMachine: vi.fn(async (id: number) => ({
          id,
          state: "running",
          plan: "KVM 2",
          ipv4: [{ id: 1, address: "1.2.3.4" }],
          subscription_id: id === 1800985 ? "hbs-old" : "hbs-later"
        })),
        createSnapshot: vi.fn(async () => ({}) as never),
        stopVirtualMachine: vi.fn(async () => ({}) as never),
        listBillingSubscriptions: vi.fn(async () => [] as never),
        disableBillingAutoRenewal: vi.fn(async () => ({}) as never)
      },
      getBusiness: vi.fn(async (id: string) =>
        id === later
          ? biz({ id: later, tier: "starter", vps_size: "kvm2", hostinger_vps_id: "1800999" })
          : biz()
      )
    });

    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: later, tier: "starter", vpsSize: "kvm1" })
    );
  });

  it("happy path: backup, fresh purchase, restore, pool old box with never_renew", async () => {
    const deps = makeDeps();
    const result = await runTermRenewalSweep(deps, { now: NOW });

    expect(result.migrated).toBe(1);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledWith({
      businessId: BIZ,
      tier: "standard",
      vpsSize: "kvm2",
      billingPeriod: "biennial",
      skipPoolAdopt: true,
      adoptVmId: null,
      suppressOwnerNotify: true,
      // Derived from the wall clock (route budget minus time already spent),
      // so pin the shape, not the value. remainingDeployDeadlineMs is covered
      // exactly in tests/provisioning-deploy-budget.test.ts.
      deployBudgetStartedAtMs: expect.any(Number),
      // The ready wait is bounded by the same remaining budget.
      readyTimeoutMs: expect.any(Number),
      // The lock wait is bounded by the same remaining budget.
      purchaseLockWaitMs: expect.any(Number)
    });
    expect(deps.updateSubscription).toHaveBeenCalledWith("sub-1", {
      hostinger_billing_subscription_id: "hbs-new"
    });
    expect(deps.hostinger.disableBillingAutoRenewal).toHaveBeenCalledWith("hbs-old");
    // expires_at has to be stamped at pool time, not left for the daily
    // billing-posture cron to backfill: claimAvailableVps treats a null
    // expiry as "unknown runway" and will hand the box to a new signup, so a
    // box pooled and claimed on the same day skips the 72h runway floor
    // entirely. The sweep already knows the old box's paid-through.
    expect(deps.releaseVpsToPool).toHaveBeenCalledWith(
      expect.objectContaining({
        vmId: 1800985,
        plan: "kvm2",
        expiresAt: "2026-07-21T12:00:00.000Z"
      })
    );
    expect(deps.markVpsNeverRenew).toHaveBeenCalledWith(1800985);
    // The old box's key row is retired at cutover, so fleet sweeps stop
    // SSHing into it and the pooled box carries no active key for its
    // previous tenant. This sweep is what stranded Scar Fairy's rows.
    expect(deps.retireVpsSshKeysForVps).toHaveBeenCalledWith("1800985");
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "started", fromSize: "kvm2", toSize: "kvm2" })
    );
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "completed" })
    );
    expect(deps.releaseVpsMigrationLock).toHaveBeenCalledWith(BIZ);
  });

  it("heartbeats the migration job through a long restore so the stuck-job checker cannot start a second run", async () => {
    // The cutover phases write no progress rows, so a background beat
    // every 60s keeps the job fresh for the whole migration. A restore
    // that takes 10 minutes must see a beat every minute of it; without
    // the interval the job goes stale at 10 minutes and the watchdog
    // claims it, starting a second migration on the same tenant.
    vi.useFakeTimers();
    try {
      const heartbeatProvisioningJob = vi.fn(async () => undefined);
      const deps = makeDeps({
        heartbeatProvisioningJob,
        restoreBusinessData: vi.fn(async () => {
          await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
          return {};
        })
      });
      const result = await runTermRenewalSweep(deps, { now: NOW });

      expect(result.migrated).toBe(1);
      expect(heartbeatProvisioningJob).toHaveBeenCalledTimes(10);
      expect(heartbeatProvisioningJob).toHaveBeenCalledWith(BIZ);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still counts a migration when the heartbeat throws", async () => {
    // Both rejection shapes: a real Error, and a bare thrown value, which
    // the handler has to stringify rather than read `.message` off. The
    // beat has to actually fire during the migration, so the restore holds
    // the job for two minutes while the interval beats (and throws) twice.
    vi.useFakeTimers();
    try {
      for (const thrown of [new Error("ledger down"), "ledger down, no Error wrapper"]) {
        const deps = makeDeps({
          heartbeatProvisioningJob: vi.fn(async () => {
            throw thrown;
          }),
          restoreBusinessData: vi.fn(async () => {
            await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
            return {};
          })
        });
        const result = await runTermRenewalSweep(deps, { now: NOW });
        expect(result.migrated).toBe(1);
        expect(deps.heartbeatProvisioningJob).toHaveBeenCalledTimes(2);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  // The pooled row's expires_at means paid-through, so it must follow
  // paidThroughFromBillingSub (expires_at first). nextBillingTimestamp has the
  // opposite precedence, and using it would record a LATER date than the box
  // actually has, weakening the 72h runway floor this stamping feeds.
  it("pools with the paid-through, not the next-billing date, when they differ", async () => {
    const deps = makeDeps({
      listBillingSubscriptions: vi.fn(async () => [
        {
          id: "hbs-old",
          status: "active",
          renewal_price: 5000,
          next_billing_at: "2026-07-21T12:00:00.000Z",
          expires_at: "2026-07-20T18:00:00.000Z"
        }
      ])
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(deps.releaseVpsToPool).toHaveBeenCalledWith(
      expect.objectContaining({ expiresAt: "2026-07-20T18:00:00.000Z" })
    );
  });

  it("backup failure leaves the old box renewing", async () => {
    const deps = makeDeps({
      backupBusinessData: vi.fn(async () => {
        throw new Error("ssh down");
      })
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(0);
    expect(result.findings[0]?.kind).toBe("migration_failed");
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    expect(deps.hostinger.disableBillingAutoRenewal).not.toHaveBeenCalled();
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "failed", detail: expect.stringContaining("renew stays ON") })
    );
  });

  // orchestrateProvisioning records deploy_failed, leaves deploySucceeded
  // false, and then STILL marks the business online and returns a normal
  // result. Without a success flag on that result the cutover cannot tell, so
  // it restored onto a box with no working stack and then stopped and
  // never-renewed the healthy old one. #1014's 28-minute deploy deadline turns
  // slow-but-healthy deploys into this case, so it is not rare.
  it("deploy failure leaves the old box running and renewing", async () => {
    const deps = makeDeps({
      orchestrateProvisioning: vi.fn(async () => ({
        vpsId: "1900001",
        hostingerBillingSubscriptionId: "hbs-new",
        deploySucceeded: false
      }))
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.findings[0]?.kind).toBe("migration_failed");
    expect(result.migrated).toBe(0);
    // The whole point: the old box must survive untouched.
    expect(deps.hostinger.stopVirtualMachine).not.toHaveBeenCalled();
    expect(deps.hostinger.disableBillingAutoRenewal).not.toHaveBeenCalled();
    expect(deps.restoreBusinessData).not.toHaveBeenCalled();
  });

  it("provision failure leaves the old box renewing", async () => {
    const deps = makeDeps({
      orchestrateProvisioning: vi.fn(async () => {
        throw new Error("purchase failed");
      }),
      tryRecoverDeployCompleteNewBox: vi.fn(async () => null)
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.findings[0]?.kind).toBe("migration_failed");
    expect(deps.hostinger.disableBillingAutoRenewal).not.toHaveBeenCalled();
    expect(deps.markProvisioningJobOutcome).toHaveBeenCalledWith(
      BIZ,
      "failed",
      expect.stringContaining("purchase failed"),
      undefined,
      { onlyInFlightPurpose: "term_renewal" }
    );
  });

  it("a purchase-lock yield on tick 1 is non-terminal; tick 2 purchases once and the job never fails", async () => {
    // Gap 1: the deploy phase must treat a HostingerPurchaseLockYieldError
    // like the readyWaiting sentinel but with no VM id: record a waiting
    // row, return terminal false, no failed notify, no failed job mark,
    // and the next tick retries the deploy phase.
    const orchestrate = vi.fn(
      async (): Promise<{
        vpsId: string;
        hostingerBillingSubscriptionId: string | null;
        deploySucceeded?: boolean;
      }> => {
        throw new HostingerPurchaseLockYieldError(BIZ, 300_000);
      }
    );
    const deps = makeDeps({
      orchestrateProvisioning: orchestrate,
      tryRecoverDeployCompleteNewBox: vi.fn(async () => null)
    });
    const first = await runTermRenewalSweep(deps, { now: NOW });
    expect(first.findings[0]?.kind).toBe("migration_pending");
    expect(first.migrated).toBe(0);
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalled();
    expect(deps.sendOpsEmail).not.toHaveBeenCalledWith(
      expect.objectContaining({ phase: "failed" })
    );
    expect(deps.recordProgress).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "migration_deploy_waiting" })
    );
    expect(deps.releaseVpsMigrationLock).not.toHaveBeenCalled();
    // Tick 2: the lock is free, the purchase lands, the migration completes.
    // The recovery probe goes back to the default (deploy-complete box) so
    // the verify phase can confirm the new box is serving.
    deps.tryRecoverDeployCompleteNewBox = async () => ({
      vpsId: "1900001",
      hostingerBillingSubscriptionId: "hbs-new"
    });
    orchestrate.mockImplementationOnce(async () => ({
      vpsId: "1900001",
      hostingerBillingSubscriptionId: "hbs-new"
    }));
    const second = await runTermRenewalSweep(deps, { now: NOW });
    expect(second.migrated).toBe(1);
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalledWith(
      BIZ,
      "failed",
      expect.anything(),
      undefined,
      expect.anything()
    );
    // One purchase total: the tick-1 call yielded (no purchase ran) and
    // the tick-2 call is the only one that returned a box. (mock.results
    // records the returned promise either way, so await each call's value.)
    const [firstCall, secondCall] = orchestrate.mock.results;
    await expect(firstCall?.value).rejects.toBeInstanceOf(
      HostingerPurchaseLockYieldError
    );
    await expect(secondCall?.value).resolves.toMatchObject({ vpsId: "1900001" });
    expect(deps.hostinger.disableBillingAutoRenewal).toHaveBeenCalledWith("hbs-old");
  });

  it("bounds the purchase-lock wait by the remaining deploy budget", async () => {
    // Gap 2: the lock wait runs before the ready poll and must be bounded
    // by the same remaining budget the ready timeout is computed from.
    const deps = makeDeps();
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({
        readyTimeoutMs: 28 * 60 * 1000,
        purchaseLockWaitMs: 5 * 60 * 1000
      })
    );
  });

  it("continues cutover when provision throws but new box is deploy-complete", async () => {
    const deps = makeDeps({
      orchestrateProvisioning: vi.fn(async () => {
        throw new Error("vercel killed mid-deploy");
      }),
      tryRecoverDeployCompleteNewBox: vi.fn(async (_input, probeDeps) => {
        await probeDeps.getVirtualMachine?.(1900001);
        return {
          vpsId: "1900001",
          hostingerBillingSubscriptionId: "hbs-new"
        };
      })
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(deps.restoreBusinessData).toHaveBeenCalled();
    expect(deps.hostinger.disableBillingAutoRenewal).toHaveBeenCalledWith("hbs-old");
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "completed" })
    );
  });

  it("fails when provision returns no vpsId and recovery finds nothing", async () => {
    const deps = makeDeps({
      runProvisioningJob: vi.fn(async () => ({
        hostingerBillingSubscriptionId: "hbs-new",
        vpsId: ""
      })),
      tryRecoverDeployCompleteNewBox: vi.fn(async () => null)
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.findings[0]?.kind).toBe("migration_failed");
    expect(deps.hostinger.disableBillingAutoRenewal).not.toHaveBeenCalled();
  });

  it("restore failure leaves the old box renewing and stays resumable", async () => {
    const deps = makeDeps({
      restoreBusinessData: vi.fn(async () => {
        throw new Error("restore boom");
      })
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    // Resumable pause, not a terminal failure: the job stays running for
    // the watchdog, the owner gets one decision email, and the lease stays
    // held so no second sweep starts a competing migration.
    expect(result.findings[0]?.kind).toBe("migration_pending");
    expect(result.migrated).toBe(0);
    expect(deps.hostinger.disableBillingAutoRenewal).not.toHaveBeenCalled();
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalled();
    expect(deps.sendOwnerDecisionEmail).toHaveBeenCalledTimes(1);
    expect(deps.releaseVpsMigrationLock).not.toHaveBeenCalled();
  });

  it("still records migration_failed when the failed-ledger mark throws", async () => {
    // A terminal failure (provision throws, recovery finds nothing) marks
    // the job failed; a throwing ledger mark must not swallow the finding.
    const deps = makeDeps({
      orchestrateProvisioning: vi.fn(async () => {
        throw new Error("purchase failed");
      }),
      tryRecoverDeployCompleteNewBox: vi.fn(async () => null),
      markProvisioningJobOutcome: vi.fn(async () => {
        throw new Error("ledger down");
      })
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.findings[0]?.kind).toBe("migration_failed");
    expect(loggerWarnMock).toHaveBeenCalledWith(
      expect.stringContaining("markProvisioningJobOutcome(failed)"),
      expect.objectContaining({ error: "ledger down" })
    );

    const deps2 = makeDeps({
      orchestrateProvisioning: vi.fn(async () => {
        throw "purchase string";
      }),
      tryRecoverDeployCompleteNewBox: vi.fn(async () => null),
      markProvisioningJobOutcome: vi.fn(async () => {
        throw "ledger string";
      })
    });
    const result2 = await runTermRenewalSweep(deps2, { now: NOW });
    expect(result2.findings[0]?.kind).toBe("migration_failed");
    expect(loggerWarnMock).toHaveBeenCalledWith(
      expect.stringContaining("markProvisioningJobOutcome(failed)"),
      expect.objectContaining({ error: "ledger string" })
    );
  });

  it("billing repoint failure leaves the old box renewing and stays resumable", async () => {
    const deps = makeDeps({
      updateSubscription: vi.fn(async () => {
        throw new Error("db write failed");
      })
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    // The new box is serving but the repoint is an idempotent retry, so
    // the migration pauses instead of failing the job.
    expect(result.findings[0]?.kind).toBe("migration_pending");
    expect(deps.hostinger.disableBillingAutoRenewal).not.toHaveBeenCalled();
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalled();
    expect(deps.releaseVpsMigrationLock).not.toHaveBeenCalled();
  });

  it("handles VM lookup failure during candidate scan", async () => {
    const getVirtualMachine = vi.fn(async () => {
      throw new Error("hostinger 404");
    });
    const deps = makeDeps({
      hostinger: {
        ...makeDeps().hostinger,
        getVirtualMachine
      }
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.checked).toBe(0);
    expect(getVirtualMachine).toHaveBeenCalledTimes(1);
    expect(loggerWarnMock).toHaveBeenCalled();
  });

  it("does not retry an HTTP 500 VM lookup", async () => {
    const getVirtualMachine = vi.fn(async () => {
      throw new HostingerApiError("/api/vps/v1/virtual-machines/1800985", 500, null, "Hostinger API HTTP 500");
    });
    const deps = makeDeps({
      hostinger: { ...makeDeps().hostinger, getVirtualMachine }
    });
    const result = await runTermRenewalSweep(deps, { now: NOW, vmLookupRetryDelaysMs: [0, 0, 0] });
    expect(result.checked).toBe(0);
    expect(getVirtualMachine).toHaveBeenCalledTimes(1);
  });

  it("retries a Hostinger 503 on the old-box lookup and still migrates without owner notify", async () => {
    const running = (id: number) => ({
      id,
      state: "running",
      plan: "KVM 2",
      ipv4: [{ id: 1, address: id === 1900001 ? "5.6.7.8" : "1.2.3.4" }],
      subscription_id: id === 1900001 ? "hbs-new" : "hbs-old"
    });
    let calls = 0;
    const getVirtualMachine = vi.fn(async (id: number) => {
      calls += 1;
      if (calls === 1) {
        throw new HostingerApiError(
          `/api/vps/v1/virtual-machines/${id}`,
          0,
          null,
          `Hostinger API /api/vps/v1/virtual-machines/${id} timed out after 30000ms`
        );
      }
      // Calls 3 and 4 are the pre-backup lookup. Production aborted here on
      // a single HTTP 503 and reported it as a missing address.
      if (calls === 3 || calls === 4) {
        throw new HostingerApiError(
          `/api/vps/v1/virtual-machines/${id}`,
          503,
          null,
          "Hostinger API HTTP 503"
        );
      }
      return running(id);
    });
    const deps = makeDeps({
      hostinger: { ...makeDeps().hostinger, getVirtualMachine }
    });
    const result = await runTermRenewalSweep(deps, {
      now: NOW,
      // 1ms hits the real timer. A missing middle delay hits the zero fallback.
      vmLookupRetryDelaysMs: [1, undefined as unknown as number, 0]
    });
    expect(result.migrated).toBe(1);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "term-renewal sweep: VM lookup failed, retrying",
      expect.objectContaining({ vmId: 1800985, error: "Hostinger API HTTP 503" })
    );
    expect(deps.orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({ suppressOwnerNotify: true })
    );
    expect(deps.enqueueProvisioningJob).toHaveBeenCalledWith(
      expect.objectContaining({ suppressOwnerNotify: true })
    );
  });

  it("uses the default retry delays when a direct migrate omits them", async () => {
    const deps = makeDeps({ getBusiness: vi.fn(async () => null) });
    const result = await migrateTenantToFreshBox(
      {
        businessId: BIZ,
        vpsSize: "kvm2",
        fromSize: "kvm2",
        economicsDetail: "test",
        purpose: "term_renewal",
        requestedBy: "test",
        hostingerTerm: "1m",
        paidThroughAt: null,
        budgetStartedAtMs: NOW.getTime()
      },
      deps
    );
    expect(result).toEqual({ ok: false, terminal: true, detail: "business not found" });
  });

  it("refuses cutover when the new box id equals the old box id", async () => {
    // The pending-order poll guards against mistaking the tenant's live
    // box for a fresh VM, but the cutover is the last line of defense: if
    // the provision somehow returns the live box's own id as the "new"
    // box, cutting over would stop the only live box and then never-renew
    // it. Refuse, fail the job, and leave the old box running.
    const deps = makeDeps({
      orchestrateProvisioning: vi.fn(async () => ({
        vpsId: "1800985",
        hostingerBillingSubscriptionId: "hbs-old"
      }))
    });
    const result = await migrateTenantToFreshBox(
      {
        businessId: BIZ,
        vpsSize: "kvm2",
        fromSize: "kvm2",
        economicsDetail: "test",
        purpose: "term_renewal",
        requestedBy: "test",
        hostingerTerm: "1m",
        paidThroughAt: null,
        budgetStartedAtMs: NOW.getTime()
      },
      deps
    );
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/refusing cutover/);
    expect(result.detail).toMatch(/1800985/);
    expect(deps.markProvisioningJobOutcome).toHaveBeenCalledWith(
      BIZ,
      "failed",
      expect.stringContaining("refusing cutover"),
      undefined,
      { onlyInFlightPurpose: "term_renewal" }
    );
    expect(deps.hostinger.stopVirtualMachine).not.toHaveBeenCalled();
  });

  it("stops after three 503 retries and aborts before backup", async () => {
    let calls = 0;
    const getVirtualMachine = vi.fn(async (id: number) => {
      calls += 1;
      if (calls === 1) {
        return {
          id,
          state: "running",
          plan: "KVM 2",
          ipv4: [{ id: 1, address: "1.2.3.4" }],
          subscription_id: "hbs-old"
        };
      }
      throw new HostingerApiError(
        `/api/vps/v1/virtual-machines/${id}`,
        503,
        null,
        "Hostinger API HTTP 503"
      );
    });
    const deps = makeDeps({
      hostinger: { ...makeDeps().hostinger, getVirtualMachine }
    });
    const result = await runTermRenewalSweep(deps, { now: NOW, vmLookupRetryDelaysMs: [0, 0, 0] });
    expect(result.findings[0]?.kind).toBe("migration_failed");
    expect(result.findings[0]?.detail).toContain("no resolvable IP");
    expect(deps.backupBusinessData).not.toHaveBeenCalled();
    expect(getVirtualMachine).toHaveBeenCalledTimes(5);
  });

  it("falls back to expires_at when next_billing_at is missing", async () => {
    const deps = makeDeps({
      listBillingSubscriptions: vi.fn(async () => [
        { id: "hbs-old", status: "active", renewal_price: 5000, expires_at: "2026-07-21T00:00:00.000Z" }
      ])
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.checked).toBe(1);
  });

  it("skips inactive subscriptions and missing catalog prices", async () => {
    const inactiveDeps = makeDeps({
      listSubscriptionsByBusinessIds: vi.fn(async () => new Map([[BIZ, sub({ status: "canceled" })]]))
    });
    expect((await runTermRenewalSweep(inactiveDeps, { now: NOW })).checked).toBe(0);

    const noCatalogDeps = makeDeps({
      listCatalog: vi.fn(async () => [])
    });
    const result = await runTermRenewalSweep(noCatalogDeps, { now: NOW });
    expect(result.skippedEconomics).toBe(1);
  });

  it("reports claim failure as skipped_in_flight", async () => {
    const deps = makeDeps({
      tryClaimVpsMigration: vi.fn(async () => false)
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.findings[0]?.kind).toBe("skipped_in_flight");
  });

  it("continues past economics failures to find the next eligible tenant", async () => {
    const biz2 = "22222222-2222-3333-4444-555555555555";
    const deps = makeDeps({
      listBusinesses: vi.fn(async () => [
        biz({ id: BIZ, hostinger_vps_id: "1800985" }),
        biz({ id: biz2, name: "Cheap renewal", hostinger_vps_id: "1800999" })
      ]),
      listSubscriptionsByBusinessIds: vi.fn(
        async () =>
          new Map([
            [BIZ, sub()],
            [biz2, sub({ id: "sub-2", business_id: biz2, hostinger_billing_subscription_id: "hbs-2" })]
          ])
      ),
      listBillingSubscriptions: vi.fn(async () => [
        { id: "hbs-old", status: "active", renewal_price: 5000, next_billing_at: "2026-07-21T00:00:00.000Z" },
        { id: "hbs-2", status: "active", renewal_price: 5000, next_billing_at: "2026-07-21T18:00:00.000Z" }
      ]),
      listCatalog: vi.fn(async () => catalogKvm2Biennial(4800, 5000)),
      hostinger: {
        ...makeDeps().hostinger,
        getVirtualMachine: vi.fn(async (id: number) => ({
          id,
          state: "running",
          plan: "KVM 2",
          ipv4: [{ id: 1, address: "1.2.3.4" }],
          subscription_id: id === 1800999 ? "hbs-2" : "hbs-old"
        }))
      }
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.skippedEconomics).toBe(2);
    expect(result.migrated).toBe(0);
  });

  it("handles missing old VM IP and SSH key as migration failures", async () => {
    const noIpDeps = makeDeps({
      hostinger: {
        ...makeDeps().hostinger,
        getVirtualMachine: vi.fn(async (id: number) => ({
          id,
          state: "running",
          plan: "KVM 2",
          ipv4: [],
          subscription_id: "hbs-old"
        }))
      }
    });
    expect((await runTermRenewalSweep(noIpDeps, { now: NOW })).findings[0]?.kind).toBe(
      "migration_failed"
    );

    const noKeyDeps = makeDeps({
      getActiveVpsSshKey: vi.fn(async () => null)
    });
    expect((await runTermRenewalSweep(noKeyDeps, { now: NOW })).findings[0]?.kind).toBe(
      "migration_failed"
    );
  });

  it("resolves billing ids via VM detail and list fallbacks during migration", async () => {
    const deps = makeDeps({
      getSubscription: vi.fn(async () => sub({ hostinger_billing_subscription_id: null })),
      orchestrateProvisioning: vi.fn(async () => ({
        vpsId: "1900001",
        hostingerBillingSubscriptionId: null
      })),
      hostinger: {
        // Id-keyed, not a Once sequence: the phased migration resolves the
        // new box's IP in deploy, restore and verify, so a fixed sequence
        // would be consumed by the extra lookups.
        getVirtualMachine: vi.fn(async (id: number) =>
          id === 1900001
            ? {
                id,
                state: "running",
                plan: "KVM 2",
                ipv4: [{ id: 2, address: "5.6.7.8" }],
                subscription_id: "hbs-new"
              }
            : {
                id,
                state: "running",
                plan: "KVM 2",
                ipv4: [{ id: 1, address: "1.2.3.4" }],
                subscription_id: "hbs-old"
              }
        ),
        createSnapshot: vi.fn(async () => ({}) as never),
        stopVirtualMachine: vi.fn(async () => ({}) as never),
        listBillingSubscriptions: vi.fn(async () => [
          { id: "hbs-new", resource_id: "1900001" },
          { id: "hbs-old", resource_id: "1800985" }
        ] as never),
        disableBillingAutoRenewal: vi.fn(async () => ({}) as never)
      }
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
  });

  it("completes the migration when retiring the old key row fails", async () => {
    // Deliberately asymmetric with the pool/never_renew failures below: those
    // leave the old box renewing untracked (real money), while a stale key
    // row is bookkeeping noise that the one-shot can mop up later.
    const deps = makeDeps({
      retireVpsSshKeysForVps: vi.fn(async () => {
        throw new Error("postgrest down");
      })
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(result.findings[0]?.kind).toBe("migrated");
    expect(deps.releaseVpsToPool).toHaveBeenCalled();
  });

  it("retires the old key row before the box is returned to the pool", async () => {
    // A pooled box must not carry an active key belonging to its previous
    // tenant: adoptVpsForBusiness reuses whatever active row it finds.
    const order: string[] = [];
    const deps = makeDeps();
    (deps.retireVpsSshKeysForVps as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      order.push("retire");
      return 1;
    });
    (deps.releaseVpsToPool as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      order.push("pool");
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(order).toEqual(["retire", "pool"]);
  });

  it("fails the migration when pool return or never_renew marking fails", async () => {
    // Pool / never_renew failures block completion now: the cutover stays
    // resumable instead of failing the job, so the next tick retries the
    // same bookkeeping instead of leaving the old box adoptable + renewing.
    const poolFail = makeDeps({
      releaseVpsToPool: vi.fn(async () => {
        throw new Error("pool db down");
      })
    });
    const poolFailResult = await runTermRenewalSweep(poolFail, { now: NOW });
    expect(poolFailResult.migrated).toBe(0);
    expect(poolFailResult.findings[0]?.kind).toBe("migration_pending");
    expect(poolFail.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "failed",
        detail: expect.stringContaining("old-box bookkeeping failed")
      })
    );
    expect(poolFail.markProvisioningJobOutcome).not.toHaveBeenCalled();
    expect(poolFail.releaseVpsMigrationLock).not.toHaveBeenCalled();

    const neverRenewFail = makeDeps({
      markVpsNeverRenew: vi.fn(async () => {
        throw new Error("flag write failed");
      })
    });
    const neverRenewResult = await runTermRenewalSweep(neverRenewFail, { now: NOW });
    expect(neverRenewResult.migrated).toBe(0);
    expect(neverRenewResult.findings[0]?.kind).toBe("migration_pending");
    expect(neverRenewFail.markProvisioningJobOutcome).not.toHaveBeenCalled();
  });

  it("old billing disable failure blocks completion and retries instead of completing with FOLLOW-UP", async () => {
    // The old subscription's auto-renew must be off before the migration
    // completes: leaving two auto-renewing subs for one tenant is the
    // state the billing-posture cron flags. A failure pauses the cutover.
    const deps = makeDeps({
      hostinger: {
        ...makeDeps().hostinger,
        disableBillingAutoRenewal: vi.fn(async () => {
          throw new Error("hPanel says no");
        })
      }
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(0);
    expect(result.findings[0]?.kind).toBe("migration_pending");
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalled();
    expect(deps.sendOpsEmail).not.toHaveBeenCalledWith(
      expect.objectContaining({ phase: "completed" })
    );
  });

  it("warns when lock release fails after migration", async () => {
    const deps = makeDeps({
      releaseVpsMigrationLock: vi.fn(async () => {
        throw new Error("release failed");
      })
    });
    await runTermRenewalSweep(deps, { now: NOW });
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "term-renewal sweep: migration lock release failed",
      expect.any(Object)
    );
  });

  it("skips non-hostinger providers during candidate scan", async () => {
    const deps = makeDeps({
      listBusinesses: vi.fn(async () => [biz({ vps_provider: "byos" as never, hostinger_vps_id: "99" })])
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.checked).toBe(0);
  });

  it("returns migration_failed when business disappears mid-migration", async () => {
    const deps = makeDeps({
      getBusiness: vi.fn(async () => null)
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.findings[0]?.kind).toBe("migration_failed");
  });

  it("handles new VM IP lookup failure after provision", async () => {
    const deps = makeDeps({
      hostinger: {
        ...makeDeps().hostinger,
        getVirtualMachine: vi
          .fn()
          .mockResolvedValueOnce({
            id: 1800985,
            state: "running",
            plan: "KVM 2",
            ipv4: [{ id: 1, address: "1.2.3.4" }],
            subscription_id: "hbs-old"
          })
          .mockRejectedValueOnce(new Error("new vm 404"))
      }
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.findings[0]?.kind).toBe("migration_failed");
    expect(deps.hostinger.disableBillingAutoRenewal).not.toHaveBeenCalled();
  });

  it("handles billing repoint when there is no active subscription row", async () => {
    const deps = makeDeps({
      getSubscription: vi.fn(async () => null)
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(deps.updateSubscription).not.toHaveBeenCalled();
  });

  it("handles unknown old billing id at teardown", async () => {
    const deps = makeDeps({
      getSubscription: vi.fn(async () => sub({ hostinger_billing_subscription_id: null })),
      hostinger: {
        ...makeDeps().hostinger,
        getVirtualMachine: vi.fn(async (id: number) => ({
          id,
          state: "running",
          plan: "KVM 2",
          ipv4: [{ id: 1, address: "1.2.3.4" }]
        })),
        listBillingSubscriptions: vi.fn(async () => [])
      }
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(deps.hostinger.disableBillingAutoRenewal).not.toHaveBeenCalled();
  });

  it("resolves billing sub from VM subscription_id when the row has no billing id", async () => {
    const deps = makeDeps({
      listSubscriptionsByBusinessIds: vi.fn(
        async () => new Map([[BIZ, sub({ hostinger_billing_subscription_id: null })]])
      )
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.checked).toBe(1);
  });

  it("reports (never silently skips) a subscription without a billing_period", async () => {
    // HQ's real shape: active sub, billing_period null. The old bare
    // `continue` made the daily report indistinguishable from "nothing to
    // do"; the typed finding names who was never evaluated.
    const deps = makeDeps({
      listSubscriptionsByBusinessIds: vi.fn(
        async () => new Map([[BIZ, sub({ billing_period: null })]])
      )
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.checked).toBe(0);
    const skipped = result.findings.filter((f) => f.kind === "skipped_no_billing_period");
    expect(skipped).toHaveLength(1);
    expect(skipped[0].businessId).toBe(BIZ);
    expect(skipped[0].detail).toContain("no billing_period");
  });

  it("skips when no billing subscription resolves for the VM", async () => {
    const deps = makeDeps({
      listBillingSubscriptions: vi.fn(async () => []),
      hostinger: {
        ...makeDeps().hostinger,
        getVirtualMachine: vi.fn(async (id: number) => ({
          id,
          state: "running",
          plan: "KVM 2",
          ipv4: [{ id: 1, address: "1.2.3.4" }]
        }))
      }
    });
    expect((await runTermRenewalSweep(deps, { now: NOW })).checked).toBe(0);
  });

  it("fails migration guard for non-hostinger provider at migrate time", async () => {
    const deps = makeDeps({
      getBusiness: vi.fn(async () => biz({ vps_provider: "byos" as never }))
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.findings[0]?.kind).toBe("migration_failed");
    expect(result.findings[0]?.detail).toContain("Hostinger-only");
  });

  it("warns when snapshot or old billing list fallback fails", async () => {
    const snapshotDeps = makeDeps({
      hostinger: {
        ...makeDeps().hostinger,
        createSnapshot: vi.fn(async () => {
          throw new Error("snapshot denied");
        })
      }
    });
    expect((await runTermRenewalSweep(snapshotDeps, { now: NOW })).migrated).toBe(1);

    const billingListDeps = makeDeps({
      getSubscription: vi.fn(async () => sub({ hostinger_billing_subscription_id: null })),
      hostinger: {
        ...makeDeps().hostinger,
        // Id-keyed, not a Once sequence: the phased migration resolves the
        // new box's IP in deploy, restore and verify.
        getVirtualMachine: vi.fn(async (id: number) =>
          id === 1900001
            ? {
                id,
                state: "running",
                plan: "KVM 2",
                ipv4: [{ id: 2, address: "5.6.7.8" }],
                subscription_id: "hbs-new"
              }
            : {
                id,
                state: "running",
                plan: "KVM 2",
                ipv4: [{ id: 1, address: "1.2.3.4" }]
              }
        ),
        listBillingSubscriptions: vi.fn(async () => {
          throw new Error("billing list down");
        })
      }
    });
    expect((await runTermRenewalSweep(billingListDeps, { now: NOW })).migrated).toBe(1);
  });

  it("warns when old VM stop fails after successful cutover", async () => {
    const deps = makeDeps({
      hostinger: {
        ...makeDeps().hostinger,
        stopVirtualMachine: vi.fn(async () => {
          throw new Error("stop failed");
        })
      }
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "completed",
        detail: expect.stringContaining("stopped=false")
      })
    );
  });

  it("uses defaults and alternate billing price fields during the sweep", async () => {
    // This case deliberately omits `now` to exercise the default clock, so the
    // renewal date has to be relative to the real one, not a fixed literal.
    const oneDayOut = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const deps = makeDeps({
      listBillingSubscriptions: vi.fn(async () => [
        { id: "hbs-old", status: "active", total_price: 5000, next_billing_at: oneDayOut }
      ])
    });
    expect((await runTermRenewalSweep(deps)).migrated).toBe(1);
  });

  it("fails restore when the new VM has no public IP", async () => {
    const hostinger = makeDeps().hostinger;
    hostinger.getVirtualMachine = vi
      .fn()
      .mockResolvedValueOnce({
        id: 1800985,
        state: "running",
        plan: "KVM 2",
        ipv4: [{ id: 1, address: "1.2.3.4" }],
        subscription_id: "hbs-old"
      })
      .mockResolvedValueOnce({
        id: 1800985,
        state: "running",
        plan: "KVM 2",
        ipv4: [{ id: 1, address: "1.2.3.4" }],
        subscription_id: "hbs-old"
      })
      .mockResolvedValueOnce({
        id: 1900001,
        state: "running",
        plan: "KVM 2",
        ipv4: []
      });
    const deps = makeDeps({ hostinger });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.findings[0]?.kind).toBe("migration_failed");
    expect(deps.hostinger.disableBillingAutoRenewal).not.toHaveBeenCalled();
  });

  it("resolves new billing id from VM detail and billing list fallbacks", async () => {
    const hostinger = makeDeps().hostinger;
    // Id-keyed, not a Once sequence: the phased migration resolves the
    // new box's IP in deploy, restore and verify, so a fixed sequence
    // would be consumed by the extra lookups. The new box carries its
    // billing id in the VM detail, so the list fallback is never reached.
    hostinger.getVirtualMachine = vi.fn(async (id: number) =>
      id === 1900001
        ? {
            id,
            state: "running",
            plan: "unknown-plan",
            ipv4: [{ id: 2, address: "5.6.7.8" }],
            subscription_id: "hbs-from-vm"
          }
        : {
            id,
            state: "running",
            plan: "KVM 2",
            ipv4: [{ id: 1, address: "1.2.3.4" }],
            subscription_id: "hbs-old"
          }
    );
    const deps = makeDeps({
      orchestrateProvisioning: vi.fn(async () => ({
        vpsId: "1900001",
        hostingerBillingSubscriptionId: null
      })),
      hostinger: {
        ...hostinger,
        listBillingSubscriptions: vi.fn(async () => [{ id: "hbs-from-list", resource_id: "1900001" }] as never)
      }
    });
    expect((await runTermRenewalSweep(deps, { now: NOW })).migrated).toBe(1);
    expect(deps.updateSubscription).toHaveBeenCalledWith("sub-1", {
      hostinger_billing_subscription_id: "hbs-from-vm"
    });
  });

  it("stringifies non-Error failures in backup and billing-list fallback paths", async () => {
    const backupDeps = makeDeps({
      backupBusinessData: vi.fn(async () => {
        throw "string backup boom";
      })
    });
    expect((await runTermRenewalSweep(backupDeps, { now: NOW })).findings[0]?.detail).toContain(
      "string backup boom"
    );

    const hostinger = makeDeps().hostinger;
    // Id-keyed, not a Once sequence: the phased migration resolves the
    // new box's IP in deploy, restore and verify.
    hostinger.getVirtualMachine = vi.fn(async (id: number) =>
      id === 1900001
        ? {
            id,
            state: "running",
            plan: "KVM 2",
            ipv4: [{ id: 2, address: "5.6.7.8" }],
            subscription_id: "hbs-new"
          }
        : {
            id,
            state: "running",
            plan: "KVM 2",
            ipv4: [{ id: 1, address: "1.2.3.4" }],
            subscription_id: "hbs-old"
          }
    );
    const billingListDeps = makeDeps({
      getSubscription: vi.fn(async () => sub({ hostinger_billing_subscription_id: null })),
      hostinger: {
        ...hostinger,
        listBillingSubscriptions: vi.fn(async () => {
          throw "string list boom";
        })
      }
    });
    expect((await runTermRenewalSweep(billingListDeps, { now: NOW })).migrated).toBe(1);
  });

  it("ignores invalid hostinger_vps_id values during candidate scan", async () => {
    const deps = makeDeps({
      listBusinesses: vi.fn(async () => [biz({ hostinger_vps_id: "not-a-number" })])
    });
    expect((await runTermRenewalSweep(deps, { now: NOW })).checked).toBe(0);
  });

  it("skips when VM subscription_id does not map to a billing row", async () => {
    const deps = makeDeps({
      listSubscriptionsByBusinessIds: vi.fn(
        async () => new Map([[BIZ, sub({ hostinger_billing_subscription_id: null })]])
      ),
      hostinger: {
        ...makeDeps().hostinger,
        getVirtualMachine: vi.fn(async (id: number) => ({
          id,
          state: "running",
          plan: "KVM 2",
          ipv4: [{ id: 1, address: "1.2.3.4" }],
          subscription_id: "missing-billing-row"
        }))
      }
    });
    expect((await runTermRenewalSweep(deps, { now: NOW })).checked).toBe(0);
  });

  it("covers remaining billing-resolution and migration edge branches", async () => {
    const noDatesDeps = makeDeps({
      listBillingSubscriptions: vi.fn(async () => [
        { id: "hbs-old", status: "active", renewal_price: 5000, next_billing_at: null, expires_at: null }
      ])
    });
    expect((await runTermRenewalSweep(noDatesDeps, { now: NOW })).checked).toBe(0);

    const noPriceDeps = makeDeps({
      listBillingSubscriptions: vi.fn(async () => [
        { id: "hbs-old", status: "active", next_billing_at: "2026-07-21T00:00:00.000Z" }
      ])
    });
    expect((await runTermRenewalSweep(noPriceDeps, { now: NOW })).skippedEconomics).toBe(1);

    const defaultResidencyDeps = makeDeps({
      listBusinesses: vi.fn(async () => {
        const row = biz();
        delete (row as { data_residency_mode?: string }).data_residency_mode;
        return [row];
      })
    });
    expect((await runTermRenewalSweep(defaultResidencyDeps, { now: NOW })).migrated).toBe(1);

    const noVpsIdDeps = makeDeps({
      listBusinesses: vi.fn(async () => [
        {
          ...biz(),
          hostinger_vps_id: null,
          data_residency_mode: undefined
        } as BusinessRow
      ])
    });
    expect((await runTermRenewalSweep(noVpsIdDeps, { now: NOW })).checked).toBe(0);

    const hostinger = makeDeps().hostinger;
    // Id-keyed, not a Once sequence: the phased migration resolves the
    // new box's IP in deploy, restore and verify.
    hostinger.getVirtualMachine = vi.fn(async (id: number) =>
      id === 1900001
        ? {
            id,
            state: "running",
            plan: "KVM 2",
            ipv4: [{ id: 2, address: "5.6.7.8" }]
          }
        : {
            id,
            state: "running",
            plan: "KVM 2",
            ipv4: [{ id: 1, address: "1.2.3.4" }],
            subscription_id: "hbs-old"
          }
    );
    const listFallbackDeps = makeDeps({
      getBusiness: vi.fn(async () => biz({ hostinger_vps_id: null })),
      getSubscription: vi.fn(async () => sub({ hostinger_billing_subscription_id: null })),
      backupBusinessData: vi.fn(async (_input, opts) => {
        await opts?.sshKeyLookup?.(BIZ);
        return { storagePath: "backups/biz.tgz", sizeBytes: 100, sha256: "abc" };
      }),
      orchestrateProvisioning: vi.fn(async () => ({
        vpsId: "1900001",
        hostingerBillingSubscriptionId: null
      })),
      hostinger: {
        ...hostinger,
        listBillingSubscriptions: vi.fn(async () => [])
      }
    });
    const listResult = await runTermRenewalSweep(listFallbackDeps, { now: NOW });
    expect(listResult.findings[0]?.kind).toBe("migration_failed");
    expect(listFallbackDeps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "started", detail: expect.stringContaining("Old box: none") })
    );

    const oldBillingFindHostinger = makeDeps().hostinger;
    // Id-keyed: the old box carries no subscription_id, so the prologue
    // falls through to the billing list and finds hbs-found-old.
    oldBillingFindHostinger.getVirtualMachine = vi.fn(async (id: number) =>
      id === 1900001
        ? {
            id,
            state: "running",
            plan: "KVM 2",
            ipv4: [{ id: 2, address: "5.6.7.8" }],
            subscription_id: "hbs-new"
          }
        : {
            id,
            state: "running",
            plan: "KVM 2",
            ipv4: [{ id: 1, address: "1.2.3.4" }]
          }
    );
    const oldBillingFindDeps = makeDeps({
      getSubscription: vi.fn(async () => sub({ hostinger_billing_subscription_id: null })),
      hostinger: {
        ...oldBillingFindHostinger,
        listBillingSubscriptions: vi.fn(async () => [
          { id: "hbs-found-old", resource_id: "1800985", status: "active" },
          { id: "hbs-new", resource_id: "1900001", status: "active" }
        ])
      }
    });
    expect((await runTermRenewalSweep(oldBillingFindDeps, { now: NOW })).migrated).toBe(1);
    expect(oldBillingFindDeps.hostinger.disableBillingAutoRenewal).toHaveBeenCalledWith("hbs-found-old");

    const noNewBillingHostinger = makeDeps().hostinger;
    // Id-keyed: the new box carries no billing id anywhere (VM detail
    // empty, list has no matching row), so the cutover cannot repoint.
    noNewBillingHostinger.getVirtualMachine = vi.fn(async (id: number) =>
      id === 1900001
        ? {
            id,
            state: "running",
            plan: "KVM 2",
            ipv4: [{ id: 2, address: "5.6.7.8" }]
          }
        : {
            id,
            state: "running",
            plan: "KVM 2",
            ipv4: [{ id: 1, address: "1.2.3.4" }],
            subscription_id: "hbs-old"
          }
    );
    const noNewBillingDeps = makeDeps({
      orchestrateProvisioning: vi.fn(async () => ({
        vpsId: "1900001",
        hostingerBillingSubscriptionId: null
      })),
      hostinger: {
        ...noNewBillingHostinger,
        listBillingSubscriptions: vi.fn(async () => [{ id: "other-sub", resource_id: "9999999" }] as never)
      }
    });
    // A missing new billing id is a retryable cutover blocker (the id
    // may appear in Hostinger's list on the next tick), not a terminal
    // failure: the migration pauses instead of failing the job.
    expect((await runTermRenewalSweep(noNewBillingDeps, { now: NOW })).findings[0]?.kind).toBe(
      "migration_pending"
    );
  });
});

/**
 * The 2026-08-28/29 incident: two consecutive migration_failed findings
 * recorded ok=true, error_count=0, because the recorder counts only the
 * errors/failures keys and these sweeps reported failures under findings.
 * Day one paged nothing; day two paged only because a retry budget tripped
 * the slow threshold. failures[] is the channel the recorder counts, so a
 * failed migration pages as a partial failure the same night.
 */
describe("failures mirror migration_failed findings for the run recorder", () => {
  it("is empty when nothing failed", async () => {
    const result = await runTermRenewalSweep(makeDeps(), { now: NOW });
    expect(result.failures).toEqual([]);
  });

  it("carries one line per migration_failed, naming tenant, vm, and detail", async () => {
    const deps = makeDeps({
      backupBusinessData: vi.fn(async () => {
        throw new Error("ssh down");
      })
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    const failed = result.findings.filter((f) => f.kind === "migration_failed");
    expect(failed.length).toBeGreaterThan(0);
    expect(result.failures).toHaveLength(failed.length);
    for (const f of failed) {
      expect(result.failures.join(" ")).toContain(f.businessName);
      expect(result.failures.join(" ")).toContain(String(f.vmId));
      expect(result.failures.join(" ")).toContain(f.detail);
    }
  });
});

function catalogTimeout(): HostingerApiError {
  return new HostingerApiError(
    "/api/billing/v1/catalog?category=VPS",
    0,
    null,
    "Hostinger API /api/billing/v1/catalog?category=VPS timed out after 30000ms"
  );
}

describe("Hostinger list flakes do not crash the sweep", () => {
  it("retries a catalog timeout and then continues", async () => {
    const listCatalog = vi
      .fn()
      .mockRejectedValueOnce(catalogTimeout())
      .mockResolvedValueOnce(catalogKvm2Biennial(3500, 5000));
    const result = await runTermRenewalSweep(makeDeps({ listCatalog }), { now: NOW });
    expect(result.hostingerUnavailable).toBeUndefined();
    expect(result.failures).toEqual([]);
    expect(listCatalog).toHaveBeenCalledTimes(2);
  });

  it("returns hostingerUnavailable after two flakes, with an empty failures list", async () => {
    const result = await runTermRenewalSweep(
      makeDeps({
        listCatalog: vi.fn(async () => {
          throw catalogTimeout();
        })
      }),
      { now: NOW }
    );
    expect(result.hostingerUnavailable).toContain("timed out after 30000ms");
    expect(result.failures).toEqual([]);
    expect(result.checked).toBe(0);
    expect(loggerWarnMock).toHaveBeenCalled();
  });

  it("still throws a non-flake Hostinger failure", async () => {
    await expect(
      runTermRenewalSweep(
        makeDeps({
          listCatalog: vi.fn(async () => {
            throw new Error("catalog 500");
          })
        }),
        { now: NOW }
      )
    ).rejects.toThrow("catalog 500");
  });
});

function monthlyCatalogItem(
  size: "kvm1" | "kvm2" | "kvm4" | "kvm8",
  firstPeriodCents: number
): CatalogItem {
  return {
    id: `hostingercom-vps-${size}`,
    name: size,
    category: "VPS",
    prices: [
      {
        id: `hostingercom-vps-${size}-usd-1m`,
        name: "1m",
        currency: "USD",
        price: 5000,
        first_period_price: firstPeriodCents,
        period: 1,
        period_unit: "month"
      }
    ]
  };
}

describe("runTermRenewalSweep purchase size", () => {
  function renewalDeps(input: {
    row: BusinessRow;
    tiers: Array<"starter" | "standard" | "enterprise">;
    items: CatalogItem[];
    renewalCents: number;
  }) {
    const monthly = sub({ business_id: input.row.id, billing_period: "monthly" });
    return makeDeps({
      listBusinesses: vi.fn(async () => [input.row]),
      listSubscriptionsByBusinessIds: vi.fn(async () => new Map([[input.row.id, monthly]])),
      listSubscriptionTiersByBusinessIds: vi.fn(
        async () => new Map([[input.row.id, input.tiers]])
      ),
      listCatalog: vi.fn(async () => input.items),
      listBillingSubscriptions: vi.fn(async () => [
        {
          id: "hbs-old",
          status: "active",
          renewal_price: input.renewalCents,
          next_billing_at: "2026-07-21T12:00:00.000Z"
        }
      ]),
      getBusiness: vi.fn(async () => input.row),
      getSubscription: vi.fn(async () => monthly)
    });
  }

  it("buys kvm1 for a Starter whose kvm2 pin is a leftover Standard record, even below the savings gate", async () => {
    const row = biz({ tier: "starter", vps_size: "kvm2", name: "KIN Integrated Child Health" });
    const deps = renewalDeps({
      row,
      tiers: ["starter", "standard"],
      items: [monthlyCatalogItem("kvm1", 2400), monthlyCatalogItem("kvm2", 2400)],
      renewalCents: 2449
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "started",
        detail: expect.stringContaining("Tier resize kvm2 to kvm1")
      })
    );
    expect(deps.orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({ tier: "starter", vpsSize: "kvm1", billingPeriod: "monthly" })
    );
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "started", fromSize: "kvm2", toSize: "kvm1" })
    );
  });

  it("keeps a Starter kvm2 pin that no other plan explains, and still applies the savings gate", async () => {
    const row = biz({ tier: "starter", vps_size: "kvm2" });
    // kvm1 would clear the savings gate. Staying on kvm2 does not, so a
    // migration here would mean the leftover rule fired without a Standard row.
    const deps = renewalDeps({
      row,
      tiers: ["starter"],
      items: [monthlyCatalogItem("kvm1", 100), monthlyCatalogItem("kvm2", 2400)],
      renewalCents: 2449
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(0);
    expect(result.findings[0].kind).toBe("skipped_economics");
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
  });

  it("keeps kvm2 when an operator override says so, even with a Standard history", async () => {
    const row = biz({ tier: "starter", vps_size: "kvm2", vps_size_override: "kvm2" });
    const deps = renewalDeps({
      row,
      tiers: ["starter", "standard"],
      items: [monthlyCatalogItem("kvm1", 100), monthlyCatalogItem("kvm2", 2400)],
      renewalCents: 2449
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(0);
    expect(result.findings[0].kind).toBe("skipped_economics");
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
  });

  it("keeps an Enterprise kvm1 downsize that does not match a previous plan default", async () => {
    const row = biz({ tier: "enterprise", vps_size: "kvm1" });
    const deps = renewalDeps({
      row,
      tiers: ["standard", "enterprise"],
      items: [monthlyCatalogItem("kvm1", 1000)],
      renewalCents: 2449
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({ tier: "enterprise", vpsSize: "kvm1" })
    );
  });

  it("buys kvm2 for a Standard whose kvm1 pin is a leftover Starter record, even when kvm2 is not cheaper", async () => {
    const row = biz({ tier: "standard", vps_size: "kvm1" });
    const deps = renewalDeps({
      row,
      tiers: ["starter", "standard"],
      items: [monthlyCatalogItem("kvm1", 500), monthlyCatalogItem("kvm2", 3000)],
      renewalCents: 1000
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({ tier: "standard", vpsSize: "kvm2" })
    );
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({ fromSize: "kvm1", toSize: "kvm2" })
    );
  });

  it("keeps a live null-pin Starter on legacy kvm2 when they have never had another plan", async () => {
    const row = biz({ tier: "starter", vps_size: null });
    const deps = renewalDeps({
      row,
      tiers: ["starter"],
      items: [monthlyCatalogItem("kvm1", 100), monthlyCatalogItem("kvm2", 2400)],
      renewalCents: 2449
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(0);
    expect(result.findings[0].kind).toBe("skipped_economics");
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
  });

  it("buys the Starter default when a null pin follows another plan", async () => {
    const row = biz({ tier: "starter", vps_size: null });
    const deps = renewalDeps({
      row,
      tiers: ["starter", "standard"],
      items: [monthlyCatalogItem("kvm1", 2400), monthlyCatalogItem("kvm2", 100)],
      renewalCents: 2449
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({ tier: "starter", vpsSize: "kvm1" })
    );
  });

  it("keeps the savings gate when a null pin is a kept Starter box on Standard", async () => {
    // Oldest plan is Starter, so the unpinned box is legacy kvm2. The
    // Standard purchase is also kvm2. Comparing against Standard's legacy
    // kvm8 would skip the gate and buy another kvm2.
    const row = biz({ tier: "standard", vps_size: null });
    const deps = renewalDeps({
      row,
      tiers: ["starter", "standard"],
      items: [monthlyCatalogItem("kvm2", 2400), monthlyCatalogItem("kvm8", 100)],
      renewalCents: 2449
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(0);
    expect(result.findings[0].kind).toBe("skipped_economics");
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
  });

  it("still resizes a kept null-pin Starter box when the new plan needs kvm8", async () => {
    const row = biz({ tier: "enterprise", vps_size: null });
    const deps = renewalDeps({
      row,
      tiers: ["starter", "enterprise"],
      items: [monthlyCatalogItem("kvm8", 5000), monthlyCatalogItem("kvm2", 100)],
      renewalCents: 2449
    });
    const result = await runTermRenewalSweep(deps, { now: NOW });
    expect(result.migrated).toBe(1);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({ tier: "enterprise", vpsSize: "kvm8" })
    );
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({ fromSize: "kvm2", toSize: "kvm8" })
    );
  });
});

/**
 * Resumable migrations (KYP incident, Nov 27 2026). The migration is a
 * state machine persisted in `migration_*` progress rows; resumeMigration
 * re-enters at the first incomplete phase. The store below stands in for
 * the coworker_logs table: recordProgress appends migration rows and
 * getLatestMigrationStatus reads the newest one back, the way the real
 * progress reader does.
 */
type MigrationRow = {
  phase: string;
  percent: number;
  status: "thinking" | "success" | "error";
  detail: Record<string, unknown>;
  /** Created-at of the seeded row; defaults to NOW, i.e. a recent row. */
  updatedAt?: string;
};

function makeMigrationStore() {
  const migrationRows: MigrationRow[] = [];
  const provisioningRows: Array<{
    phase: string;
    percent: number;
    status: "thinking" | "success" | "error";
    updatedAt?: string;
  }> = [];
  const recordProgress = vi.fn(
    async (params: {
      businessId: string;
      phase: string;
      percent: number;
      message: string;
      source: string;
      status?: "thinking" | "success" | "error";
      detail?: Record<string, unknown>;
    }) => {
      if (params.phase.startsWith("migration_")) {
        migrationRows.push({
          phase: params.phase,
          percent: params.percent,
          status:
            params.status ?? (params.percent >= 100 ? "success" : "thinking"),
          detail: params.detail ?? {}
        });
      }
      return {} as never;
    }
  );
  const getLatestMigrationStatus = vi.fn(async () => {
    const row = migrationRows[migrationRows.length - 1] ?? null;
    if (!row) return null;
    return {
      phase: row.phase,
      percent: row.percent,
      updatedAt: row.updatedAt ?? "2026-07-20T12:00:00.000Z",
      logStatus: row.status,
      detail: row.detail
    };
  });
  const getLatestProvisioningStatus = vi.fn(async () => {
    const row = provisioningRows[provisioningRows.length - 1] ?? null;
    if (!row) return null;
    return {
      percent: row.percent,
      // One second after NOW. A migration whose budget start is NOW then
      // treats the row as its own progress. A stale signup row sets an
      // earlier updatedAt instead.
      updatedAt: row.updatedAt ?? "2026-07-20T12:00:01.000Z",
      phase: row.phase,
      logStatus: row.status
    };
  });
  return {
    migrationRows,
    provisioningRows,
    recordProgress,
    getLatestMigrationStatus,
    getLatestProvisioningStatus,
    seedMigrationRow(row: MigrationRow) {
      migrationRows.push(row);
    },
    seedProvisioningRow(row: {
      phase: string;
      percent: number;
      status: "thinking" | "success" | "error";
      updatedAt?: string;
    }) {
      provisioningRows.push(row);
    }
  };
}

function migrationState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    purpose: "term_renewal",
    requestedBy: "term-renewal-sweep",
    tier: "standard",
    vpsSize: "kvm2",
    billingPeriod: "biennial",
    hostingerTerm: "2y",
    oldVmId: 1800985,
    oldBillingId: "hbs-old",
    newVmId: null,
    newBillingId: null,
    orderId: null,
    backupPath: null,
    budgetStartedAtMs: NOW.getTime(),
    waitingVmId: null,
    restoreError: null,
    restoreFailedAt: null,
    decisionEmailSent: false,
    ...overrides
  };
}

describe("resumeMigration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function resumeDeps(
    store: ReturnType<typeof makeMigrationStore>,
    overrides: Partial<TermRenewalSweepDeps> = {}
  ): TermRenewalSweepDeps {
    return makeDeps({
      recordProgress: store.recordProgress,
      getLatestMigrationStatus: store.getLatestMigrationStatus,
      getLatestProvisioningStatus: store.getLatestProvisioningStatus,
      renewVpsMigrationLock: vi.fn(async () => true),
      sendOwnerDecisionEmail: vi.fn(async () => undefined),
      nowMs: () => NOW.getTime(),
      // Verify probes the box the migration state names, so the default
      // recovery stub answers with the state's new VM id.
      tryRecoverDeployCompleteNewBox: vi.fn(async () => {
        const latest = store.migrationRows[store.migrationRows.length - 1];
        const newVmId = (latest?.detail.newVmId as number | null) ?? 1900001;
        return {
          vpsId: String(newVmId),
          hostingerBillingSubscriptionId: "hbs-new"
        };
      }),
      ...overrides
    } as Partial<TermRenewalSweepDeps>);
  }

  it("KYP replay: provision throw + deploy-complete recovery runs restore and cutover", async () => {
    const store = makeMigrationStore();
    const deps = resumeDeps(store, {
      orchestrateProvisioning: vi.fn(async () => {
        throw new Error("vercel killed mid-deploy");
      }),
      tryRecoverDeployCompleteNewBox: vi.fn(async () => ({
        vpsId: "1900001",
        hostingerBillingSubscriptionId: "hbs-new"
      }))
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(result.terminal).toBe(true);
    expect(deps.restoreBusinessData).toHaveBeenCalledTimes(1);
    expect(deps.hostinger.disableBillingAutoRenewal).toHaveBeenCalledWith("hbs-old");
    expect(deps.hostinger.disableBillingAutoRenewal).not.toHaveBeenCalledWith("hbs-new");
    expect(deps.hostinger.stopVirtualMachine).toHaveBeenCalledWith(1800985);
    expect(deps.releaseVpsToPool).toHaveBeenCalledWith(
      expect.objectContaining({ vmId: 1800985 })
    );
    expect(deps.markVpsNeverRenew).toHaveBeenCalledWith(1800985);
    expect(deps.markProvisioningJobOutcome).toHaveBeenCalledWith(BIZ, "succeeded");
    expect(store.migrationRows.map((r) => r.phase)).toContain("migration_complete");
  });

  it("KYP replay, chunked: one phase per invocation, no second purchase", async () => {
    const store = makeMigrationStore();
    const deps = resumeDeps(store);
    const first = await resumeMigration(
      { businessId: BIZ, purpose: "term_renewal" },
      deps,
      { chunked: true }
    );
    expect(first.ok).toBe(false);
    expect(first.terminal).toBe(false);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledTimes(1);
    expect(deps.restoreBusinessData).not.toHaveBeenCalled();
    // The deploy phase records the old-box identity before the purchase,
    // then the deploy-complete row.
    expect(store.migrationRows.map((r) => r.phase)).toEqual([
      "migration_deploy_waiting",
      "migration_deploy"
    ]);

    const second = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(second.ok).toBe(true);
    expect(second.terminal).toBe(true);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledTimes(1);
    expect(deps.restoreBusinessData).toHaveBeenCalledTimes(1);
    expect(deps.backupBusinessData).toHaveBeenCalledTimes(1);
    expect(deps.hostinger.disableBillingAutoRenewal).toHaveBeenCalledWith("hbs-old");
  });

  it("resumes a mid-deploy detached run without buying again", async () => {
    const store = makeMigrationStore();
    store.seedProvisioningRow({
      phase: "remote_deploy_starting",
      percent: 40,
      status: "thinking"
    });
    const resumeDeploy = vi.fn(async () => ({
      hostingerBillingSubscriptionId: "hbs-new",
      vpsId: "1900001"
    }));
    const deps = resumeDeps(store, {
      resumeMigrationDeploy: resumeDeploy,
      tryRecoverDeployCompleteNewBox: vi.fn(async () => ({
        vpsId: "1900001",
        hostingerBillingSubscriptionId: "hbs-new"
      }))
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(resumeDeploy).toHaveBeenCalledTimes(1);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    expect(deps.restoreBusinessData).toHaveBeenCalledTimes(1);
    expect(deps.hostinger.disableBillingAutoRenewal).toHaveBeenCalledWith("hbs-old");
  });

  it("Scar Fairy: a still-building box yields instead of failing, then adopts on a later tick", async () => {
    const store = makeMigrationStore();
    const orchestrate = vi.fn(async (input: { adoptVmId?: number | null }) => {
      if (input.adoptVmId === 2206540) {
        return { vpsId: "2206540", hostingerBillingSubscriptionId: "hbs-new" };
      }
      throw new Error(
        "Provisioning failed after Hostinger created VM 2206540, so the charge has already landed: " +
          "VPS 2206540 not running after 1500000ms (polling every 10000ms)"
      );
    });
    const deps = resumeDeps(store, { orchestrateProvisioning: orchestrate });
    const first = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(first.ok).toBe(false);
    expect(first.terminal).toBe(false);
    expect(first.detail).toMatch(/still building/);
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalled();
    expect(deps.restoreBusinessData).not.toHaveBeenCalled();
    // Two waiting rows: the old-box identity recorded before the purchase,
    // then the still-building yield naming the bought box.
    expect(store.migrationRows.map((r) => r.phase)).toEqual([
      "migration_deploy_waiting",
      "migration_deploy_waiting"
    ]);
    expect(store.migrationRows.at(-1)?.detail.waitingVmId).toBe(2206540);

    // The box is still building on the next tick: adopt refuses, still no failure.
    const stillBuilding = vi.fn(async () => {
      throw new Error(
        "adopt failed for business on VM 2206540 while it was still building (state=installing)"
      );
    });
    const deps2 = resumeDeps(store, { orchestrateProvisioning: stillBuilding });
    const second = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps2);
    expect(second.ok).toBe(false);
    expect(second.terminal).toBe(false);
    expect(deps2.markProvisioningJobOutcome).not.toHaveBeenCalled();

    // The box finishes: the waiting tick adopts it, no second purchase.
    const deps3 = resumeDeps(store, { orchestrateProvisioning: orchestrate });
    const third = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps3);
    expect(third.ok).toBe(true);
    expect(third.terminal).toBe(true);
    expect(orchestrate).toHaveBeenCalledWith(expect.objectContaining({ adoptVmId: 2206540 }));
    expect(deps3.restoreBusinessData).toHaveBeenCalledTimes(1);
    expect(deps3.hostinger.disableBillingAutoRenewal).toHaveBeenCalledWith("hbs-old");
  });

  it("restore-unconfirmed: old box untouched, owner emailed once, job stays running", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      restoreBusinessData: vi.fn(async () => {
        throw new Error("restore boom");
      })
    });
    const first = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(first.ok).toBe(false);
    expect(first.terminal).toBe(false);
    expect(deps.hostinger.disableBillingAutoRenewal).not.toHaveBeenCalled();
    expect(deps.hostinger.stopVirtualMachine).not.toHaveBeenCalled();
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalled();
    expect(deps.sendOwnerDecisionEmail).toHaveBeenCalledTimes(1);
    expect(deps.sendOwnerDecisionEmail).toHaveBeenCalledWith(
      expect.objectContaining({ ownerEmail: "amy@example.com", businessId: BIZ })
    );
    expect(store.migrationRows.at(-1)?.phase).toBe("migration_restore");
    expect(store.migrationRows.at(-1)?.status).toBe("error");

    // A retry that still cannot confirm restore does not re-email the owner.
    const second = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(second.terminal).toBe(false);
    expect(deps.sendOwnerDecisionEmail).toHaveBeenCalledTimes(1);
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalled();
  });

  it("resumes at verify without re-running restore, and at cutover without re-verifying", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_restore",
      percent: 50,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const recover = vi.fn(async () => ({
      vpsId: "1900001",
      hostingerBillingSubscriptionId: "hbs-new"
    }));
    const deps = resumeDeps(store, { tryRecoverDeployCompleteNewBox: recover });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(deps.restoreBusinessData).not.toHaveBeenCalled();
    expect(recover).toHaveBeenCalledTimes(1);
    expect(deps.hostinger.disableBillingAutoRenewal).toHaveBeenCalledWith("hbs-old");

    const store2 = makeMigrationStore();
    store2.seedMigrationRow({
      phase: "migration_verify",
      percent: 75,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const recover2 = vi.fn(async () => ({
      vpsId: "1900001",
      hostingerBillingSubscriptionId: "hbs-new"
    }));
    const deps2 = resumeDeps(store2, { tryRecoverDeployCompleteNewBox: recover2 });
    const result2 = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps2);
    expect(result2.ok).toBe(true);
    expect(deps2.restoreBusinessData).not.toHaveBeenCalled();
    expect(recover2).not.toHaveBeenCalled();
    expect(deps2.hostinger.disableBillingAutoRenewal).toHaveBeenCalledWith("hbs-old");
  });

  it("re-running a completed migration is a no-op", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_complete",
      percent: 100,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store);
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(result.terminal).toBe(true);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    expect(deps.restoreBusinessData).not.toHaveBeenCalled();
    expect(deps.hostinger.disableBillingAutoRenewal).not.toHaveBeenCalled();
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalled();
  });

  it("cutover blockers stay resumable: disable, pool and never_renew each retry", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_verify",
      percent: 75,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const disable = vi.fn(async () => {
      throw new Error("hostinger 500");
    });
    const deps = resumeDeps(store, {
      hostinger: {
        ...makeDeps({}).hostinger,
        disableBillingAutoRenewal: disable
      } as never
    });
    const first = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(first.ok).toBe(false);
    expect(first.terminal).toBe(false);
    expect(first.detail).toMatch(/auto-renew/);
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalledWith(BIZ, "succeeded");
    expect(store.migrationRows.map((r) => r.phase)).not.toContain("migration_complete");

    // The next tick retries the disable instead of giving up.
    const disableOk = vi.fn(async () => ({}) as never);
    const deps2 = resumeDeps(store, {
      hostinger: {
        ...makeDeps({}).hostinger,
        disableBillingAutoRenewal: disableOk
      } as never
    });
    const second = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps2);
    expect(second.ok).toBe(true);
    expect(disableOk).toHaveBeenCalledWith("hbs-old");
    expect(deps2.markProvisioningJobOutcome).toHaveBeenCalledWith(BIZ, "succeeded");
  });

  it("pool failure blocks completion and retries instead of failing the job", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_verify",
      percent: 75,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      releaseVpsToPool: vi.fn(async () => {
        throw new Error("pool down");
      })
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalled();
    expect(deps.markVpsNeverRenew).not.toHaveBeenCalled();
    expect(store.migrationRows.map((r) => r.phase)).not.toContain("migration_complete");
  });

  it("renews the migration lock per phase and keeps the original budget start", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy_waiting",
      percent: 25,
      status: "thinking",
      detail: migrationState({
        waitingVmId: 2206540,
        budgetStartedAtMs: NOW.getTime() - 20 * 60 * 1000
      })
    });
    const orchestrate = vi.fn(async () => ({
      vpsId: "2206540",
      hostingerBillingSubscriptionId: "hbs-new"
    }));
    const renew = vi.fn(async () => true);
    const deps = resumeDeps(store, { orchestrateProvisioning: orchestrate, renewVpsMigrationLock: renew });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(renew).toHaveBeenCalledWith(BIZ, "term-renewal-sweep");
    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({
        adoptVmId: 2206540,
        deployBudgetStartedAtMs: NOW.getTime() - 20 * 60 * 1000
      })
    );
  });

  it("caps the purchase-lock wait at the remaining budget minus the 3-minute poll floor", async () => {
    // Floor case: a 5-minute remaining budget with a 5-minute lock wait
    // leaves the purchase a poll it cannot finish. The wait is capped at
    // the remaining budget minus the minimum poll window, so the wait
    // gives up while a useful poll is still possible and the next tick
    // retries with a fresh chunk budget.
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy_waiting",
      percent: 25,
      status: "thinking",
      detail: migrationState({
        waitingVmId: null,
        budgetStartedAtMs: NOW.getTime() - 25 * 60 * 1000
      })
    });
    const orchestrate = vi.fn(async () => ({
      vpsId: "1900001",
      hostingerBillingSubscriptionId: "hbs-new"
    }));
    const deps = resumeDeps(store, { orchestrateProvisioning: orchestrate });
    const result = await resumeMigration(
      { businessId: BIZ, purpose: "term_renewal" },
      deps,
      { chunked: true }
    );
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({
        readyTimeoutMs: 5 * 60 * 1000,
        purchaseLockWaitMs: 2 * 60 * 1000
      })
    );
  });

  it("records a waiting row with no failed mark and no alert when the deploy yields on a short budget", async () => {
    // The floor case end to end at the sweep level: a 5-minute remaining
    // budget, the provisioner yields before the POST (no purchase ran),
    // and the deploy phase records the wait like any other yield.
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy_waiting",
      percent: 25,
      status: "thinking",
      detail: migrationState({
        waitingVmId: null,
        budgetStartedAtMs: NOW.getTime() - 25 * 60 * 1000
      })
    });
    const orchestrate = vi.fn(
      async (): Promise<{
        vpsId: string;
        hostingerBillingSubscriptionId: string | null;
        deploySucceeded?: boolean;
      }> => {
        throw new HostingerPurchaseLockYieldError(BIZ, 120_000);
      }
    );
    const deps = resumeDeps(store, { orchestrateProvisioning: orchestrate });
    const result = await resumeMigration(
      { businessId: BIZ, purpose: "term_renewal" },
      deps,
      { chunked: true }
    );
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(result.detail).toMatch(/waiting for another Hostinger purchase/);
    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({
        readyTimeoutMs: 5 * 60 * 1000,
        purchaseLockWaitMs: 2 * 60 * 1000
      })
    );
    expect(store.migrationRows.at(-1)?.phase).toBe("migration_deploy_waiting");
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalled();
    expect(deps.sendOpsEmail).not.toHaveBeenCalledWith(
      expect.objectContaining({ phase: "failed" })
    );
  });

  it("treats a duck-typed yield as a yield when the deploy throws a same-named Error", async () => {
    // Route bundles can load duplicate module instances, so a yield
    // thrown across the boundary carries the name but not the class
    // identity. The deploy catch must use the duck-typed helper, not
    // instanceof, or the yield falls through to the failure path: a
    // failed mark plus an ops alert for a purchase that never posted.
    // Recovery is stubbed to nothing so a missed yield lands on the
    // failure path instead of being masked by a recovery.
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy_waiting",
      percent: 25,
      status: "thinking",
      detail: migrationState({
        waitingVmId: null,
        budgetStartedAtMs: NOW.getTime() - 25 * 60 * 1000
      })
    });
    const err = new Error(
      `Hostinger purchase lock: ${BIZ} waited 1ms for the account-wide purchase lock and is yielding`
    );
    err.name = "HostingerPurchaseLockYieldError";
    const orchestrate = vi.fn(
      async (): Promise<{
        vpsId: string;
        hostingerBillingSubscriptionId: string | null;
        deploySucceeded?: boolean;
      }> => {
        throw err;
      }
    );
    const deps = resumeDeps(store, {
      orchestrateProvisioning: orchestrate,
      tryRecoverDeployCompleteNewBox: vi.fn(async () => null)
    });
    const result = await resumeMigration(
      { businessId: BIZ, purpose: "term_renewal" },
      deps,
      { chunked: true }
    );
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(result.detail).toMatch(/waiting for another Hostinger purchase/);
    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({
        readyTimeoutMs: 5 * 60 * 1000,
        purchaseLockWaitMs: 2 * 60 * 1000
      })
    );
    expect(store.migrationRows.at(-1)?.phase).toBe("migration_deploy_waiting");
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalled();
    expect(deps.sendOpsEmail).not.toHaveBeenCalledWith(
      expect.objectContaining({ phase: "failed" })
    );
  });

  it("aborts terminally when the business no longer exists", async () => {
    const store = makeMigrationStore();
    const deps = resumeDeps(store, { getBusiness: vi.fn(async () => null) });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result).toEqual({ ok: false, terminal: true, detail: "business not found" });
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
  });

  it("warns and continues when the terminal lock release fails", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_complete",
      percent: 100,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      releaseVpsMigrationLock: vi.fn(async () => {
        throw new Error("release boom");
      })
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(result.terminal).toBe(true);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "term-renewal sweep: migration lock release failed",
      expect.objectContaining({ businessId: BIZ })
    );
  });

  it("a still-building error without a VM id falls back to the adopt target instead of failing", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy_waiting",
      percent: 25,
      status: "thinking",
      detail: migrationState({ waitingVmId: 1900002 })
    });
    const deps = resumeDeps(store, {
      orchestrateProvisioning: vi.fn(async () => {
        throw new Error("provisioning timed out while it was still building (state=installing)");
      })
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(result.detail).toMatch(/still building/);
    expect(store.migrationRows.at(-1)?.phase).toBe("migration_deploy_waiting");
    expect(store.migrationRows.at(-1)?.detail.waitingVmId).toBe(1900002);
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalled();
  });

  it("re-claims the lock when the lease lapsed and proceeds", async () => {
    const store = makeMigrationStore();
    const renew = vi.fn(async () => false);
    const tryClaim = vi.fn(async () => true);
    const deps = resumeDeps(store, {
      renewVpsMigrationLock: renew,
      tryClaimVpsMigration: tryClaim
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(renew).toHaveBeenCalledWith(BIZ, "term-renewal-sweep");
    expect(tryClaim).toHaveBeenCalledWith(BIZ, "term-renewal-sweep", "kvm2");
    expect(deps.orchestrateProvisioning).toHaveBeenCalled();
  });

  it("pauses when the lock is held by another run", async () => {
    const store = makeMigrationStore();
    const deps = resumeDeps(store, {
      renewVpsMigrationLock: vi.fn(async () => false),
      tryClaimVpsMigration: vi.fn(async () => false)
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(result.detail).toMatch(/lock held by another run/);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "term-renewal sweep: migration lock held by another run; pausing",
      expect.objectContaining({ businessId: BIZ })
    );
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    expect(deps.restoreBusinessData).not.toHaveBeenCalled();
  });

  it("continues when the lock renew throws", async () => {
    const store = makeMigrationStore();
    const renew = vi.fn(async () => {
      throw new Error("lock boom");
    });
    const deps = resumeDeps(store, { renewVpsMigrationLock: renew });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "term-renewal sweep: migration lock renew failed (continuing)",
      expect.objectContaining({ businessId: BIZ })
    );
  });

  it("restore aborts terminally with no new VM recorded", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_restore",
      percent: 50,
      status: "error",
      detail: migrationState()
    });
    const deps = resumeDeps(store);
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(true);
    expect(result.detail).toMatch(/no new VM recorded/);
    expect(deps.restoreBusinessData).not.toHaveBeenCalled();
  });

  it("restore with an unresolvable new VM IP retries next tick", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      hostinger: {
        ...makeDeps({}).hostinger,
        getVirtualMachine: vi.fn(async (id: number) => {
          if (id === 1900001) throw new Error("VM 1900001 not found (Hostinger API HTTP 404)");
          return {
            id,
            state: "running",
            plan: "KVM 2",
            ipv4: [{ id: 1, address: "1.2.3.4" }],
            subscription_id: "hbs-old"
          };
        })
      } as never
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(result.detail).toMatch(/cannot resolve new VM 1900001 IP/);
    expect(store.migrationRows.at(-1)?.phase).toBe("migration_restore");
    expect(store.migrationRows.at(-1)?.status).toBe("error");
    expect(deps.restoreBusinessData).not.toHaveBeenCalled();
  });

  it("verify aborts terminally with no new VM recorded", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_verify",
      percent: 75,
      status: "error",
      detail: migrationState()
    });
    const deps = resumeDeps(store);
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(true);
    expect(result.detail).toMatch(/no new VM recorded/);
    expect(deps.restoreBusinessData).not.toHaveBeenCalled();
  });

  it("verify with an unresolvable new VM IP retries next tick", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_restore",
      percent: 50,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      hostinger: {
        ...makeDeps({}).hostinger,
        getVirtualMachine: vi.fn(async (id: number) => {
          if (id === 1900001) throw new Error("VM 1900001 not found (Hostinger API HTTP 404)");
          return {
            id,
            state: "running",
            plan: "KVM 2",
            ipv4: [{ id: 1, address: "1.2.3.4" }],
            subscription_id: "hbs-old"
          };
        })
      } as never
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(result.detail).toMatch(/cannot resolve new VM 1900001 IP/);
    expect(store.migrationRows.at(-1)?.phase).toBe("migration_verify");
    expect(store.migrationRows.at(-1)?.status).toBe("error");
  });

  it("verify fails when the recovery probe cannot confirm the new box", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_restore",
      percent: 50,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      tryRecoverDeployCompleteNewBox: vi.fn(async () => null)
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(result.detail).toMatch(/did not confirm serving/);
    expect(store.migrationRows.at(-1)?.phase).toBe("migration_verify");
    expect(store.migrationRows.at(-1)?.status).toBe("error");
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "failed", businessId: BIZ })
    );
  });

  it("cutover aborts terminally with no new or old VM recorded", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_cutover",
      percent: 90,
      status: "error",
      detail: migrationState()
    });
    const deps = resumeDeps(store);
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(true);
    expect(result.detail).toMatch(/no new or old VM recorded/);
    expect(deps.hostinger.stopVirtualMachine).not.toHaveBeenCalled();

    // Same abort from the other side: a new VM recorded but no old VM.
    const store2 = makeMigrationStore();
    store2.seedMigrationRow({
      phase: "migration_cutover",
      percent: 90,
      status: "error",
      detail: migrationState({ newVmId: 1900001, newBillingId: "hbs-new", oldVmId: null })
    });
    const deps2 = resumeDeps(store2, {
      getBusiness: vi.fn(async () => biz({ hostinger_vps_id: null }))
    });
    const result2 = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps2);
    expect(result2.ok).toBe(false);
    expect(result2.terminal).toBe(true);
    expect(result2.detail).toMatch(/no new or old VM recorded/);
  });

  it("cutover with an unresolvable new VM IP retries next tick", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_verify",
      percent: 75,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      hostinger: {
        ...makeDeps({}).hostinger,
        getVirtualMachine: vi.fn(async (id: number) => {
          if (id === 1900001) throw new Error("VM 1900001 not found (Hostinger API HTTP 404)");
          return {
            id,
            state: "running",
            plan: "KVM 2",
            ipv4: [{ id: 1, address: "1.2.3.4" }],
            subscription_id: "hbs-old"
          };
        })
      } as never
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(result.detail).toMatch(/cannot resolve new VM 1900001 IP/);
    expect(store.migrationRows.at(-1)?.phase).toBe("migration_cutover");
    expect(store.migrationRows.at(-1)?.status).toBe("error");
    expect(deps.hostinger.stopVirtualMachine).not.toHaveBeenCalled();
  });

  it("cutover reads the new billing id off the new VM when the state has none", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_verify",
      percent: 75,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: null,
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      hostinger: {
        ...makeDeps({}).hostinger,
        getVirtualMachine: vi.fn(async (id: number) => ({
          id,
          state: "running",
          plan: "KVM 2",
          ipv4: [{ id: 1, address: "1.2.3.4" }],
          subscription_id: id === 1900001 ? "hbs-new" : "hbs-old"
        }))
      } as never
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(deps.updateSubscription).toHaveBeenCalledWith(
      "sub-1",
      expect.objectContaining({ hostinger_billing_subscription_id: "hbs-new" })
    );
    expect(deps.markProvisioningJobOutcome).toHaveBeenCalledWith(BIZ, "succeeded");
  });

  it("a failed released-box plan lookup keeps the target size and still completes", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_verify",
      percent: 75,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    // The old VM is read twice before cutover (the resume's size lookup and
    // the body's old-box lookup); the third read is the cutover plan lookup.
    let oldReads = 0;
    const deps = resumeDeps(store, {
      hostinger: {
        ...makeDeps({}).hostinger,
        getVirtualMachine: vi.fn(async (id: number) => {
          if (id === 1800985 && ++oldReads > 2) throw new Error("old vm lookup boom");
          return {
            id,
            state: "running",
            plan: "KVM 2",
            ipv4: [{ id: 1, address: "1.2.3.4" }],
            subscription_id: "hbs-old"
          };
        })
      } as never
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "term-renewal sweep: released-box plan lookup failed",
      expect.objectContaining({ businessId: BIZ })
    );
    expect(deps.releaseVpsToPool).toHaveBeenCalledWith(expect.objectContaining({ plan: "kvm2" }));
    expect(deps.markProvisioningJobOutcome).toHaveBeenCalledWith(BIZ, "succeeded");
  });

  it("deploy with a new VM already recorded does not buy again", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "error",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store);
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    expect(deps.restoreBusinessData).toHaveBeenCalledTimes(1);
    expect(
      store.migrationRows.some(
        (r) => r.phase === "migration_deploy" && r.status === "success" && r.detail.newVmId === 1900001
      )
    ).toBe(true);
  });

  it("a failed migration-progress lookup warns and provisions anyway", async () => {
    const store = makeMigrationStore();
    const deps = resumeDeps(store, {
      getLatestProvisioningStatus: vi.fn(async () => {
        throw new Error("progress boom");
      })
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "term-renewal sweep: migration progress lookup failed",
      expect.objectContaining({ businessId: BIZ })
    );
    expect(deps.orchestrateProvisioning).toHaveBeenCalledTimes(1);
  });

  it("deploy-complete progress with no adopt target recovers the box instead of buying", async () => {
    const store = makeMigrationStore();
    store.seedProvisioningRow({ phase: "complete", percent: 100, status: "success" });
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "error",
      detail: migrationState()
    });
    const deps = resumeDeps(store);
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    expect(deps.restoreBusinessData).toHaveBeenCalledTimes(1);
  });

  it("deploy-complete progress with no verifiable box fails terminally", async () => {
    const store = makeMigrationStore();
    store.seedProvisioningRow({ phase: "complete", percent: 100, status: "success" });
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "error",
      detail: migrationState()
    });
    const deps = resumeDeps(store, {
      tryRecoverDeployCompleteNewBox: vi.fn(async () => null)
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(true);
    expect(result.detail).toMatch(/no deploy-complete box could be verified/);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    expect(deps.markProvisioningJobOutcome).toHaveBeenCalledWith(
      BIZ,
      "failed",
      expect.stringContaining("no deploy-complete box could be verified"),
      undefined,
      { onlyInFlightPurpose: "term_renewal" }
    );
  });

  it("a failed mid-deploy resume fails terminally", async () => {
    const store = makeMigrationStore();
    store.seedProvisioningRow({ phase: "remote_deploy_starting", percent: 40, status: "thinking" });
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "error",
      detail: migrationState()
    });
    const deps = resumeDeps(store, {
      resumeMigrationDeploy: vi.fn(async () => {
        throw new Error("resume boom");
      })
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(true);
    expect(result.detail).toMatch(/deploy resume failed/);
    expect(deps.markProvisioningJobOutcome).toHaveBeenCalledWith(
      BIZ,
      "failed",
      expect.stringContaining("deploy resume failed"),
      undefined,
      { onlyInFlightPurpose: "term_renewal" }
    );
  });

  it("a fresh start ignores a stale signup complete row and buys a box", async () => {
    // JBB Healthcare, Dec 12 2026: kvm2 to kvm2 term renewal. The newest
    // provisioning row was the Nov 12 signup alert at 100% success, written
    // before this migration. That must not read as deploy-complete.
    const store = makeMigrationStore();
    store.seedProvisioningRow({
      phase: "ops_new_signup_alert_sent",
      percent: 100,
      status: "success",
      updatedAt: "2026-06-01T00:00:00.000Z"
    });
    const deps = resumeDeps(store);
    const result = await migrateTenantToFreshBox(
      {
        businessId: BIZ,
        vpsSize: "kvm2",
        fromSize: "kvm2",
        economicsDetail: "kvm2 to kvm2 term renewal",
        purpose: "term_renewal",
        requestedBy: "term-renewal-sweep",
        hostingerTerm: "2y",
        paidThroughAt: "2027-07-21T12:00:00.000Z",
        budgetStartedAtMs: NOW.getTime()
      },
      deps
    );
    if (!result.ok) throw new Error(result.detail);
    expect(result.detail).not.toMatch(/no deploy-complete box could be verified/);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledTimes(1);
    expect(deps.backupBusinessData).toHaveBeenCalledTimes(1);
    expect(deps.enqueueProvisioningJob).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, purpose: "term_renewal" })
    );
    expect(deps.markProvisioningJobOutcome).not.toHaveBeenCalledWith(
      BIZ,
      "failed",
      expect.anything(),
      undefined,
      expect.anything()
    );
  });

  it("a row stamped at the budget start, or with a bad timestamp, is not this migration", async () => {
    const atStart = makeMigrationStore();
    atStart.seedProvisioningRow({
      phase: "complete",
      percent: 100,
      status: "success",
      updatedAt: NOW.toISOString()
    });
    const atStartDeps = resumeDeps(atStart);
    const atStartResult = await migrateTenantToFreshBox(
      {
        businessId: BIZ,
        vpsSize: "kvm2",
        fromSize: "kvm2",
        economicsDetail: "kvm2 to kvm2 term renewal",
        purpose: "term_renewal",
        requestedBy: "term-renewal-sweep",
        hostingerTerm: "2y",
        paidThroughAt: null,
        budgetStartedAtMs: NOW.getTime()
      },
      atStartDeps
    );
    if (!atStartResult.ok) throw new Error(atStartResult.detail);
    expect(atStartDeps.orchestrateProvisioning).toHaveBeenCalledTimes(1);

    const badStamp = makeMigrationStore();
    badStamp.seedProvisioningRow({
      phase: "complete",
      percent: 100,
      status: "success",
      updatedAt: "not-a-timestamp"
    });
    const badDeps = resumeDeps(badStamp);
    const badResult = await migrateTenantToFreshBox(
      {
        businessId: BIZ,
        vpsSize: "kvm2",
        fromSize: "kvm2",
        economicsDetail: "kvm2 to kvm2 term renewal",
        purpose: "term_renewal",
        requestedBy: "term-renewal-sweep",
        hostingerTerm: "2y",
        paidThroughAt: null,
        budgetStartedAtMs: NOW.getTime()
      },
      badDeps
    );
    if (!badResult.ok) throw new Error(badResult.detail);
    expect(badDeps.orchestrateProvisioning).toHaveBeenCalledTimes(1);
  });

  it("a fresh start does not resume a mid-deploy row from before the migration", async () => {
    const store = makeMigrationStore();
    store.seedProvisioningRow({
      phase: "remote_deploy_starting",
      percent: 55,
      status: "thinking",
      updatedAt: "2026-06-01T00:00:00.000Z"
    });
    const resumeDeploy = vi.fn(async () => ({
      vpsId: "1900001",
      hostingerBillingSubscriptionId: "hbs-new"
    }));
    const deps = resumeDeps(store, { resumeMigrationDeploy: resumeDeploy });
    const result = await migrateTenantToFreshBox(
      {
        businessId: BIZ,
        vpsSize: "kvm2",
        fromSize: "kvm2",
        economicsDetail: "kvm2 to kvm2 term renewal",
        purpose: "term_renewal",
        requestedBy: "term-renewal-sweep",
        hostingerTerm: "2y",
        paidThroughAt: null,
        budgetStartedAtMs: NOW.getTime()
      },
      deps
    );
    if (!result.ok) throw new Error(result.detail);
    expect(resumeDeploy).not.toHaveBeenCalled();
    expect(deps.orchestrateProvisioning).toHaveBeenCalledTimes(1);
  });

  it("a resume still recovers deploy progress written after the migration started", async () => {
    const store = makeMigrationStore();
    const started = NOW.getTime() - 10 * 60 * 1000;
    store.seedProvisioningRow({
      phase: "deploy_client_complete",
      percent: 100,
      status: "success",
      updatedAt: new Date(started + 60_000).toISOString()
    });
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "error",
      updatedAt: new Date(started + 30_000).toISOString(),
      detail: migrationState({ budgetStartedAtMs: started })
    });
    const deps = resumeDeps(store);
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    if (!result.ok) throw new Error(result.detail);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    expect(deps.restoreBusinessData).toHaveBeenCalledTimes(1);
    expect(deps.hostinger.disableBillingAutoRenewal).toHaveBeenCalledWith("hbs-old");
  });

  it("a resume ignores a signup row from before the migration and continues deploy", async () => {
    const store = makeMigrationStore();
    const started = NOW.getTime() - 10 * 60 * 1000;
    store.seedProvisioningRow({
      phase: "ops_new_signup_alert_sent",
      percent: 100,
      status: "success",
      updatedAt: new Date(started - 24 * 60 * 60 * 1000).toISOString()
    });
    store.seedMigrationRow({
      phase: "migration_deploy_waiting",
      percent: 25,
      status: "thinking",
      updatedAt: new Date(started + 1_000).toISOString(),
      detail: migrationState({ budgetStartedAtMs: started, waitingVmId: null })
    });
    const deps = resumeDeps(store, {
      tryRecoverDeployCompleteNewBox: vi.fn(async () => null)
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledTimes(1);
    expect(result.detail).not.toMatch(/no deploy-complete box could be verified/);
    expect(result.terminal).toBe(false);
  });

  it("no owner email means the restore decision email is skipped, not sent", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      getBusiness: vi.fn(async () => biz({ owner_email: undefined })),
      restoreBusinessData: vi.fn(async () => {
        throw new Error("restore boom");
      })
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "term-renewal sweep: no owner email for restore decision",
      expect.objectContaining({ businessId: BIZ })
    );
    expect(deps.sendOwnerDecisionEmail).not.toHaveBeenCalled();
    expect(store.migrationRows.at(-1)?.detail.decisionEmailSent).toBe(false);
  });

  it("a failed owner decision email is warned, not fatal", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      restoreBusinessData: vi.fn(async () => {
        throw new Error("restore boom");
      }),
      sendOwnerDecisionEmail: vi.fn(async () => {
        throw new Error("resend down");
      })
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "term-renewal sweep: owner decision email failed",
      expect.objectContaining({ businessId: BIZ })
    );
    expect(deps.sendOwnerDecisionEmail).toHaveBeenCalledTimes(1);
    expect(store.migrationRows.at(-1)?.detail.decisionEmailSent).toBe(false);
  });

  it("without a Resend key the owner decision email is skipped and the restore still waits", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    // No injected sender: the production default runs, and the test env
    // strips RESEND_API_KEY, so it must skip (warn) rather than send.
    // Deleted (not stubbed to "") so the ?? "" fallback is exercised too.
    delete process.env.RESEND_API_KEY;
    const deps = resumeDeps(store, {
      restoreBusinessData: vi.fn(async () => {
        throw new Error("restore boom");
      }),
      sendOwnerDecisionEmail: undefined
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "term-renewal sweep: owner decision email skipped (no RESEND_API_KEY)",
      expect.objectContaining({ businessId: BIZ })
    );
    // The default sender resolves without throwing, so the attempt is
    // recorded and the owner is not re-emailed on the next retry.
    expect(store.migrationRows.at(-1)?.detail.decisionEmailSent).toBe(true);
  });

  it("without a Resend key the owner decision email actually sends when a key is present", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      restoreBusinessData: vi.fn(async () => {
        throw new Error("restore boom");
      }),
      sendOwnerDecisionEmail: undefined
    });
    vi.stubEnv("RESEND_API_KEY", "test-key");
    try {
      const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
      expect(result.ok).toBe(false);
      expect(result.terminal).toBe(false);
      expect(sendOwnerEmailMock).toHaveBeenCalledWith(
        "test-key",
        "amy@example.com",
        expect.stringContaining("Action needed"),
        expect.objectContaining({ text: expect.stringContaining("srv1900001") })
      );
      expect(store.migrationRows.at(-1)?.detail.decisionEmailSent).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses the production clock and status readers when the caller injects neither", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_complete",
      percent: 100,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      nowMs: undefined,
      getLatestMigrationStatus: undefined,
      getLatestProvisioningStatus: undefined
    });
    // The real readers hit the mocked Supabase client, which has no rows.
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      {
        from: vi.fn().mockReturnThis(),
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        not: vi.fn().mockReturnThis(),
        neq: vi.fn().mockReturnThis(),
        like: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
      } as never
    );
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(result.terminal).toBe(true);
  });

  it("falls back to the kvm2 default when no size is recorded anywhere", async () => {
    const store = makeMigrationStore();
    const deps = resumeDeps(store, {
      getSubscription: vi.fn(async () => null),
      getBusiness: vi.fn(async () => biz({ vps_size: null }))
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({ vpsSize: "kvm2" })
    );
  });

  it("an unrecognised old-box plan falls back to the target size for the pool", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_verify",
      percent: 75,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      hostinger: {
        ...makeDeps({}).hostinger,
        getVirtualMachine: vi.fn(async (id: number) => ({
          id,
          state: "running",
          plan: id === 1800985 ? "Custom Hardware" : "KVM 2",
          ipv4: [{ id: 1, address: "1.2.3.4" }],
          subscription_id: id === 1900001 ? "hbs-new" : "hbs-old"
        }))
      } as never
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(deps.releaseVpsToPool).toHaveBeenCalledWith(expect.objectContaining({ plan: "kvm2" }));
  });

  it("verify with no old VM recorded still probes and fails cleanly", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_restore",
      percent: 50,
      status: "success",
      detail: migrationState({
        oldVmId: null,
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      getBusiness: vi.fn(async () => biz({ hostinger_vps_id: null }))
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(result.detail).toMatch(/did not confirm serving/);
    expect(store.migrationRows.at(-1)?.phase).toBe("migration_verify");
    expect(store.migrationRows.at(-1)?.status).toBe("error");
  });

  it("a restore failure with no recorded backup names the recorded backup in the email", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new"
      })
    });
    const deps = resumeDeps(store, {
      restoreBusinessData: vi.fn(async () => {
        throw new Error("restore boom");
      })
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(deps.sendOwnerDecisionEmail).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining("the recorded backup") })
    );
  });

  it("a restore failure with no old VM recorded names it unknown in the email", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "success",
      detail: migrationState({
        oldVmId: null,
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      getBusiness: vi.fn(async () => biz({ hostinger_vps_id: null })),
      restoreBusinessData: vi.fn(async () => {
        throw new Error("restore boom");
      })
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(false);
    expect(deps.sendOwnerDecisionEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("New server: srv1900001")
      })
    );
    expect(deps.sendOwnerDecisionEmail).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining("Old server: unknown") })
    );
  });

  it("a deploy_client_complete provisioning row counts the deploy as done", async () => {
    const store = makeMigrationStore();
    store.seedProvisioningRow({
      phase: "deploy_client_complete",
      percent: 50,
      status: "thinking"
    });
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "error",
      detail: migrationState({ newVmId: 1900001, newBillingId: "hbs-new" })
    });
    const deps = resumeDeps(store);
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
  });

  it("a provisioning row at 100 percent with a thinking status counts the deploy as done", async () => {
    const store = makeMigrationStore();
    store.seedProvisioningRow({
      phase: "remote_deploy_starting",
      percent: 100,
      status: "thinking"
    });
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "error",
      detail: migrationState({ newVmId: 1900001, newBillingId: "hbs-new" })
    });
    const deps = resumeDeps(store);
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
  });

  it("a recovered deploy with no new-box IP and no recorded backup fails terminally", async () => {
    const store = makeMigrationStore();
    store.seedProvisioningRow({
      phase: "deploy_complete",
      percent: 100,
      status: "success"
    });
    // newVmId is deliberately null here: a recorded newVmId would take the
    // deploy shortcut (record success and move on) instead of finishDeploy.
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "error",
      detail: migrationState({ newBillingId: "hbs-new" })
    });
    const deps = resumeDeps(store, {
      hostinger: {
        ...makeDeps({}).hostinger,
        getVirtualMachine: vi.fn(async (id: number) => {
          if (id === 1900001) throw new Error("new box unreachable");
          return {
            id,
            state: "running",
            plan: "KVM 2",
            ipv4: [{ id: 1, address: "1.2.3.4" }],
            subscription_id: "hbs-old"
          };
        })
      } as never
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(true);
    expect(result.detail).toMatch(/tarball: unknown/);
    expect(deps.markProvisioningJobOutcome).toHaveBeenCalledWith(
      BIZ,
      "failed",
      expect.stringContaining("tarball: unknown"),
      undefined,
      { onlyInFlightPurpose: "term_renewal" }
    );
  });

  it("a provision that returns no new VM id recovers the deployed box", async () => {
    const store = makeMigrationStore();
    const deps = resumeDeps(store, {
      orchestrateProvisioning: vi.fn(async () => ({
        vpsId: "",
        hostingerBillingSubscriptionId: "hbs-new"
      }))
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(deps.orchestrateProvisioning).toHaveBeenCalled();
    expect(deps.restoreBusinessData).toHaveBeenCalled();
  });

  it("cutover with the old subscription absent from Hostinger pools with no expiry", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_verify",
      percent: 75,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store, {
      hostinger: {
        ...makeDeps({}).hostinger,
        listBillingSubscriptions: vi.fn(async () => [
          { id: "hbs-new", resource_id: "1900001" }
        ])
      } as never
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(deps.releaseVpsToPool).toHaveBeenCalledWith(
      expect.objectContaining({ expiresAt: null })
    );
  });

  /**
   * Stale persisted migration state (Bugbot round, Nov 28 2026). A past
   * migration's newest row must never poison the next one: a complete row
   * must not no-op a fresh migration, a stale error row must not be
   * resumed from, and a stale row that already paid for a box must stop
   * terminally with an ops email instead of silently starting over.
   */
  describe("stale migration state", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function freshInput(overrides: {
    paidThroughAt?: string | null;
    budgetStartedAtMs?: number;
  } = {}) {
    return {
      businessId: BIZ,
      vpsSize: "kvm2" as const,
      fromSize: "kvm2" as const,
      economicsDetail: "renewal vs first-period savings",
      purpose: "term_renewal" as const,
      requestedBy: "term-renewal-sweep",
      hostingerTerm: "2y" as const,
      paidThroughAt:
        overrides.paidThroughAt !== undefined
          ? overrides.paidThroughAt
          : "2027-07-21T12:00:00.000Z",
      budgetStartedAtMs: overrides.budgetStartedAtMs ?? NOW.getTime()
    };
  }

  it("a 400-day-old complete row does not no-op a fresh migration", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_complete",
      percent: 100,
      status: "success",
      updatedAt: "2025-06-15T12:00:00.000Z",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/old.tgz"
      })
    });
    const deps = resumeDeps(store);
    const result = await migrateTenantToFreshBox(freshInput(), deps);
    expect(result.ok).toBe(true);
    expect(result.detail).not.toMatch(/already complete/);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledTimes(1);
    expect(deps.restoreBusinessData).toHaveBeenCalledTimes(1);
    expect(deps.hostinger.disableBillingAutoRenewal).toHaveBeenCalledWith("hbs-old");
  });

  it("a 200-day-old restore error row with a paid box is not resumed or restarted", async () => {
    // Probe B: the stale restore error names a paid new box from months
    // ago. Adopting it would jump straight to verify on a dead box, and
    // silently starting over would orphan the paid box and buy a second
    // one. The run stops terminally and tells ops about both boxes.
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_restore",
      percent: 50,
      status: "error",
      updatedAt: "2026-01-01T12:00:00.000Z",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/old.tgz",
        restoreError: "restore boom",
        restoreFailedAt: "2026-01-01T12:05:00.000Z"
      })
    });
    const deps = resumeDeps(store);
    const result = await migrateTenantToFreshBox(freshInput(), deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(true);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    expect(deps.restoreBusinessData).not.toHaveBeenCalled();
    expect(deps.backupBusinessData).not.toHaveBeenCalled();
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "failed",
        detail: expect.stringContaining("srv1800985")
      })
    );
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "failed",
        detail: expect.stringContaining("srv1900001")
      })
    );
  });

  it("a stale error row with no paid box is ignored, not resumed", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_restore",
      percent: 50,
      status: "error",
      updatedAt: "2026-01-01T12:00:00.000Z",
      detail: migrationState({
        newVmId: null,
        newBillingId: null,
        backupPath: "backups/old.tgz",
        restoreError: "restore boom",
        restoreFailedAt: "2026-01-01T12:05:00.000Z"
      })
    });
    const deps = resumeDeps(store);
    const result = await migrateTenantToFreshBox(freshInput(), deps);
    expect(result.ok).toBe(true);
    // A fresh run backs up and buys; a resume to verify would do neither.
    expect(deps.backupBusinessData).toHaveBeenCalledTimes(1);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledTimes(1);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({ adoptVmId: null })
    );
  });

  it("a stale incomplete row with no paid box starts fresh", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy_waiting",
      percent: 25,
      status: "thinking",
      updatedAt: "2026-01-01T12:00:00.000Z",
      detail: migrationState({ waitingVmId: null })
    });
    const deps = resumeDeps(store);
    const result = await migrateTenantToFreshBox(freshInput(), deps);
    expect(result.ok).toBe(true);
    expect(deps.backupBusinessData).toHaveBeenCalledTimes(1);
    expect(deps.orchestrateProvisioning).toHaveBeenCalledTimes(1);
  });

  it("a stale incomplete row with a paid box stops terminally and names both boxes", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "error",
      updatedAt: "2026-01-01T12:00:00.000Z",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/old.tgz"
      })
    });
    const deps = resumeDeps(store);
    const result = await migrateTenantToFreshBox(freshInput(), deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(true);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    expect(deps.backupBusinessData).not.toHaveBeenCalled();
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "failed",
        detail: expect.stringContaining("srv1800985")
      })
    );
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "failed",
        detail: expect.stringContaining("srv1900001")
      })
    );
  });

  it("a stale row with a paid box but no recorded old box names the live box", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "error",
      updatedAt: "2026-01-01T12:00:00.000Z",
      detail: migrationState({
        oldVmId: null,
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/old.tgz"
      })
    });
    const deps = resumeDeps(store);
    const result = await migrateTenantToFreshBox(freshInput(), deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(true);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "failed",
        detail: expect.stringContaining("srv1800985")
      })
    );
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "failed",
        detail: expect.stringContaining("srv1900001")
      })
    );
  });

  it("a stale row with a paid box and no old box anywhere names it unknown", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "error",
      updatedAt: "2026-01-01T12:00:00.000Z",
      detail: migrationState({
        oldVmId: null,
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/old.tgz"
      })
    });
    const deps = resumeDeps(store, {
      getBusiness: vi.fn(async () => biz({ hostinger_vps_id: null }))
    });
    const result = await migrateTenantToFreshBox(freshInput(), deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(true);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "failed",
        detail: expect.stringContaining("srvunknown")
      })
    );
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "failed",
        detail: expect.stringContaining("srv1900001")
      })
    );
  });

  it("a watchdog resume of a stale row with a paid box stops the same way", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy",
      percent: 25,
      status: "error",
      updatedAt: "2026-01-01T12:00:00.000Z",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/old.tgz"
      })
    });
    const deps = resumeDeps(store);
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(true);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "failed",
        detail: expect.stringContaining("srv1900001")
      })
    );
  });

  it("a stale waiting row with only a waitingVmId stops terminally and names both boxes", async () => {
    // Round 2: a box bought but still building lives only in
    // waitingVmId (newVmId is set only after deploy completes), so the
    // round-1 guard missed it and the next sweep bought a second box.
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy_waiting",
      percent: 25,
      status: "thinking",
      updatedAt: "2026-01-01T12:00:00.000Z",
      detail: migrationState({
        waitingVmId: 1900001,
        newVmId: null,
        backupPath: "backups/old.tgz"
      })
    });
    const deps = resumeDeps(store);
    const result = await migrateTenantToFreshBox(freshInput(), deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(true);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    expect(deps.backupBusinessData).not.toHaveBeenCalled();
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "failed",
        detail: expect.stringContaining("srv1800985")
      })
    );
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "failed",
        detail: expect.stringContaining("srv1900001")
      })
    );
  });

  it("a stale pre-purchase row whose business row was repointed stops terminally", async () => {
    // Round 2: the pre-purchase waiting row holds only the old-box ids,
    // and acquireVps repoints the business row as soon as the box is
    // bought. A kill in between leaves no row naming the new box, so a
    // fresh start would read the repointed business row as the old box
    // and back up the still-building new box instead of the tenant's.
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy_waiting",
      percent: 25,
      status: "thinking",
      updatedAt: "2026-01-01T12:00:00.000Z",
      detail: migrationState({
        waitingVmId: null,
        newVmId: null,
        backupPath: null
      })
    });
    const deps = resumeDeps(store, {
      getBusiness: vi.fn(async () => biz({ hostinger_vps_id: "1900001" }))
    });
    const result = await migrateTenantToFreshBox(freshInput(), deps);
    expect(result.ok).toBe(false);
    expect(result.terminal).toBe(true);
    expect(deps.orchestrateProvisioning).not.toHaveBeenCalled();
    expect(deps.backupBusinessData).not.toHaveBeenCalled();
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "failed",
        detail: expect.stringContaining("srv1800985")
      })
    );
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "failed",
        detail: expect.stringContaining("srv1900001")
      })
    );
  });

  it("a fresh waiting row is still adopted by the resume path", async () => {
    // Round 2 pin: a waiting row inside the 6-hour horizon is resumed,
    // not stopped; the deploy adopts the waiting box instead of buying.
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy_waiting",
      percent: 25,
      status: "thinking",
      detail: migrationState({
        waitingVmId: 1900001,
        newVmId: null,
        backupPath: "backups/biz.tgz"
      })
    });
    const orchestrate = vi.fn(async () => ({
      vpsId: "1900001",
      hostingerBillingSubscriptionId: "hbs-new"
    }));
    const deps = resumeDeps(store, { orchestrateProvisioning: orchestrate });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(result.terminal).toBe(true);
    expect(orchestrate).toHaveBeenCalledTimes(1);
    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({ adoptVmId: 1900001 })
    );
    expect(deps.restoreBusinessData).toHaveBeenCalledTimes(1);
  });

  it("records the old-box identity before the purchase", async () => {
    const store = makeMigrationStore();
    const deps = resumeDeps(store);
    const result = await migrateTenantToFreshBox(freshInput(), deps);
    expect(result.ok).toBe(true);
    const preRow = store.migrationRows[0];
    expect(preRow?.phase).toBe("migration_deploy_waiting");
    expect(preRow?.status).toBe("thinking");
    expect(preRow?.detail.oldVmId).toBe(1800985);
    expect(preRow?.detail.oldBillingId).toBe("hbs-old");
    expect(preRow?.detail.waitingVmId).toBeNull();
    expect(preRow?.detail.migrationId).toBe(`term_renewal:${NOW.getTime()}`);
    expect(preRow?.detail.paidThroughAt).toBe("2027-07-21T12:00:00.000Z");
    expect(preRow?.detail.budgetStartedAtMs).toBe(NOW.getTime());
  });

  it("resume after a kill between purchase and first deploy row adopts the business-row box", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_deploy_waiting",
      percent: 25,
      status: "thinking",
      detail: migrationState({
        oldVmId: 1800985,
        oldBillingId: "hbs-old",
        backupPath: "backups/biz.tgz"
      })
    });
    const orchestrate = vi.fn(async () => ({
      vpsId: "1900001",
      hostingerBillingSubscriptionId: "hbs-new"
    }));
    const deps = resumeDeps(store, {
      // acquireVps already repointed the business at the new box before
      // the kill; no migration_deploy row was ever written.
      getBusiness: vi.fn(async () => biz({ hostinger_vps_id: "1900001" })),
      orchestrateProvisioning: orchestrate
    });
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(result.terminal).toBe(true);
    expect(orchestrate).toHaveBeenCalledTimes(1);
    expect(orchestrate).toHaveBeenCalledWith(
      expect.objectContaining({ adoptVmId: 1900001 })
    );
    expect(deps.restoreBusinessData).toHaveBeenCalledTimes(1);
    expect(deps.hostinger.stopVirtualMachine).toHaveBeenCalledWith(1800985);
    expect(deps.hostinger.disableBillingAutoRenewal).toHaveBeenCalledWith("hbs-old");
    expect(deps.releaseVpsToPool).toHaveBeenCalledWith(
      expect.objectContaining({ vmId: 1800985 })
    );
  });

  it("a resumed cutover pools with the persisted paid-through stamp", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_verify",
      percent: 75,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz",
        paidThroughAt: "2027-07-21T12:00:00.000Z"
      })
    });
    const deps = resumeDeps(store);
    const result = await resumeMigration({ businessId: BIZ, purpose: "term_renewal" }, deps);
    expect(result.ok).toBe(true);
    expect(deps.releaseVpsToPool).toHaveBeenCalledWith(
      expect.objectContaining({ vmId: 1800985, expiresAt: "2027-07-21T12:00:00.000Z" })
    );
  });

  it("a cutover resumed from persisted state pools with the stamp even when the caller passes none", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_verify",
      percent: 75,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz",
        paidThroughAt: "2027-07-21T12:00:00.000Z"
      })
    });
    const deps = resumeDeps(store);
    const result = await migrateTenantToFreshBox(freshInput({ paidThroughAt: null }), deps);
    expect(result.ok).toBe(true);
    expect(deps.releaseVpsToPool).toHaveBeenCalledWith(
      expect.objectContaining({ vmId: 1800985, expiresAt: "2027-07-21T12:00:00.000Z" })
    );
  });

  it("a row written before the stamp still pools with the caller's paid-through", async () => {
    const store = makeMigrationStore();
    store.seedMigrationRow({
      phase: "migration_verify",
      percent: 75,
      status: "success",
      detail: migrationState({
        newVmId: 1900001,
        newBillingId: "hbs-new",
        backupPath: "backups/biz.tgz"
      })
    });
    const deps = resumeDeps(store);
    const result = await migrateTenantToFreshBox(freshInput(), deps);
    expect(result.ok).toBe(true);
    expect(deps.releaseVpsToPool).toHaveBeenCalledWith(
      expect.objectContaining({ vmId: 1800985, expiresAt: "2027-07-21T12:00:00.000Z" })
    );
  });
  });
});

describe("migrateTenantToFreshBox adopt", () => {
  it("adopts the already-paid VM instead of purchasing a new one", async () => {
    const deps = makeDeps();
    const result = await migrateTenantToFreshBox(
      {
        businessId: BIZ,
        vpsSize: "kvm2",
        fromSize: "kvm2",
        economicsDetail: "kvm2 renews at a lower first period",
        purpose: "term_renewal",
        requestedBy: "term-renewal-sweep",
        hostingerTerm: null,
        paidThroughAt: null,
        budgetStartedAtMs: NOW.getTime(),
        adoptVmId: 1900002
      },
      deps
    );
    expect(result.ok).toBe(true);
    expect(deps.sendOpsEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "started",
        detail: expect.stringContaining("adopt already-paid vm 1900002")
      })
    );
  });
});
