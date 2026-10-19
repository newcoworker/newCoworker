#!/usr/bin/env tsx
/**
 * Backfill promotion_invoice_discounts from Stripe.
 *
 * Checkout stored only session.total_details.amount_discount, so a repeating
 * coupon (3 months at 20% off) reported the first invoice and not the later
 * ones. invoice.paid files new invoices. This script files the paid invoices
 * from before that webhook existed.
 *
 * Dry-run by default. --apply writes. A re-run is safe: the invoice id is
 * the primary key and duplicates are ignored.
 *
 *   npx tsx scripts/oneshot/backfill-promotion-invoice-discounts.ts
 *   npx tsx scripts/oneshot/backfill-promotion-invoice-discounts.ts --apply
 */
import { pathToFileURL } from "node:url";
import { promoDiscountCents, type PaidInvoiceDiscountInput } from "../../src/lib/promotions/invoice-discount.ts";

export type BackfillInvoice = PaidInvoiceDiscountInput & {
  status?: string | null;
};

export type InvoiceDiscountWrite = {
  promotionId: string;
  businessId: string;
  stripeInvoiceId: string;
  amountDiscountedCents: number;
};

/** Subscription id on a Checkout Session, whether Stripe expanded it or not. */
export function checkoutSubscriptionId(session: {
  subscription?: string | { id?: string | null } | null;
}): string | null {
  const subscription = session.subscription;
  if (typeof subscription === "string") {
    const id = subscription.trim();
    return id ? id : null;
  }
  const id = subscription?.id?.trim();
  return id ? id : null;
}

/**
 * Invoice rows to file for one signup. Skips the subscription_create invoice
 * (that discount is already the checkout amount), unpaid invoices, operator
 * membership comps, unresolved coupon ids, zero discounts, and a repeated
 * invoice id in the same list. A missing status counts as paid, because the
 * caller already asked Stripe for paid invoices. The coupon filter does not
 * require the promotion's current coupon id: an admin edit mints a new
 * coupon, and invoices from before that edit still used the old one.
 */
export function invoiceDiscountWrites(
  invoices: readonly BackfillInvoice[],
  attribution: { promotionId: string; businessId: string }
): InvoiceDiscountWrite[] {
  const seen = new Set<string>();
  const writes: InvoiceDiscountWrite[] = [];
  for (const invoice of invoices) {
    if (invoice.billing_reason === "subscription_create") continue;
    if (invoice.status != null && invoice.status !== "paid") continue;
    const stripeInvoiceId = invoice.id?.trim() ?? "";
    const amountDiscountedCents = promoDiscountCents(invoice, null);
    if (!stripeInvoiceId || amountDiscountedCents <= 0 || seen.has(stripeInvoiceId)) continue;
    seen.add(stripeInvoiceId);
    writes.push({
      promotionId: attribution.promotionId,
      businessId: attribution.businessId,
      stripeInvoiceId,
      amountDiscountedCents
    });
  }
  return writes;
}

export type BackfillStripe = {
  checkout: {
    sessions: {
      retrieve: (id: string) => Promise<{ subscription?: string | { id?: string | null } | null }>;
    };
  };
  invoices: {
    list: (params: {
      subscription: string;
      status: "paid";
      limit: number;
      starting_after?: string;
      expand?: string[];
    }) => Promise<{ data: BackfillInvoice[]; has_more: boolean }>;
  };
};

/** Every paid invoice discount for one redemption. Empty when the session has no subscription. */
export async function discountsForRedemption(
  stripe: BackfillStripe,
  redemption: { stripe_session_id: string; promotion_id: string; business_id: string }
): Promise<InvoiceDiscountWrite[]> {
  const session = await stripe.checkout.sessions.retrieve(redemption.stripe_session_id);
  const subscriptionId = checkoutSubscriptionId(session);
  if (!subscriptionId) return [];
  const invoices: BackfillInvoice[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await stripe.invoices.list({
      subscription: subscriptionId,
      status: "paid",
      limit: 100,
      // data.discounts.source.coupon is four levels, the deepest Stripe
      // expand allows. The amount line's discount id is matched to that
      // expanded coupon so an operator comp is not filed as the promo.
      expand: ["data.discounts.source.coupon"],
      ...(startingAfter ? { starting_after: startingAfter } : {})
    });
    invoices.push(...page.data);
    const last = page.data[page.data.length - 1];
    if (!page.has_more || !last?.id) break;
    startingAfter = last.id;
  }
  return invoiceDiscountWrites(invoices, {
    promotionId: redemption.promotion_id,
    businessId: redemption.business_id
  });
}

async function main(): Promise<void> {
  const { loadEnv } = await import("../../debug/_shared.ts");
  loadEnv();
  const apply = process.argv.includes("--apply");
  const { createSupabaseServiceClient } = await import("../../src/lib/supabase/server.ts");
  const { listPromotions, listPromotionRedemptionsPage, recordPromotionInvoiceDiscount } =
    await import("../../src/lib/db/promotions.ts");
  const { getStripe } = await import("../../src/lib/stripe/client.ts");
  const { recordOneshotApplied } = await import("./_ledger.ts");

  const db = await createSupabaseServiceClient();
  const stripe = getStripe();
  const promotions = await listPromotions(db);
  let scanned = 0;
  let wrote = 0;
  let skipped = 0;
  let failed = 0;

  for (const promotion of promotions) {
    let cursor: string | null = null;
    do {
      const page = await listPromotionRedemptionsPage(promotion.id, { cursor, client: db });
      for (const redemption of page.rows) {
        scanned += 1;
        try {
          const writes = await discountsForRedemption(stripe, redemption);
          if (writes.length === 0) {
            skipped += 1;
            console.log(`skip ${redemption.stripe_session_id}: no paid promo invoices`);
            continue;
          }
          const cents = writes.reduce((sum, row) => sum + row.amountDiscountedCents, 0);
          console.log(
            `${apply ? "apply" : "dry-run"} ${redemption.stripe_session_id}: ${writes.length} invoice(s), ${cents} cents`
          );
          if (!apply) continue;
          for (const write of writes) {
            const inserted = await recordPromotionInvoiceDiscount(write, db);
            if (inserted) wrote += 1;
          }
        } catch (err) {
          failed += 1;
          const message = err instanceof Error ? err.message : String(err);
          console.error(`fail ${redemption.stripe_session_id}: ${message}`);
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
  }

  console.log(
    `done scanned=${scanned} inserted=${wrote} no_invoices=${skipped} failed=${failed} apply=${apply}`
  );
  if (apply) {
    await recordOneshotApplied(db, {
      scriptPath: process.argv[1] ?? "backfill-promotion-invoice-discounts.ts",
      businessId: null,
      details: { scanned, inserted: wrote, noInvoices: skipped, failed }
    });
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  await main();
}
