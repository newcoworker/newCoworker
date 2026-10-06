/**
 * Day-current best-effort MRR + estimated monthly platform cost for the
 * admin dashboard KPI card.
 *
 * REVENUE: unlike the old card math (active rows × the static contract rate
 * in src/lib/plans/tier.ts), this picks the rate a subscription is actually
 * on TODAY: inside a committed (possibly auto-renewed) term → contract rate;
 * rolled onto month-to-month after the term (per `isCommitmentElapsed`, the
 * same signal the billing page and change-plan use) → the higher renewal
 * rate. Rows with no Stripe subscription behind them (internal pilots,
 * admin-created accounts) are excluded, nobody is being charged. A billing
 * pause is excluded too: Stripe `pause_collection` voids the invoices and
 * leaves `status` at `active` (a real paused status would tear the tenant
 * down), so the status gate alone still prices a tenant who is not paying.
 * Enterprise is priced from its ACTIVE `enterprise_deals` row (the real
 * quoted monthly price) instead of the $0 tier-table placeholder.
 *
 * COST: local estimate from the same cost snapshot the enterprise deal
 * calculator uses (src/lib/plans/enterprise-pricing.ts): the Hostinger
 * monthly SKU for every provisioned box, one Telnyx DID per live tenant,
 * this calendar month's metered SMS/voice usage at TELNYX-ONLY per-unit
 * rates, and the Gemini spend actuals (which already include Gemini Live
 * voice, settled into `owner_chat_model_spend` at call teardown, pricing
 * voice all-in here would double-count it). BYOS boxes cost the platform
 * no hosting (the customer owns the hardware) but still carry a DID.
 *
 * Known best-effort drift, deliberately not modeled: grandfathered starter
 * renewal prices (pre-Jul-2026 schedules), the monthly intro coupon, and
 * the Canadian and Mexican messaging surcharge add-ons. Nothing bills from
 * these numbers, they are an operator-facing health metric.
 *
 * An ADMIN MEMBERSHIP DISCOUNT is modeled, unlike the intro coupon, because it
 * is neither small nor self-limiting: an operator can take 30% off one tenant
 * forever, and an unmodeled forever-discount leaves the tile permanently
 * claiming revenue nobody is being charged. It is applied to the plan rate
 * only, matching the coupon's own product scoping, and only while it actually
 * recurs (see `membershipDiscountReducesMrr`, which excludes a `once` discount
 * for the same reason the intro coupon is excluded).
 *
 * A SIGNUP PROMO is modeled too, from `promotion_redemptions` stamped onto
 * `signup_promo` by the loader. Checkout applies that coupon in place of the
 * intro coupon, and the subscription webhook cannot expand `discounts`, so
 * the admin-discount mirror never sees it. The base is the list price (the
 * monthly renewal rate, or the in-term contract rate), not the intro rate.
 * A live mirror wins: attaching an admin discount detaches the promo.
 */

import { getCommitmentMonths, getPeriodPricing } from "@/lib/plans/tier";
import type { BillingPeriod } from "@/lib/plans/tier";
import { isCommitmentElapsed } from "@/lib/db/subscriptions";
import {
  applyMembershipDiscountToCents,
  hasMembershipDiscount,
  toMembershipDiscountState,
  type MembershipDiscountState
} from "@/lib/billing/membership-discount";
import {
  monthlyCentsAfterSignupPromo,
  signupPromoCovers,
  type SignupPromoInput
} from "@/lib/billing/signup-promo";
import {
  ENTERPRISE_UNIT_COSTS,
  HOSTING_MONTHLY_CENTS_BY_SIZE,
  TELNYX_CAMPAIGN_FEE_MONTHLY_CENTS,
  TELNYX_VOICE_ADJUNCT_CENTS_PER_MINUTE
} from "@/lib/plans/enterprise-pricing";
import { resolveDeployedVpsSize } from "@/lib/vps/size";
import { addUtcMonthsClamped } from "../../../supabase/functions/_shared/billing_period_window";
import {
  listMembershipPackAddonOptions,
  monthlyPackAddonCents,
  type MembershipPackAddonOption
} from "@/lib/billing/membership-pack-addons";

