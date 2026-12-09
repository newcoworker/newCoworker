/**
 * Plan-change cutover guard: undo a paid plan change that never committed.
 *
 * August 2026 audit, #998 F4 (Brian's decision Oct 5 2026). A change-plan or
 * resubscribe checkout charges the customer before the webhook buys and
 * deploys the new box. #1960 made a failed deploy stop before activation,
 * but the customer still kept the charge, and orchestrateProvisioning had
 * already re-pointed businesses.hostinger_vps_id (and vps_size) at the
 * half-deployed box. A run that Vercel killed mid-flight was worse: nothing
 * cancelled the fresh subscription, so it stayed live and renewing next to
 * the old one. #2347 closed the same class of hole for term renewals only.
 *
 * The rule now: no charge and no plan switch stick unless the new plan
 * commits (its subscriptions row is written, which only happens after a
 * healthy deploy). Anything else is rolled back here:
 *
 *   1. If a subscriptions row already carries the fresh Stripe id as active,
 *      the change committed after all: mark it and stop.
 *   2. changePlan only: point the business back at the old box (id, size,
 *      status) when it is still assigned to this business, and stop the new
 *      box so it cannot serve the tenant's tunnel alongside the old one.
 *      The new box keeps its Hostinger billing for the orphan sweep and an
 *      operator, exactly like the other fail-closed migration paths.
 *   3. Cancel the fresh Stripe subscription.
 *   4. Refund its first charge in full (idempotency-keyed per subscription).
 *   5. Give back the lifetime slot, once.
 *   6. Mark the row rolled_back and email ops what happened.
 *
 * Every step is idempotent, and the row moves pending -> rolling_back under
 * a conditional update, so the inline path and the watchdog can never both
 * run it. A rollback that stalls is retried by the watchdog.
 */

import type Stripe from "stripe";

import { logger } from "@/lib/logger";
import {
  claimPlanChangeRollback,
  listStalePlanChangeAttempts,
  updatePlanChangeAttempt,
  type PlanChangeAttemptRow,
  type PlanChangeAttemptStatus
} from "@/lib/db/plan-change-attempts";

/** Slack past the 1800s route budget before the watchdog treats a row as abandoned. */
// The webhook route's maxDuration is 1800s (MIGRATION_ROUTE_BUDGET_MS in
// orchestrate.ts); kept as a literal so this module does not pull in the
// provisioning stack.
const PLAN_CHANGE_ABANDON_AFTER_MS = (1800 + 5 * 60) * 1000;

const VPS_SIZES = ["kvm1", "kvm2", "kvm4", "kvm8"] as const;
type VpsSizeValue = (typeof VPS_SIZES)[number];
type BusinessStatusValue = "online" | "offline" | "high_load" | "wiped";

export type PlanChangeRollbackDeps = {
  claim: typeof claimPlanChangeRollback;
  update: typeof updatePlanChangeAttempt;
  getActiveSubscriptionByStripeId: (
    stripeSubscriptionId: string
  ) => Promise<{ business_id: string; status: string } | null>;
  getBusiness: (
    businessId: string
  ) => Promise<{ hostinger_vps_id: string | null; name?: string | null } | null>;
  getInventoryByVmId: (
    vmId: number
  ) => Promise<{ state: string; assigned_business_id: string | null } | null>;
  repointBusiness: (
    businessId: string,
    vmId: string,
    vpsSize: VpsSizeValue | null,
    status: BusinessStatusValue
  ) => Promise<void>;
  stopVirtualMachine: (vmId: number) => Promise<unknown>;
  cancelStripeSubscription: (stripeSubscriptionId: string, businessId: string) => Promise<void>;
  /** Defaults to refunding through the platform Stripe client. */
  refundFirstCharge?: (stripeSubscriptionId: string) => Promise<RefundOutcome>;
  decrementLifetime: (profileId: string) => Promise<unknown>;
  notifyOps: (input: {
    businessId: string;
    businessName: string;
    flow: string;
    fromSize: string;
    toSize: string;
    detail: string;
  }) => Promise<void>;
};

type RefundOutcome =
  | { kind: "refunded"; refundId: string; amountCents: number }
  | { kind: "nothing_to_refund"; reason: string };

