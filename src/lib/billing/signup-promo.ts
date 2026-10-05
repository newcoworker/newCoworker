/**
 * Signup promo codes, priced into the rates a tenant actually pays.
 *
 * A promo is redeemed at checkout and lives on `promotion_redemptions`. It
 * is NOT the admin membership-discount mirror. Checkout puts the coupon on
 * the Stripe subscription, and `customer.subscription.updated` cannot expand
 * `discounts`, so the mirror never adopts it (see discountStateFromStripeSubscription).
 * Readers that only consult the mirror, the MRR tile and the renewal nudges,
 * therefore quoted the catalog list price for a tenant on 20% off.
 *
 * The promo REPLACES the first-month intro coupon (Stripe allows one
 * discount on the Checkout Session). Its base is the plan's list price:
 * the monthly renewal rate, or the term's contract rate. A later admin
 * discount detaches it, so a live mirror wins and this module stays out.
 */

import { logger } from "@/lib/logger";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import type { BillingPeriod } from "@/lib/plans/tier";
import { getCommitmentMonths, getPeriodPricing } from "@/lib/plans/tier";
import { addUtcMonthsClamped } from "../../../supabase/functions/_shared/billing_period_window";
import {
  applyDiscountValuesToCents,
  hasMembershipDiscount,
  toMembershipDiscountState,
  type MembershipDiscountState
} from "@/lib/billing/membership-discount";
import type { PromotionDuration, PromotionTier } from "@/lib/stripe/promotions";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type SignupPromoInput = {
  percentOff: number | null;
  amountOffCents: number | null;
  duration: PromotionDuration;
  durationInMonths: number | null;
  /** promotion_redemptions.created_at, when the discounted invoice was created. */
  redeemedAt: string;
  tier: PromotionTier;
  billingPeriod: BillingPeriod;
};

/** Flat redemption joined to the promotion that priced it. */
export type SignupPromoRedemptionRow = {
  business_id: string;
  tier: PromotionTier;
  billing_period: BillingPeriod;
  created_at: string;
  percent_off: number | null;
  amount_off_cents: number | null;
  duration: PromotionDuration;
  duration_in_months: number | null;
};

export type PromoPricedSubscription = {
  business_id: string;
  tier: string;
  /**
   * Live plan period. `string` rather than `BillingPeriod` so a sweep row
   * whose column is typed loosely still satisfies the loader. A value that
   * is not monthly, annual, or biennial simply matches no redemption.
   */
  billing_period: string | null;
};

const PROMO_SELECT =
  "business_id, tier, billing_period, created_at, promotion:promotions(percent_off, amount_off_cents, duration, duration_in_months)";

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function isDuration(value: unknown): value is PromotionDuration {
  return value === "once" || value === "repeating" || value === "forever";
}

function isTier(value: unknown): value is PromotionTier {
  return value === "starter" || value === "standard";
}