/** The subscription fields the revenue calculation reads (SubscriptionRow-compatible). */
export type MrrSubscriptionInput = {
  tier: "starter" | "standard" | "enterprise";
  status: string;
  /**
   * Mirror of Stripe `pause_collection` (§20260821200258). true = invoices
   * are voided, so this row is not recurring cash, even though `status`
   * stays `active`. Omitted means not paused, so callers and fixtures that
   * predate the column stay valid.
   */
  billing_paused?: boolean;
  stripe_subscription_id: string | null;
  billing_period: BillingPeriod | null;
  renewal_at: string | null;
  stripe_current_period_start: string | null;
  stripe_current_period_end: string | null;
  created_at: string;
  /**
   * True when the owner's 30-day money-back window is still open and unused
   * AND the placement is self-serve refundable, this subscription's revenue
   * could still be clawed back in full. Stamped by the admin-page loader
   * (`stampRefundExposure` in src/lib/admin/mrr-exposure.ts); omitted/false →
   * counted as committed revenue.
   */
  refund_exposed?: boolean;
  /**
   * Read cache of the Stripe subscription's recurring pack add-ons
   * (§20260822034834). Priced into the rate so pack revenue, which bills
   * every cycle since #1026, shows on the tile. `unknown` because it is a
   * jsonb read the pricer validates itself.
   */
  membership_pack_addons?: unknown;
  /**
   * The `subscriptions` discount mirror columns, when an operator has comped
   * this tenant through /api/admin/membership-discount. Partial so existing
   * callers and fixtures that predate the feature stay valid; anything missing
   * reads as "no discount".
   */
  /**
   * Signup promo redeemed on this plan, stamped by `withSignupPromos`.
   * Absent means "no promo" (callers and fixtures that predate the stamp).
   */
  signup_promo?: SignupPromoInput | null;
} & Partial<MembershipDiscountState>;

export type DayCurrentMrr = {
  totalCents: number;
  /** Starter/standard portion (tier-table rates, renewal-aware). */
  subscriptionCents: number;
  /** Enterprise portion (active deals' real monthly prices). */
  enterpriseDealCents: number;
  /** Subscriptions that actually counted (collecting + non-enterprise). */
  countedSubscriptions: number;
  /**
   * Portion of `totalCents` from refund-exposed subscriptions (owner still
   * inside the unused 30-day money-back window, they can refund instead of
   * merely not renewing). Enterprise deals never count here.
   */
  refundExposedCents: number;
  /** `totalCents` minus `refundExposedCents`, MRR excluding first-month refund risk. */
  committedCents: number;
};

/**
 * True when this row is actually collecting a recurring charge.
 *
 * Shared by the MRR tile, the revenue chart's current month, and the
 * margin engine, so a billing pause cannot drop out of one and stay in
 * another. Enterprise deals are priced separately; this predicate does
 * not exclude them.
 */
export function subscriptionCountsAsRecurringCash(
  sub: Pick<MrrSubscriptionInput, "status" | "stripe_subscription_id" | "billing_paused">
): boolean {
  return (
    sub.status === "active" &&
    sub.stripe_subscription_id !== null &&
    sub.billing_paused !== true
  );
}

/**
 * The monthly rate a starter/standard subscription is on as of `now`.
 *
 * Term (12/24-month) plans use the codebase's canonical rollover signal,
 * {@link isCommitmentElapsed}: a past `renewal_at` alone is NOT enough,
 * because with auto-renew ON the subscription renews for another FULL
 * prepaid term while `renewal_at` is never advanced, the cached Stripe
 * period being monthly-length is what distinguishes "rolling month-to-month
 * at the renewal rate" from "inside a (possibly renewed) contract at the
 * contract rate". Missing period cache fails toward "still committed"
 * (the LOWER contract rate), same direction the billing page fails.
 *
 * Monthly plans have no commitment: the intro month bills the contract rate,
 * everything after it the ongoing renewal rate. The intro-month end prefers
 * `renewal_at` (stamped at checkout as start + 1 month) and falls back to
 * `created_at` plus one CLAMPED month (`addUtcMonthsClamped`, the same
 * day-clamping checkout's renewal-date math uses, so a Jan 31 signup ends
 * its intro month on Feb 28, not rolled into March).
 */
function dayCurrentSubscriptionRateCents(
  sub: MrrSubscriptionInput & { tier: "starter" | "standard" },
  now: Date
): number {
  const period: BillingPeriod = sub.billing_period ?? "monthly";
  const pricing = getPeriodPricing(sub.tier, period);

  if (period !== "monthly") {
    return isCommitmentElapsed(sub, now) ? pricing.renewalMonthlyCents : pricing.monthlyCents;
  }

  let introEndMs = sub.renewal_at ? Date.parse(sub.renewal_at) : Number.NaN;
  if (!Number.isFinite(introEndMs)) {
    introEndMs = addUtcMonthsClamped(
      new Date(sub.created_at),
      getCommitmentMonths(period)
    ).getTime();
  }
  return now.getTime() < introEndMs ? pricing.monthlyCents : pricing.renewalMonthlyCents;
}

