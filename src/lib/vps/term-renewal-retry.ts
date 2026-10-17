/**
 * Admin retry of one failed term-renewal migration.
 *
 * The daily sweep migrates at most one tenant and then skips anyone with a
 * term-renewal job enqueued in the last 168 hours. A payment failure enqueues
 * that job before Hostinger charges, so the next sweep will not retry it,
 * and the admin same-size migrate route refuses a kvm2 to kvm2 move.
 *
 * This path buys again for the ONE business the operator named. It bypasses
 * the cooldown only when that tenant's latest provisioning_jobs row is
 * purpose term_renewal and status failed, and vps_inventory shows no newer
 * box for them. Any other shape refuses. The purchase itself is
 * migrateTenantToFreshBox, the same engine the sweep uses, so a second
 * payment failure still leaves the old box running and renewing.
 */

import { logger } from "@/lib/logger";
import { paidThroughFromBillingSub } from "@/lib/db/vps-inventory";
import { hostingerTermForBillingPeriod, type HostingerBillingTerm } from "@/lib/hostinger/provision";
import {
  DEFAULT_PURCHASE_COOLDOWN_HOURS,
  guardCandidate,
  isWithinPurchaseCooldown,
  migrateTenantToFreshBox,
  tenantVmId,
  type TermRenewalSweepDeps
} from "@/lib/vps/term-renewal-sweep";
import { resolveHardwarePurchaseSize, servingHardwareSize, type VpsSize } from "@/lib/vps/size";

export type TermRenewalRetryDeps = Pick<
  TermRenewalSweepDeps,
  | "getBusiness"
  | "getSubscription"
  | "updateSubscription"
  | "getActiveVpsSshKey"
  | "hostinger"
  | "backupBusinessData"
  | "restoreBusinessData"
  | "orchestrateProvisioning"
  | "releaseVpsToPool"
  | "markVpsNeverRenew"
  | "sendOpsEmail"
  | "enqueueProvisioningJob"
  | "runProvisioningJob"
  | "markProvisioningJobOutcome"
  | "retireVpsSshKeysForVps"
  | "tryRecoverDeployCompleteNewBox"
> & {
  /** Latest provisioning_jobs row for this business id only. */
  getProvisioningJob: (businessId: string) => Promise<{
    business_id: string;
    purpose: string | null;
    status: string | null;
    enqueued_at: string | null;
  } | null>;
  /**
   * Inventory rows that might be a purchase for this business. Already
   * filtered to that id by the caller. A row for anyone else is ignored.
   */
  listInventoryForBusiness: (businessId: string) => Promise<
    Array<{
      vm_id: number;
      acquired_at: string | null;
      assigned_business_id: string | null;
      notes: string | null;
    }>
  >;
  listSubscriptionTiers: (
    businessId: string
  ) => Promise<Array<"starter" | "standard" | "enterprise">>;
};

type InventoryTouch = Awaited<
  ReturnType<TermRenewalRetryDeps["listInventoryForBusiness"]>
>[number];

type TermRenewalRetryAssessment =
  | {
      ok: true;
      businessName: string;
      vpsSize: VpsSize;
      fromSize: VpsSize;
      hostingerTerm: HostingerBillingTerm;
      servingVmId: number;
      billingSubscriptionId: string | null;
    }
  | {
      ok: false;
      detail: string;
      businessName: string | null;
      httpStatus: "not_found" | "conflict";
    };

type TermRenewalRetryOptions = {
  now?: Date;
  cooldownHours?: number;
};

function refuse(
  detail: string,
  httpStatus: "not_found" | "conflict",
  businessName: string | null
): TermRenewalRetryAssessment {
  return { ok: false, detail, httpStatus, businessName };
}

