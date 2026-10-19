import { getPeriodPricing, PlanTier, BillingPeriod, getCommitmentMonths } from "./plans/tier";

const PRICE_LOCALE = "en-US";

/**
 * Formats price in cents to USD string (e.g., 999 -> "$9.99")
 * Omits .00 suffix when cents are zero (e.g., "$195" not "$195.00")
 */
export function formatPriceCents(cents: number): string {
  const dollars = cents / 100;
  const integerPart = Math.floor(dollars);
  const decimalPart = dollars - integerPart;

  if (decimalPart === 0) {
    return `$${integerPart.toLocaleString(PRICE_LOCALE)}`;
  }

  // Add thousands separator and format cents
  const [integer, decimal] = dollars.toFixed(2).split(".");
  return `$${parseInt(integer, 10).toLocaleString(PRICE_LOCALE)}.${decimal}`;
}

/**
 * Formats price per month for display (e.g., "$9.99/mo")
 */
export function formatPricePerMonth(cents: number): string {
  return `$${(cents / 100).toFixed(2)}/mo`;
}

/**
 * Calculates total commitment price for a billing period
 */
export function calculateCommitmentTotal(tier: PlanTier, period: BillingPeriod): number {
  const pricing = getPeriodPricing(tier, period);
  const months = getCommitmentMonths(period);
  return pricing.monthlyCents * months;
}

/**
 * Formats the commitment total for display
 */
export function formatCommitmentTotal(tier: PlanTier, period: BillingPeriod): string {
  const total = calculateCommitmentTotal(tier, period);
  return formatPriceCents(total);
}

/**
 * Gets the monthly rate string for a tier and period
 */
export function getMonthlyRateDisplay(tier: PlanTier, period: BillingPeriod): string {
  const pricing = getPeriodPricing(tier, period);
  return formatPricePerMonth(pricing.monthlyCents);
}

/**
 * Gets the renewal rate string for a tier and period
 */
export function getRenewalRateDisplay(tier: PlanTier, period: BillingPeriod): string {
  const pricing = getPeriodPricing(tier, period);
  return formatPricePerMonth(pricing.renewalMonthlyCents);
}

export type RenewalPromo = {
  discountCents: number;
  duration?: "once" | "repeating" | "forever";
  durationInMonths?: number | null;
} | null;

/**
 * Whether the promo is still on the invoice that starts when this
 * commitment ends.
 *
 * Monthly commitment is one month. `forever` is still on. `repeating`
 * is still on only when it lasts longer than that month: a 1-month
 * repeating coupon ends on the renewal date. `once`, a missing duration,
 * and every 12/24-month plan stay off. The post-term phase is a new price,
 * and the commitment schedule does not copy the coupon onto it.
 */
export function promoStillAppliesAtRenewal(
  period: BillingPeriod,
  promotion: RenewalPromo
): promotion is NonNullable<RenewalPromo> {
  if (promotion == null || period !== "monthly") return false;
  if (promotion.duration === "forever") return true;
  if (promotion.duration === "repeating") return (promotion.durationInMonths ?? 0) > 1;
  return false;
}

/**
 * Renewal row for the order summary. Discounted only while
 * {@link promoStillAppliesAtRenewal} is true. The discount is already
 * priced off the monthly list rate; it is clamped so a stale amount
 * cannot drive the row negative.
 */
export function renewalPriceAfterPromo(
  tier: PlanTier,
  period: BillingPeriod,
  promotion: RenewalPromo
): string {
  const list = getPeriodPricing(tier, period).renewalMonthlyCents;
  if (!promoStillAppliesAtRenewal(period, promotion)) return formatPricePerMonth(list);
  const raw = promotion.discountCents;
  const discount = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), list) : 0;
  return formatPricePerMonth(list - discount);
}

/**
 * Returns the amount discounted from the first billing cycle.
 * Only the monthly plan uses an intro price today.
 */
export function getFirstCycleDiscountCents(tier: PlanTier, period: BillingPeriod): number {
  if (period !== "monthly") return 0;

  const pricing = getPeriodPricing(tier, period);
  return Math.max(pricing.renewalMonthlyCents - pricing.monthlyCents, 0);
}

/**
 * The monthly rate an EXISTING customer pays for a plan, i.e. WITHOUT the
 * first-month intro discount, which is offered to brand-new customers only
 * (the change-plan checkout deliberately omits the intro coupon, and Stripe
 * charges the full price). For monthly this is the regular renewal rate; for
 * annual/biennial there is no first-cycle discount so it is the committed
 * monthly rate. Used by the dashboard change-plan UI so existing customers see
 * what they will actually be billed.
 */
export function getExistingCustomerMonthlyCents(tier: PlanTier, period: BillingPeriod): number {
  const pricing = getPeriodPricing(tier, period);
  return pricing.monthlyCents + getFirstCycleDiscountCents(tier, period);
}

/**
 * `getExistingCustomerMonthlyCents` formatted as a price string (e.g. "$26.99",
 * "$279", "$109"). Omits a .00 suffix.
 */
export function getExistingCustomerMonthlyDisplay(tier: PlanTier, period: BillingPeriod): string {
  return formatPriceCents(getExistingCustomerMonthlyCents(tier, period));
}

export function hasFirstCycleDiscount(tier: PlanTier, period: BillingPeriod): boolean {
  return getFirstCycleDiscountCents(tier, period) > 0;
}

/**
 * What the plan's Stripe line item costs BEFORE any coupon: the base a
 * promotion's percentage or fixed amount comes off.
 *
 * Monthly is the subtle one: the Stripe monthly price object carries the FULL
 * renewal rate, and the advertised first-month price is that rate minus the
 * intro coupon. So a promo code replacing the intro coupon discounts the full
 * rate, not the already-discounted one. Term plans are prepaid in full at
 * checkout, so their base is the whole commitment total.
 */
export function getPlanListPriceCents(tier: PlanTier, period: BillingPeriod): number {
  if (period === "monthly") return getPeriodPricing(tier, period).renewalMonthlyCents;
  return calculateCommitmentTotal(tier, period);
}

/**
 * The plan portion of "due today" with no promo code applied: the list price
 * less the standard first-cycle intro discount. Excludes the carrier
 * registration fee and the Canadian messaging surcharge, which are separate
 * lines a promotion never touches.
 */
export function getPlanDueTodayCents(tier: PlanTier, period: BillingPeriod): number {
  return getPlanListPriceCents(tier, period) - getFirstCycleDiscountCents(tier, period);
}

export function getFirstCycleDiscountDisplay(tier: PlanTier, period: BillingPeriod): string {
  return formatPriceCents(getFirstCycleDiscountCents(tier, period));
}
