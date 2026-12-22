/**
 * Synced Square payments (`square_payments`): every payment on the
 * merchant account, online booking checkout and in-person POS alike.
 * Written by the hourly sync and by payment webhooks; read by the
 * analytics revenue card. Service-role only.
 *
 * A row with booking_payment_id set is an online checkout (matched to
 * square_booking_payments by square_payment_id, or by square_order_id
 * before the checkout row records its payment id); every other row is
 * in-person / other. The match is re-derived on each upsert, so a POS
 * row synced before its checkout finished is reclassified in place.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import type { SquarePaymentRecord } from "@/lib/square/payloads";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Rows per upsert / in-list, keeps PostgREST payloads bounded. */
const CHUNK = 200;

export type SquareLedgerPayment = SquarePaymentRecord & {
  /** Contact channels resolved from the Square customer, when known. */
  buyerPhone: string | null;
};

type CheckoutMatchRow = {
  id: string;
  square_payment_id: string | null;
  square_order_id: string | null;
};

/**
 * Checkout rows matching these payments, keyed by Square payment id and
 * by Square order id. Two chunked reads; either key can be the one the
 * checkout row recorded first.
 */
async function findCheckoutMatches(
  businessId: string,
  payments: SquareLedgerPayment[],
  db: SupabaseClient
): Promise<Map<string, string>> {
  const byKey = new Map<string, string>();
  const paymentIds = payments.map((p) => p.id);
  const orderIds = [
    ...new Set(payments.map((p) => p.orderId).filter((id): id is string => Boolean(id)))
  ];
  const reads: Array<{ column: string; values: string[] }> = [
    { column: "square_payment_id", values: paymentIds },
    { column: "square_order_id", values: orderIds }
  ];
  for (const read of reads) {
    for (let i = 0; i < read.values.length; i += CHUNK) {
      const { data, error } = await db
        .from("square_booking_payments")
        .select("id,square_payment_id,square_order_id")
        .eq("business_id", businessId)
        .in(read.column, read.values.slice(i, i + CHUNK));
      if (error) throw new Error(`upsertSquarePayments matches: ${error.message}`);
      for (const row of (data as CheckoutMatchRow[] | null) ?? []) {
        if (row.square_payment_id) byKey.set(`pay:${row.square_payment_id}`, row.id);
        if (row.square_order_id) byKey.set(`ord:${row.square_order_id}`, row.id);
      }
    }
  }
  return byKey;
}

/**
 * Upsert payments into the ledger, classifying checkout rows on the
 * way in. Idempotent on (business_id, square_payment_id): re-listing
 * an overlap window updates status/refunds in place, never duplicates.
 * Returns how many rows were written.
 */
export async function upsertSquarePayments(
  businessId: string,
  payments: SquareLedgerPayment[],
  client?: SupabaseClient,
  now = new Date()
): Promise<number> {
  if (payments.length === 0) return 0;
  const db = client ?? (await createSupabaseServiceClient());
  const matches = await findCheckoutMatches(businessId, payments, db);
  // A webhook payload carries no buyer phone and a sync page can exhaust
  // its customer-lookup budget; neither may wipe contact channels an
  // earlier pass resolved, nor a checkout classification already made.
  const existing = new Map<string, {
    buyer_email: string | null;
    buyer_phone: string | null;
    buyer_redacted: boolean;
    booking_payment_id: string | null;
  }>();
  const paymentIds = payments.map((p) => p.id);
  for (let i = 0; i < paymentIds.length; i += CHUNK) {
    const { data, error } = await db
      .from("square_payments")
      .select("square_payment_id,buyer_email,buyer_phone,buyer_redacted,booking_payment_id")
      .eq("business_id", businessId)
      .in("square_payment_id", paymentIds.slice(i, i + CHUNK));
    if (error) throw new Error(`upsertSquarePayments existing: ${error.message}`);
    for (const row of (data as Array<{
      square_payment_id: string;
      buyer_email: string | null;
      buyer_phone: string | null;
      buyer_redacted: boolean;
      booking_payment_id: string | null;
    }> | null) ?? []) {
      existing.set(row.square_payment_id, row);
    }
  }
  const syncedAt = now.toISOString();
  const rows = payments.map((payment) => {
    const bookingPaymentId =
      matches.get(`pay:${payment.id}`) ??
      (payment.orderId ? matches.get(`ord:${payment.orderId}`) : undefined) ??
      existing.get(payment.id)?.booking_payment_id ??
      null;
    const redacted = existing.get(payment.id)?.buyer_redacted ?? false;
    return {
      business_id: businessId,
      square_payment_id: payment.id,
      square_order_id: payment.orderId,
      location_id: payment.locationId,
      status: payment.status,
      source_type: payment.sourceType,
      amount_cents: payment.amountCents,
      tip_cents: payment.tipCents,
      refunded_cents: payment.refundedCents,
      currency: payment.currency,
      customer_id: redacted ? null : payment.customerId,
      buyer_email: redacted
        ? null
        : (payment.buyerEmail ?? existing.get(payment.id)?.buyer_email ?? null),
      buyer_phone: redacted
        ? null
        : (payment.buyerPhone ?? existing.get(payment.id)?.buyer_phone ?? null),
      buyer_redacted: redacted,
      booking_payment_id: bookingPaymentId,
      created_at_square: payment.createdAt,
      updated_at_square: payment.updatedAt,
      synced_at: syncedAt
    };
  });
  for (let i = 0; i < rows.length; i += CHUNK) {
    const { error } = await db
      .from("square_payments")
      .upsert(rows.slice(i, i + CHUNK), { onConflict: "business_id,square_payment_id" });
    if (error) throw new Error(`upsertSquarePayments: ${error.message}`);
  }
  return rows.length;
}