function parseInstant(value: string | null | undefined): Date | null {
  if (!value) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Why this inventory row blocks another purchase, or null when it is the
 * old serving box (or someone else's row that leaked into the list).
 */
function newerBoxReason(
  box: InventoryTouch,
  businessId: string,
  servingVmId: number,
  enqueuedAt: Date | null,
  now: Date,
  cooldownHours: number
): string | null {
  const assignedHere = box.assigned_business_id === businessId;
  const notedHere = typeof box.notes === "string" && box.notes.includes(businessId);
  if (!assignedHere && !notedHere) return null;

  const acquired = parseInstant(box.acquired_at);
  if (!acquired) {
    if (box.vm_id === servingVmId) return null;
    return (
      `inventory vm ${box.vm_id} is tied to this business but has no usable acquired_at; ` +
      "not buying another until that row is explained"
    );
  }

  if (enqueuedAt && acquired.getTime() >= enqueuedAt.getTime()) {
    return (
      `a box was bought for this business at ${acquired.toISOString()} (vm ${box.vm_id}), ` +
      "at or after the failed term_renewal enqueue; not buying another"
    );
  }

  if (box.vm_id !== servingVmId && isWithinPurchaseCooldown(acquired, now, cooldownHours)) {
    return (
      `a box was bought for this business at ${acquired.toISOString()} (vm ${box.vm_id}), ` +
      `inside the ${cooldownHours}h purchase cooldown; not buying another`
    );
  }

  return null;
}

/**
 * Whether this one business may bypass the sweep cooldown. Reads only that
 * business. Does not claim the migration lock and does not buy anything.
 */
export async function assessTermRenewalRetry(
  businessId: string,
  deps: TermRenewalRetryDeps,
  options: TermRenewalRetryOptions = {}
): Promise<TermRenewalRetryAssessment> {
  const now = options.now ?? new Date();
  const cooldownHours = options.cooldownHours ?? DEFAULT_PURCHASE_COOLDOWN_HOURS;

  const job = await deps.getProvisioningJob(businessId);
  if (!job) {
    return refuse("no provisioning job for this business", "conflict", null);
  }
  if (job.business_id !== businessId) {
    return refuse("provisioning job belongs to a different business", "conflict", null);
  }
  if (job.purpose !== "term_renewal") {
    return refuse(
      `latest provisioning job purpose is ${String(job.purpose)}, not term_renewal`,
      "conflict",
      null
    );
  }
  if (job.status !== "failed") {
    return refuse(
      `latest provisioning job status is ${String(job.status)}, not failed`,
      "conflict",
      null
    );
  }

  const [business, boxes, subscription, tiers] = await Promise.all([
    deps.getBusiness(businessId),
    deps.listInventoryForBusiness(businessId),
    deps.getSubscription(businessId),
    deps.listSubscriptionTiers(businessId)
  ]);

  if (!business) {
    return refuse("business not found", "not_found", null);
  }
  if (business.status === "wiped") {
    return refuse("business status is wiped", "conflict", business.name);
  }
  const guard = guardCandidate(business);
  if (guard) {
    return refuse(guard, "conflict", business.name);
  }
  const servingVmId = tenantVmId(business);
  if (servingVmId === null) {
    return refuse("no Hostinger VM on this business", "conflict", business.name);
  }

  const enqueuedAt = parseInstant(job.enqueued_at);
  for (const box of boxes) {
    const reason = newerBoxReason(box, businessId, servingVmId, enqueuedAt, now, cooldownHours);
    if (reason) return refuse(reason, "conflict", business.name);
  }

  if (!subscription || subscription.status !== "active") {
    return refuse("no active subscription", "conflict", business.name);
  }
  if (!subscription.billing_period) {
    return refuse(
      "active subscription has no billing_period",
      "conflict",
      business.name
    );
  }

  const vpsSize = resolveHardwarePurchaseSize({
    tier: business.tier,
    deployedPin: business.vps_size,
    override: business.vps_size_override,
    priorTiers: tiers,
    hasLiveBox: true
  });
  const fromSize = servingHardwareSize({
    tier: business.tier,
    deployedPin: business.vps_size,
    tiersOldestFirst: tiers
  });

  return {
    ok: true,
    businessName: business.name,
    vpsSize,
    fromSize,
    hostingerTerm: hostingerTermForBillingPeriod(subscription.billing_period),
    servingVmId,
    billingSubscriptionId: subscription.hostinger_billing_subscription_id
  };
}

async function resolvePaidThrough(
  deps: TermRenewalRetryDeps,
  businessId: string,
  servingVmId: number,
  billingSubscriptionId: string | null
): Promise<string | null> {
  let billingId = billingSubscriptionId ? billingSubscriptionId : null;
  if (!billingId) {
    try {
      const vm = await deps.hostinger.getVirtualMachine(servingVmId);
      if (vm.subscription_id) billingId = vm.subscription_id;
    } catch (err) {
      logger.warn("term-renewal retry: billing id lookup failed", {
        businessId,
        error: errMsg(err)
      });
    }
  }
  if (!billingId) return null;
  try {
    const subs = await deps.hostinger.listBillingSubscriptions();
    const match = subs.find((sub) => sub.id === billingId);
    return match ? paidThroughFromBillingSub(match) : null;
  } catch (err) {
    logger.warn("term-renewal retry: billing list failed", {
      businessId,
      error: errMsg(err)
    });
    return null;
  }
}

/**
 * Re-check eligibility, then migrate this business only. The caller holds
 * the migration lock. A refusal here emails ops because the HTTP handler
 * may already have answered 202.
 */
export async function retryFailedTermRenewal(
  input: {
    businessId: string;
    requestedBy: string;
    budgetStartedAtMs?: number;
    now?: Date;
    cooldownHours?: number;
  },
  deps: TermRenewalRetryDeps
): Promise<{ ok: true; detail: string } | { ok: false; detail: string }> {
  const assessment = await assessTermRenewalRetry(input.businessId, deps, {
    now: input.now,
    cooldownHours: input.cooldownHours
  });
  if (!assessment.ok) {
    await deps.sendOpsEmail({
      phase: "failed",
      businessId: input.businessId,
      businessName: assessment.businessName ?? input.businessId,
      requestedBy: input.requestedBy,
      fromSize: "unknown",
      toSize: "unknown",
      detail: assessment.detail
    });
    return { ok: false, detail: assessment.detail };
  }

  const paidThroughAt = await resolvePaidThrough(
    deps,
    input.businessId,
    assessment.servingVmId,
    assessment.billingSubscriptionId
  );

  // migrateTenantToFreshBox does not list the fleet. The cast fills the
  // sweep-only readers it never calls; those stay unset on this object.
  return migrateTenantToFreshBox(
    {
      businessId: input.businessId,
      vpsSize: assessment.vpsSize,
      fromSize: assessment.fromSize,
      economicsDetail:
        "Admin retry of a failed term_renewal for this tenant only. " +
        "No newer box is in inventory, so the purchase cooldown is bypassed. " +
        `Paid through: ${paidThroughAt ?? "unknown"}.`,
      purpose: "term_renewal",
      requestedBy: input.requestedBy,
      hostingerTerm: assessment.hostingerTerm,
      paidThroughAt,
      budgetStartedAtMs: input.budgetStartedAtMs ?? Date.now()
    },
    deps as unknown as TermRenewalSweepDeps
  );
}
