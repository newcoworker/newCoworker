import { beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";

const { backupBusinessDataMock, restoreBusinessDataMock } = vi.hoisted(() => ({
  backupBusinessDataMock: vi.fn(),
  restoreBusinessDataMock: vi.fn()
}));

const { orchestrateProvisioningMock } = vi.hoisted(() => ({
  orchestrateProvisioningMock: vi.fn()
}));

const { enableRenderSidecarForUpgradeMock } = vi.hoisted(() => ({
  enableRenderSidecarForUpgradeMock: vi.fn()
}));

const {
  getBusinessMock,
  setBusinessCustomerProfileMock,
  updateBusinessEntitlementTierMock
} = vi.hoisted(() => ({
  getBusinessMock: vi.fn(),
  setBusinessCustomerProfileMock: vi.fn(),
  updateBusinessEntitlementTierMock: vi.fn()
}));

const {
  getSubscriptionMock,
  getSubscriptionByStripeSubscriptionIdMock,
  createSubscriptionMock,
  updateSubscriptionMock,
  updateSubscriptionIfNotWipedMock,
  listSubscriptionTiersForBusinessMock
} = vi.hoisted(() => ({
  getSubscriptionMock: vi.fn(),
  getSubscriptionByStripeSubscriptionIdMock: vi.fn(),
  createSubscriptionMock: vi.fn(),
  updateSubscriptionMock: vi.fn(),
  updateSubscriptionIfNotWipedMock: vi.fn(),
  listSubscriptionTiersForBusinessMock: vi.fn()
}));

const {
  upsertCustomerProfileMock,
  getCustomerProfileByIdMock,
  incrementLifetimeSubscriptionCountMock,
  decrementLifetimeSubscriptionCountMock
} = vi.hoisted(() => ({
  upsertCustomerProfileMock: vi.fn(),
  getCustomerProfileByIdMock: vi.fn(),
  incrementLifetimeSubscriptionCountMock: vi.fn(),
  decrementLifetimeSubscriptionCountMock: vi.fn()
}));

const {
  stripeRetrieveMock,
  stripeCancelMock,
  stripeScheduleReleaseMock,
  ensureCommitmentScheduleMock
} = vi.hoisted(() => ({
  stripeRetrieveMock: vi.fn(),
  stripeCancelMock: vi.fn(),
  stripeScheduleReleaseMock: vi.fn(),
  ensureCommitmentScheduleMock: vi.fn()
}));

const {
  hostingerGetVmMock,
  hostingerCreateSnapshotMock,
  hostingerStopVirtualMachineMock,
  hostingerDisableAutoRenewalMock,
  hostingerListBillingSubscriptionsMock
} = vi.hoisted(() => ({
  hostingerGetVmMock: vi.fn(),
  hostingerCreateSnapshotMock: vi.fn(),
  hostingerStopVirtualMachineMock: vi.fn(),
  hostingerDisableAutoRenewalMock: vi.fn(),
  hostingerListBillingSubscriptionsMock: vi.fn()
}));

vi.mock("@/lib/hostinger/client", () => {
  class HostingerClient {
    getVirtualMachine(id: number) {
      return hostingerGetVmMock(id);
    }
    createSnapshot(id: number) {
      return hostingerCreateSnapshotMock(id);
    }
    stopVirtualMachine(id: number) {
      return hostingerStopVirtualMachineMock(id);
    }
    disableBillingAutoRenewal(id: string) {
      return hostingerDisableAutoRenewalMock(id);
    }
    listBillingSubscriptions() {
      return hostingerListBillingSubscriptionsMock();
    }
  }
  return {
    DEFAULT_HOSTINGER_BASE_URL: "https://developers.hostinger.com",
    HostingerClient
  };
});

vi.mock("@/lib/hostinger/data-migration", () => ({
  backupBusinessData: backupBusinessDataMock,
  restoreBusinessData: restoreBusinessDataMock
}));

vi.mock("@/lib/provisioning/orchestrate", () => ({
  orchestrateProvisioning: orchestrateProvisioningMock
}));

vi.mock("@/lib/vps/enable-render-sidecar", () => ({
  enableRenderSidecarForUpgrade: enableRenderSidecarForUpgradeMock
}));

vi.mock("@/lib/db/businesses", () => ({
  getBusiness: getBusinessMock,
  setBusinessCustomerProfile: setBusinessCustomerProfileMock,
  updateBusinessEntitlementTier: updateBusinessEntitlementTierMock
}));

const { pauseExtraMetaConnectionsOnDowngradeMock } = vi.hoisted(() => ({
  pauseExtraMetaConnectionsOnDowngradeMock: vi.fn()
}));

vi.mock("@/lib/meta/tier-cap", () => ({
  pauseExtraMetaConnectionsOnDowngrade: pauseExtraMetaConnectionsOnDowngradeMock
}));

vi.mock("@/lib/db/subscriptions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/subscriptions")>();
  return {
    ...actual,
    getSubscription: getSubscriptionMock,
    getSubscriptionByStripeSubscriptionId: getSubscriptionByStripeSubscriptionIdMock,
    createSubscription: createSubscriptionMock,
    updateSubscription: updateSubscriptionMock,
    updateSubscriptionIfNotWiped: updateSubscriptionIfNotWipedMock,
    listSubscriptionTiersForBusiness: listSubscriptionTiersForBusinessMock,
    stripeSubscriptionPeriodCache: vi.fn().mockReturnValue({})
  };
});

// Keep the module's PURE helpers real: the term-alignment refund gate calls
// isWithinLifetimeRefundWindow through contract-coverage, and a factory that
// dropped it would fail the whole change-plan path rather than the one rule
// it means to stub.
vi.mock("@/lib/db/customer-profiles", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/db/customer-profiles")>()),
  upsertCustomerProfile: upsertCustomerProfileMock,
  getCustomerProfileById: getCustomerProfileByIdMock,
  incrementLifetimeSubscriptionCount: incrementLifetimeSubscriptionCountMock,
  decrementLifetimeSubscriptionCount: decrementLifetimeSubscriptionCountMock
}));

vi.mock("@/lib/stripe/client", () => ({
  getStripe: vi.fn(() => ({
    subscriptions: {
      retrieve: stripeRetrieveMock,
      cancel: stripeCancelMock
    },
    subscriptionSchedules: {
      release: stripeScheduleReleaseMock
    }
  })),
  ensureCommitmentSchedule: ensureCommitmentScheduleMock
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}));

const { applyMembershipPackAddonsFromCheckoutMock } = vi.hoisted(() => ({
  applyMembershipPackAddonsFromCheckoutMock: vi.fn().mockResolvedValue(undefined)
}));

vi.mock("@/lib/billing/membership-pack-addon-grants", () => ({
  applyMembershipPackAddonsFromCheckout: applyMembershipPackAddonsFromCheckoutMock
}));

const {
  sendOpsVpsDeletionEmailMock,
  sendOpsPlanChangeEmailMock,
  sendOpsTermAlignmentEmailMock
} = vi.hoisted(() => ({
  sendOpsVpsDeletionEmailMock: vi.fn().mockResolvedValue(undefined),
  sendOpsPlanChangeEmailMock: vi.fn().mockResolvedValue(undefined),
  sendOpsTermAlignmentEmailMock: vi.fn().mockResolvedValue(undefined)
}));

vi.mock("@/lib/email/ops-notify", () => ({
  sendOpsVpsDeletionEmail: sendOpsVpsDeletionEmailMock,
  sendOpsPlanChangeEmail: sendOpsPlanChangeEmailMock,
  sendOpsTermAlignmentEmail: sendOpsTermAlignmentEmailMock
}));

const { releaseVpsToPoolMock, getVpsInventoryByVmIdMock } = vi.hoisted(() => ({
  releaseVpsToPoolMock: vi.fn().mockResolvedValue(undefined),
  getVpsInventoryByVmIdMock: vi.fn()
}));

vi.mock("@/lib/db/vps-inventory", () => ({
  releaseVpsToPool: releaseVpsToPoolMock,
  getVpsInventoryByVmId: getVpsInventoryByVmIdMock
}));

const { waitForVoiceBridgeHeartbeatMock } = vi.hoisted(() => ({
  waitForVoiceBridgeHeartbeatMock: vi.fn()
}));

vi.mock("@/lib/provisioning/voice-bridge-cutover", () => ({
  waitForVoiceBridgeHeartbeat: waitForVoiceBridgeHeartbeatMock
}));

const { retireVpsSshKeysForVpsMock } = vi.hoisted(() => ({
  retireVpsSshKeysForVpsMock: vi.fn().mockResolvedValue(1)
}));

vi.mock("@/lib/db/vps-ssh-keys", () => ({
  retireVpsSshKeysForVps: retireVpsSshKeysForVpsMock
}));

const { releaseBillingPauseIfHeldMock } = vi.hoisted(() => ({
  releaseBillingPauseIfHeldMock: vi.fn().mockResolvedValue(undefined)
}));

vi.mock("@/lib/billing/billing-pause-effects", () => ({
  releaseBillingPauseIfHeld: releaseBillingPauseIfHeldMock
}));

const {
  beginPlanChangeAttemptMock,
  updatePlanChangeAttemptMock,
  rollBackUncommittedPlanChangeMock
} = vi.hoisted(() => ({
  beginPlanChangeAttemptMock: vi.fn(),
  updatePlanChangeAttemptMock: vi.fn(),
  rollBackUncommittedPlanChangeMock: vi.fn()
}));

// The cutover-guard ledger. The default (set in beforeEach) is a ledger
// write that throws, which is the fail-open "untracked" path: the existing
// suite keeps asserting the pre-guard behavior. The "plan-change cutover
// guard" block below switches it on.
vi.mock("@/lib/db/plan-change-attempts", () => ({
  beginPlanChangeAttempt: beginPlanChangeAttemptMock,
  updatePlanChangeAttempt: updatePlanChangeAttemptMock
}));

vi.mock("@/lib/billing/plan-change-rollback", () => ({
  rollBackUncommittedPlanChange: rollBackUncommittedPlanChangeMock
}));

import {
  runChangePlanFromCheckout,
  runResubscribeFromCheckout
} from "@/lib/billing/change-plan-orchestrator";
import { logger } from "@/lib/logger";

function makeSession(overrides: Partial<Stripe.Checkout.Session> = {}): Stripe.Checkout.Session {
  return {
    id: "cs_test_123",
    object: "checkout.session",
    customer: "cus_new",
    subscription: "sub_new",
    customer_email: null,
    customer_details: { email: "owner@example.com" } as NonNullable<Stripe.Checkout.Session["customer_details"]>,
    metadata: {
      businessId: "biz-1",
      previousSubscriptionId: "sub-row-old",
      tier: "standard",
      billingPeriod: "annual",
      lifecycleAction: "changePlan"
    },
    ...overrides
  } as Stripe.Checkout.Session;
}

const TEN_DAYS_MS = 10 * 24 * 60 * 60 * 1000;

function isoFromNow(deltaMs: number): string {
  return new Date(Date.now() + deltaMs).toISOString();
}

function assignedInventory(
  vmId: number,
  expiresAt: string | null
): { vm_id: number; state: "assigned"; assigned_business_id: string; expires_at: string | null } {
  return {
    vm_id: vmId,
    state: "assigned",
    assigned_business_id: "biz-1",
    expires_at: expiresAt
  };
}

/** Unpinned Standard (deployed kvm8) → Starter (kvm1): the size-changing path. */
function mockUnpinnedStandardBusiness(opts?: { paidThrough?: "future" | "lapsed" }) {
  getBusinessMock.mockResolvedValue({
    id: "biz-1",
    owner_email: "owner@example.com",
    hostinger_vps_id: "1001",
    customer_profile_id: "prof-1",
    status: "online",
    vps_size: null
  });
  getSubscriptionMock.mockResolvedValue({
    id: "sub-row-old",
    business_id: "biz-1",
    stripe_subscription_id: "sub_old",
    hostinger_billing_subscription_id: "billing_old",
    customer_profile_id: "prof-1",
    tier: "standard",
    billing_period: "monthly",
    status: "active",
    created_at: "2026-01-01T00:00:00.000Z",
    cancel_at_period_end: false
  });
  const oldExpiresAt =
    opts?.paidThrough === "future" ? isoFromNow(TEN_DAYS_MS) : isoFromNow(-60_000);
  getVpsInventoryByVmIdMock.mockImplementation(async (vmId: number) => {
    if (vmId === 1001) return assignedInventory(1001, oldExpiresAt);
    return assignedInventory(vmId, isoFromNow(TEN_DAYS_MS));
  });
}

function mockBoxLapsed(vmId = 1001) {
  getVpsInventoryByVmIdMock.mockImplementation(async (id: number) => {
    if (id === vmId) return assignedInventory(id, isoFromNow(-60_000));
    return assignedInventory(id, isoFromNow(TEN_DAYS_MS));
  });
}

