import { beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";

const { getStripeMock } = vi.hoisted(() => ({ getStripeMock: vi.fn() }));
vi.mock("@/lib/stripe/client", () => ({ getStripe: getStripeMock }));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import {
  rollBackUncommittedPlanChange,
  sweepAbandonedPlanChanges,
  type PlanChangeRollbackDeps
} from "@/lib/billing/plan-change-rollback";
import type { PlanChangeAttemptRow } from "@/lib/db/plan-change-attempts";
import { logger } from "@/lib/logger";

function row(overrides: Partial<PlanChangeAttemptRow> = {}): PlanChangeAttemptRow {
  return {
    stripe_subscription_id: "sub_new",
    business_id: "biz-1",
    flow: "changePlan",
    old_vm_id: "1001",
    old_vps_size: "kvm2",
    old_business_status: "online",
    customer_profile_id: "prof-1",
    lifetime_bumped: true,
    lifetime_rolled_back: false,
    status: "rolling_back",
    detail: {},
    started_at: "2026-12-08T00:00:00.000Z",
    updated_at: "2026-12-08T00:00:00.000Z",
    ...overrides
  };
}

function makeDeps(overrides: Partial<PlanChangeRollbackDeps> = {}): PlanChangeRollbackDeps {
  return {
    claim: vi.fn().mockResolvedValue(row()),
    update: vi.fn().mockResolvedValue(undefined),
    getActiveSubscriptionByStripeId: vi.fn().mockResolvedValue(null),
    getBusiness: vi.fn().mockResolvedValue({ hostinger_vps_id: "2002", name: "Biz One" }),
    getInventoryByVmId: vi
      .fn()
      .mockResolvedValue({ state: "assigned", assigned_business_id: "biz-1" }),
    repointBusiness: vi.fn().mockResolvedValue(undefined),
    stopVirtualMachine: vi.fn().mockResolvedValue({}),
    cancelStripeSubscription: vi.fn().mockResolvedValue(undefined),
    refundFirstCharge: vi
      .fn()
      .mockResolvedValue({ kind: "refunded", refundId: "re_1", amountCents: 4900 }),
    decrementLifetime: vi.fn().mockResolvedValue(2),
    notifyOps: vi.fn().mockResolvedValue(undefined),
    ...overrides
  };
}

beforeEach(() => vi.clearAllMocks());

describe("rollBackUncommittedPlanChange", () => {
  it("re-points the business at the old box, stops the new one, cancels, refunds, and returns the slot", async () => {
    const deps = makeDeps();
    const out = await rollBackUncommittedPlanChange(
      { stripeSubscriptionId: "sub_new", reason: "deploy did not finish", toTier: "standard" },
      deps
    );

    expect(deps.claim).toHaveBeenCalledWith("sub_new", ["pending"], undefined);
    expect(deps.getInventoryByVmId).toHaveBeenCalledWith(1001);
    expect(deps.repointBusiness).toHaveBeenCalledWith("biz-1", "1001", "kvm2", "online");
    expect(deps.stopVirtualMachine).toHaveBeenCalledWith(2002);
    expect(deps.cancelStripeSubscription).toHaveBeenCalledWith("sub_new", "biz-1");
    expect(deps.refundFirstCharge).toHaveBeenCalledWith("sub_new");
    expect(deps.decrementLifetime).toHaveBeenCalledWith("prof-1");
    expect(deps.update).toHaveBeenCalledWith("sub_new", {
      status: "rolled_back",
      lifetime_rolled_back: true,
      detail: {
        reason: "deploy did not finish",
        repointed: true,
        newVmStopped: 2002,
        refund: { kind: "refunded", refundId: "re_1", amountCents: 4900 }
      }
    });
    expect(deps.notifyOps).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "biz-1",
        businessName: "Biz One",
        flow: "changePlan",
        fromSize: "kvm2",
        toSize: "standard",
        detail: expect.stringContaining("First charge refunded in full (re_1, 4900 cents).")
      })
    );
    expect(out).toEqual({
      kind: "rolled_back",
      repointed: true,
      newVmStopped: 2002,
      refund: { kind: "refunded", refundId: "re_1", amountCents: 4900 },
      lifetimeRolledBack: true
    });
  });

  it("claims with the caller's allowed statuses (watchdog retry of a stalled rollback)", async () => {
    const deps = makeDeps();
    await rollBackUncommittedPlanChange(
      {
        stripeSubscriptionId: "sub_new",
        reason: "x",
        from: ["pending", "rolling_back"],
        staleBeforeIso: "2026-12-08T11:25:00.000Z"
      },
      deps
    );
    expect(deps.claim).toHaveBeenCalledWith(
      "sub_new",
      ["pending", "rolling_back"],
      "2026-12-08T11:25:00.000Z"
    );
  });

  it("does nothing when another caller owns the row", async () => {
    const deps = makeDeps({ claim: vi.fn().mockResolvedValue(null) });
    await expect(
      rollBackUncommittedPlanChange({ stripeSubscriptionId: "sub_new", reason: "x" }, deps)
    ).resolves.toEqual({ kind: "not_claimed" });
    expect(deps.cancelStripeSubscription).not.toHaveBeenCalled();
  });

  it("marks committed and undoes nothing when the new sub row is already active", async () => {
    const deps = makeDeps({
      getActiveSubscriptionByStripeId: vi
        .fn()
        .mockResolvedValue({ business_id: "biz-1", status: "active" })
    });
    await expect(
      rollBackUncommittedPlanChange({ stripeSubscriptionId: "sub_new", reason: "x" }, deps)
    ).resolves.toEqual({ kind: "already_committed" });
    expect(deps.update).toHaveBeenCalledWith("sub_new", { status: "committed" });
    expect(deps.repointBusiness).not.toHaveBeenCalled();
    expect(deps.cancelStripeSubscription).not.toHaveBeenCalled();
    expect(deps.refundFirstCharge).not.toHaveBeenCalled();
  });

  it("an active row for another business or a non-active row does not count as committed", async () => {
    for (const live of [
      { business_id: "biz-other", status: "active" },
      { business_id: "biz-1", status: "canceled" }
    ]) {
      const deps = makeDeps({ getActiveSubscriptionByStripeId: vi.fn().mockResolvedValue(live) });
      const out = await rollBackUncommittedPlanChange(
        { stripeSubscriptionId: "sub_new", reason: "x" },
        deps
      );
      expect(out.kind).toBe("rolled_back");
    }
  });

  it("leaves the pointer alone when the old box is no longer ours, and flags it", async () => {
    const deps = makeDeps({
      getInventoryByVmId: vi
        .fn()
        .mockResolvedValue({ state: "assigned", assigned_business_id: "biz-other" })
    });
    await rollBackUncommittedPlanChange({ stripeSubscriptionId: "sub_new", reason: "x" }, deps);
    expect(deps.repointBusiness).not.toHaveBeenCalled();
    expect(deps.stopVirtualMachine).not.toHaveBeenCalled();
    expect(deps.notifyOps).toHaveBeenCalledWith(
      expect.objectContaining({ detail: expect.stringContaining("MANUAL CHECK") })
    );

    const pooled = makeDeps({
      getInventoryByVmId: vi
        .fn()
        .mockResolvedValue({ state: "available", assigned_business_id: null })
    });
    await rollBackUncommittedPlanChange({ stripeSubscriptionId: "sub_new", reason: "x" }, pooled);
    expect(pooled.repointBusiness).not.toHaveBeenCalled();
  });

  it("re-points a legacy box with no inventory row, maps unknown size/status safely, and survives a failed stop", async () => {
    const deps = makeDeps({
      claim: vi
        .fn()
        .mockResolvedValue(row({ old_vps_size: "weird", old_business_status: "wiped" })),
      getInventoryByVmId: vi.fn().mockResolvedValue(null),
      stopVirtualMachine: vi.fn().mockRejectedValue(new Error("hostinger 500"))
    });
    const out = await rollBackUncommittedPlanChange(
      { stripeSubscriptionId: "sub_new", reason: "x" },
      deps
    );
    expect(deps.repointBusiness).toHaveBeenCalledWith("biz-1", "1001", null, "online");
    expect(out).toMatchObject({ repointed: true, newVmStopped: null });
    expect(deps.notifyOps).toHaveBeenCalledWith(
      expect.objectContaining({
        fromSize: "weird",
        toSize: "new plan",
        detail: expect.stringContaining("Stopping new box srv2002 FAILED: hostinger 500")
      })
    );
  });

  it("never looks up a non-numeric old box id; flags it and still cancels and refunds", async () => {
    const deps = makeDeps({ claim: vi.fn().mockResolvedValue(row({ old_vm_id: "byos-old" })) });
    const out = await rollBackUncommittedPlanChange(
      { stripeSubscriptionId: "sub_new", reason: "x" },
      deps
    );
    expect(deps.getInventoryByVmId).not.toHaveBeenCalled();
    expect(deps.repointBusiness).not.toHaveBeenCalled();
    expect(deps.cancelStripeSubscription).toHaveBeenCalled();
    expect(out).toMatchObject({ kind: "rolled_back", repointed: false });
    expect(deps.notifyOps).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.stringContaining("Old box id byos-old is not a Hostinger VM id")
      })
    );
  });

  it("keeps offline / high_load as the restored status", async () => {
    for (const status of ["offline", "high_load"]) {
      const deps = makeDeps({
        claim: vi.fn().mockResolvedValue(row({ old_business_status: status }))
      });
      await rollBackUncommittedPlanChange({ stripeSubscriptionId: "sub_new", reason: "x" }, deps);
      expect(deps.repointBusiness).toHaveBeenCalledWith("biz-1", "1001", "kvm2", status);
    }
  });

  it("does not stop a non-numeric current box id", async () => {
    const deps = makeDeps({
      getBusiness: vi.fn().mockResolvedValue({ hostinger_vps_id: "byos-abc", name: null })
    });
    await rollBackUncommittedPlanChange({ stripeSubscriptionId: "sub_new", reason: "x" }, deps);
    expect(deps.repointBusiness).toHaveBeenCalled();
    expect(deps.stopVirtualMachine).not.toHaveBeenCalled();
    expect(deps.notifyOps).toHaveBeenCalledWith(
      expect.objectContaining({ businessName: "biz-1" })
    );
  });

  it("skips the re-point when the business never moved, has no box, is gone, or is a resubscribe", async () => {
    const cases: Array<Partial<PlanChangeRollbackDeps>> = [
      { getBusiness: vi.fn().mockResolvedValue({ hostinger_vps_id: "1001" }) },
      { getBusiness: vi.fn().mockResolvedValue({ hostinger_vps_id: null }) },
      { getBusiness: vi.fn().mockResolvedValue(null) },
      { claim: vi.fn().mockResolvedValue(row({ flow: "resubscribe" })) },
      { claim: vi.fn().mockResolvedValue(row({ old_vm_id: null, old_vps_size: null })) }
    ];
    for (const c of cases) {
      const deps = makeDeps(c);
      await rollBackUncommittedPlanChange({ stripeSubscriptionId: "sub_new", reason: "x" }, deps);
      expect(deps.repointBusiness).not.toHaveBeenCalled();
      expect(deps.cancelStripeSubscription).toHaveBeenCalled();
      expect(deps.refundFirstCharge).toHaveBeenCalled();
    }
  });

  it("records a refund failure and a nothing-to-refund outcome without throwing", async () => {
    const failing = makeDeps({ refundFirstCharge: vi.fn().mockRejectedValue(new Error("card gone")) });
    const out = await rollBackUncommittedPlanChange(
      { stripeSubscriptionId: "sub_new", reason: "x" },
      failing
    );
    expect(out).toMatchObject({ refund: { kind: "refund_failed", error: "card gone" } });
    expect(failing.notifyOps).toHaveBeenCalledWith(
      expect.objectContaining({ detail: expect.stringContaining("Refund FAILED: card gone") })
    );

    const stringly = makeDeps({ refundFirstCharge: vi.fn().mockRejectedValue("raw string") });
    await expect(
      rollBackUncommittedPlanChange({ stripeSubscriptionId: "sub_new", reason: "x" }, stringly)
    ).resolves.toMatchObject({ refund: { kind: "refund_failed", error: "raw string" } });

    const nothing = makeDeps({
      refundFirstCharge: vi
        .fn()
        .mockResolvedValue({ kind: "nothing_to_refund", reason: "invoice paid nothing" })
    });
    await rollBackUncommittedPlanChange({ stripeSubscriptionId: "sub_new", reason: "x" }, nothing);
    expect(nothing.notifyOps).toHaveBeenCalledWith(
      expect.objectContaining({ detail: expect.stringContaining("No refund issued: invoice paid nothing.") })
    );
  });

  it("returns the lifetime slot at most once", async () => {
    const done = makeDeps({
      claim: vi.fn().mockResolvedValue(row({ lifetime_rolled_back: true }))
    });
    await rollBackUncommittedPlanChange({ stripeSubscriptionId: "sub_new", reason: "x" }, done);
    expect(done.decrementLifetime).not.toHaveBeenCalled();

    const notBumped = makeDeps({ claim: vi.fn().mockResolvedValue(row({ lifetime_bumped: false })) });
    await rollBackUncommittedPlanChange({ stripeSubscriptionId: "sub_new", reason: "x" }, notBumped);
    expect(notBumped.decrementLifetime).not.toHaveBeenCalled();

    const noProfile = makeDeps({
      claim: vi.fn().mockResolvedValue(row({ customer_profile_id: null }))
    });
    await rollBackUncommittedPlanChange({ stripeSubscriptionId: "sub_new", reason: "x" }, noProfile);
    expect(noProfile.decrementLifetime).not.toHaveBeenCalled();

    const failing = makeDeps({ decrementLifetime: vi.fn().mockRejectedValue(new Error("rpc")) });
    const out = await rollBackUncommittedPlanChange(
      { stripeSubscriptionId: "sub_new", reason: "x" },
      failing
    );
    expect(out).toMatchObject({ lifetimeRolledBack: false });
    expect(failing.update).toHaveBeenCalledWith(
      "sub_new",
      expect.objectContaining({ status: "rolled_back", lifetime_rolled_back: false })
    );
  });
});