/**
 * Plan rate after a signup promo or a live admin discount.
 *
 * Admin discount first: it replaced the promo coupon on Stripe. Otherwise a
 * promo that still covers `now` comes off the LIST price, because the promo
 * replaced the intro coupon rather than stacking on it. A monthly promo that
 * has already ended leaves the renewal rate, not the catalog intro rate,
 * for the same reason. A term promo prices the prepaid contract only; once
 * the commitment has elapsed, phase 2 is the renewal price and the coupon
 * is not pinned to survive the schedule rewrite.
 *
 * Coverage ends at `renewal_at`, the checkout stamp for the invoice the
 * promo priced. That stamp does not move when Stripe rolls the period, so a
 * spent `once` coupon cannot keep discounting later cycles whose
 * `stripe_current_period_end` is still in the future. When the stamp is
 * missing, coverage falls back to redemption plus the commitment length.
 */
export function effectivePlanMonthlyCents(
  sub: MrrSubscriptionInput & { tier: "starter" | "standard" },
  now: Date
): number {
  const period: BillingPeriod = sub.billing_period ?? "monthly";
  const catalog = dayCurrentSubscriptionRateCents(sub, now);
  const discount = toMembershipDiscountState(sub);
  if (hasMembershipDiscount(discount)) {
    return applyMembershipDiscountToCents(catalog, sub, now);
  }

  const promo = sub.signup_promo ?? null;
  if (!promo || promo.tier !== sub.tier || promo.billingPeriod !== period) return catalog;
  if (period !== "monthly" && isCommitmentElapsed(sub, now)) return catalog;

  const pricing = getPeriodPricing(sub.tier, period);
  if (signupPromoCovers(promo, sub.tier, period, now, sub.renewal_at)) {
    const base = period === "monthly" ? pricing.renewalMonthlyCents : pricing.monthlyCents;
    return monthlyCentsAfterSignupPromo(base, promo, period);
  }
  // The promo replaced the intro coupon and its window has closed.
  if (period === "monthly") return pricing.renewalMonthlyCents;
  return catalog;
}

export function computeDayCurrentMrr(params: {
  subscriptions: MrrSubscriptionInput[];
  /** ACTIVE enterprise deals only (see listActiveEnterpriseDeals). */
  enterpriseDeals: Array<{ monthly_cents: number }>;
  /**
   * Pack catalog for pricing mirrored add-ons. Defaults to the env-gated
   * live catalog; tests inject fixtures. A pack id missing from the catalog
   * prices as 0 (degrade the number, never the page).
   */
  packAddonOptions?: MembershipPackAddonOption[];
  now?: Date;
}): DayCurrentMrr {
  const now = params.now ?? new Date();
  const packAddonOptions = params.packAddonOptions ?? listMembershipPackAddonOptions();

  let subscriptionCents = 0;
  let countedSubscriptions = 0;
  let refundExposedCents = 0;
  for (const sub of params.subscriptions) {
    // Only money that actually recurs. An "active" flag with no Stripe
    // subscription behind it charges nobody, and a billing pause voids the
    // invoices while leaving status active. Enterprise revenue comes from
    // its deal row, not the $0 tier table.
    if (!subscriptionCountsAsRecurringCash(sub)) continue;
    if (sub.tier === "enterprise") continue;
    // Plan rate plus the recurring packs the subscription carries: both bill
    // every cycle, but only the plan rate is refund-exposed. Membership pack
    // dollars are non-refundable (the refund executor carves pack lines out
    // of the money-back, Aug 2026), so counting them in refundExposedCents
    // would overstate the at-risk number the admin cards display.
    // The discount comes off the plan rate and nothing else: the coupon is
    // scoped to the plan product, so a discounted tenant still pays full
    // freight on their packs and surcharges, and so does this number.
    const planRateCents = effectivePlanMonthlyCents(
      sub as MrrSubscriptionInput & { tier: "starter" | "standard" },
      now
    );
    const packCents = monthlyPackAddonCents(
      sub.membership_pack_addons ?? null,
      sub.billing_period ?? "monthly",
      packAddonOptions
    );
    subscriptionCents += planRateCents + packCents;
    if (sub.refund_exposed === true) refundExposedCents += planRateCents;
    countedSubscriptions += 1;
  }

  const enterpriseDealCents = params.enterpriseDeals.reduce(
    (sum, deal) => sum + deal.monthly_cents,
    0
  );

  const totalCents = subscriptionCents + enterpriseDealCents;
  return {
    totalCents,
    subscriptionCents,
    enterpriseDealCents,
    countedSubscriptions,
    refundExposedCents,
    committedCents: totalCents - refundExposedCents
  };
}
