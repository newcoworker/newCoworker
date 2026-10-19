/**
 * Discount dollars on a paid Stripe invoice, and which signup promo they
 * belong to.
 *
 * Checkout stores session.total_details.amount_discount once, on the
 * redemption row. That amount is the subscription_create invoice. A repeating
 * coupon discounts later invoices too, and those only show up on invoice.paid.
 * This module reads the promo portion of that amount (not a later admin comp)
 * and the promotion id (subscription metadata copied onto the invoice, else
 * the live subscription) so the webhook can file one idempotent row per
 * later invoice.
 */
import { recordPromotionInvoiceDiscount } from "@/lib/db/promotions";

/** Coupon metadata Stripe puts on an operator membership comp. */
const ADMIN_MEMBERSHIP_DISCOUNT_SOURCE = "admin_membership_discount";

type CouponIdentity = {
  id?: string | null;
  metadata?: Record<string, string> | null;
};

type DiscountIdentity = {
  id?: string | null;
  source?: { coupon?: string | CouponIdentity | null } | null;
};

export type PaidInvoiceDiscountInput = {
  id?: string | null;
  billing_reason?: string | null;
  total_discount_amounts?: Array<{
    amount?: number | null;
    discount?: string | DiscountIdentity | null;
  }> | null;
  /** Expanded invoice.discounts, used to resolve a discount id to its coupon. */
  discounts?: Array<string | DiscountIdentity> | null;
  amount_discount?: number | null;
  parent?: {
    subscription_details?: {
      metadata?: Record<string, string> | null;
    } | null;
  } | null;
};

export type PaidInvoiceSubscription = {
  metadata?: Record<string, string> | null;
} | null;

function trimmed(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}

function couponObject(coupon: string | CouponIdentity | null | undefined): CouponIdentity | null {
  if (!coupon || typeof coupon !== "object") return null;
  return coupon;
}

function discountIdOf(discount: string | DiscountIdentity | null | undefined): string | null {
  if (typeof discount === "string") return trimmed(discount);
  return trimmed(discount?.id);
}

/**
 * Coupon object for one discount line. A string id is not a coupon: webhook
 * payloads send the id until the invoice is expanded, and an admin comp has
 * that same shape, so an unresolved id is not counted.
 */
function couponIdentity(
  discount: string | DiscountIdentity | null | undefined,
  discounts: PaidInvoiceDiscountInput["discounts"]
): CouponIdentity | null {
  if (discount && typeof discount === "object") {
    const direct = couponObject(discount.source?.coupon);
    if (direct) return direct;
  }
  const discountId = discountIdOf(discount);
  if (!discountId || !Array.isArray(discounts)) return null;
  for (const entry of discounts) {
    if (!entry || typeof entry === "string") continue;
    if (trimmed(entry.id) !== discountId) continue;
    return couponObject(entry.source?.coupon);
  }
  return null;
}

function couponIdIsUnresolvedString(discount: string | DiscountIdentity | null | undefined): boolean {
  if (!discount || typeof discount !== "object") return false;
  const coupon = discount.source?.coupon;
  return typeof coupon === "string" && trimmed(coupon) !== null;
}

/**
 * Cents Stripe took off this invoice. `total_discount_amounts` is the
 * current field; when that array is absent, `amount_discount` is the older
 * single total. A present array is authoritative, including when it sums
 * to zero (the coupon did not apply).
 */
export function invoiceDiscountCents(invoice: PaidInvoiceDiscountInput): number {
  if (Array.isArray(invoice.total_discount_amounts)) {
    let sum = 0;
    for (const row of invoice.total_discount_amounts) {
      const amount = row?.amount;
      if (typeof amount === "number" && Number.isFinite(amount) && amount > 0) {
        sum += Math.trunc(amount);
      }
    }
    return sum;
  }
  const legacy = invoice.amount_discount;
  if (typeof legacy === "number" && Number.isFinite(legacy) && legacy > 0) {
    return Math.trunc(legacy);
  }
  return 0;
}

/**
 * Cents of this invoice that belong to the signup promo.
 *
 * When `total_discount_amounts` is absent, the legacy `amount_discount` total
 * has no per-coupon identity and is returned whole. When the array is present,
 * only lines whose coupon is expanded (or listed on `discounts`) are counted.
 * An operator membership comp (`metadata.source` admin_membership_discount)
 * is excluded. When `promotionCouponId` is set, the coupon id must match the
 * one stamped at checkout: a later edit mints a new promo coupon, and old
 * subscriptions keep the old one, so the live promotions row is the wrong id.
 */