function starterMonthlySession(
  overrides: Partial<Stripe.Checkout.Session> = {}
): Stripe.Checkout.Session {
  return makeSession({
    metadata: {
      businessId: "biz-1",
      previousSubscriptionId: "sub-row-old",
      tier: "starter",
      billingPeriod: "monthly",
      lifecycleAction: "changePlan"
    },
    ...overrides
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  beginPlanChangeAttemptMock.mockRejectedValue(new Error("ledger unavailable"));
  updatePlanChangeAttemptMock.mockResolvedValue(undefined);
  rollBackUncommittedPlanChangeMock.mockResolvedValue({ kind: "rolled_back" });

  getBusinessMock.mockResolvedValue({
    id: "biz-1",
    owner_email: "owner@example.com",
    hostinger_vps_id: "1001",
    customer_profile_id: "prof-1",
    status: "online"
  });
  getSubscriptionMock.mockResolvedValue({
    id: "sub-row-old",
    business_id: "biz-1",
    stripe_subscription_id: "sub_old",
    hostinger_billing_subscription_id: "billing_old",
    customer_profile_id: "prof-1",
    tier: "starter",
    billing_period: "monthly",
    status: "active",
    created_at: "2026-01-01T00:00:00.000Z",
    cancel_at_period_end: false
  });
  // Default: the orchestrator hasn't run for this Stripe subscription
  // id yet, so the idempotency guard is a no-op for the existing
  // suite. Tests covering re-delivery override this explicitly.
  getSubscriptionByStripeSubscriptionIdMock.mockResolvedValue(null);
  listSubscriptionTiersForBusinessMock.mockResolvedValue([]);
  upsertCustomerProfileMock.mockResolvedValue("prof-1");
  // Term alignment is gated on the customer's 30-day money-back window being
  // CLOSED, so the default fixture is a long-standing customer. Tests that
  // care about the gate override this.
  getCustomerProfileByIdMock.mockResolvedValue({
    id: "prof-1",
    first_paid_at: "2020-01-01T00:00:00.000Z",
    refund_used_at: null
  });
  createSubscriptionMock.mockResolvedValue({});
  updateSubscriptionMock.mockResolvedValue({});
  // Default: the conditional resurrect-write succeeds (i.e. no
  // grace-sweep wipe raced this orchestrator). Tests covering the
  // grace-sweep race override this with `null`.
  updateSubscriptionIfNotWipedMock.mockResolvedValue({ id: "sub-row-old" });
  incrementLifetimeSubscriptionCountMock.mockResolvedValue(undefined);
  decrementLifetimeSubscriptionCountMock.mockResolvedValue(2);
  setBusinessCustomerProfileMock.mockResolvedValue(undefined);
  updateBusinessEntitlementTierMock.mockImplementation(async (_id: string, t: string) => ({
    id: "biz-1",
    tier: t
  }));
  pauseExtraMetaConnectionsOnDowngradeMock.mockResolvedValue({ pausedIds: [], failedIds: [] });
  getVpsInventoryByVmIdMock.mockImplementation(async (vmId: number) =>
    assignedInventory(vmId, isoFromNow(TEN_DAYS_MS))
  );
  waitForVoiceBridgeHeartbeatMock.mockResolvedValue({
    healthy: true,
    heartbeatAt: "2026-09-18T16:00:00.000Z",
    restarted: false
  });
  ensureCommitmentScheduleMock.mockResolvedValue(null);

  hostingerGetVmMock.mockImplementation(async (id: number) => ({
    id,
    ipv4: [{ address: id === 1001 ? "10.0.0.1" : "10.0.0.2" }]
  }));
  hostingerCreateSnapshotMock.mockResolvedValue({ id: 1, state: "success" });
  hostingerStopVirtualMachineMock.mockResolvedValue({ id: 2, state: "success" });
  hostingerDisableAutoRenewalMock.mockResolvedValue({ ok: true });
  // Default: the live box is already on a 2-year Hostinger cycle, so
  // same-tier period switches in the existing suite keep exercising the
  // period-only fast path. Term-alignment tests override this to monthly.
  hostingerListBillingSubscriptionsMock.mockResolvedValue([
    { id: "billing_old", status: "active", billing_period: 2, billing_period_unit: "year" }
  ]);

  backupBusinessDataMock.mockResolvedValue({
    storageBucket: "business-backups",
    storagePath: "backups/biz-1/latest.tar.gz",
    sha256: "abc",
    sizeBytes: 1024
  });
  restoreBusinessDataMock.mockResolvedValue({
    storagePath: "backups/biz-1/latest.tar.gz",
    sha256: "abc",
    sizeBytes: 1024
  });

  orchestrateProvisioningMock.mockResolvedValue({
    vpsId: "2002",
    tunnelUrl: "https://biz-1.example.com",
    hostingerBillingSubscriptionId: "billing_new",
    deploySucceeded: true
  });
  enableRenderSidecarForUpgradeMock.mockResolvedValue({ ok: true });

  stripeRetrieveMock.mockImplementation(async (id: string) => ({
    id,
    status: id === "sub_old" ? "active" : "active",
    schedule: id === "sub_old" ? "sched_old" : null,
    items: { data: [{ current_period_start: 1700000000, current_period_end: 1702678400 }] }
  }));
  stripeCancelMock.mockResolvedValue({ id: "sub_old", status: "canceled" });
  stripeScheduleReleaseMock.mockResolvedValue({ id: "sched_old" });
});

describe("runChangePlanFromCheckout", () => {
  it("Starter → Standard same-size writes businesses.tier and does not pool the live box", async () => {
    await runChangePlanFromCheckout(makeSession(), "evt_1");

    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(backupBusinessDataMock).not.toHaveBeenCalled();
    expect(hostingerStopVirtualMachineMock).not.toHaveBeenCalled();
    expect(releaseVpsToPoolMock).not.toHaveBeenCalled();
    expect(sendOpsPlanChangeEmailMock).not.toHaveBeenCalled();
    expect(sendOpsVpsDeletionEmailMock).not.toHaveBeenCalled();

    expect(createSubscriptionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: "biz-1",
        tier: "standard",
        billing_period: "annual",
        status: "active",
        stripe_subscription_id: "sub_new",
        hostinger_billing_subscription_id: "billing_old",
        customer_profile_id: "prof-1"
      })
    );
    expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "standard");
    expect(waitForVoiceBridgeHeartbeatMock).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-1", vpsId: "1001" })
    );
    expect(getVpsInventoryByVmIdMock).toHaveBeenCalledWith(1001);

    expect(incrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
    expect(setBusinessCustomerProfileMock).toHaveBeenCalledWith("biz-1", "prof-1");
    expect(ensureCommitmentScheduleMock).toHaveBeenCalledWith(
      expect.objectContaining({ subscriptionId: "sub_new", tier: "standard", billingPeriod: "annual" })
    );
    expect(stripeScheduleReleaseMock).toHaveBeenCalledWith("sched_old");
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_old", { prorate: false });
    expect(updateSubscriptionMock).toHaveBeenCalledWith(
      "sub-row-old",
      expect.objectContaining({
        status: "canceled",
        cancel_reason: "upgrade_switch"
      })
    );
    expect(applyMembershipPackAddonsFromCheckoutMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "cs_test_123" }),
      "evt_1"
    );
  });

  it("Starter → Standard with prepaid time left keeps the assigned box and only flips tier", async () => {
    await runChangePlanFromCheckout(makeSession(), "evt_upgrade_keep_paid");
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(releaseVpsToPoolMock).not.toHaveBeenCalled();
    expect(hostingerStopVirtualMachineMock).not.toHaveBeenCalled();
    expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "standard");
    expect(getVpsInventoryByVmIdMock).toHaveBeenCalledWith(1001);
    expect(enableRenderSidecarForUpgradeMock).toHaveBeenCalledWith({
      businessId: "biz-1",
      vmId: 1001,
      servingSize: "kvm2"
    });
  });

  it("keeps the plan change when the in-place render install fails or throws", async () => {
    enableRenderSidecarForUpgradeMock.mockResolvedValueOnce({
      ok: false,
      reason: "no_gateway_token"
    });
    await runChangePlanFromCheckout(makeSession(), "evt_render_fail");
    expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "standard");
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();

    enableRenderSidecarForUpgradeMock.mockRejectedValueOnce(new Error("ssh down"));
    await runChangePlanFromCheckout(makeSession(), "evt_render_throw");
    expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "standard");
  });

  it("buys a kvm2 now when a prepaid starter kvm1 upgrades, and pools the old box", async () => {
    getBusinessMock.mockResolvedValue({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: "1001",
      customer_profile_id: "prof-1",
      status: "online",
      vps_size: "kvm1"
    });
    await runChangePlanFromCheckout(makeSession(), "evt_kvm1_cutover");
    expect(orchestrateProvisioningMock).toHaveBeenCalledWith(
      expect.objectContaining({ tier: "standard", vpsSize: "kvm2" })
    );
    expect(sendOpsPlanChangeEmailMock).toHaveBeenCalled();
    expect(releaseVpsToPoolMock).toHaveBeenCalled();
    expect(hostingerStopVirtualMachineMock).toHaveBeenCalledWith(1001);
    expect(enableRenderSidecarForUpgradeMock).not.toHaveBeenCalled();
  });

  it("does not install the render sidecar when an override keeps the starter kvm1", async () => {
    getBusinessMock.mockResolvedValue({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: "1001",
      customer_profile_id: "prof-1",
      status: "online",
      vps_size: "kvm1",
      vps_size_override: "kvm1"
    });
    await runChangePlanFromCheckout(makeSession(), "evt_kvm1_override_keep");
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(enableRenderSidecarForUpgradeMock).not.toHaveBeenCalled();
    expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "standard");
  });

  it("Standard → Starter with prepaid time left keeps the kvm8 assigned and only flips tier", async () => {
    mockUnpinnedStandardBusiness({ paidThrough: "future" });
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_keep_paid_kvm8");
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(releaseVpsToPoolMock).not.toHaveBeenCalled();
    expect(hostingerStopVirtualMachineMock).not.toHaveBeenCalled();
    expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "starter");
    expect(getVpsInventoryByVmIdMock).toHaveBeenCalledWith(1001);
    expect(enableRenderSidecarForUpgradeMock).not.toHaveBeenCalled();
    expect(waitForVoiceBridgeHeartbeatMock).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-1", vpsId: "1001" })
    );
  });

  it("unpinned Standard → Starter migrates onto a new assigned box, then pools the old one", async () => {
    mockUnpinnedStandardBusiness();
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_size_change");

    expect(backupBusinessDataMock).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-1", vpsHost: "10.0.0.1" })
    );
    expect(orchestrateProvisioningMock).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "biz-1",
        tier: "starter",
        ownerEmail: "owner@example.com",
        // Same route clock as term-renewal: a timestamp, not a duration,
        // taken before snapshot and backup so the deploy poll gets what
        // is left of the 30-minute webhook budget.
        deployBudgetStartedAtMs: expect.any(Number)
      })
    );
    const budgetStartedAtMs = orchestrateProvisioningMock.mock.calls[0][0]
      .deployBudgetStartedAtMs as number;
    expect(budgetStartedAtMs).toBeGreaterThan(Date.now() - 60_000);
    expect(budgetStartedAtMs).toBeLessThanOrEqual(Date.now());
    expect(restoreBusinessDataMock).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-1", vpsHost: "10.0.0.2" })
    );
    expect(createSubscriptionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tier: "starter",
        hostinger_billing_subscription_id: "billing_new"
      })
    );
    expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "starter");
    expect(waitForVoiceBridgeHeartbeatMock).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-1", vpsId: "2002" })
    );
    expect(getVpsInventoryByVmIdMock).toHaveBeenCalledWith(2002);
    expect(hostingerStopVirtualMachineMock).toHaveBeenCalledWith(1001);
    expect(hostingerDisableAutoRenewalMock).toHaveBeenCalledWith("billing_old");
    expect(sendOpsVpsDeletionEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "biz-1",
        virtualMachineId: 1001,
        cancelReason: "upgrade_switch",
        refundIssued: false
      })
    );
    expect(sendOpsPlanChangeEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        fromTier: "standard",
        toTier: "starter",
        fromHardware: "kvm8",
        toHardware: "kvm1"
      })
    );
    expect(releaseVpsToPoolMock).toHaveBeenCalledWith(
      expect.objectContaining({ vmId: 1001, hostingerBillingSubscriptionId: "billing_old" })
    );
    expect(retireVpsSshKeysForVpsMock).toHaveBeenCalledWith("1001");
  });

  it("does not pool the live box when provision returns the same VM id (KIN)", async () => {
    mockUnpinnedStandardBusiness();
    orchestrateProvisioningMock.mockResolvedValueOnce({
      vpsId: "1001",
      tunnelUrl: "https://biz-1.example.com",
      hostingerBillingSubscriptionId: "billing_new",
      deploySucceeded: true
    });

    await runChangePlanFromCheckout(starterMonthlySession(), "evt_same_id");

    expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "starter");
    expect(hostingerStopVirtualMachineMock).not.toHaveBeenCalled();
    expect(releaseVpsToPoolMock).not.toHaveBeenCalled();
    expect(sendOpsVpsDeletionEmailMock).not.toHaveBeenCalled();
  });

  it("does not pool the old box when the new VM's inventory is still available", async () => {
    mockUnpinnedStandardBusiness();
    getVpsInventoryByVmIdMock.mockImplementation(async (vmId: number) => {
      if (vmId === 1001) return assignedInventory(1001, isoFromNow(-60_000));
      return {
        vm_id: vmId,
        state: "available",
        assigned_business_id: null,
        expires_at: null
      };
    });
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_unassigned");
    expect(releaseVpsToPoolMock).not.toHaveBeenCalled();
    expect(hostingerStopVirtualMachineMock).not.toHaveBeenCalled();
  });

  it("does not pool the old box when deploySucceeded is false or the bridge is stale", async () => {
    mockUnpinnedStandardBusiness();
    orchestrateProvisioningMock.mockResolvedValueOnce({
      vpsId: "2002",
      tunnelUrl: "https://biz-1.example.com",
      hostingerBillingSubscriptionId: "billing_new",
      deploySucceeded: false
    });
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_deploy_fail");
    // A deploy that returns is not a throw. Treat it like term-renewal:
    // do not restore onto the half-deployed box, and do not activate the
    // new Stripe subscription. Cancel that fresh sub so it cannot renew
    // with no DB row, and leave the old box running.
    expect(restoreBusinessDataMock).not.toHaveBeenCalled();
    expect(createSubscriptionMock).not.toHaveBeenCalled();
    expect(updateBusinessEntitlementTierMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
    expect(decrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
    expect(releaseVpsToPoolMock).not.toHaveBeenCalled();
    expect(hostingerStopVirtualMachineMock).not.toHaveBeenCalled();

    mockUnpinnedStandardBusiness();
    waitForVoiceBridgeHeartbeatMock.mockResolvedValueOnce({
      healthy: false,
      heartbeatAt: null,
      restarted: true
    });
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_stale_bridge");
    expect(releaseVpsToPoolMock).not.toHaveBeenCalled();
  });

  it("re-attempts pack grants on idempotent webhook retry", async () => {
    getSubscriptionByStripeSubscriptionIdMock.mockResolvedValue({
      id: "sub-row-new",
      business_id: "biz-1",
      status: "active",
      stripe_subscription_id: "sub_new"
    });

    await runChangePlanFromCheckout(makeSession(), "evt_retry");

    expect(applyMembershipPackAddonsFromCheckoutMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "cs_test_123" }),
      "evt_retry"
    );
    expect(createSubscriptionMock).not.toHaveBeenCalled();
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
  });

  it("logs when pack grants fail on an idempotent retry", async () => {
    getSubscriptionByStripeSubscriptionIdMock.mockResolvedValue({
      id: "sub-row-new",
      business_id: "biz-1",
      status: "active",
      stripe_subscription_id: "sub_new"
    });
    applyMembershipPackAddonsFromCheckoutMock.mockRejectedValueOnce(new Error("grant boom"));

    await runChangePlanFromCheckout(makeSession(), "evt_retry_err");

    expect(applyMembershipPackAddonsFromCheckoutMock).toHaveBeenCalled();
  });

  it("logs when pack grants fail after creating the new subscription", async () => {
    applyMembershipPackAddonsFromCheckoutMock.mockRejectedValueOnce(new Error("grant boom mid"));

    await runChangePlanFromCheckout(makeSession(), "evt_grant_fail");

    expect(createSubscriptionMock).toHaveBeenCalled();
    expect(applyMembershipPackAddonsFromCheckoutMock).toHaveBeenCalled();
  });

  describe("old-VPS pool return (fleet economics Phase B)", () => {
    it("prepaid kvm2-pinned Standard to Starter keeps the live box until lapse (KIN)", async () => {
      getBusinessMock.mockResolvedValue({
        id: "biz-1",
        owner_email: "owner@example.com",
        hostinger_vps_id: "1936826",
        customer_profile_id: "prof-1",
        status: "online",
        vps_size: "kvm2"
      });
      getSubscriptionMock.mockResolvedValue({
        id: "sub-row-old",
        business_id: "biz-1",
        stripe_subscription_id: "sub_old",
        hostinger_billing_subscription_id: "billing_old",
        customer_profile_id: "prof-1",
        tier: "standard",
        billing_period: "monthly",
        status: "active",
        created_at: "2026-01-01T00:00:00.000Z",
        cancel_at_period_end: false
      });
      await runChangePlanFromCheckout(
        makeSession({
          metadata: {
            businessId: "biz-1",
            previousSubscriptionId: "sub-row-old",
            tier: "starter",
            billingPeriod: "monthly",
            lifecycleAction: "changePlan"
          }
        }),
        "evt_pool_1"
      );
      expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
      expect(releaseVpsToPoolMock).not.toHaveBeenCalled();
      expect(hostingerStopVirtualMachineMock).not.toHaveBeenCalled();
      expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "starter");
      expect(waitForVoiceBridgeHeartbeatMock).toHaveBeenCalledWith(
        expect.objectContaining({ businessId: "biz-1", vpsId: "1936826" })
      );
      expect(getVpsInventoryByVmIdMock).toHaveBeenCalledWith(1936826);
    });

    it("does not treat a same-size change as complete when the pointed-at VM is pooled (KIN)", async () => {
      getBusinessMock.mockResolvedValue({
        id: "biz-1",
        owner_email: "owner@example.com",
        hostinger_vps_id: "1936826",
        customer_profile_id: "prof-1",
        status: "online",
        vps_size: "kvm2"
      });
      getSubscriptionMock.mockResolvedValue({
        id: "sub-row-old",
        business_id: "biz-1",
        stripe_subscription_id: "sub_old",
        hostinger_billing_subscription_id: "billing_old",
        customer_profile_id: "prof-1",
        tier: "standard",
        billing_period: "monthly",
        status: "active",
        created_at: "2026-01-01T00:00:00.000Z",
        cancel_at_period_end: false
      });
      getVpsInventoryByVmIdMock.mockResolvedValue({
        vm_id: 1936826,
        state: "available",
        assigned_business_id: null,
        expires_at: isoFromNow(TEN_DAYS_MS)
      });
      await runChangePlanFromCheckout(
        makeSession({
          metadata: {
            businessId: "biz-1",
            previousSubscriptionId: "sub-row-old",
            tier: "starter",
            billingPeriod: "monthly",
            lifecycleAction: "changePlan"
          }
        }),
        "evt_pooled_pointer"
      );
      expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
      expect(releaseVpsToPoolMock).not.toHaveBeenCalled();
      expect(hostingerStopVirtualMachineMock).not.toHaveBeenCalled();
      expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "starter");
      expect(logger.error).toHaveBeenCalledWith(
        "changePlan: not treating as complete; assignment or voice-bridge heartbeat still outstanding",
        expect.objectContaining({
          oldVmId: 1936826,
          inventoryState: "available",
          inventoryAssignedBusinessId: null,
          migrateVps: false
        })
      );
    });

    it("labels an untracked released box by its ACTUAL Hostinger plan (kvm1)", async () => {
      // A kvm1 box whose purchase-time inventory record failed must not be
      // seeded into the pool as kvm2, the teardown asks Hostinger for the
      // released box's real plan.
      mockUnpinnedStandardBusiness();
      hostingerGetVmMock.mockImplementation(async (id: number) => ({
        id,
        plan: id === 1001 ? "KVM 1" : "KVM 8",
        ipv4: [{ address: id === 1001 ? "10.0.0.1" : "10.0.0.2" }]
      }));
      await runChangePlanFromCheckout(starterMonthlySession(), "evt_pool_plan");
      expect(releaseVpsToPoolMock).toHaveBeenCalledWith(
        expect.objectContaining({ vmId: 1001, plan: "kvm1" })
      );
    });

    it("falls back to the old tier default when the teardown plan lookup fails", async () => {
      // IP resolves (backup/restore) run BEFORE the teardown; only the
      // post-stop plan lookup throws here.
      mockUnpinnedStandardBusiness();
      hostingerGetVmMock.mockImplementation(async (id: number) => {
        if (hostingerStopVirtualMachineMock.mock.calls.length > 0 && id === 1001) {
          throw new Error("hostinger 500");
        }
        return { id, ipv4: [{ address: id === 1001 ? "10.0.0.1" : "10.0.0.2" }] };
      });
      await runChangePlanFromCheckout(starterMonthlySession(), "evt_pool_planfail");
      expect(releaseVpsToPoolMock).toHaveBeenCalledWith(
        expect.objectContaining({ vmId: 1001, plan: "kvm8" })
      );
    });

    it("continues the plan change when the pool return fails", async () => {
      mockUnpinnedStandardBusiness();
      releaseVpsToPoolMock.mockRejectedValueOnce(new Error("pool down"));
      await runChangePlanFromCheckout(starterMonthlySession(), "evt_pool_4");
      // Best-effort: the ops deletion email and old-sub cancel still ran.
      expect(sendOpsVpsDeletionEmailMock).toHaveBeenCalled();
      expect(updateSubscriptionMock).toHaveBeenCalledWith(
        "sub-row-old",
        expect.objectContaining({ status: "canceled", cancel_reason: "upgrade_switch" })
      );
    });

    it("continues the plan change, and still pools the box, when the key retire fails", async () => {
      // The customer has already paid for this change: a stale bookkeeping
      // row must not derail it, and must not skip the pool return either.
      mockUnpinnedStandardBusiness();
      retireVpsSshKeysForVpsMock.mockRejectedValueOnce(new Error("postgrest down"));
      await runChangePlanFromCheckout(starterMonthlySession(), "evt_pool_5");
      expect(releaseVpsToPoolMock).toHaveBeenCalledWith(expect.objectContaining({ vmId: 1001 }));
      expect(sendOpsVpsDeletionEmailMock).toHaveBeenCalled();
    });
  });

  describe("re-contract lifetime-cap exemption", () => {
    function termOldSub(overrides: Record<string, unknown> = {}) {
      return {
        id: "sub-row-old",
        business_id: "biz-1",
        stripe_subscription_id: "sub_old",
        hostinger_billing_subscription_id: "billing_old",
        customer_profile_id: "prof-1",
        tier: "standard",
        billing_period: "biennial",
        status: "active",
        created_at: "2024-06-01T00:00:00.000Z",
        cancel_at_period_end: false,
        // Commitment ended yesterday → rollover phase (monthly Stripe period).
        renewal_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        stripe_current_period_start: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        stripe_current_period_end: new Date(Date.now() + 29 * 24 * 60 * 60 * 1000).toISOString(),
        ...overrides
      };
    }

    function recontractSession() {
      return makeSession({
        metadata: {
          businessId: "biz-1",
          previousSubscriptionId: "sub-row-old",
          tier: "standard",
          billingPeriod: "biennial",
          lifecycleAction: "changePlan",
          recontract: "1"
        }
      });
    }

    it("skips the lifetime increment for a verified re-contract", async () => {
      getSubscriptionMock.mockResolvedValue(termOldSub());
      await runChangePlanFromCheckout(recontractSession(), "evt_recontract");
      expect(incrementLifetimeSubscriptionCountMock).not.toHaveBeenCalled();
      // Same-tier re-contract takes the period-only fast path: no VPS
      // migration, just the Stripe swap + old-sub teardown.
      expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
      expect(stripeCancelMock).toHaveBeenCalledWith("sub_old", { prorate: false });
      expect(createSubscriptionMock).toHaveBeenCalledWith(
        expect.objectContaining({ hostinger_billing_subscription_id: "billing_old" })
      );
    });

    it("still increments when the recontract flag fails re-verification (commitment not elapsed)", async () => {
      getSubscriptionMock.mockResolvedValue(
        termOldSub({ renewal_at: "2099-01-01T00:00:00.000Z" })
      );
      await runChangePlanFromCheckout(recontractSession(), "evt_recontract_bad");
      expect(incrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
    });

    it("still increments when the old sub has no Stripe subscription id", async () => {
      getSubscriptionMock.mockResolvedValue(
        termOldSub({ stripe_subscription_id: null, hostinger_billing_subscription_id: null })
      );
      await runChangePlanFromCheckout(recontractSession(), "evt_recontract_nostripe");
      expect(incrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
    });

    it("still increments when the old sub is inside a renewed full term (multi-month Stripe period)", async () => {
      getSubscriptionMock.mockResolvedValue(
        termOldSub({
          stripe_current_period_end: new Date(
            Date.now() + 729 * 24 * 60 * 60 * 1000
          ).toISOString()
        })
      );
      await runChangePlanFromCheckout(recontractSession(), "evt_recontract_renewed");
      expect(incrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
    });
  });

  describe("period-only fast path (same tier, different billing period)", () => {
    function periodOnlySession() {
      // Old sub fixture is starter/monthly, same tier, new period.
      return makeSession({
        metadata: {
          businessId: "biz-1",
          previousSubscriptionId: "sub-row-old",
          tier: "starter",
          billingPeriod: "annual",
          lifecycleAction: "changePlan"
        }
      });
    }

    it("swaps Stripe billing without touching the VPS", async () => {
      await runChangePlanFromCheckout(periodOnlySession(), "evt_period_only");

      // None of the migration machinery runs.
      expect(hostingerCreateSnapshotMock).not.toHaveBeenCalled();
      expect(backupBusinessDataMock).not.toHaveBeenCalled();
      expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
      expect(restoreBusinessDataMock).not.toHaveBeenCalled();
      // CRITICAL: the old Hostinger billing sub is the LIVE box, it must
      // never be stopped or canceled on a period-only switch.
      expect(hostingerStopVirtualMachineMock).not.toHaveBeenCalled();
      expect(hostingerDisableAutoRenewalMock).not.toHaveBeenCalled();
      // No hardware moves on a period-only switch → no escalation email.
      expect(sendOpsPlanChangeEmailMock).not.toHaveBeenCalled();

      // The new sub row inherits the existing box's Hostinger billing id.
      expect(createSubscriptionMock).toHaveBeenCalledWith(
        expect.objectContaining({
          business_id: "biz-1",
          tier: "starter",
          billing_period: "annual",
          status: "active",
          stripe_subscription_id: "sub_new",
          hostinger_billing_subscription_id: "billing_old"
        })
      );

      // Stripe swap + old-row bookkeeping still run in full.
      expect(ensureCommitmentScheduleMock).toHaveBeenCalledWith(
        expect.objectContaining({ subscriptionId: "sub_new", tier: "starter", billingPeriod: "annual" })
      );
      expect(stripeCancelMock).toHaveBeenCalledWith("sub_old", { prorate: false });
      expect(updateSubscriptionMock).toHaveBeenCalledWith(
        "sub-row-old",
        expect.objectContaining({ status: "canceled", cancel_reason: "upgrade_switch" })
      );
      expect(releaseBillingPauseIfHeldMock).toHaveBeenCalledWith(false, {
        businessId: "biz-1",
        pausedAt: null,
        now: expect.any(Date)
      });
    });

    it("thaws a paused membership before the new unpaused subscription takes over", async () => {
      getSubscriptionMock.mockResolvedValue({
        id: "sub-row-old",
        business_id: "biz-1",
        stripe_subscription_id: "sub_old",
        hostinger_billing_subscription_id: "billing_old",
        customer_profile_id: "prof-1",
        tier: "starter",
        billing_period: "monthly",
        status: "active",
        created_at: "2026-01-01T00:00:00.000Z",
        cancel_at_period_end: false,
        billing_paused: true,
        billing_paused_at: "2026-09-01T00:00:00.000Z"
      });

      await runChangePlanFromCheckout(periodOnlySession(), "evt_period_only_paused");

      expect(releaseBillingPauseIfHeldMock).toHaveBeenCalledWith(true, {
        businessId: "biz-1",
        pausedAt: "2026-09-01T00:00:00.000Z",
        now: expect.any(Date)
      });
    });

    it("still counts the lifetime slot on a non-recontract period switch", async () => {
      await runChangePlanFromCheckout(periodOnlySession(), "evt_period_only_lifetime");
      expect(incrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
    });

    it("leaves the new row's Hostinger billing id null when the old sub had none", async () => {
      getSubscriptionMock.mockResolvedValueOnce({
        id: "sub-row-old",
        business_id: "biz-1",
        stripe_subscription_id: "sub_old",
        hostinger_billing_subscription_id: null,
        customer_profile_id: "prof-1",
        tier: "starter",
        billing_period: "monthly",
        status: "active",
        created_at: "2026-01-01T00:00:00.000Z",
        cancel_at_period_end: false
      });

      await runChangePlanFromCheckout(periodOnlySession(), "evt_period_only_no_billing");

      expect(createSubscriptionMock).toHaveBeenCalledWith(
        expect.objectContaining({ hostinger_billing_subscription_id: null })
      );
      expect(hostingerDisableAutoRenewalMock).not.toHaveBeenCalled();
    });

    it("same-size Starter → Standard is entitlement-only (no hardware move)", async () => {
      await runChangePlanFromCheckout(makeSession(), "evt_tier_change_full_path");
      expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
      expect(hostingerDisableAutoRenewalMock).not.toHaveBeenCalled();
      expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "standard");
    });

    it("size-changing tier change with no old billing id still stops the VM and emails ops", async () => {
      mockUnpinnedStandardBusiness();
      getSubscriptionMock.mockResolvedValue({
        id: "sub-row-old",
        business_id: "biz-1",
        stripe_subscription_id: "sub_old",
        hostinger_billing_subscription_id: null,
        customer_profile_id: "prof-1",
        tier: "standard",
        billing_period: "monthly",
        status: "active",
        created_at: "2026-01-01T00:00:00.000Z",
        cancel_at_period_end: false
      });

      await runChangePlanFromCheckout(starterMonthlySession(), "evt_tier_change_vm_only");

      expect(hostingerStopVirtualMachineMock).toHaveBeenCalledWith(1001);
      expect(hostingerDisableAutoRenewalMock).not.toHaveBeenCalled();
      expect(sendOpsVpsDeletionEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({
          businessId: "biz-1",
          virtualMachineId: 1001,
          hostingerBillingSubscriptionId: null,
          cancelReason: "upgrade_switch"
        })
      );
    });

    it("emails ops a 'not_needed' contract-switch summary when the box's cycle already covers the target", async () => {
      // Default list mock: billing_old is on a 2-year cycle; target is annual
      // (12mo), nothing to change, but ops still hears the switch happened.
      await runChangePlanFromCheckout(periodOnlySession(), "evt_period_only_summary");
      expect(sendOpsTermAlignmentEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({
          businessId: "biz-1",
          tier: "starter",
          oldBillingPeriod: "monthly",
          newBillingPeriod: "annual",
          outcome: "not_needed",
          currentCycleMonths: 24,
          targetTermMonths: 12,
          oldVirtualMachineId: 1001,
          newVirtualMachineId: null
        })
      );
    });

    it("a tier-change migration with a null provisioning billing id never inherits the old (about-to-be-canceled) billing id", async () => {
      // Regression (Bugbot): the fast-path inheritance must not leak into the
      // migration path, step 7 cancels billing_old, so pinning it to the new
      // active row would reference dead billing while the new VPS's real
      // billing id goes untracked.
      mockUnpinnedStandardBusiness();
      orchestrateProvisioningMock.mockResolvedValueOnce({
        vpsId: "2002",
        tunnelUrl: "https://biz-1.example.com",
        hostingerBillingSubscriptionId: null,
        deploySucceeded: true
      });

      await runChangePlanFromCheckout(starterMonthlySession(), "evt_tier_change_null_billing");

      expect(createSubscriptionMock).toHaveBeenCalledWith(
        expect.objectContaining({ hostinger_billing_subscription_id: null })
      );
      expect(hostingerDisableAutoRenewalMock).toHaveBeenCalledWith("billing_old");
    });
  });

  describe("Hostinger term alignment (same tier, longer commitment)", () => {
    function sameTierSession(billingPeriod: string) {
      return makeSession({
        metadata: {
          businessId: "biz-1",
          previousSubscriptionId: "sub-row-old",
          tier: "starter",
          billingPeriod,
          lifecycleAction: "changePlan"
        }
      });
    }

    /**
     * Refund gate (Aug 2026). Term alignment buys a non-refundable Hostinger
     * term box, so it must not run while the customer can still take their
     * money back. A customer who upgrades their commitment on day 5 would
     * otherwise walk straight back into the exposure the monthly-signup
     * strategy exists to remove.
     */
    it("refuses to align while the customer's money-back window is still open", async () => {
      hostingerListBillingSubscriptionsMock.mockResolvedValue([
        { id: "billing_old", status: "active", billing_period: 1, billing_period_unit: "month" }
      ]);
      getCustomerProfileByIdMock.mockResolvedValue({
        id: "prof-1",
        first_paid_at: new Date().toISOString(),
        refund_used_at: null
      });

      await runChangePlanFromCheckout(sameTierSession("biennial"), "evt_term_gate");

      // Stays on the period-only fast path: no purchase, no teardown.
      expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
      expect(backupBusinessDataMock).not.toHaveBeenCalled();
      expect(hostingerStopVirtualMachineMock).not.toHaveBeenCalled();
      expect(sendOpsTermAlignmentEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "skipped" })
      );
    });

    // A pre-lifecycle subscription with no profile attached cannot have its
    // refund right verified at all, so it takes the same "do not buy" path.
    it("refuses to align when there is no customer profile to check", async () => {
      hostingerListBillingSubscriptionsMock.mockResolvedValue([
        { id: "billing_old", status: "active", billing_period: 1, billing_period_unit: "month" }
      ]);
      getBusinessMock.mockResolvedValue({
        id: "biz-1",
        owner_email: "owner@example.com",
        hostinger_vps_id: "1001",
        customer_profile_id: null,
        status: "online"
      });
      getSubscriptionMock.mockResolvedValue({
        id: "sub-row-old",
        business_id: "biz-1",
        stripe_subscription_id: "sub_old",
        hostinger_billing_subscription_id: "billing_old",
        customer_profile_id: null,
        tier: "starter",
        billing_period: "monthly",
        status: "active",
        created_at: "2026-01-01T00:00:00.000Z",
        cancel_at_period_end: false
      });
      upsertCustomerProfileMock.mockResolvedValue(null);

      await runChangePlanFromCheckout(sameTierSession("biennial"), "evt_term_noprofile");

      expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
      expect(getCustomerProfileByIdMock).not.toHaveBeenCalled();
      expect(sendOpsTermAlignmentEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "skipped" })
      );
    });

    it("aligns once the lifetime refund has been used, even inside 30 days", async () => {
      mockBoxLapsed();
      hostingerListBillingSubscriptionsMock.mockResolvedValue([
        { id: "billing_old", status: "active", billing_period: 1, billing_period_unit: "month" }
      ]);
      getCustomerProfileByIdMock.mockResolvedValue({
        id: "prof-1",
        first_paid_at: new Date().toISOString(),
        refund_used_at: new Date().toISOString()
      });

      await runChangePlanFromCheckout(sameTierSession("biennial"), "evt_term_used");

      expect(orchestrateProvisioningMock).toHaveBeenCalledWith(
        expect.objectContaining({ hostingerTerm: "2y", skipPoolAdopt: true })
      );
    });

    // Fail toward NOT buying hardware we might have to eat.
    it("refuses to align when the profile cannot be read", async () => {
      hostingerListBillingSubscriptionsMock.mockResolvedValue([
        { id: "billing_old", status: "active", billing_period: 1, billing_period_unit: "month" }
      ]);
      getCustomerProfileByIdMock.mockRejectedValue(new Error("profiles db down"));

      await runChangePlanFromCheckout(sameTierSession("biennial"), "evt_term_unreadable");

      expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
      expect(sendOpsTermAlignmentEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "skipped" })
      );
    });

    it("does not term-align while the live box still has prepaid Hostinger time", async () => {
      hostingerListBillingSubscriptionsMock.mockResolvedValue([
        { id: "billing_old", status: "active", billing_period: 1, billing_period_unit: "month" }
      ]);

      await runChangePlanFromCheckout(sameTierSession("biennial"), "evt_term_paid_keep");

      expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
      expect(releaseVpsToPoolMock).not.toHaveBeenCalled();
      expect(hostingerStopVirtualMachineMock).not.toHaveBeenCalled();
      expect(sendOpsTermAlignmentEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "skipped" })
      );
    });

    it("migrates a monthly-cycle box onto a term-bought purchase when the customer commits to biennial", async () => {
      mockBoxLapsed();
      hostingerListBillingSubscriptionsMock.mockResolvedValue([
        { id: "billing_old", status: "active", billing_period: 1, billing_period_unit: "month" }
      ]);

      await runChangePlanFromCheckout(sameTierSession("biennial"), "evt_term_align");

      // Full migration machinery runs, purchasing at the 2-year term and
      // FORCING a purchase (a pooled monthly lapser would defeat the point).
      expect(backupBusinessDataMock).toHaveBeenCalled();
      expect(orchestrateProvisioningMock).toHaveBeenCalledWith(
        expect.objectContaining({
          businessId: "biz-1",
          tier: "starter",
          billingPeriod: "biennial",
          hostingerTerm: "2y",
          skipPoolAdopt: true
        })
      );
      expect(restoreBusinessDataMock).toHaveBeenCalled();

      // Old monthly box is torn down + pooled exactly like a tier change.
      expect(hostingerStopVirtualMachineMock).toHaveBeenCalledWith(1001);
      expect(hostingerDisableAutoRenewalMock).toHaveBeenCalledWith("billing_old");
      expect(releaseVpsToPoolMock).toHaveBeenCalledWith(
        expect.objectContaining({ vmId: 1001 })
      );
      expect(sendOpsVpsDeletionEmailMock).toHaveBeenCalled();

      // New sub row carries the NEW box's billing, not the disabled old one.
      expect(createSubscriptionMock).toHaveBeenCalledWith(
        expect.objectContaining({ hostinger_billing_subscription_id: "billing_new" })
      );

      // Ops heard the migration start AND the aligned outcome.
      expect(sendOpsPlanChangeEmailMock).toHaveBeenCalled();
      expect(sendOpsTermAlignmentEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: "aligned",
          currentCycleMonths: 1,
          targetTermMonths: 24,
          oldVirtualMachineId: 1001,
          newVirtualMachineId: "2002"
        })
      );
    });

    it("also migrates when the box's existing term is shorter than the target (1y box, biennial commitment)", async () => {
      mockBoxLapsed();
      hostingerListBillingSubscriptionsMock.mockResolvedValue([
        { id: "billing_old", status: "active", billing_period: 1, billing_period_unit: "year" }
      ]);
      await runChangePlanFromCheckout(sameTierSession("biennial"), "evt_term_align_1y");
      expect(orchestrateProvisioningMock).toHaveBeenCalledWith(
        expect.objectContaining({ billingPeriod: "biennial", skipPoolAdopt: true })
      );
      expect(sendOpsTermAlignmentEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "aligned", currentCycleMonths: 12, targetTermMonths: 24 })
      );
    });

    it("reads the legacy period/period_unit fields when the modern cycle fields are absent", async () => {
      hostingerListBillingSubscriptionsMock.mockResolvedValue([
        { id: "billing_old", status: "active", period: 2, period_unit: "year" }
      ]);
      await runChangePlanFromCheckout(sameTierSession("biennial"), "evt_term_align_legacy");
      // 24-month legacy cycle already covers the target → fast path.
      expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
      expect(sendOpsTermAlignmentEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "not_needed", currentCycleMonths: 24 })
      );
    });

    it("stays on the fast path and flags ops when the billing-cycle lookup throws", async () => {
      hostingerListBillingSubscriptionsMock.mockRejectedValue(new Error("hostinger 500"));
      await runChangePlanFromCheckout(sameTierSession("biennial"), "evt_term_align_err");
      expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
      expect(hostingerDisableAutoRenewalMock).not.toHaveBeenCalled();
      // Live box's billing id still inherited, nothing was migrated.
      expect(createSubscriptionMock).toHaveBeenCalledWith(
        expect.objectContaining({ hostinger_billing_subscription_id: "billing_old" })
      );
      expect(sendOpsTermAlignmentEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "skipped", currentCycleMonths: null })
      );
    });

    it("stays on the fast path and flags ops when the billing subscription is not in the list", async () => {
      hostingerListBillingSubscriptionsMock.mockResolvedValue([
        { id: "billing_other", status: "active", billing_period: 1, billing_period_unit: "month" }
      ]);
      await runChangePlanFromCheckout(sameTierSession("biennial"), "evt_term_align_missing");
      expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
      expect(sendOpsTermAlignmentEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "skipped" })
      );
    });

    it("stays on the fast path and flags ops when the subscription row has no usable cycle fields", async () => {
      hostingerListBillingSubscriptionsMock.mockResolvedValue([
        { id: "billing_old", status: "active", billing_period_unit: "fortnight" }
      ]);
      await runChangePlanFromCheckout(sameTierSession("biennial"), "evt_term_align_badcycle");
      expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
      expect(sendOpsTermAlignmentEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "skipped" })
      );
    });

    it("stays on the fast path and flags ops when no VM / billing id is recorded for the old plan", async () => {
      getBusinessMock.mockResolvedValue({
        id: "biz-1",
        owner_email: "owner@example.com",
        hostinger_vps_id: null,
        customer_profile_id: "prof-1",
        status: "online"
      });
      await runChangePlanFromCheckout(sameTierSession("biennial"), "evt_term_align_novm");
      expect(hostingerListBillingSubscriptionsMock).not.toHaveBeenCalled();
      expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
      expect(sendOpsTermAlignmentEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "skipped", oldVirtualMachineId: null })
      );
    });

    it("never checks the cycle for a month-to-month target, the box keeps its current billing", async () => {
      await runChangePlanFromCheckout(sameTierSession("monthly"), "evt_term_align_monthly");
      expect(hostingerListBillingSubscriptionsMock).not.toHaveBeenCalled();
      expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
      expect(sendOpsTermAlignmentEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "not_needed", targetTermMonths: 1 })
      );
    });

    it("tier changes never send the contract-switch summary email", async () => {
      await runChangePlanFromCheckout(makeSession(), "evt_tier_change_no_summary");
      expect(sendOpsTermAlignmentEmailMock).not.toHaveBeenCalled();
    });
  });

  it("a kvm2 pin keeps Starter → Standard on the same box (entitlements move, hardware stays)", async () => {
    getBusinessMock.mockResolvedValueOnce({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: "1001",
      customer_profile_id: "prof-1",
      status: "online",
      vps_size: "kvm2"
    });
    await runChangePlanFromCheckout(makeSession(), "evt_vps_size_pin");
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "standard");
    expect(releaseVpsToPoolMock).not.toHaveBeenCalled();
  });

  it("aborts if the business is missing and cancels the fresh Stripe sub", async () => {
    getBusinessMock.mockResolvedValueOnce(null);
    await runChangePlanFromCheckout(makeSession(), "evt_2");
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(backupBusinessDataMock).not.toHaveBeenCalled();
    // Regression: Stripe captured payment for the new plan but we can't
    // orchestrate anything without a business row. Cancel the new sub.
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
  });

  it("aborts if the old subscription row is missing and cancels the fresh Stripe sub", async () => {
    getSubscriptionMock.mockResolvedValueOnce(null);
    await runChangePlanFromCheckout(makeSession(), "evt_no_old_sub");
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
  });

  it("aborts if previousSubscriptionId does not match the current subscription and cancels the fresh Stripe sub", async () => {
    getSubscriptionMock.mockResolvedValueOnce({
      id: "sub-row-different",
      business_id: "biz-1",
      stripe_subscription_id: "sub_old",
      hostinger_billing_subscription_id: "billing_old",
      customer_profile_id: "prof-1",
      tier: "starter",
      billing_period: "monthly",
      status: "active",
      created_at: "2026-01-01T00:00:00.000Z",
      cancel_at_period_end: false
    });

    await runChangePlanFromCheckout(makeSession(), "evt_3");

    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(updateSubscriptionMock).not.toHaveBeenCalled();
    // Regression: stale/ooo replay can't clobber the newer row, but
    // must still cancel the fresh Stripe sub to avoid silent renewal.
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
  });

  it("skips session without required metadata", async () => {
    await runChangePlanFromCheckout(
      makeSession({ metadata: { lifecycleAction: "changePlan" } }),
      "evt_4"
    );
    expect(getBusinessMock).not.toHaveBeenCalled();
  });

  it("skips unsupported change-plan tier and billing period metadata", async () => {
    await runChangePlanFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          previousSubscriptionId: "sub-row-old",
          tier: "enterprise",
          billingPeriod: "annual",
          lifecycleAction: "changePlan"
        }
      }),
      "evt_bad_tier"
    );
    await runChangePlanFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          previousSubscriptionId: "sub-row-old",
          tier: "standard",
          billingPeriod: "weekly",
          lifecycleAction: "changePlan"
        }
      }),
      "evt_bad_period"
    );

    expect(getBusinessMock).not.toHaveBeenCalled();
  });

  it("accepts object-shaped Stripe customer and subscription metadata", async () => {
    await runChangePlanFromCheckout(
      makeSession({
        customer: { id: "cus_object" } as Stripe.Customer,
        subscription: { id: "sub_object" } as Stripe.Subscription,
        customer_details: null,
        customer_email: "fallback@example.com"
      }),
      "evt_object_ids"
    );

    expect(createSubscriptionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        stripe_customer_id: "cus_object",
        stripe_subscription_id: "sub_object"
      })
    );
  });

  it("aborts change-plan if the existing subscription row is missing", async () => {
    getSubscriptionMock.mockResolvedValueOnce(null);

    await runChangePlanFromCheckout(makeSession(), "evt_missing_old_row");

    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(createSubscriptionMock).not.toHaveBeenCalled();
  });

  it("continues change-plan when customer profile upsert and old snapshot fail", async () => {
    upsertCustomerProfileMock.mockRejectedValueOnce(new Error("profile upsert failed"));
    hostingerCreateSnapshotMock.mockRejectedValueOnce(new Error("snapshot failed"));

    mockUnpinnedStandardBusiness();
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_profile_snapshot_failures");

    expect(incrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
    expect(createSubscriptionMock).toHaveBeenCalled();
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_old", { prorate: false });
  });

  it("continues change-plan without backup when old VPS id cannot resolve", async () => {
    getBusinessMock.mockResolvedValueOnce({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: "not-a-number",
      customer_profile_id: "prof-1",
      status: "online"
    });

    await runChangePlanFromCheckout(makeSession(), "evt_no_old_vps");

    expect(backupBusinessDataMock).not.toHaveBeenCalled();
    expect(createSubscriptionMock).toHaveBeenCalled();
  });

  it("continues change-plan when old or new VM IP lookup fails", async () => {
    mockUnpinnedStandardBusiness();
    hostingerGetVmMock.mockRejectedValue(new Error("vm lookup failed"));

    await runChangePlanFromCheckout(starterMonthlySession(), "evt_vm_lookup_fail");

    expect(backupBusinessDataMock).not.toHaveBeenCalled();
    expect(restoreBusinessDataMock).not.toHaveBeenCalled();
    expect(createSubscriptionMock).toHaveBeenCalled();
  });

  it("skips change-plan restore when the new provisioning id is not numeric", async () => {
    mockUnpinnedStandardBusiness();
    orchestrateProvisioningMock.mockResolvedValueOnce({
      vpsId: "not-a-number",
      tunnelUrl: "https://biz-1.example.com",
      hostingerBillingSubscriptionId: "billing_new"
    });

    await runChangePlanFromCheckout(starterMonthlySession(), "evt_change_new_vps_not_numeric");

    expect(backupBusinessDataMock).toHaveBeenCalled();
    expect(restoreBusinessDataMock).not.toHaveBeenCalled();
    expect(createSubscriptionMock).toHaveBeenCalled();
  });

  it("allows change-plan without optional checkout ids or customer profile", async () => {
    getBusinessMock.mockResolvedValueOnce({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: "1001",
      customer_profile_id: null,
      status: "online"
    });
    getSubscriptionMock.mockResolvedValueOnce({
      id: "sub-row-old",
      business_id: "biz-1",
      stripe_subscription_id: "sub_old",
      hostinger_billing_subscription_id: "billing_old",
      customer_profile_id: null,
      tier: "starter",
      billing_period: "monthly",
      status: "active",
      created_at: "2026-01-01T00:00:00.000Z",
      cancel_at_period_end: false
    });

    await runChangePlanFromCheckout(
      makeSession({
        customer: null,
        subscription: null,
        customer_details: null,
        customer_email: null
      }),
      "evt_change_optional_ids_missing"
    );

    expect(incrementLifetimeSubscriptionCountMock).not.toHaveBeenCalled();
    expect(setBusinessCustomerProfileMock).not.toHaveBeenCalled();
    expect(createSubscriptionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        stripe_customer_id: null,
        stripe_subscription_id: null,
        customer_profile_id: null
      })
    );
    expect(ensureCommitmentScheduleMock).not.toHaveBeenCalled();
  });

  it("continues change-plan when the old subscription has no Hostinger billing id", async () => {
    getSubscriptionMock.mockResolvedValueOnce({
      id: "sub-row-old",
      business_id: "biz-1",
      stripe_subscription_id: "sub_old",
      hostinger_billing_subscription_id: null,
      customer_profile_id: "prof-1",
      tier: "starter",
      billing_period: "monthly",
      status: "active",
      created_at: "2026-01-01T00:00:00.000Z",
      cancel_at_period_end: false
    });

    await runChangePlanFromCheckout(makeSession(), "evt_no_old_hostinger_billing");

    expect(hostingerDisableAutoRenewalMock).not.toHaveBeenCalled();
    expect(updateSubscriptionMock).toHaveBeenCalledWith(
      "sub-row-old",
      expect.objectContaining({ status: "canceled" })
    );
  });

  it("continues change-plan when the old subscription has no Stripe id", async () => {
    getSubscriptionMock.mockResolvedValueOnce({
      id: "sub-row-old",
      business_id: "biz-1",
      stripe_subscription_id: null,
      hostinger_billing_subscription_id: "billing_old",
      customer_profile_id: "prof-1",
      tier: "starter",
      billing_period: "monthly",
      status: "active",
      created_at: "2026-01-01T00:00:00.000Z",
      cancel_at_period_end: false
    });

    await runChangePlanFromCheckout(makeSession(), "evt_no_old_stripe_id");

    expect(stripeCancelMock).not.toHaveBeenCalledWith("sub_old", expect.anything());
    expect(updateSubscriptionMock).toHaveBeenCalledWith(
      "sub-row-old",
      expect.objectContaining({ status: "canceled" })
    );
  });

  it("continues teardown even if backup fails", async () => {
    mockUnpinnedStandardBusiness();
    backupBusinessDataMock.mockRejectedValueOnce(new Error("ssh blew up"));
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_5");
    expect(orchestrateProvisioningMock).toHaveBeenCalled();
    expect(restoreBusinessDataMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).toHaveBeenCalled();
    expect(hostingerDisableAutoRenewalMock).toHaveBeenCalled();
    expect(updateSubscriptionMock).toHaveBeenCalledWith(
      "sub-row-old",
      expect.objectContaining({ status: "canceled", cancel_reason: "upgrade_switch" })
    );
  });

  it("does not unwind new provisioning if teardown of old sub fails", async () => {
    stripeCancelMock.mockRejectedValueOnce(new Error("stripe down"));
    hostingerDisableAutoRenewalMock.mockRejectedValueOnce(new Error("hostinger down"));

    await runChangePlanFromCheckout(makeSession(), "evt_6");

    expect(createSubscriptionMock).toHaveBeenCalled();
    expect(updateSubscriptionMock).toHaveBeenCalledWith(
      "sub-row-old",
      expect.objectContaining({ status: "canceled" })
    );
  });

  it("covers string teardown failures and already-missing Stripe subscriptions", async () => {
    stripeRetrieveMock.mockImplementation(async (id: string) => {
      if (id === "sub_old") throw new Error("No such subscription: sub_old");
      return {
        id,
        status: "active",
        schedule: null,
        items: { data: [{ current_period_start: 1700000000, current_period_end: 1702678400 }] }
      };
    });
    hostingerDisableAutoRenewalMock.mockRejectedValueOnce("hostinger string failure");

    await runChangePlanFromCheckout(makeSession(), "evt_missing_old");

    expect(createSubscriptionMock).toHaveBeenCalled();
    expect(updateSubscriptionMock).toHaveBeenCalledWith(
      "sub-row-old",
      expect.objectContaining({ status: "canceled" })
    );
  });

  it("continues when old Stripe schedule release throws a non-Error", async () => {
    stripeScheduleReleaseMock.mockRejectedValueOnce("release string failure");

    await runChangePlanFromCheckout(makeSession(), "evt_release_string");

    expect(stripeCancelMock).toHaveBeenCalledWith("sub_old", { prorate: false });
  });

  it("handles object schedules and already-canceled old Stripe subscriptions", async () => {
    stripeRetrieveMock.mockImplementation(async (id: string) => ({
      id,
      status: id === "sub_old" ? "canceled" : "active",
      schedule: id === "sub_old" ? ({ id: "sched_object" } as Stripe.SubscriptionSchedule) : null,
      items: { data: [{ current_period_start: 1700000000, current_period_end: 1702678400 }] }
    }));

    await runChangePlanFromCheckout(makeSession(), "evt_object_schedule_canceled");

    expect(stripeScheduleReleaseMock).toHaveBeenCalledWith("sched_object");
    expect(stripeCancelMock).not.toHaveBeenCalledWith("sub_old", expect.anything());
  });

  it("handles old Stripe subscriptions without schedules", async () => {
    stripeRetrieveMock.mockImplementation(async (id: string) => ({
      id,
      status: "active",
      schedule: null,
      items: { data: [{ current_period_start: 1700000000, current_period_end: 1702678400 }] }
    }));

    await runChangePlanFromCheckout(makeSession(), "evt_no_schedule");

    expect(stripeScheduleReleaseMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_old", { prorate: false });
  });

  it("continues when old Stripe schedule release throws an Error", async () => {
    stripeScheduleReleaseMock.mockRejectedValueOnce(new Error("release error"));

    await runChangePlanFromCheckout(makeSession(), "evt_release_error");

    expect(stripeCancelMock).toHaveBeenCalledWith("sub_old", { prorate: false });
  });

  it("treats string resource_missing errors as already gone", async () => {
    stripeRetrieveMock.mockImplementation(async (id: string) => {
      if (id === "sub_old") throw "resource_missing";
      return {
        id,
        status: "active",
        schedule: null,
        items: { data: [{ current_period_start: 1700000000, current_period_end: 1702678400 }] }
      };
    });

    await runChangePlanFromCheckout(makeSession(), "evt_resource_missing_string");

    expect(stripeCancelMock).not.toHaveBeenCalledWith("sub_old", expect.anything());
    expect(updateSubscriptionMock).toHaveBeenCalledWith(
      "sub-row-old",
      expect.objectContaining({ status: "canceled" })
    );
  });

  it("logs and continues when old Stripe cancel fails unexpectedly", async () => {
    stripeRetrieveMock.mockImplementation(async (id: string) => {
      if (id === "sub_old") throw new Error("stripe outage");
      return {
        id,
        status: "active",
        schedule: null,
        items: { data: [{ current_period_start: 1700000000, current_period_end: 1702678400 }] }
      };
    });

    await runChangePlanFromCheckout(makeSession(), "evt_stripe_outage");

    expect(updateSubscriptionMock).toHaveBeenCalledWith(
      "sub-row-old",
      expect.objectContaining({ status: "canceled" })
    );
  });

  it("continues when change-plan bookkeeping, scheduling, and old VPS stop fail", async () => {
    setBusinessCustomerProfileMock.mockRejectedValueOnce(new Error("profile link failed"));
    ensureCommitmentScheduleMock.mockRejectedValueOnce(new Error("schedule failed"));
    hostingerStopVirtualMachineMock.mockRejectedValueOnce(new Error("stop failed"));

    mockUnpinnedStandardBusiness();
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_change_best_effort_failures");

    expect(createSubscriptionMock).toHaveBeenCalled();
    expect(hostingerDisableAutoRenewalMock).toHaveBeenCalledWith("billing_old");
    expect(updateSubscriptionMock).toHaveBeenCalledWith(
      "sub-row-old",
      expect.objectContaining({ status: "canceled" })
    );
  });

  it("continues when change-plan restore and new Stripe lookup fail", async () => {
    restoreBusinessDataMock.mockRejectedValueOnce(new Error("restore failed"));
    stripeRetrieveMock.mockImplementation(async (id: string) => {
      if (id === "sub_new") throw new Error("new stripe lookup failed");
      return {
        id,
        status: "active",
        schedule: id === "sub_old" ? "sched_old" : null,
        items: { data: [{ current_period_start: 1700000000, current_period_end: 1702678400 }] }
      };
    });

    mockUnpinnedStandardBusiness();
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_change_restore_lookup_fail");

    expect(createSubscriptionMock).toHaveBeenCalledWith(
      expect.objectContaining({ stripe_subscription_id: "sub_new" })
    );
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_old", { prorate: false });
  });

  it("cancels the fresh Stripe sub if new provisioning throws before touching old subscription", async () => {
    mockUnpinnedStandardBusiness();
    orchestrateProvisioningMock.mockRejectedValueOnce(new Error("provision boom"));

    await runChangePlanFromCheckout(starterMonthlySession(), "evt_7");

    expect(createSubscriptionMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
    expect(stripeCancelMock).not.toHaveBeenCalledWith("sub_old", expect.anything());
    expect(hostingerDisableAutoRenewalMock).not.toHaveBeenCalled();
    expect(updateSubscriptionMock).not.toHaveBeenCalled();
    // Lifetime-count rollback: the counter was bumped before provisioning
    // (atomic cap enforcement); when provisioning throws we must
    // compensate so the customer doesn't permanently lose a lifetime
    // slot for a subscription they never received.
    expect(decrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
  });

  it("aborts without cancelling Stripe when provisioning throws and no new Stripe sub id is on the session", async () => {
    mockUnpinnedStandardBusiness();
    orchestrateProvisioningMock.mockRejectedValueOnce(new Error("provision boom"));

    await runChangePlanFromCheckout(starterMonthlySession({ subscription: null }), "evt_7b");

    expect(createSubscriptionMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).not.toHaveBeenCalled();
    expect(hostingerDisableAutoRenewalMock).not.toHaveBeenCalled();
    expect(updateSubscriptionMock).not.toHaveBeenCalled();
  });

  it("skips lifetime rollback when provisioning fails and customer profile id is unresolved", async () => {
    // Edge: no session email + no customer_profile_id linkage on either
    // the business row or the old subscription row → customerProfileId
    // ends up null. Provisioning failure must NOT call decrement (no row
    // to compensate) and the cancel still fires.
    getBusinessMock.mockResolvedValueOnce({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: "1001",
      customer_profile_id: null,
      status: "online"
    });
    getSubscriptionMock.mockResolvedValueOnce({
      id: "sub-row-old",
      business_id: "biz-1",
      stripe_subscription_id: "sub_old",
      hostinger_billing_subscription_id: "billing_old",
      customer_profile_id: null,
      tier: "standard",
      billing_period: "monthly",
      status: "active",
      created_at: "2026-01-01T00:00:00.000Z",
      cancel_at_period_end: false
    });
    orchestrateProvisioningMock.mockRejectedValueOnce(new Error("provision boom"));
    mockBoxLapsed();

    await runChangePlanFromCheckout(
      starterMonthlySession({ customer_details: null, customer_email: null }),
      "evt_change_no_profile"
    );

    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
    expect(decrementLifetimeSubscriptionCountMock).not.toHaveBeenCalled();
  });

  it("aborts changePlan business-missing without cancelling Stripe when no new Stripe sub id is on the session", async () => {
    getBusinessMock.mockResolvedValueOnce(null);
    await runChangePlanFromCheckout(makeSession({ subscription: null }), "evt_no_biz_no_sub");
    expect(stripeCancelMock).not.toHaveBeenCalled();
  });

  it("aborts changePlan when oldSub is missing and no new Stripe sub id was issued", async () => {
    getSubscriptionMock.mockResolvedValueOnce(null);
    await runChangePlanFromCheckout(
      makeSession({ subscription: null }),
      "evt_no_old_sub_no_stripe"
    );
    expect(stripeCancelMock).not.toHaveBeenCalled();
  });

  it("aborts changePlan on sub mismatch without cancelling Stripe when no new Stripe sub id is on the session", async () => {
    getSubscriptionMock.mockResolvedValueOnce({
      id: "sub-row-different",
      business_id: "biz-1",
      stripe_subscription_id: "sub_old",
      hostinger_billing_subscription_id: "billing_old",
      customer_profile_id: "prof-1",
      tier: "starter",
      billing_period: "monthly",
      status: "active",
      created_at: "2026-01-01T00:00:00.000Z",
      cancel_at_period_end: false
    });
    await runChangePlanFromCheckout(
      makeSession({ subscription: null }),
      "evt_sub_mismatch_no_stripe"
    );
    expect(stripeCancelMock).not.toHaveBeenCalled();
  });

  it("aborts before provisioning when the lifetime cap increment rejects and cancels the fresh Stripe sub", async () => {
    incrementLifetimeSubscriptionCountMock.mockRejectedValueOnce(new Error("cap reached"));

    await runChangePlanFromCheckout(makeSession(), "evt_change_cap");

    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(createSubscriptionMock).not.toHaveBeenCalled();
    // The newly paid Stripe subscription must be canceled so it doesn't
    // silently auto-renew for a customer who'll never be provisioned.
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
    // The OLD sub is NOT touched, teardown never ran.
    expect(stripeCancelMock).not.toHaveBeenCalledWith("sub_old", expect.anything());
  });

  it("aborts without calling Stripe cancel when cap rejects and no fresh sub id was issued", async () => {
    // Defensive branch: if session.subscription is absent (pathological
    // Stripe state), we can't cancel anything, but we still must not
    // provision.
    incrementLifetimeSubscriptionCountMock.mockRejectedValueOnce(new Error("cap reached"));

    await runChangePlanFromCheckout(
      makeSession({ subscription: null }),
      "evt_change_cap_no_sub"
    );

    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(createSubscriptionMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).not.toHaveBeenCalled();
  });

  it("is idempotent on webhook re-delivery: skips re-execution when an active row is already linked to the new Stripe sub", async () => {
    // Regression: Stripe re-delivers `checkout.session.completed` on
    // ack timeouts, manual replays, and delivery sweeps, and the webhook
    // entrypoint has no event-id deduplication. A naïve re-entry after
    // a successful first run would observe `getSubscription(businessId)`
    // returning the new active sub (most-recent row), see its id !==
    // `previousSubscriptionId`, and call `cancelStripeSubscriptionSafely`
    // on `stripeSubscriptionId`, which is the LIVE customer-paid
    // subscription. Detecting the already-completed signature must
    // short-circuit BEFORE that branch can fire.
    getSubscriptionByStripeSubscriptionIdMock.mockResolvedValueOnce({
      id: "sub-row-new",
      business_id: "biz-1",
      stripe_subscription_id: "sub_new",
      hostinger_billing_subscription_id: "billing_new",
      customer_profile_id: "prof-1",
      tier: "standard",
      billing_period: "annual",
      status: "active",
      created_at: "2026-02-01T00:00:00.000Z",
      cancel_at_period_end: false
    });

    await runChangePlanFromCheckout(makeSession(), "evt_redelivery");

    // Critical: must NOT cancel the live, customer-paid Stripe sub.
    expect(stripeCancelMock).not.toHaveBeenCalled();
    // And must not re-run any of the orchestrator's side effects.
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(backupBusinessDataMock).not.toHaveBeenCalled();
    expect(restoreBusinessDataMock).not.toHaveBeenCalled();
    expect(createSubscriptionMock).not.toHaveBeenCalled();
    expect(updateSubscriptionMock).not.toHaveBeenCalled();
    expect(incrementLifetimeSubscriptionCountMock).not.toHaveBeenCalled();
    expect(hostingerDisableAutoRenewalMock).not.toHaveBeenCalled();
  });

  it("does NOT short-circuit on a same-stripe-id row owned by a different business (defense against id-collision spoofing)", async () => {
    // The idempotency check requires both the stripe id match AND the
    // business id match. A row pinned to a different business must not
    // be treated as a successful prior run for this business.
    getSubscriptionByStripeSubscriptionIdMock.mockResolvedValueOnce({
      id: "sub-row-new",
      business_id: "biz-OTHER",
      stripe_subscription_id: "sub_new",
      status: "active",
      tier: "standard",
      billing_period: "annual",
      customer_profile_id: "prof-other",
      created_at: "2026-02-01T00:00:00.000Z",
      cancel_at_period_end: false
    });

    await runChangePlanFromCheckout(makeSession(), "evt_id_collision");

    expect(createSubscriptionMock).toHaveBeenCalled();
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
  });

  it("does NOT short-circuit when the linked row is non-active (e.g. mid-cancellation)", async () => {
    // A canceled / wiped row is not a "successful prior run", the
    // orchestrator should be free to proceed (or hit a structural
    // abort) rather than returning silently.
    getSubscriptionByStripeSubscriptionIdMock.mockResolvedValueOnce({
      id: "sub-row-new",
      business_id: "biz-1",
      stripe_subscription_id: "sub_new",
      status: "canceled",
      tier: "standard",
      billing_period: "annual",
      customer_profile_id: "prof-1",
      created_at: "2026-02-01T00:00:00.000Z",
      cancel_at_period_end: false
    });

    await runChangePlanFromCheckout(makeSession(), "evt_canceled_link");

    expect(createSubscriptionMock).toHaveBeenCalled();
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
  });

  it("logs when businesses.tier write, heartbeat wait, or inventory lookup throws", async () => {
    updateBusinessEntitlementTierMock.mockRejectedValueOnce(new Error("tier write failed"));
    await runChangePlanFromCheckout(makeSession(), "evt_tier_write_fail");
    expect(createSubscriptionMock).toHaveBeenCalled();
    expect(updateSubscriptionMock).toHaveBeenCalled();

    waitForVoiceBridgeHeartbeatMock.mockRejectedValueOnce(new Error("ssh timeout"));
    await runChangePlanFromCheckout(makeSession(), "evt_heartbeat_throw");
    expect(createSubscriptionMock).toHaveBeenCalled();

    mockUnpinnedStandardBusiness();
    getVpsInventoryByVmIdMock.mockImplementation(async (vmId: number) => {
      if (vmId === 1001) return assignedInventory(1001, isoFromNow(-60_000));
      throw new Error("inventory down");
    });
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_inventory_throw");
    expect(releaseVpsToPoolMock).not.toHaveBeenCalled();
  });

  it("keeps the live box when the paid-through lookup throws (unknown expiry fails toward keep)", async () => {
    getVpsInventoryByVmIdMock.mockRejectedValueOnce(new Error("inventory down"));
    orchestrateProvisioningMock.mockClear();
    await runChangePlanFromCheckout(makeSession(), "evt_old_inventory_throw");
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(releaseVpsToPoolMock).not.toHaveBeenCalled();
  });

  it("provisions and waits on the new VM when hostinger_vps_id is non-numeric", async () => {
    getBusinessMock.mockResolvedValueOnce({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: "pending",
      customer_profile_id: "prof-1",
      status: "online"
    });
    await runChangePlanFromCheckout(makeSession(), "evt_no_heartbeat_vm");
    expect(orchestrateProvisioningMock).toHaveBeenCalled();
    expect(waitForVoiceBridgeHeartbeatMock).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-1", vpsId: "2002" })
    );
    expect(createSubscriptionMock).toHaveBeenCalled();
  });

  it("warns when a same-tier switch has no numeric VM id to wait on for the voice bridge", async () => {
    getBusinessMock.mockResolvedValueOnce({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: "pending",
      customer_profile_id: "prof-1",
      status: "online"
    });
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_same_tier_no_heartbeat_vm");
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(waitForVoiceBridgeHeartbeatMock).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "changePlan: no numeric VM id to wait on for voice-bridge heartbeat",
      expect.objectContaining({ businessId: "biz-1", heartbeatVpsId: "pending" })
    );
    expect(createSubscriptionMock).toHaveBeenCalled();
  });

  it("provisions a replacement when there is no old VM id to snapshot", async () => {
    mockUnpinnedStandardBusiness();
    getBusinessMock.mockResolvedValue({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: null,
      customer_profile_id: "prof-1",
      status: "online",
      vps_size: null
    });
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_no_old_vm");
    expect(hostingerCreateSnapshotMock).not.toHaveBeenCalled();
    expect(orchestrateProvisioningMock).toHaveBeenCalled();
    expect(backupBusinessDataMock).not.toHaveBeenCalled();
    expect(releaseVpsToPoolMock).not.toHaveBeenCalled();
    expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "starter");
  });

  it("provisions kvm1 when a lapsed Standard kvm2 pin downgrades to Starter", async () => {
    getBusinessMock.mockResolvedValue({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: "1001",
      customer_profile_id: "prof-1",
      status: "online",
      tier: "standard",
      vps_size: "kvm2"
    });
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-old",
      business_id: "biz-1",
      stripe_subscription_id: "sub_old",
      hostinger_billing_subscription_id: "billing_old",
      customer_profile_id: "prof-1",
      tier: "standard",
      billing_period: "monthly",
      status: "active",
      created_at: "2026-01-01T00:00:00.000Z",
      cancel_at_period_end: false
    });
    listSubscriptionTiersForBusinessMock.mockResolvedValue(["standard"]);
    mockBoxLapsed();

    await runChangePlanFromCheckout(starterMonthlySession(), "evt_lapsed_leftover_kvm2");

    expect(orchestrateProvisioningMock).toHaveBeenCalledWith(
      expect.objectContaining({ tier: "starter", vpsSize: "kvm1" })
    );
    expect(sendOpsPlanChangeEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({ fromHardware: "kvm2", toHardware: "kvm1" })
    );
  });

  it("still sizes the immediate downgrade from the tier being left when history cannot be read", async () => {
    getBusinessMock.mockResolvedValue({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: "1001",
      customer_profile_id: "prof-1",
      status: "online",
      tier: "standard",
      vps_size: "kvm2"
    });
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-old",
      business_id: "biz-1",
      stripe_subscription_id: "sub_old",
      hostinger_billing_subscription_id: "billing_old",
      customer_profile_id: "prof-1",
      tier: "standard",
      billing_period: "monthly",
      status: "active",
      created_at: "2026-01-01T00:00:00.000Z",
      cancel_at_period_end: false
    });
    listSubscriptionTiersForBusinessMock.mockRejectedValue(new Error("db down"));
    mockBoxLapsed();

    await runChangePlanFromCheckout(starterMonthlySession(), "evt_lapsed_history_down");

    expect(orchestrateProvisioningMock).toHaveBeenCalledWith(
      expect.objectContaining({ tier: "starter", vpsSize: "kvm1" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "hardware purchase: subscription tier history unreadable",
      expect.objectContaining({ businessId: "biz-1", error: "db down" })
    );
  });
});