export type RollbackResult =
  | { kind: "not_claimed" }
  | { kind: "already_committed" }
  | {
      kind: "rolled_back";
      repointed: boolean;
      newVmStopped: number | null;
      refund: RefundOutcome | { kind: "refund_failed"; error: string };
      lifetimeRolledBack: boolean;
    };

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function asVpsSize(value: string | null): VpsSizeValue | null {
  return VPS_SIZES.find((s) => s === value) ?? null;
}

function asBusinessStatus(value: string | null): BusinessStatusValue {
  return value === "offline" || value === "high_load" ? value : "online";
}

/* c8 ignore start -- production wiring; tests inject every dep */
async function defaultDeps(): Promise<PlanChangeRollbackDeps> {
  const [{ getSubscriptionByStripeSubscriptionId }, businesses, inventory, hostingerMod, orchestrator, profiles, ops] =
    await Promise.all([
      import("@/lib/db/subscriptions"),
      import("@/lib/db/businesses"),
      import("@/lib/db/vps-inventory"),
      import("@/lib/hostinger/client"),
      import("@/lib/billing/change-plan-orchestrator"),
      import("@/lib/db/customer-profiles"),
      import("@/lib/email/ops-notify")
    ]);
  const hostinger = new hostingerMod.HostingerClient({
    baseUrl: process.env.HOSTINGER_API_BASE_URL ?? hostingerMod.DEFAULT_HOSTINGER_BASE_URL,
    token: process.env.HOSTINGER_API_TOKEN ?? ""
  });
  return {
    claim: claimPlanChangeRollback,
    update: updatePlanChangeAttempt,
    getActiveSubscriptionByStripeId: async (id) => {
      const row = await getSubscriptionByStripeSubscriptionId(id);
      return row ? { business_id: row.business_id, status: row.status } : null;
    },
    getBusiness: businesses.getBusiness,
    getInventoryByVmId: inventory.getVpsInventoryByVmId,
    repointBusiness: async (businessId, vmId, vpsSize, status) => {
      await businesses.updateBusinessStatus(businessId, status, vmId);
      await businesses.updateBusinessVpsSize(businessId, vpsSize);
    },
    stopVirtualMachine: (vmId) => hostinger.stopVirtualMachine(vmId),
    cancelStripeSubscription: orchestrator.cancelStripeSubscriptionSafely,
    decrementLifetime: profiles.decrementLifetimeSubscriptionCount,
    notifyOps: (input) =>
      ops.sendOpsHardwareMigrationEmail({
        phase: "failed",
        businessId: input.businessId,
        businessName: input.businessName,
        requestedBy: `${input.flow} checkout (plan-change rollback)`,
        fromSize: input.fromSize,
        toSize: input.toSize,
        detail: input.detail
      })
  };
}
/* c8 ignore stop */

async function chargeIdForInvoice(invoice: Stripe.Invoice, stripe: Stripe): Promise<string | null> {
  const legacy = (invoice as unknown as { charge?: string | { id: string } | null }).charge;
  if (typeof legacy === "string") return legacy;
  if (legacy && typeof legacy === "object") return legacy.id;
  const pi = invoice.payments?.data?.[0]?.payment?.payment_intent;
  const intent: Stripe.PaymentIntent | null =
    typeof pi === "string" ? await stripe.paymentIntents.retrieve(pi) : (pi ?? null);
  const latest = intent?.latest_charge;
  if (typeof latest === "string") return latest;
  return latest?.id ?? null;
}

/**
 * Refund the first (latest) invoice of a fresh subscription in full. The
 * customer received nothing for it: the new plan never committed, and the
 * old plan kept running on the old subscription. Idempotency-keyed by the
 * subscription id so a retried rollback never refunds twice.
 */