export function promoDiscountCents(
  invoice: PaidInvoiceDiscountInput,
  promotionCouponId: string | null
): number {
  if (!Array.isArray(invoice.total_discount_amounts)) {
    return invoiceDiscountCents(invoice);
  }
  const expected = trimmed(promotionCouponId);
  let sum = 0;
  for (const row of invoice.total_discount_amounts) {
    const amount = row?.amount;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) continue;
    const coupon = couponIdentity(row?.discount, invoice.discounts);
    if (!coupon || isAdminMembershipCoupon(coupon)) continue;
    const couponId = trimmed(coupon.id);
    if (expected && couponId !== expected) continue;
    sum += Math.trunc(amount);
  }
  return sum;
}

function isAdminMembershipCoupon(coupon: CouponIdentity): boolean {
  return coupon.metadata?.source === ADMIN_MEMBERSHIP_DISCOUNT_SOURCE;
}

/**
 * True when a discount line is still a bare id (or its coupon is still an id).
 * The webhook retrieves the invoice with coupon expansion before attributing.
 */
export function invoiceDiscountsNeedExpand(invoice: PaidInvoiceDiscountInput): boolean {
  if (!Array.isArray(invoice.total_discount_amounts)) return false;
  return invoice.total_discount_amounts.some((row) => {
    if (couponIdentity(row?.discount, invoice.discounts)) return false;
    return discountIdOf(row?.discount) !== null || couponIdIsUnresolvedString(row?.discount);
  });
}

/** Promotion row id stamped on the checkout subscription, if this invoice has one. */
function promotionIdOnPaidInvoice(
  invoice: PaidInvoiceDiscountInput,
  subscription: PaidInvoiceSubscription
): string | null {
  return (
    trimmed(invoice.parent?.subscription_details?.metadata?.promotionId) ??
    trimmed(subscription?.metadata?.promotionId)
  );
}

/** Coupon id stamped at checkout, so a later comp on the same subscription is not the promo. */
function promotionCouponIdOnPaidInvoice(
  invoice: PaidInvoiceDiscountInput,
  subscription: PaidInvoiceSubscription
): string | null {
  return (
    trimmed(invoice.parent?.subscription_details?.metadata?.promotionCouponId) ??
    trimmed(subscription?.metadata?.promotionCouponId)
  );
}

/**
 * Business the invoice belongs to. The local subscription row wins; Stripe
 * metadata covers the race where invoice.paid arrives before that row is
 * linked.
 */
function businessIdOnPaidInvoice(
  invoice: PaidInvoiceDiscountInput,
  subscription: PaidInvoiceSubscription,
  fallbackBusinessId: string | null
): string | null {
  return (
    trimmed(fallbackBusinessId) ??
    trimmed(invoice.parent?.subscription_details?.metadata?.businessId) ??
    trimmed(subscription?.metadata?.businessId)
  );
}

/**
 * File this paid invoice's promo discount. Returns false when the invoice
 * is not a later promo charge (the first invoice is already the checkout
 * amount, or there is no id, no promotion, no business, or nothing off).
 * The insert is idempotent on the invoice id.
 */
export async function recordPaidInvoicePromotionDiscount(args: {
  invoice: PaidInvoiceDiscountInput;
  subscription: PaidInvoiceSubscription;
  businessId: string | null;
}): Promise<boolean> {
  // subscription_create is the checkout snapshot already stored on the
  // redemption. Recording it again would double-count that first invoice.
  if (args.invoice.billing_reason === "subscription_create") return false;
  const stripeInvoiceId = trimmed(args.invoice.id);
  const promotionId = promotionIdOnPaidInvoice(args.invoice, args.subscription);
  const businessId = businessIdOnPaidInvoice(args.invoice, args.subscription, args.businessId);
  const amountDiscountedCents = promoDiscountCents(
    args.invoice,
    promotionCouponIdOnPaidInvoice(args.invoice, args.subscription)
  );
  if (!stripeInvoiceId || !promotionId || !businessId || amountDiscountedCents <= 0) return false;
  return recordPromotionInvoiceDiscount({
    promotionId,
    businessId,
    stripeInvoiceId,
    amountDiscountedCents
  });
}