describe("runResubscribeFromCheckout", () => {
  it("provisions a fresh VPS, restores backup, and clears grace on the existing subscription row", async () => {
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      stripe_subscription_id: "sub_old_canceled",
      hostinger_billing_subscription_id: "billing_old_canceled",
      customer_profile_id: "prof-1",
      tier: "starter",
      billing_period: "monthly",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null,
      created_at: "2026-01-01T00:00:00.000Z"
    });

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub"
    );

    expect(orchestrateProvisioningMock).toHaveBeenCalledWith({
      businessId: "biz-1",
      tier: "standard",
      // Null pin, live box, leaving Starter: the new Standard default.
      vpsSize: "kvm2",
      // Term-aware purchase: the resubscriber's annual contract funds a
      // 1-year Hostinger box instead of the pricier monthly SKU.
      billingPeriod: "annual",
      ownerEmail: "owner@example.com",
      deployBudgetStartedAtMs: expect.any(Number)
    });
    expect(restoreBusinessDataMock).toHaveBeenCalledWith({
      businessId: "biz-1",
      vpsHost: "10.0.0.2"
    });
    expect(updateSubscriptionIfNotWipedMock).toHaveBeenCalledWith(
      "sub-row-grace",
      expect.objectContaining({
        status: "active",
        stripe_subscription_id: "sub_new",
        tier: "standard",
        billing_period: "annual",
        grace_ends_at: null,
        cancel_reason: null,
        canceled_at: null,
        cancel_at_period_end: false,
        // A stale pause on the reused row would show a false badge and mute
        // the term/intro nudges; the fresh Stripe sub is unpaused.
        billing_paused: false,
        billing_pause_resumes_at: null,
        // Previous term's ending-nudge stamp must not survive onto this contract.
        contract_term_nudge_sent_at: null,
        billing_paused_at: null
      })
    );
    expect(incrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
    expect(releaseBillingPauseIfHeldMock).toHaveBeenCalledWith(false, {
      businessId: "biz-1",
      pausedAt: null,
      now: expect.any(Date)
    });
  });

  it("thaws bundled entitlements when the canceled row was still paused", async () => {
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      stripe_subscription_id: "sub_old_canceled",
      hostinger_billing_subscription_id: "billing_old_canceled",
      customer_profile_id: "prof-1",
      tier: "starter",
      billing_period: "monthly",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null,
      created_at: "2026-01-01T00:00:00.000Z",
      billing_paused: true,
      billing_paused_at: "2026-09-01T00:00:00.000Z"
    });

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_paused"
    );

    expect(releaseBillingPauseIfHeldMock).toHaveBeenCalledWith(true, {
      businessId: "biz-1",
      pausedAt: "2026-09-01T00:00:00.000Z",
      now: expect.any(Date)
    });
    expect(updateSubscriptionIfNotWipedMock).toHaveBeenCalledWith(
      "sub-row-grace",
      expect.objectContaining({ billing_paused: false, billing_paused_at: null })
    );
  });

  it("resubscribe forwards the business's vps_size hardware pin", async () => {
    getBusinessMock.mockResolvedValueOnce({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: "1001",
      customer_profile_id: "prof-1",
      status: "online",
      vps_size: "kvm2"
    });
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      stripe_subscription_id: "sub_old_canceled",
      hostinger_billing_subscription_id: "billing_old_canceled",
      customer_profile_id: "prof-1",
      tier: "starter",
      billing_period: "monthly",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null,
      created_at: "2026-01-01T00:00:00.000Z"
    });

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_vps_size_pin"
    );

    expect(orchestrateProvisioningMock).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-1", tier: "standard", vpsSize: "kvm2" })
    );
  });

  it("continues when resubscribe post-update bookkeeping fails", async () => {
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      stripe_subscription_id: "sub_old_canceled",
      hostinger_billing_subscription_id: "billing_old_canceled",
      customer_profile_id: "prof-1",
      tier: "starter",
      billing_period: "monthly",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null,
      created_at: "2026-01-01T00:00:00.000Z"
    });
    setBusinessCustomerProfileMock.mockRejectedValueOnce(new Error("profile link failed"));
    ensureCommitmentScheduleMock.mockRejectedValueOnce(new Error("schedule failed"));

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_failures"
    );

    expect(updateSubscriptionIfNotWipedMock).toHaveBeenCalledWith(
      "sub-row-grace",
      expect.objectContaining({ status: "active", cancel_reason: null })
    );
    expect(ensureCommitmentScheduleMock).toHaveBeenCalled();
  });

  it("aborts resubscribe before provisioning when the lifetime cap increment rejects and cancels the fresh Stripe sub", async () => {
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });
    incrementLifetimeSubscriptionCountMock.mockRejectedValueOnce(new Error("cap reached"));

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_cap"
    );

    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(updateSubscriptionMock).not.toHaveBeenCalled();
    // Same guarantee as the changePlan cap-reached branch: the freshly
    // paid resubscribe Stripe sub must be canceled so the customer
    // doesn't keep getting billed with no service behind it.
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
  });

  it("aborts resubscribe when fresh provisioning fails and cancels the new Stripe sub + rolls back lifetime count", async () => {
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });
    orchestrateProvisioningMock.mockRejectedValueOnce(new Error("provision failed"));

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_provision_fail"
    );

    expect(updateSubscriptionMock).not.toHaveBeenCalled();
    // Regression: previously this path silently returned, leaving the
    // customer charged forever for a subscription that delivered no
    // service. Cancel the fresh Stripe sub and roll back the lifetime
    // counter that was bumped before provisioning.
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
    expect(decrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
  });

  it("refuses restore and activation when the new box deploy did not finish", async () => {
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });
    orchestrateProvisioningMock.mockResolvedValueOnce({
      vpsId: "2002",
      tunnelUrl: "https://biz-1.example.com",
      hostingerBillingSubscriptionId: "billing_new",
      deploySucceeded: false
    });

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_deploy_fail"
    );

    expect(restoreBusinessDataMock).not.toHaveBeenCalled();
    expect(updateSubscriptionIfNotWipedMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
    expect(decrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
  });

  it("swallows rollback errors so the primary provisioning error stays surfaced", async () => {
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });
    orchestrateProvisioningMock.mockRejectedValueOnce(new Error("provision failed"));
    decrementLifetimeSubscriptionCountMock.mockRejectedValueOnce(new Error("rollback RPC down"));

    await expect(
      runResubscribeFromCheckout(
        makeSession({
          metadata: {
            businessId: "biz-1",
            tier: "standard",
            billingPeriod: "annual",
            lifecycleAction: "resubscribe",
            customerProfileId: "prof-1"
          }
        }),
        "evt_resub_rollback_fail"
      )
    ).resolves.toBeUndefined();

    expect(decrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
  });

  it("aborts resubscribe (fail-closed) when restoreBusinessData throws, prevents silent empty-workspace activation after grace-sweep partial-execute", async () => {
    // Regression: the orchestrator previously caught and swallowed
    // restoreBusinessData errors (logging "customer may need manual
    // recovery") and continued to the optimistic write. The
    // `updateSubscriptionIfNotWiped` guard ONLY blocks when
    // `wiped_at` is set, but the grace-sweep planner used to delete
    // the backup artifact BEFORE stamping `wiped_at`, so a
    // partial-execute crash (Vercel timeout, transient Storage
    // error) could leave the backup gone but `wiped_at` still null,
    // and the orchestrator would silently provision an empty
    // workspace + charge the customer + bump lifetime. The grace-
    // sweep planner ordering is now fixed too (sister test in
    // billing-lifecycle.test.ts), but this orchestrator-side
    // fail-closed is defense-in-depth: any `restoreBusinessData`
    // throw (no backup recorded, sha mismatch, missing SSH key,
    // transient SSH error) must abort the resubscribe with an
    // operator-visible signal rather than silently activating.
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });
    restoreBusinessDataMock.mockRejectedValueOnce(
      new Error("restoreBusinessData: no backup recorded for biz-1")
    );

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_restore_fail"
    );

    // No optimistic write, the row stays canceled-in-grace so
    // operators can investigate the missing backup.
    expect(updateSubscriptionIfNotWipedMock).not.toHaveBeenCalled();
    // Cancel the brand-new Stripe sub so it can't auto-renew for
    // service we'll never provide.
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
    // Roll back the lifetime counter we bumped earlier so the
    // customer doesn't lose a slot for an attempt that never landed.
    expect(decrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
  });

  it("aborts resubscribe on restore failure even when the Stripe sub id is missing, only the lifetime rollback runs (no Stripe.cancel call)", async () => {
    // Branch coverage for the restore-throw abort: `if
    // (stripeSubscriptionId)` false. A checkout session with no
    // `subscription` field should still trigger the lifetime rollback
    // but NOT call Stripe.cancel (there is no Stripe sub to cancel).
    // This ensures we don't blow up trying to cancel a null id.
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });
    restoreBusinessDataMock.mockRejectedValueOnce(new Error("no backup"));

    await runResubscribeFromCheckout(
      makeSession({
        subscription: null,
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_restore_fail_no_sub"
    );

    expect(updateSubscriptionIfNotWipedMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).not.toHaveBeenCalled();
    expect(decrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
  });

  it("aborts resubscribe on restore failure even when no customer profile is resolvable, only Stripe.cancel runs (no rollback call)", async () => {
    // Branch coverage for the restore-throw abort: `if
    // (customerProfileId)` false. With no profile id resolvable from
    // metadata, the old sub, business row, OR session email upsert,
    // the lifetime rollback is skipped (there's no profile slot to
    // give back), but Stripe.cancel still fires to stop the new sub.
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: null,
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null,
      tier: "standard",
      billing_period: "annual"
    });
    getBusinessMock.mockResolvedValue({
      id: "biz-1",
      owner_email: null,
      hostinger_vps_id: "1001",
      customer_profile_id: null,
      status: "online"
    });
    restoreBusinessDataMock.mockRejectedValueOnce(new Error("no backup"));

    await runResubscribeFromCheckout(
      makeSession({
        customer_email: null,
        customer_details: null as unknown as NonNullable<Stripe.Checkout.Session["customer_details"]>,
        metadata: {
          businessId: "biz-1",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_restore_fail_no_profile"
    );

    expect(updateSubscriptionIfNotWipedMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
    expect(decrementLifetimeSubscriptionCountMock).not.toHaveBeenCalled();
  });

  it("aborts resubscribe on unresolvable VPS host even when the Stripe sub id is missing, only the lifetime rollback runs", async () => {
    // Branch coverage for the host-unresolvable abort: `if
    // (stripeSubscriptionId)` false. Same defense-in-depth reasoning
    // as the restore-throw branch, but for the unreachable-VM path.
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });
    hostingerGetVmMock.mockImplementation(async (id: number) => ({ id, ipv4: [] }));

    await runResubscribeFromCheckout(
      makeSession({
        subscription: null,
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_no_host_no_sub"
    );

    expect(updateSubscriptionIfNotWipedMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).not.toHaveBeenCalled();
    expect(decrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
  });

  it("aborts resubscribe on unresolvable VPS host even when no customer profile is resolvable, only Stripe.cancel runs", async () => {
    // Branch coverage for the host-unresolvable abort: `if
    // (customerProfileId)` false.
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: null,
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null,
      tier: "standard",
      billing_period: "annual"
    });
    getBusinessMock.mockResolvedValue({
      id: "biz-1",
      owner_email: null,
      hostinger_vps_id: "1001",
      customer_profile_id: null,
      status: "online"
    });
    hostingerGetVmMock.mockImplementation(async (id: number) => ({ id, ipv4: [] }));

    await runResubscribeFromCheckout(
      makeSession({
        customer_email: null,
        customer_details: null as unknown as NonNullable<Stripe.Checkout.Session["customer_details"]>,
        metadata: {
          businessId: "biz-1",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_no_host_no_profile"
    );

    expect(updateSubscriptionIfNotWipedMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
    expect(decrementLifetimeSubscriptionCountMock).not.toHaveBeenCalled();
  });

  it("continues resubscribe when ONLY the post-restore Stripe subscription lookup fails (period cache is best-effort)", async () => {
    // Stripe.subscriptions.retrieve at the end of the orchestrator
    // is purely for refreshing the local period cache, its failure
    // must NOT abort because the customer's data restored fine and
    // every other field on the write is already known. The
    // resurrected-row period cache is recomputed on the next
    // `invoice.paid` / `customer.subscription.updated` mirror.
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });
    restoreBusinessDataMock.mockResolvedValueOnce(undefined as never);
    stripeRetrieveMock.mockRejectedValueOnce(new Error("stripe lookup failed"));

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_stripe_lookup_fail"
    );

    expect(updateSubscriptionIfNotWipedMock).toHaveBeenCalledWith(
      "sub-row-grace",
      expect.objectContaining({ status: "active" })
    );
  });

  it("aborts resubscribe when business is missing or latest row is not in grace and cancels the new Stripe sub", async () => {
    getBusinessMock.mockResolvedValueOnce(null);
    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_no_business"
    );
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    // Regression: must cancel the freshly-minted Stripe sub so the
    // customer isn't billed forever for a resubscribe we won't complete.
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });

    stripeCancelMock.mockClear();
    getBusinessMock.mockResolvedValueOnce({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: "1001",
      customer_profile_id: "prof-1",
      status: "online"
    });
    getSubscriptionMock.mockResolvedValueOnce(null);
    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_no_grace"
    );
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    // Same regression: out-of-grace / wiped old sub must still cancel
    // the new Stripe sub.
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
  });

  it("aborts resubscribe business-missing without cancelling when there is no new Stripe sub id on the session", async () => {
    getBusinessMock.mockResolvedValueOnce(null);
    await runResubscribeFromCheckout(
      makeSession({
        subscription: null,
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_no_biz_no_sub"
    );
    expect(stripeCancelMock).not.toHaveBeenCalled();
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
  });

  it("aborts resubscribe out-of-grace without cancelling when there is no new Stripe sub id on the session", async () => {
    getSubscriptionMock.mockResolvedValueOnce(null);
    await runResubscribeFromCheckout(
      makeSession({
        subscription: null,
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_no_grace_no_sub"
    );
    expect(stripeCancelMock).not.toHaveBeenCalled();
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
  });

  it("skips resubscribe Stripe cancel when provisioning fails and no new Stripe sub id is on the session", async () => {
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null,
      tier: "standard",
      billing_period: "annual"
    });
    orchestrateProvisioningMock.mockRejectedValueOnce(new Error("provision failed"));

    await runResubscribeFromCheckout(
      makeSession({
        subscription: null,
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_provision_fail_no_sub"
    );

    expect(stripeCancelMock).not.toHaveBeenCalled();
    // Lifetime count rollback still runs even without a Stripe sub id
    // since we already bumped the counter.
    expect(decrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
  });

  it("skips resubscribe lifetime rollback when provisioning fails and no profile is resolved", async () => {
    // Edge: session has no email + neither business nor old sub has a
    // customer_profile_id linkage AND the metadata customerProfileId
    // is missing → customerProfileId stays null. Provisioning failure
    // must skip the rollback (no row to compensate) but still cancel
    // the fresh Stripe sub.
    getBusinessMock.mockResolvedValueOnce({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: "1001",
      customer_profile_id: null,
      status: "online"
    });
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: null,
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null,
      tier: "standard",
      billing_period: "annual"
    });
    orchestrateProvisioningMock.mockRejectedValueOnce(new Error("provision failed"));

    await runResubscribeFromCheckout(
      makeSession({
        customer_details: null,
        customer_email: null,
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_no_profile_provision_fail"
    );

    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
    expect(decrementLifetimeSubscriptionCountMock).not.toHaveBeenCalled();
  });

  it("cancels the new Stripe sub when the old sub was wiped between checkout creation and completion", async () => {
    // Grace-state tenant clicks Resubscribe, pays, but the grace-sweep
    // cron wiped the row between session creation and
    // `checkout.session.completed`. The sub is now out-of-grace, so we
    // refuse to resubscribe, but must not leave the fresh Stripe sub
    // auto-renewing.
    getSubscriptionMock.mockResolvedValueOnce({
      id: "sub-row-wiped",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      status: "canceled",
      grace_ends_at: "2026-01-01T00:00:00.000Z",
      wiped_at: "2026-01-02T00:00:00.000Z"
    });

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_wiped_race"
    );

    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
  });

  it("continues resubscribe when profile upsert fails", async () => {
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });
    upsertCustomerProfileMock.mockRejectedValueOnce(new Error("upsert failed"));

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_upsert_fail"
    );

    expect(updateSubscriptionIfNotWipedMock).toHaveBeenCalledWith(
      "sub-row-grace",
      expect.objectContaining({ customer_profile_id: "prof-1" })
    );
  });

  it("uses customer_email and object customer/subscription ids for resubscribe metadata", async () => {
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: null,
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });

    await runResubscribeFromCheckout(
      makeSession({
        customer: { id: "cus_object" } as Stripe.Customer,
        subscription: { id: "sub_object" } as Stripe.Subscription,
        customer_details: null,
        customer_email: "fallback@example.com",
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_object_ids"
    );

    expect(upsertCustomerProfileMock).toHaveBeenCalledWith({
      email: "fallback@example.com",
      stripeCustomerId: "cus_object",
      signupIp: null
    });
    expect(updateSubscriptionIfNotWipedMock).toHaveBeenCalledWith(
      "sub-row-grace",
      expect.objectContaining({
        stripe_customer_id: "cus_object",
        stripe_subscription_id: "sub_object"
      })
    );
  });

  it("allows resubscribe without optional checkout ids or customer profile", async () => {
    getBusinessMock.mockResolvedValueOnce({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: "1001",
      customer_profile_id: null,
      status: "online"
    });
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: null,
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });

    await runResubscribeFromCheckout(
      makeSession({
        customer: null,
        subscription: null,
        customer_details: null,
        customer_email: null,
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_optional_ids_missing"
    );

    expect(incrementLifetimeSubscriptionCountMock).not.toHaveBeenCalled();
    expect(setBusinessCustomerProfileMock).not.toHaveBeenCalled();
    expect(updateSubscriptionIfNotWipedMock).toHaveBeenCalledWith(
      "sub-row-grace",
      expect.objectContaining({
        stripe_customer_id: null,
        stripe_subscription_id: null,
        customer_profile_id: null
      })
    );
    expect(ensureCommitmentScheduleMock).not.toHaveBeenCalled();
  });

  it("falls back to old sub's tier/billingPeriod when the checkout session metadata omits them (banner flow)", async () => {
    // GraceBanner POSTs `{ mode: "resubscribe" }` with no tier/period,
    // the reactivate route fills in defaults from the grace-state sub
    // row before creating Stripe Checkout. If, for any reason, tier/
    // billingPeriod are absent from the returned session metadata, the
    // orchestrator MUST still be able to resubscribe using the old sub
    // row's plan, otherwise a paid Checkout silently aborts and the
    // customer is charged without being re-provisioned.
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      tier: "starter",
      billing_period: "monthly",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_banner"
    );

    expect(orchestrateProvisioningMock).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: "biz-1", tier: "starter" })
    );
    expect(updateSubscriptionIfNotWipedMock).toHaveBeenCalledWith(
      "sub-row-grace",
      expect.objectContaining({
        status: "active",
        tier: "starter",
        billing_period: "monthly"
      })
    );
  });

  it("cancels the fresh Stripe sub when neither metadata nor old sub yields a supported tier", async () => {
    // If BOTH sources produce an unsupported tier (e.g. enterprise-only
    // old sub), bail, but cancel the just-minted Stripe subscription
    // so the customer isn't auto-renewed for a service we won't
    // provision. This is the defense-in-depth branch.
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      tier: "enterprise",
      billing_period: "annual",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });

    await runResubscribeFromCheckout(
      makeSession({
        subscription: "sub_new_unsupported",
        metadata: {
          businessId: "biz-1",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_unsupported"
    );

    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new_unsupported", { prorate: false });
  });

  it("bails cleanly when tier is unresolvable AND no fresh Stripe sub id was issued", async () => {
    // Covers the false branch of the `if (stripeSubscriptionId)` guard
    // in the unresolvable-tier path, nothing to cancel, just log + return.
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      tier: "enterprise",
      billing_period: "annual",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });

    await runResubscribeFromCheckout(
      makeSession({
        subscription: null,
        metadata: {
          businessId: "biz-1",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_unsupported_no_sub"
    );

    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).not.toHaveBeenCalled();
  });

  it("aborts resubscribe cap-reject without Stripe cancel when no fresh sub id was issued", async () => {
    // Covers the false branch of the `if (stripeSubscriptionId)` guard
    // in the resubscribe cap-reject path.
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      tier: "starter",
      billing_period: "monthly",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });
    incrementLifetimeSubscriptionCountMock.mockRejectedValueOnce(new Error("cap reached"));

    await runResubscribeFromCheckout(
      makeSession({
        subscription: null,
        metadata: {
          businessId: "biz-1",
          tier: "starter",
          billingPeriod: "monthly",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_cap_no_sub"
    );

    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).not.toHaveBeenCalled();
  });

  it("rejects invalid resubscribe metadata without provisioning", async () => {
    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "enterprise",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_bad_meta"
    );
    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_missing_business"
    );
    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_missing_tier"
    );
    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_missing_period"
    );
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
  });

  it("aborts resubscribe (fail-closed) when the new VPS host cannot be resolved (no IP), prevents charging for unreachable workspace", async () => {
    // Same fail-closed reasoning as the restore-throw branch: the
    // customer can't be served from a VM we can't reach, so we must
    // not flip the row to active + bill them. Cancel the new Stripe
    // sub and roll back the lifetime slot.
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });
    hostingerGetVmMock.mockImplementation(async (id: number) => ({
      id,
      ipv4: []
    }));

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_no_host"
    );

    expect(restoreBusinessDataMock).not.toHaveBeenCalled();
    expect(updateSubscriptionIfNotWipedMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
    expect(decrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
  });

  it("aborts resubscribe (fail-closed) when the new provisioning id is not numeric, same prevent-silent-empty-workspace contract", async () => {
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      customer_profile_id: "prof-1",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null
    });
    orchestrateProvisioningMock.mockResolvedValueOnce({
      vpsId: "not-a-number",
      tunnelUrl: "https://biz-1.example.com",
      hostingerBillingSubscriptionId: "billing_new"
    });

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_new_vps_not_numeric"
    );

    expect(restoreBusinessDataMock).not.toHaveBeenCalled();
    expect(updateSubscriptionIfNotWipedMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
    expect(decrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
  });

  it("is idempotent on webhook re-delivery: skips re-execution when an active row is already linked to the new Stripe sub", async () => {
    // Same regression as the changePlan idempotency test, applied to
    // the resubscribe orchestrator. After a successful first run the
    // grace row was flipped to `status: active` with
    // `stripe_subscription_id = stripeSubscriptionId`, so a re-entry
    // would observe `isCanceledInGrace(oldSub) === false` and cancel
    // the LIVE customer-paid Stripe sub via the `not in grace` abort
    // branch.
    getSubscriptionByStripeSubscriptionIdMock.mockResolvedValueOnce({
      id: "sub-row-grace",
      business_id: "biz-1",
      stripe_subscription_id: "sub_new",
      status: "active",
      tier: "standard",
      billing_period: "annual",
      customer_profile_id: "prof-1",
      created_at: "2026-01-01T00:00:00.000Z",
      cancel_at_period_end: false
    });

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_redelivery"
    );

    // Critical: must NOT cancel the live, customer-paid Stripe sub.
    expect(stripeCancelMock).not.toHaveBeenCalled();
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(restoreBusinessDataMock).not.toHaveBeenCalled();
    expect(updateSubscriptionMock).not.toHaveBeenCalled();
    expect(incrementLifetimeSubscriptionCountMock).not.toHaveBeenCalled();
  });

  it("aborts and rolls back when the grace-sweep wiped the row between orchestrator entry and final write", async () => {
    // Optimistic-concurrency race: the grace-sweep cron wiped the row
    // (stamped wiped_at, deleted backup, stopped VM, canceled
    // Hostinger billing) AFTER this orchestrator's getSubscription
    // read but BEFORE its conditional final write. The conditional
    // update returns null because `wiped_at IS NOT NULL` filtered out
    // the row. We must:
    //   * NOT silently resurrect the row (the data backup is gone, so
    //     the new VPS would come up empty).
    //   * Cancel the brand-new Stripe subscription so the customer
    //     isn't auto-renewed for service we'll never provision.
    //   * Roll back the lifetime counter so the customer doesn't lose
    //     a slot to a no-op resubscribe.
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      stripe_subscription_id: "sub_old_canceled",
      hostinger_billing_subscription_id: "billing_old_canceled",
      customer_profile_id: "prof-1",
      tier: "starter",
      billing_period: "monthly",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null,
      created_at: "2026-01-01T00:00:00.000Z"
    });
    // Simulate the race: the conditional update misses because the
    // grace-sweep cron stamped wiped_at concurrently.
    updateSubscriptionIfNotWipedMock.mockResolvedValueOnce(null);

    await runResubscribeFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe",
          customerProfileId: "prof-1"
        }
      }),
      "evt_resub_grace_sweep_race"
    );

    // Conditional write was attempted (and returned null).
    expect(updateSubscriptionIfNotWipedMock).toHaveBeenCalledWith(
      "sub-row-grace",
      expect.objectContaining({ status: "active", wiped_at: null })
    );
    // Brand-new Stripe sub canceled to stop auto-renewal.
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
    // Lifetime slot rolled back so the customer doesn't lose it.
    expect(decrementLifetimeSubscriptionCountMock).toHaveBeenCalledWith("prof-1");
  });

  it("aborts on grace-sweep race without Stripe cancel or rollback when neither is resolvable", async () => {
    // Branch coverage for the falsy paths inside the wiped-row guard:
    // when the session has no Stripe subscription id and we couldn't
    // resolve a customer_profile_id (no metadata, no oldSub link, no
    // business link, no session email to upsert from), the abort path
    // must short-circuit the inner `if (stripeSubscriptionId)` and
    // `if (customerProfileId)` guards rather than calling Stripe-cancel
    // / decrement on null inputs.
    getBusinessMock.mockResolvedValueOnce({
      id: "biz-1",
      owner_email: "owner@example.com",
      hostinger_vps_id: "1001",
      customer_profile_id: null,
      status: "online"
    });
    getSubscriptionMock.mockResolvedValue({
      id: "sub-row-grace",
      business_id: "biz-1",
      stripe_subscription_id: "sub_old_canceled",
      hostinger_billing_subscription_id: "billing_old_canceled",
      customer_profile_id: null,
      tier: "starter",
      billing_period: "monthly",
      status: "canceled",
      grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      wiped_at: null,
      created_at: "2026-01-01T00:00:00.000Z"
    });
    updateSubscriptionIfNotWipedMock.mockResolvedValueOnce(null);

    await runResubscribeFromCheckout(
      makeSession({
        // subscription: null -> stripeSubscriptionId is null.
        subscription: null,
        // No email -> upsertCustomerProfile is skipped, leaving
        // customerProfileId null (no metadata.customerProfileId,
        // no oldSub link, no business link).
        customer_email: null,
        customer_details: { email: null } as NonNullable<Stripe.Checkout.Session["customer_details"]>,
        metadata: {
          businessId: "biz-1",
          tier: "standard",
          billingPeriod: "annual",
          lifecycleAction: "resubscribe"
        }
      }),
      "evt_resub_grace_sweep_race_no_ids"
    );

    expect(updateSubscriptionIfNotWipedMock).toHaveBeenCalledWith(
      "sub-row-grace",
      expect.objectContaining({ status: "active", wiped_at: null })
    );
    // Both guarded calls must NOT fire when their inputs are null.
    expect(stripeCancelMock).not.toHaveBeenCalledWith("sub_new", expect.anything());
    expect(decrementLifetimeSubscriptionCountMock).not.toHaveBeenCalled();
  });
});