/** Default (Stripe-backed) refund, reached through the rollback with no refund dep. */
async function refundFirstChargeOfSubscription(id: string, stripe: Stripe) {
  getStripeMock.mockReturnValue(stripe);
  const deps = makeDeps({ refundFirstCharge: undefined });
  const out = await rollBackUncommittedPlanChange({ stripeSubscriptionId: id, reason: "x" }, deps);
  if (out.kind !== "rolled_back") throw new Error("expected a rollback");
  return out.refund;
}

describe("default first-charge refund", () => {
  function stripeWith(opts: {
    latestInvoice?: unknown;
    invoice?: Partial<Stripe.Invoice> & Record<string, unknown>;
    paymentIntent?: Partial<Stripe.PaymentIntent>;
  }) {
    const refundsCreate = vi.fn().mockResolvedValue({ id: "re_9", amount: 4900 });
    const stripe = {
      subscriptions: {
        retrieve: vi.fn().mockResolvedValue({ latest_invoice: opts.latestInvoice })
      },
      invoices: { retrieve: vi.fn().mockResolvedValue(opts.invoice ?? {}) },
      paymentIntents: { retrieve: vi.fn().mockResolvedValue(opts.paymentIntent ?? {}) },
      refunds: { create: refundsCreate }
    };
    return { stripe: stripe as unknown as Stripe, refundsCreate };
  }

  it("refunds the latest invoice's charge in full, idempotency-keyed, without the pack clawback key", async () => {
    const { stripe, refundsCreate } = stripeWith({
      latestInvoice: "in_1",
      invoice: { amount_paid: 4900, charge: "ch_1" }
    });
    await expect(refundFirstChargeOfSubscription("sub_new", stripe)).resolves.toEqual({
      kind: "refunded",
      refundId: "re_9",
      amountCents: 4900
    });
    expect(
      (stripe.invoices.retrieve as unknown as ReturnType<typeof vi.fn>)
    ).toHaveBeenCalledWith("in_1", { expand: ["payments"] });
    expect(refundsCreate).toHaveBeenCalledWith(
      {
        charge: "ch_1",
        reason: "requested_by_customer",
        metadata: { newcoworker_plan_change_rollback: "sub_new" }
      },
      { idempotencyKey: "plan-change-rollback:sub_new" }
    );
  });

  it("resolves the charge from an expanded legacy charge, or the payment intent", async () => {
    const a = stripeWith({
      latestInvoice: { id: "in_1" },
      invoice: { amount_paid: 100, charge: { id: "ch_obj" } }
    });
    await refundFirstChargeOfSubscription("sub_new", a.stripe);
    expect(a.refundsCreate.mock.calls[0][0]).toMatchObject({ charge: "ch_obj" });

    const b = stripeWith({
      latestInvoice: "in_1",
      invoice: { amount_paid: 100, payments: { data: [{ payment: { payment_intent: "pi_1" } }] } } as never,
      paymentIntent: { latest_charge: "ch_pi" }
    });
    await refundFirstChargeOfSubscription("sub_new", b.stripe);
    expect(b.refundsCreate.mock.calls[0][0]).toMatchObject({ charge: "ch_pi" });

    const c = stripeWith({
      latestInvoice: "in_1",
      invoice: {
        amount_paid: 100,
        payments: { data: [{ payment: { payment_intent: { latest_charge: { id: "ch_exp" } } } }] }
      } as never
    });
    await refundFirstChargeOfSubscription("sub_new", c.stripe);
    expect(c.refundsCreate.mock.calls[0][0]).toMatchObject({ charge: "ch_exp" });
  });

  it("refunds nothing when there is no invoice, nothing paid, or no charge", async () => {
    const none = stripeWith({ latestInvoice: null });
    await expect(refundFirstChargeOfSubscription("sub_new", none.stripe)).resolves.toEqual({
      kind: "nothing_to_refund",
      reason: "no latest invoice"
    });
    const zero = stripeWith({ latestInvoice: "in_1", invoice: { amount_paid: 0 } });
    await expect(refundFirstChargeOfSubscription("sub_new", zero.stripe)).resolves.toEqual({
      kind: "nothing_to_refund",
      reason: "invoice paid nothing"
    });
    const missing = stripeWith({ latestInvoice: "in_1", invoice: {} });
    await expect(refundFirstChargeOfSubscription("sub_new", missing.stripe)).resolves.toMatchObject({
      kind: "nothing_to_refund"
    });
    const noCharge = stripeWith({ latestInvoice: "in_1", invoice: { amount_paid: 100 } });
    await expect(refundFirstChargeOfSubscription("sub_new", noCharge.stripe)).resolves.toEqual({
      kind: "nothing_to_refund",
      reason: "no charge on in_1"
    });
    expect(noCharge.refundsCreate).not.toHaveBeenCalled();
  });
});

