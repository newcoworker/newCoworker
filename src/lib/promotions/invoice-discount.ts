/**
 * Discount dollars on a paid Stripe invoice, and which signup promo they
 * belong to.
 *
 * Checkout stores session.total_details.amount_discount once, on the
 * redemption row. A repeating coupon discounts later invoices too, and those
 * only show up on invoice.paid. This module reads that amount and the
 * promotion id (subscription metadata copied onto the invoice, else the live
 * subscription) so the webhook can file one idempotent row per invoice.
 */
import { recordPromotionInvoiceDiscount } from "@/lib/db/promotions";

export type PaidInvoiceDiscountInput = {
  id?: string | null;
  total_discount_amounts?: Array<{ amount?: number | null }> | null;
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
 * is not a promo charge (no id, no promotion, no business, or nothing off).
 * The insert is idempotent on the invoice id.
 */
export async function recordPaidInvoicePromotionDiscount(args: {
  invoice: PaidInvoiceDiscountInput;
  subscription: PaidInvoiceSubscription;
  businessId: string | null;
}): Promise<boolean> {
  const stripeInvoiceId = trimmed(args.invoice.id);
  const promotionId = promotionIdOnPaidInvoice(args.invoice, args.subscription);
  const businessId = businessIdOnPaidInvoice(args.invoice, args.subscription, args.businessId);
  const amountDiscountedCents = invoiceDiscountCents(args.invoice);
  if (!stripeInvoiceId || !promotionId || !businessId || amountDiscountedCents <= 0) return false;
  return recordPromotionInvoiceDiscount({
    promotionId,
    businessId,
    stripeInvoiceId,
    amountDiscountedCents
  });
}