function isPeriod(value: unknown): value is BillingPeriod {
  return value === "monthly" || value === "annual" || value === "biennial";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

/**
 * Cents off the whole invoice the promo discounts. Monthly invoices are one
 * month, so this equals the monthly rate. Term invoices are the prepaid
 * commitment, and a fixed amount comes off that total, not off each month.
 */
export function invoiceCentsAfterSignupPromo(
  baseMonthlyCents: number,
  promo: Pick<SignupPromoInput, "percentOff" | "amountOffCents">,
  period: BillingPeriod
): number {
  const invoice = baseMonthlyCents * getCommitmentMonths(period);
  const percent = promo.percentOff;
  if (typeof percent === "number" && Number.isFinite(percent)) {
    return Math.max(0, Math.round(invoice * (1 - percent / 100)));
  }
  const amount = promo.amountOffCents;
  if (typeof amount === "number" && Number.isFinite(amount)) {
    return Math.max(0, invoice - Math.round(amount));
  }
  return invoice;
}

/** Monthly equivalent of {@link invoiceCentsAfterSignupPromo}. */
export function monthlyCentsAfterSignupPromo(
  baseMonthlyCents: number,
  promo: Pick<SignupPromoInput, "percentOff" | "amountOffCents">,
  period: BillingPeriod
): number {
  const invoice = invoiceCentsAfterSignupPromo(baseMonthlyCents, promo, period);
  if (period === "monthly") return invoice;
  return Math.round(invoice / getCommitmentMonths(period));
}

/**
 * Whether `at` falls inside the invoices this promo still discounts.
 *
 * Monthly `forever` has no end. Monthly `repeating` runs
 * `durationInMonths` from redemption. `once` (and any term promo, whose
 * post-term phase is a different price the coupon is not pinned to survive
 * onto) covers the first invoice only, through `periodEndAt` when that is
 * the end of the invoice the promo priced, otherwise redemption plus the
 * plan's commitment length. A later cycle's Stripe period end is the wrong
 * clock: it stays in the future and would keep a spent coupon looking live.
 */
export function signupPromoCovers(
  promo: SignupPromoInput,
  tier: PromotionTier,
  period: BillingPeriod,
  at: Date,
  periodEndAt?: string | null
): boolean {
  if (promo.tier !== tier || promo.billingPeriod !== period) return false;
  const startMs = Date.parse(promo.redeemedAt);
  if (!Number.isFinite(startMs) || at.getTime() < startMs) return false;
  if (promo.duration === "forever" && period === "monthly") return true;

  let end: Date;
  if (promo.duration === "once" || period !== "monthly") {
    const periodEndMs = periodEndAt ? Date.parse(periodEndAt) : Number.NaN;
    end = Number.isFinite(periodEndMs)
      ? new Date(periodEndMs)
      : addUtcMonthsClamped(new Date(startMs), getCommitmentMonths(period));
  } else {
    end = addUtcMonthsClamped(new Date(startMs), promo.durationInMonths ?? 1);
  }
  return at.getTime() < end.getTime();
}

/**
 * A mirrored admin discount applies to this upcoming charge.
 *
 * Forever and still-running repeating discounts apply. A `once` discount
 * hits the first invoice generated after it was attached: the charge at
 * `chargeAt` when this period opened at or before the attachment, so the
 * period's own opening invoice did not already consume it.
 */
export function membershipDiscountAppliesToCharge(
  state: Partial<MembershipDiscountState> | null | undefined,
  chargeAt: Date,
  periodStartAt: string | null
): boolean {
  const resolved = toMembershipDiscountState(state);
  if (!hasMembershipDiscount(resolved)) return false;
  if (resolved.discount_duration === "forever") return true;
  if (resolved.discount_duration === "repeating") {
    if (resolved.discount_ends_at === null) return true;
    const ends = Date.parse(resolved.discount_ends_at);
    return !Number.isFinite(ends) || ends > chargeAt.getTime();
  }
  if (resolved.discount_duration !== "once") return false;
  const started = resolved.discount_started_at
    ? Date.parse(resolved.discount_started_at)
    : Number.NaN;
  const periodStart = periodStartAt ? Date.parse(periodStartAt) : Number.NaN;
  if (!Number.isFinite(started) || !Number.isFinite(periodStart)) return false;
  if (chargeAt.getTime() <= started) return false;
  // This period's opening invoice already happened after the attachment,
  // so the once is spent.
  if (periodStart > started) return false;
  return true;
}

/**
 * Rate of an upcoming charge: the live admin discount when it hits this
 * charge, otherwise the signup promo when that invoice is still inside the
 * promo, otherwise the list rate. An admin coupon has already detached the
 * promo, so the two never stack.
 */
export function upcomingChargeMonthlyCents(params: {
  baseMonthlyCents: number;
  tier: PromotionTier;
  period: BillingPeriod;
  promo: SignupPromoInput | null;
  discount: Partial<MembershipDiscountState> | null | undefined;
  chargeAt: Date;
  periodStartAt: string | null;
  periodEndAt: string | null;
}): number {
  if (membershipDiscountAppliesToCharge(params.discount, params.chargeAt, params.periodStartAt)) {
    return applyDiscountValuesToCents(params.baseMonthlyCents, params.discount);
  }
  if (
    params.promo &&
    !hasMembershipDiscount(toMembershipDiscountState(params.discount)) &&
    signupPromoCovers(
      params.promo,
      params.tier,
      params.period,
      params.chargeAt,
      params.periodEndAt
    )
  ) {
    return monthlyCentsAfterSignupPromo(params.baseMonthlyCents, params.promo, params.period);
  }
  return params.baseMonthlyCents;
}

export type IntroNudgeRates = {
  /** What this first cycle was billed at. */
  introCents: number;
  /** What the next invoice bills per month. */
  renewalCents: number;
};

/**
 * Dollar amounts for the first-month intro nudge.
 *
 * The upsell contract rates stay on the catalog: switching plans does not
 * carry the signup coupon. Only the rate they are on, and the rate the next
 * invoice will charge, move.
 */
export function introNudgeRates(params: {
  tier: PromotionTier;
  promo: SignupPromoInput | null;
  discount?: Partial<MembershipDiscountState> | null;
  now: Date;
  nextInvoiceAt: Date;
  periodStartAt: string | null;
  periodEndAt: string | null;
}): IntroNudgeRates {
  const pricing = getPeriodPricing(params.tier, "monthly");
  const introCents =
    params.promo &&
    signupPromoCovers(params.promo, params.tier, "monthly", params.now, params.periodEndAt)
      ? monthlyCentsAfterSignupPromo(pricing.renewalMonthlyCents, params.promo, "monthly")
      : pricing.monthlyCents;
  const renewalCents = upcomingChargeMonthlyCents({
    baseMonthlyCents: pricing.renewalMonthlyCents,
    tier: params.tier,
    period: "monthly",
    promo: params.promo,
    discount: params.discount,
    chargeAt: params.nextInvoiceAt,
    periodStartAt: params.periodStartAt,
    periodEndAt: params.periodEndAt
  });
  return { introCents, renewalCents };
}

export type ContractNudgeRates = {
  /** Monthly equivalent of the term already paid, through period end. */
  currentMonthlyCents: number;
  currentTotalCents: number;
  /** Month-to-month rate charged if they roll off the term. */
  renewalMonthlyCents: number;
  /** Monthly rate of another full term, if they turn auto-renew on. */
  lockInMonthlyCents: number;
  lockInTotalCents: number;
};

/**
 * Dollar amounts for the pre-term contract nudge.
 *
 * The current rate is what the prepaid invoice actually charged. The
 * rollover rate and the auto-renew lock-in are the NEXT invoice, so a
 * `once` promo (the only duration a term code can be minted with) does not
 * reduce them: that coupon was the first invoice, and auto-renew bills the
 * list contract price.
 */
export function contractNudgeRates(params: {
  tier: PromotionTier;
  period: Exclude<BillingPeriod, "monthly">;
  promo: SignupPromoInput | null;
  discount?: Partial<MembershipDiscountState> | null;
  now: Date;
  nextInvoiceAt: Date;
  periodStartAt: string | null;
  periodEndAt: string | null;
}): ContractNudgeRates {
  const pricing = getPeriodPricing(params.tier, params.period);
  const months = getCommitmentMonths(params.period);
  const promoOnThisTerm =
    params.promo !== null &&
    signupPromoCovers(params.promo, params.tier, params.period, params.now, params.periodEndAt);
  const currentMonthlyCents = promoOnThisTerm
    ? monthlyCentsAfterSignupPromo(pricing.monthlyCents, params.promo!, params.period)
    : pricing.monthlyCents;
  const currentTotalCents = promoOnThisTerm
    ? invoiceCentsAfterSignupPromo(pricing.monthlyCents, params.promo!, params.period)
    : pricing.monthlyCents * months;

  const charge = {
    tier: params.tier,
    promo: params.promo,
    discount: params.discount,
    chargeAt: params.nextInvoiceAt,
    periodStartAt: params.periodStartAt,
    periodEndAt: params.periodEndAt
  };
  // Both numbers are the invoice at period end: roll onto the term's
  // month-to-month renewal price, or lock another term at the contract
  // price. A once promo's coverage ends at period end, so neither moves.
  const renewalMonthlyCents = upcomingChargeMonthlyCents({
    ...charge,
    baseMonthlyCents: pricing.renewalMonthlyCents,
    period: params.period
  });
  const lockInMonthlyCents = upcomingChargeMonthlyCents({
    ...charge,
    baseMonthlyCents: pricing.monthlyCents,
    period: params.period
  });
  const lockInTotalCents = lockInMonthlyCents * months;
  return {
    currentMonthlyCents,
    currentTotalCents,
    renewalMonthlyCents,
    lockInMonthlyCents,
    lockInTotalCents
  };
}

/**
 * Read one joined redemption. Returns null for anything that is not a
 * redemption plus its promotion, so a caller can skip junk without failing
 * the whole pricing pass.
 */
export function parseSignupPromoRedemption(row: unknown): SignupPromoRedemptionRow | null {
  const record = asRecord(row);
  if (!record) return null;
  const businessId = record.business_id;
  const createdAt = record.created_at;
  if (typeof businessId !== "string" || typeof createdAt !== "string") return null;
  if (!isTier(record.tier) || !isPeriod(record.billing_period)) return null;

  const promotionSource = record.promotion ?? record.promotions;
  const promotion = asRecord(Array.isArray(promotionSource) ? promotionSource[0] : promotionSource);
  if (!promotion || !isDuration(promotion.duration)) return null;

  const duration = promotion.duration;
  const months = asNumber(promotion.duration_in_months);
  return {
    business_id: businessId,
    tier: record.tier,
    billing_period: record.billing_period,
    created_at: createdAt,
    percent_off: asNumber(promotion.percent_off),
    amount_off_cents: asNumber(promotion.amount_off_cents),
    duration,
    duration_in_months: duration === "repeating" && months !== null ? months : null
  };
}

/** Newest redemption whose tier and period match the live subscription. */
export function matchSignupPromo(
  sub: PromoPricedSubscription,
  redemptions: readonly SignupPromoRedemptionRow[]
): SignupPromoInput | null {
  if (sub.tier !== "starter" && sub.tier !== "standard") return null;
  if (!sub.billing_period) return null;
  let best: SignupPromoRedemptionRow | null = null;
  for (const row of redemptions) {
    if (row.business_id !== sub.business_id) continue;
    if (row.tier !== sub.tier || row.billing_period !== sub.billing_period) continue;
    if (!best) {
      best = row;
      continue;
    }
    const bestMs = Date.parse(best.created_at);
    const rowMs = Date.parse(row.created_at);
    if (Number.isFinite(rowMs) && (!Number.isFinite(bestMs) || rowMs > bestMs)) best = row;
  }
  if (!best) return null;
  return {
    percentOff: best.percent_off,
    amountOffCents: best.amount_off_cents,
    duration: best.duration,
    durationInMonths: best.duration_in_months,
    redeemedAt: best.created_at,
    tier: best.tier,
    billingPeriod: best.billing_period
  };
}

export function attachSignupPromos<T extends PromoPricedSubscription>(
  subs: readonly T[],
  redemptions: readonly SignupPromoRedemptionRow[]
): Array<T & { signup_promo: SignupPromoInput | null }> {
  return subs.map((sub) => ({
    ...sub,
    signup_promo: matchSignupPromo(sub, redemptions)
  }));
}

export async function listSignupPromoRedemptions(
  businessIds: readonly string[],
  client?: SupabaseClient
): Promise<SignupPromoRedemptionRow[]> {
  if (businessIds.length === 0) return [];
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("promotion_redemptions")
    .select(PROMO_SELECT)
    .in("business_id", [...businessIds]);
  if (error) throw new Error(`listSignupPromoRedemptions: ${error.message}`);
  const out: SignupPromoRedemptionRow[] = [];
  for (const row of data ?? []) {
    const parsed = parseSignupPromoRedemption(row);
    if (parsed) out.push(parsed);
  }
  return out;
}

/**
 * Stamp `signup_promo` on each subscription. A failed read prices everyone
 * at list (today's behavior) instead of failing the dashboard or the nudge.
 */
export async function withSignupPromos<T extends PromoPricedSubscription>(
  subs: readonly T[],
  client?: SupabaseClient
): Promise<Array<T & { signup_promo: SignupPromoInput | null }>> {
  if (subs.length === 0) return [];
  try {
    const rows = await listSignupPromoRedemptions(
      [...new Set(subs.map((sub) => sub.business_id))],
      client
    );
    return attachSignupPromos(subs, rows);
  } catch (err) {
    logger.warn("signup promo read failed; pricing those tenants at list", {
      error: err instanceof Error ? err.message : String(err)
    });
    return subs.map((sub) => ({ ...sub, signup_promo: null }));
  }
}