async function refundFirstChargeOfSubscription(
  stripeSubscriptionId: string
): Promise<RefundOutcome> {
  const stripe = (await import("@/lib/stripe/client")).getStripe();
  const sub = await stripe.subscriptions.retrieve(stripeSubscriptionId);
  const raw = sub.latest_invoice;
  const invoiceId = typeof raw === "string" ? raw : (raw?.id ?? null);
  if (!invoiceId) return { kind: "nothing_to_refund", reason: "no latest invoice" };
  // The pinned API version drops invoice.charge and omits invoice.payments
  // unless expanded, so expand it or the charge lookup finds nothing.
  const invoice = await stripe.invoices.retrieve(invoiceId, { expand: ["payments"] });
  const amountPaid = invoice.amount_paid ?? 0;
  if (amountPaid <= 0) return { kind: "nothing_to_refund", reason: "invoice paid nothing" };
  const chargeId = await chargeIdForInvoice(invoice, stripe);
  if (!chargeId) return { kind: "nothing_to_refund", reason: `no charge on ${invoiceId}` };
  const refund = await stripe.refunds.create(
    {
      charge: chargeId,
      reason: "requested_by_customer",
      // Deliberately NOT newcoworker_reason: that key drives the pack
      // clawback webhook, and no pack was ever granted on an uncommitted
      // plan change.
      metadata: { newcoworker_plan_change_rollback: stripeSubscriptionId }
    },
    { idempotencyKey: `plan-change-rollback:${stripeSubscriptionId}` }
  );
  return { kind: "refunded", refundId: refund.id, amountCents: refund.amount };
}

/**
 * Roll back one uncommitted plan change. `from` names the statuses this
 * caller may claim: the inline webhook path claims only its own `pending`
 * row; the watchdog also re-claims a stalled `rolling_back`.
 */
export async function rollBackUncommittedPlanChange(
  input: {
    stripeSubscriptionId: string;
    reason: string;
    from?: PlanChangeAttemptStatus[];
    /**
     * Watchdog only: claim just rows last written before this instant, so
     * a rollback still running (inline or on an overlapping tick) is never
     * claimed a second time.
     */
    staleBeforeIso?: string;
    toTier?: string;
  },
  depsIn?: PlanChangeRollbackDeps
): Promise<RollbackResult> {
  /* c8 ignore next -- production default */
  const deps = await (depsIn ? Promise.resolve(depsIn) : defaultDeps());
  const row: PlanChangeAttemptRow | null = await deps.claim(
    input.stripeSubscriptionId,
    input.from ?? ["pending"],
    input.staleBeforeIso
  );
  if (!row) return { kind: "not_claimed" };
  const businessId = row.business_id;

  const live = await deps.getActiveSubscriptionByStripeId(row.stripe_subscription_id);
  if (live && live.status === "active" && live.business_id === businessId) {
    await deps.update(row.stripe_subscription_id, { status: "committed" });
    logger.info("plan-change rollback: subscription already committed; nothing undone", {
      businessId,
      stripeSubscriptionId: row.stripe_subscription_id
    });
    return { kind: "already_committed" };
  }

  const notes: string[] = [`Reason: ${input.reason}`];
  let repointed = false;
  let newVmStopped: number | null = null;
  const business = await deps.getBusiness(businessId);
  if (row.flow === "changePlan" && row.old_vm_id && business) {
    const current = business.hostinger_vps_id;
    if (current && current !== row.old_vm_id && !/^\d+$/.test(row.old_vm_id)) {
      notes.push(
        `Old box id ${row.old_vm_id} is not a Hostinger VM id, so the pointer was left on ` +
          `${current}. MANUAL CHECK.`
      );
    } else if (current && current !== row.old_vm_id) {
      const oldInv = await deps.getInventoryByVmId(Number.parseInt(row.old_vm_id, 10));
      const stillOurs =
        !oldInv || (oldInv.state === "assigned" && oldInv.assigned_business_id === businessId);
      if (stillOurs) {
        await deps.repointBusiness(
          businessId,
          row.old_vm_id,
          asVpsSize(row.old_vps_size),
          asBusinessStatus(row.old_business_status)
        );
        repointed = true;
        notes.push(`Business pointer restored to the old box srv${row.old_vm_id}.`);
        if (/^\d+$/.test(current)) {
          const newVmId = Number.parseInt(current, 10);
          try {
            await deps.stopVirtualMachine(newVmId);
            newVmStopped = newVmId;
            notes.push(
              `New box srv${current} stopped (not cancelled; its Hostinger billing is left for an operator).`
            );
          } catch (err) {
            notes.push(`Stopping new box srv${current} FAILED: ${errMsg(err)}. Stop it by hand.`);
          }
        }
      } else {
        notes.push(
          `Old box srv${row.old_vm_id} is no longer assigned to this business, so the pointer was ` +
            `left on srv${current}. MANUAL CHECK.`
        );
      }
    }
  }

  await deps.cancelStripeSubscription(row.stripe_subscription_id, businessId);
  notes.push(`Fresh Stripe subscription ${row.stripe_subscription_id} cancelled.`);

  let refund: RefundOutcome | { kind: "refund_failed"; error: string };
  try {
    const refundFirstCharge = deps.refundFirstCharge ?? refundFirstChargeOfSubscription;
    refund = await refundFirstCharge(row.stripe_subscription_id);
    notes.push(
      refund.kind === "refunded"
        ? `First charge refunded in full (${refund.refundId}, ${refund.amountCents} cents).`
        : `No refund issued: ${refund.reason}.`
    );
  } catch (err) {
    refund = { kind: "refund_failed", error: errMsg(err) };
    notes.push(`Refund FAILED: ${errMsg(err)}. Refund the first invoice by hand.`);
  }

  let lifetimeRolledBack = row.lifetime_rolled_back;
  if (row.lifetime_bumped && !row.lifetime_rolled_back && row.customer_profile_id) {
    try {
      await deps.decrementLifetime(row.customer_profile_id);
      lifetimeRolledBack = true;
    } catch (err) {
      notes.push(`Lifetime slot rollback failed: ${errMsg(err)}.`);
    }
  }

  await deps.update(row.stripe_subscription_id, {
    status: "rolled_back",
    lifetime_rolled_back: lifetimeRolledBack,
    detail: {
      ...row.detail,
      reason: input.reason,
      repointed,
      newVmStopped,
      refund
    }
  });

  logger.error("plan-change rollback: uncommitted plan change undone", {
    businessId,
    stripeSubscriptionId: row.stripe_subscription_id,
    reason: input.reason,
    repointed,
    refund: refund.kind
  });
  await deps.notifyOps({
    businessId,
    businessName: business?.name ?? businessId,
    flow: row.flow,
    fromSize: row.old_vps_size ?? "unknown",
    toSize: input.toTier ?? "new plan",
    detail: notes.join("\n")
  });

  return { kind: "rolled_back", repointed, newVmStopped, refund, lifetimeRolledBack };
}