describe("sweepAbandonedPlanChanges", () => {
  it("lists rows past the route budget and rolls each back, isolating failures", async () => {
    const now = Date.parse("2026-12-08T12:00:00.000Z");
    const list = vi.fn().mockResolvedValue([
      row({ stripe_subscription_id: "sub_a", business_id: "biz-a", status: "pending" }),
      row({ stripe_subscription_id: "sub_b", business_id: "biz-b" }),
      row({ stripe_subscription_id: "sub_c", business_id: "biz-c" })
    ]);
    const rollback = vi
      .fn()
      .mockResolvedValueOnce({ kind: "rolled_back" })
      .mockRejectedValueOnce(new Error("stripe down"))
      .mockResolvedValueOnce({ kind: "already_committed" });

    const out = await sweepAbandonedPlanChanges({ list, rollback, nowMs: () => now });

    // 1800s webhook route budget plus 5 minutes.
    expect(list).toHaveBeenCalledWith(new Date(now - 35 * 60 * 1000).toISOString());
    expect(rollback).toHaveBeenCalledWith({
      stripeSubscriptionId: "sub_a",
      reason: "changePlan run never committed (abandoned past the route budget, status pending)",
      from: ["pending", "rolling_back"],
      staleBeforeIso: new Date(now - 35 * 60 * 1000).toISOString()
    });
    expect(out).toEqual({ rolledBack: ["biz-a"], errors: ["biz-b"] });
    expect(logger.error).toHaveBeenCalledWith(
      "plan-change rollback sweep: row failed",
      expect.objectContaining({ businessId: "biz-b", error: "stripe down" })
    );
  });
});