describe("runChangePlanFromCheckout meta downgrade pause", () => {
  it("pauses extra Meta Pages after a successful tier write to a non-enterprise tier", async () => {
    await runChangePlanFromCheckout(makeSession(), "evt_meta_pause");
    expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "standard");
    expect(pauseExtraMetaConnectionsOnDowngradeMock).toHaveBeenCalledWith("biz-1");
    expect(pauseExtraMetaConnectionsOnDowngradeMock).toHaveBeenCalledTimes(1);
  });

  it("pauses extra Meta Pages on a downgrade to starter too", async () => {
    mockUnpinnedStandardBusiness({ paidThrough: "future" });
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_meta_pause_starter");
    expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "starter");
    expect(pauseExtraMetaConnectionsOnDowngradeMock).toHaveBeenCalledWith("biz-1");
  });

  it("skips the Meta pause when the new tier is enterprise", async () => {
    // Enterprise never reaches the tier write: parseChangePlanSessionMetadata
    // only accepts starter/standard, so the run bails at the metadata guard
    // and the hook must never fire for it either.
    await runChangePlanFromCheckout(
      makeSession({
        metadata: {
          businessId: "biz-1",
          previousSubscriptionId: "sub-row-old",
          tier: "enterprise",
          billingPeriod: "annual",
          lifecycleAction: "changePlan"
        }
      }),
      "evt_meta_pause_enterprise"
    );
    expect(updateBusinessEntitlementTierMock).not.toHaveBeenCalled();
    expect(pauseExtraMetaConnectionsOnDowngradeMock).not.toHaveBeenCalled();
  });

  it("skips the Meta pause when the tier write fails", async () => {
    updateBusinessEntitlementTierMock.mockRejectedValueOnce(
      new Error("businesses.tier write down")
    );
    await runChangePlanFromCheckout(makeSession(), "evt_meta_pause_tier_fail");
    expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "standard");
    expect(pauseExtraMetaConnectionsOnDowngradeMock).not.toHaveBeenCalled();
  });

  it("keeps the plan change when the Meta pause only partly fails", async () => {
    // A mid-loop pause error leaves failedIds behind; the failure is
    // logged and the paid tier change still stands, with heal retrying
    // the pause on a later tick.
    pauseExtraMetaConnectionsOnDowngradeMock.mockResolvedValueOnce({
      pausedIds: ["mc-2"],
      failedIds: ["mc-3"]
    });
    await runChangePlanFromCheckout(makeSession(), "evt_meta_pause_partial");
    expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "standard");
    expect(pauseExtraMetaConnectionsOnDowngradeMock).toHaveBeenCalledWith("biz-1");
    expect(createSubscriptionMock).toHaveBeenCalledWith(
      expect.objectContaining({ business_id: "biz-1", tier: "standard" })
    );
  });

  it("keeps the plan change when the Meta pause itself fails", async () => {
    pauseExtraMetaConnectionsOnDowngradeMock.mockRejectedValueOnce(
      new Error("meta db down")
    );
    await runChangePlanFromCheckout(makeSession(), "evt_meta_pause_fail");
    expect(updateBusinessEntitlementTierMock).toHaveBeenCalledWith("biz-1", "standard");
    expect(pauseExtraMetaConnectionsOnDowngradeMock).toHaveBeenCalledWith("biz-1");
    expect(createSubscriptionMock).toHaveBeenCalledWith(
      expect.objectContaining({ business_id: "biz-1", tier: "standard" })
    );
  });
});

