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
 *
 * The merge itself is the upsert_square_payments RPC, one atomic
 * INSERT ... ON CONFLICT DO UPDATE: mutable payment columns move only
 * when the incoming updated_at_square is at least as new as the stored
 * one (a stale sync snapshot cannot clobber a webhook refund), and a
 * buyer_redacted row keeps its redaction and null identity whatever
 * the incoming row carries (a concurrent erasure cannot be undone by
 * an in-flight sync). Identity and booking classification coalesce,
 * so a webhook payload with no buyer phone and a sync page that
 * exhausted its customer-lookup budget cannot wipe what an earlier
 * pass resolved.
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
  const syncedAt = now.toISOString();
  const rows = payments.map((payment) => ({
    square_payment_id: payment.id,
    square_order_id: payment.orderId,
    location_id: payment.locationId,
    status: payment.status,
    source_type: payment.sourceType,
    amount_cents: payment.amountCents,
    tip_cents: payment.tipCents,
    refunded_cents: payment.refundedCents,
    currency: payment.currency,
    customer_id: payment.customerId,
    buyer_email: payment.buyerEmail,
    buyer_phone: payment.buyerPhone,
    booking_payment_id:
      matches.get(`pay:${payment.id}`) ??
      (payment.orderId ? matches.get(`ord:${payment.orderId}`) : undefined) ??
      null,
    created_at_square: payment.createdAt,
    updated_at_square: payment.updatedAt,
    synced_at: syncedAt
  }));
  for (let i = 0; i < rows.length; i += CHUNK) {
    const { error } = await db.rpc("upsert_square_payments", {
      p_business_id: businessId,
      p_rows: rows.slice(i, i + CHUNK)
    });
    if (error) throw new Error(`upsertSquarePayments: ${error.message}`);
  }
  return rows.length;
}

/**
 * Only the payments that match this business's own checkout rows, by
 * Square payment id or order id. The shared-merchant sync uses this so
 * another tenant's sale on the same merchant is never ingested as this
 * business's in-person revenue.
 */
export async function filterSquarePaymentsToCheckoutMatches(
  businessId: string,
  payments: SquareLedgerPayment[],
  client?: SupabaseClient
): Promise<SquareLedgerPayment[]> {
  if (payments.length === 0) return [];
  const db = client ?? (await createSupabaseServiceClient());
  const matches = await findCheckoutMatches(businessId, payments, db);
  return payments.filter(
    (payment) =>
      matches.has(`pay:${payment.id}`) ||
      (payment.orderId !== null && matches.has(`ord:${payment.orderId}`))
  );
}

/**
 * Businesses that already hold a ledger row for this Square payment.
 * On a shared merchant a refund or status webhook has no checkout row
 * to attribute by; the existing row is the attribution, so the update
 * lands on the business that ingested the sale.
 */
export async function listSquarePaymentOwnerBusinessIds(
  squarePaymentId: string,
  client?: SupabaseClient
): Promise<string[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("square_payments")
    .select("business_id")
    .eq("square_payment_id", squarePaymentId);
  if (error) {
    throw new Error(`listSquarePaymentOwnerBusinessIds: ${error.message}`);
  }
  return [
    ...new Set(
      ((data as Array<{ business_id: string }> | null) ?? []).map(
        (row) => row.business_id
      )
    )
  ];
}

export type SquarePaymentNeedingBuyerContact = {
  squarePaymentId: string;
  customerId: string;
};

/**
 * Ledger rows whose buyer contact was never resolved: a customer id is
 * stored but email and phone are both still null (the sync that wrote
 * them exhausted its customer-lookup budget, or a webhook wrote them).
 * Never-attempted rows first (newest first among them, so the revenue
 * window the card shows drains first), then retries oldest-attempt
 * first: a row whose customer profile has no contact, or whose lookup
 * keeps failing, rotates to the back instead of consuming the hourly
 * budget forever and starving older rows. Redacted rows are excluded:
 * their identity must stay erased.
 */
export async function listSquarePaymentsNeedingBuyerContact(
  businessId: string,
  limit: number,
  client?: SupabaseClient
): Promise<SquarePaymentNeedingBuyerContact[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("square_payments")
    .select("square_payment_id,customer_id")
    .eq("business_id", businessId)
    .eq("buyer_redacted", false)
    .not("customer_id", "is", null)
    .is("buyer_email", null)
    .is("buyer_phone", null)
    .order("buyer_contact_attempted_at", { ascending: true, nullsFirst: true })
    .order("created_at_square", { ascending: false })
    .limit(limit);
  if (error) {
    throw new Error(`listSquarePaymentsNeedingBuyerContact: ${error.message}`);
  }
  return ((data as Array<{
    square_payment_id: string;
    customer_id: string;
  }> | null) ?? []).map((row) => ({
    squarePaymentId: row.square_payment_id,
    customerId: row.customer_id
  }));
}

/**
 * Fill buyer email/phone on a row still waiting for them. The filters
 * re-check buyer_redacted and both-null at write time, so a privacy
 * erasure (or a concurrent fill) between the backlog read and this
 * update is never overwritten. Returns true when a row was updated.
 */
export async function updateSquarePaymentBuyerContact(
  businessId: string,
  squarePaymentId: string,
  contact: { email: string | null; phone: string | null },
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("square_payments")
    .update({ buyer_email: contact.email, buyer_phone: contact.phone })
    .eq("business_id", businessId)
    .eq("square_payment_id", squarePaymentId)
    .eq("buyer_redacted", false)
    .is("buyer_email", null)
    .is("buyer_phone", null)
    .select("id");
  if (error) {
    throw new Error(`updateSquarePaymentBuyerContact: ${error.message}`);
  }
  return ((data as unknown[] | null) ?? []).length > 0;
}

/**
 * Record a buyer-contact backlog lookup that resolved to nothing (the
 * Square customer profile carries no email or phone, or the lookup
 * failed), so the row rotates behind never-attempted rows instead of
 * heading the backlog every run. The filters re-check buyer_redacted
 * and both-null at write time, mirroring the contact fill. Returns
 * true when a row was updated.
 */
export async function markSquarePaymentBuyerContactAttempted(
  businessId: string,
  squarePaymentId: string,
  now = new Date(),
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("square_payments")
    .update({ buyer_contact_attempted_at: now.toISOString() })
    .eq("business_id", businessId)
    .eq("square_payment_id", squarePaymentId)
    .eq("buyer_redacted", false)
    .is("buyer_email", null)
    .is("buyer_phone", null)
    .select("id");
  if (error) {
    throw new Error(`markSquarePaymentBuyerContactAttempted: ${error.message}`);
  }
  return ((data as unknown[] | null) ?? []).length > 0;
}