/**
 * Watchdog tick: roll back every plan change whose webhook run is past the
 * route budget without committing (Vercel killed it, or it threw), and
 * retry any rollback that stalled. Per-row failures are logged, never
 * thrown, so one bad row cannot block the rest.
 */
export async function sweepAbandonedPlanChanges(
  deps?: {
    list?: typeof listStalePlanChangeAttempts;
    rollback?: typeof rollBackUncommittedPlanChange;
    nowMs?: () => number;
  }
): Promise<{ rolledBack: string[]; errors: string[] }> {
  /* c8 ignore start -- production defaults */
  const list = deps?.list ?? listStalePlanChangeAttempts;
  const rollback = deps?.rollback ?? rollBackUncommittedPlanChange;
  const now = deps?.nowMs ?? Date.now;
  /* c8 ignore stop */
  const cutoff = new Date(now() - PLAN_CHANGE_ABANDON_AFTER_MS).toISOString();
  const rows = await list(cutoff);
  const rolledBack: string[] = [];
  const errors: string[] = [];
  for (const row of rows) {
    try {
      const out = await rollback({
        stripeSubscriptionId: row.stripe_subscription_id,
        reason: `${row.flow} run never committed (abandoned past the route budget, status ${row.status})`,
        from: ["pending", "rolling_back"],
        staleBeforeIso: cutoff
      });
      if (out.kind === "rolled_back") rolledBack.push(row.business_id);
    } catch (err) {
      logger.error("plan-change rollback sweep: row failed", {
        businessId: row.business_id,
        stripeSubscriptionId: row.stripe_subscription_id,
        error: errMsg(err)
      });
      errors.push(row.business_id);
    }
  }
  return { rolledBack, errors };
}