describe("plan-change cutover guard (ledger tracked)", () => {
  const resubSession = () =>
    makeSession({
      metadata: {
        businessId: "biz-1",
        tier: "standard",
        billingPeriod: "annual",
        lifecycleAction: "resubscribe",
        customerProfileId: "prof-1"
      }
    });
  const graceSub = {
    id: "sub-row-grace",
    business_id: "biz-1",
    customer_profile_id: "prof-1",
    tier: "starter",
    billing_period: "monthly",
    status: "canceled",
    grace_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    wiped_at: null
  };

  beforeEach(() => {
    beginPlanChangeAttemptMock.mockResolvedValue({ started: true });
  });

  it("records the attempt with the old box before provisioning, and commits after the new sub row", async () => {
    mockUnpinnedStandardBusiness();
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_guard_ok");

    expect(beginPlanChangeAttemptMock).toHaveBeenCalledWith({
      stripeSubscriptionId: "sub_new",
      businessId: "biz-1",
      flow: "changePlan",
      oldVmId: "1001",
      oldVpsSize: null,
      oldBusinessStatus: "online"
    });
    expect(updatePlanChangeAttemptMock).toHaveBeenCalledWith("sub_new", {
      customer_profile_id: "prof-1",
      lifetime_bumped: true
    });
    expect(createSubscriptionMock).toHaveBeenCalled();
    expect(updatePlanChangeAttemptMock).toHaveBeenCalledWith("sub_new", { status: "committed" });
    const beginOrder = beginPlanChangeAttemptMock.mock.invocationCallOrder[0];
    expect(beginOrder).toBeLessThan(orchestrateProvisioningMock.mock.invocationCallOrder[0]);
    expect(beginOrder).toBeLessThan(incrementLifetimeSubscriptionCountMock.mock.invocationCallOrder[0]);
    const commitCall = updatePlanChangeAttemptMock.mock.calls.findIndex(
      (c) => (c[1] as { status?: string }).status === "committed"
    );
    expect(updatePlanChangeAttemptMock.mock.invocationCallOrder[commitCall]).toBeGreaterThan(
      createSubscriptionMock.mock.invocationCallOrder[0]
    );
    expect(rollBackUncommittedPlanChangeMock).not.toHaveBeenCalled();
  });

  it("a failed deploy takes the full rollback (refund + re-point) instead of a bare cancel", async () => {
    mockUnpinnedStandardBusiness();
    orchestrateProvisioningMock.mockResolvedValueOnce({
      vpsId: "2002",
      tunnelUrl: "https://biz-1.example.com",
      hostingerBillingSubscriptionId: "billing_new",
      deploySucceeded: false
    });
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_guard_deploy_fail");

    expect(rollBackUncommittedPlanChangeMock).toHaveBeenCalledWith({
      stripeSubscriptionId: "sub_new",
      reason: "deploy did not finish on new box srv2002",
      toTier: "starter"
    });
    expect(createSubscriptionMock).not.toHaveBeenCalled();
    expect(restoreBusinessDataMock).not.toHaveBeenCalled();
    // The rollback owns cancel + lifetime; the orchestrator does neither itself.
    expect(stripeCancelMock).not.toHaveBeenCalled();
    expect(decrementLifetimeSubscriptionCountMock).not.toHaveBeenCalled();
    expect(updatePlanChangeAttemptMock).not.toHaveBeenCalledWith("sub_new", { status: "committed" });
  });

  it("a thrown provision takes the rollback too", async () => {
    mockUnpinnedStandardBusiness();
    orchestrateProvisioningMock.mockRejectedValueOnce(new Error("hostinger 500"));
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_guard_throw");
    expect(rollBackUncommittedPlanChangeMock).toHaveBeenCalledWith({
      stripeSubscriptionId: "sub_new",
      reason: "new provisioning failed: hostinger 500",
      toTier: "starter"
    });
    expect(createSubscriptionMock).not.toHaveBeenCalled();
  });

  it("if the rollback throws, still cancels the fresh sub and leaves the lifetime slot to the watchdog", async () => {
    mockUnpinnedStandardBusiness();
    orchestrateProvisioningMock.mockRejectedValueOnce(new Error("boom"));
    rollBackUncommittedPlanChangeMock.mockRejectedValueOnce(new Error("db down"));
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_guard_rb_throw");
    expect(stripeCancelMock).toHaveBeenCalledWith("sub_new", { prorate: false });
    expect(decrementLifetimeSubscriptionCountMock).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      "changePlan: plan-change rollback failed; watchdog will retry",
      expect.objectContaining({ stripeSubscriptionId: "sub_new", error: "db down" })
    );
  });

  it("a re-delivered checkout with a recorded attempt runs nothing", async () => {
    mockUnpinnedStandardBusiness();
    beginPlanChangeAttemptMock.mockResolvedValueOnce({
      started: false,
      existing: { status: "pending" }
    });
    await runChangePlanFromCheckout(starterMonthlySession(), "evt_guard_redeliver");
    expect(incrementLifetimeSubscriptionCountMock).not.toHaveBeenCalled();
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
    expect(createSubscriptionMock).not.toHaveBeenCalled();
    expect(stripeCancelMock).not.toHaveBeenCalled();
  });

  it("the lifetime-cap abort marks the attempt aborted so the watchdog never refunds it", async () => {
    incrementLifetimeSubscriptionCountMock.mockRejectedValueOnce(new Error("cap"));
    await runChangePlanFromCheckout(makeSession(), "evt_guard_cap");
    expect(updatePlanChangeAttemptMock).toHaveBeenCalledWith("sub_new", { status: "aborted" });
    expect(rollBackUncommittedPlanChangeMock).not.toHaveBeenCalled();
  });

  it("ledger flag and commit write failures are logged, never fatal", async () => {
    updatePlanChangeAttemptMock.mockRejectedValue(new Error("write failed"));
    await runChangePlanFromCheckout(makeSession(), "evt_guard_write_fail");
    expect(createSubscriptionMock).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "plan-change ledger: lifetime flag write failed (continuing)",
      expect.objectContaining({ stripeSubscriptionId: "sub_new" })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      "plan-change ledger: committed mark failed (continuing)",
      expect.objectContaining({ stripeSubscriptionId: "sub_new" })
    );
  });

  it("snapshots a business with no box, size, or status as nulls", async () => {
    getBusinessMock.mockResolvedValue({ id: "biz-1", owner_email: "owner@example.com" });
    getSubscriptionMock.mockResolvedValue(graceSub);
    await runResubscribeFromCheckout(resubSession(), "evt_guard_nulls");
    expect(beginPlanChangeAttemptMock).toHaveBeenCalledWith(
      expect.objectContaining({ oldVmId: null, oldVpsSize: null, oldBusinessStatus: null })
    );
  });

  it("a checkout with no Stripe subscription id runs untracked", async () => {
    await runChangePlanFromCheckout(makeSession({ subscription: null }), "evt_guard_nosub");
    expect(beginPlanChangeAttemptMock).not.toHaveBeenCalled();
  });

  it("resubscribe: records, commits after the final write, and never commits on a wiped row", async () => {
    getSubscriptionMock.mockResolvedValue(graceSub);
    await runResubscribeFromCheckout(resubSession(), "evt_guard_resub_ok");
    expect(beginPlanChangeAttemptMock).toHaveBeenCalledWith(
      expect.objectContaining({ flow: "resubscribe", stripeSubscriptionId: "sub_new" })
    );
    expect(updatePlanChangeAttemptMock).toHaveBeenCalledWith("sub_new", { status: "committed" });

    vi.clearAllMocks();
    beginPlanChangeAttemptMock.mockResolvedValue({ started: true });
    getSubscriptionMock.mockResolvedValue(graceSub);
    updateSubscriptionIfNotWipedMock.mockResolvedValueOnce(null);
    await runResubscribeFromCheckout(resubSession(), "evt_guard_resub_wiped");
    expect(updatePlanChangeAttemptMock).not.toHaveBeenCalledWith("sub_new", { status: "committed" });
    expect(rollBackUncommittedPlanChangeMock).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "grace sweep wiped the row before the final write" })
    );
  });

  it("resubscribe: every pre-commit failure takes the rollback", async () => {
    getSubscriptionMock.mockResolvedValue(graceSub);
    orchestrateProvisioningMock.mockRejectedValueOnce(new Error("buy failed"));
    await runResubscribeFromCheckout(resubSession(), "evt_r1");
    expect(rollBackUncommittedPlanChangeMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: "new provisioning failed: buy failed" })
    );

    orchestrateProvisioningMock.mockResolvedValueOnce({
      vpsId: "2002",
      hostingerBillingSubscriptionId: "billing_new",
      deploySucceeded: false
    });
    await runResubscribeFromCheckout(resubSession(), "evt_r2");
    expect(rollBackUncommittedPlanChangeMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: "deploy did not finish on new box srv2002" })
    );

    restoreBusinessDataMock.mockRejectedValueOnce(new Error("sha mismatch"));
    await runResubscribeFromCheckout(resubSession(), "evt_r3");
    expect(rollBackUncommittedPlanChangeMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: "restore onto the new box failed: sha mismatch" })
    );

    hostingerGetVmMock.mockResolvedValueOnce({ id: 2002, ipv4: [] });
    await runResubscribeFromCheckout(resubSession(), "evt_r4");
    expect(rollBackUncommittedPlanChangeMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: "new box host unresolvable", toTier: "standard" })
    );
    expect(stripeCancelMock).not.toHaveBeenCalled();
    expect(decrementLifetimeSubscriptionCountMock).not.toHaveBeenCalled();
  });

  it("resubscribe: re-delivery skips, and the cap abort is marked aborted", async () => {
    getSubscriptionMock.mockResolvedValue(graceSub);
    beginPlanChangeAttemptMock.mockResolvedValueOnce({
      started: false,
      existing: { status: "rolled_back" }
    });
    await runResubscribeFromCheckout(resubSession(), "evt_r5");
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();

    incrementLifetimeSubscriptionCountMock.mockRejectedValueOnce(new Error("cap"));
    await runResubscribeFromCheckout(resubSession(), "evt_r6");
    expect(updatePlanChangeAttemptMock).toHaveBeenCalledWith("sub_new", { status: "aborted" });
    expect(orchestrateProvisioningMock).not.toHaveBeenCalled();
  });
});
