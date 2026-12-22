/**
 * Square revenue reporting (owner-only card): what the merchant account
 * actually collected in the trailing window, online booking checkout
 * versus in-person POS, from the synced square_payments ledger.
 *
 * Only COMPLETED payments count. Gross is amount + tip (Square's
 * amount_money excludes tip), refunds subtract to net, and every total
 * is per currency: summing across currencies would be a made-up number.
 * Deposits are the online-checkout subset whose checkout kind is
 * deposit, shown separately because the balance is still owed in person.
 *
 * Attribution reuses the booking cards' matching: a checkout payment
 * follows its booked event to the ledger row (booking_ref campaign and
 * the attendee's contact tags); a POS payment matches a booking by the
 * buyer email/phone resolved at sync time (latest start within 90 days
 * before to a day after the payment), else the contact directly, else
 * it is unattributed and says so on its own line. Tag totals can double
 * count a payment whose contact carries several tags, same as the
 * booking attribution card; ref totals cannot (one ref per booking).
 *
 * The card exists only for a business with a Square connection or any
 * synced payment rows. A connection whose grant predates PAYMENTS_READ
 * records insufficient_scopes at sync time; the overview carries that
 * through so the card can ask for a reconnect instead of erroring.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  ANALYTICS_WINDOW_DAYS,
  analyticsWindowStart
} from "@/lib/analytics/dashboard-analytics";
import {
  bookingAttendeeEmail,
  bookingAttendeePhone,
  fetchBookingContacts,
  type BookingContactRow
} from "@/lib/analytics/booking-analytics";
import { SQUARE_SYNC_ERROR_INSUFFICIENT_SCOPES } from "@/lib/square/payments-sync";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const REVENUE_SCAN_LIMIT = 5000;
const IN_LIST_CHUNK = 200;
const REVENUE_TAG_LIMIT = 15;
const DAY_MS = 86_400_000;

type RevenuePaymentRow = {
  square_payment_id: string;
  status: string;
  amount_cents: number;
  tip_cents: number;
  refunded_cents: number;
  currency: string;
  buyer_email: string | null;
  buyer_phone: string | null;
  booking_payment_id: string | null;
  created_at_square: string;
};

type RevenueCheckoutRow = {
  id: string;
  kind: string;
  booked_event_id: string | null;
};

type RevenueBookingRow = {
  event_id: string | null;
  attendee_key: string;
  attendee_email: string | null;
  booking_ref: string | null;
  start_at: string;
};

type RevenueConnectionInfo = {
  payments_synced_at: string | null;
  payments_sync_error: string | null;
  needs_reauth: boolean;
};

type RevenueChannelTotals = {
  payments: number;
  grossCents: number;
  refundedCents: number;
  netCents: number;
};

type RevenueCurrencyTotals = RevenueChannelTotals & {
  currency: string;
  tipCents: number;
  online: RevenueChannelTotals;
  inPerson: RevenueChannelTotals;
  deposits: RevenueChannelTotals;
};

export type RevenueAttributionRow = RevenueChannelTotals & {
  label: string;
  currency: string;
};

export type SquareRevenueOverview = {
  windowDays: number;
  clipped: boolean;
  hasConnection: boolean;
  lastSyncedAt: string | null;
  /** The grant cannot list payments; show the reconnect hint. */
  needsReconnect: boolean;
  /** Completed payments in the window, all currencies. */
  paymentCount: number;
  currencies: RevenueCurrencyTotals[];
  byRef: RevenueAttributionRow[];
  byTag: RevenueAttributionRow[];
  /** No campaign ref and no contact tag, per currency. */
  unattributed: RevenueAttributionRow[];
};

function emptyChannel(): RevenueChannelTotals {
  return { payments: 0, grossCents: 0, refundedCents: 0, netCents: 0 };
}

function addPayment(
  channel: RevenueChannelTotals,
  grossCents: number,
  refundedCents: number
): void {
  channel.payments += 1;
  channel.grossCents += grossCents;
  channel.refundedCents += refundedCents;
  channel.netCents += grossCents - refundedCents;
}

type AttributionBucket = RevenueAttributionRow;

function attributionRow(
  buckets: Map<string, AttributionBucket>,
  key: string,
  label: string,
  currency: string,
  grossCents: number,
  refundedCents: number
): void {
  const bucket = buckets.get(key) ?? { label, currency, ...emptyChannel() };
  addPayment(bucket, grossCents, refundedCents);
  buckets.set(key, bucket);
}

const byNet = (a: RevenueAttributionRow, b: RevenueAttributionRow) =>
  b.netCents - a.netCents || b.payments - a.payments || a.label.localeCompare(b.label);

/** Pure: fold the scanned rows into the revenue card's numbers. */
export function buildSquareRevenueOverview(input: {
  payments: RevenuePaymentRow[];
  checkouts: RevenueCheckoutRow[];
  bookings: RevenueBookingRow[];
  contacts: BookingContactRow[];
  connection: RevenueConnectionInfo | null;
  now: Date;
  windowDays: number;
  clipped: boolean;
}): SquareRevenueOverview {
  const windowStartMs = analyticsWindowStart(input.now, input.windowDays).getTime();
  const nowMs = input.now.getTime();
  const payments = input.payments.filter((payment) => {
    if (payment.status !== "COMPLETED") return false;
    const createdMs = Date.parse(payment.created_at_square);
    return Number.isFinite(createdMs) && createdMs >= windowStartMs && createdMs <= nowMs;
  });

  const checkoutById = new Map(input.checkouts.map((row) => [row.id, row]));
  const bookingByEvent = new Map<string, RevenueBookingRow>();
  for (const booking of input.bookings) {
    if (booking.event_id) bookingByEvent.set(booking.event_id, booking);
  }
  const contactByPhone = new Map<string, BookingContactRow>();
  const contactByEmail = new Map<string, BookingContactRow>();
  for (const contact of input.contacts) {
    contactByPhone.set(contact.customer_e164, contact);
    for (const alias of contact.alias_e164s ?? []) contactByPhone.set(alias, contact);
    const email = contact.email?.trim().toLowerCase();
    if (email) contactByEmail.set(email, contact);
  }
  const contactFor = (phone: string | null, email: string | null) =>
    (phone ? contactByPhone.get(phone) : undefined) ??
    (email ? contactByEmail.get(email) : undefined);

  // POS match: the attendee's latest booking starting no earlier than
  // 90 days before the payment and no later than a day after it (paid
  // at the desk, or the day before the visit).
  const bookingForBuyer = (
    email: string | null,
    phone: string | null,
    paymentMs: number
  ): RevenueBookingRow | null => {
    // The buyer may pay from an alias number while the booking carries
    // the contact's primary number (or the reverse): compare resolved
    // contacts, not just the raw channels.
    const buyerContact = contactFor(phone, email);
    let best: RevenueBookingRow | null = null;
    let bestMs = -Infinity;
    for (const booking of input.bookings) {
      const bookingContact = contactFor(
        bookingAttendeePhone(booking),
        bookingAttendeeEmail(booking)
      );
      const matches =
        (email !== null && bookingAttendeeEmail(booking) === email) ||
        (phone !== null && bookingAttendeePhone(booking) === phone) ||
        (buyerContact !== undefined && buyerContact === bookingContact);
      if (!matches) continue;
      const startMs = Date.parse(booking.start_at);
      if (startMs < paymentMs - 90 * DAY_MS || startMs > paymentMs + DAY_MS) continue;
      if (startMs > bestMs) {
        best = booking;
        bestMs = startMs;
      }
    }
    return best;
  };

  const currencies = new Map<string, RevenueCurrencyTotals>();
  const refBuckets = new Map<string, AttributionBucket>();
  const tagBuckets = new Map<string, AttributionBucket>();
  const unattributedBuckets = new Map<string, AttributionBucket>();

  for (const payment of payments) {
    const currency = payment.currency.trim().toUpperCase() || "USD";
    const grossCents = payment.amount_cents + payment.tip_cents;
    const refundedCents = payment.refunded_cents;
    const totals = currencies.get(currency) ?? {
      currency,
      tipCents: 0,
      ...emptyChannel(),
      online: emptyChannel(),
      inPerson: emptyChannel(),
      deposits: emptyChannel()
    };
    addPayment(totals, grossCents, refundedCents);
    totals.tipCents += payment.tip_cents;
    const checkout = payment.booking_payment_id
      ? checkoutById.get(payment.booking_payment_id)
      : undefined;
    const isOnline = payment.booking_payment_id !== null;
    addPayment(isOnline ? totals.online : totals.inPerson, grossCents, refundedCents);
    if (checkout?.kind === "deposit") addPayment(totals.deposits, grossCents, refundedCents);
    currencies.set(currency, totals);

    const buyerEmail = payment.buyer_email?.trim().toLowerCase() || null;
    const buyerPhone = payment.buyer_phone?.trim() || null;
    const paymentMs = Date.parse(payment.created_at_square);
    const booking =
      (checkout?.booked_event_id
        ? bookingByEvent.get(checkout.booked_event_id)
        : undefined) ?? bookingForBuyer(buyerEmail, buyerPhone, paymentMs);
    const contact =
      (booking
        ? contactFor(
            bookingAttendeePhone(booking),
            bookingAttendeeEmail(booking)
          )
        : undefined) ?? contactFor(buyerPhone, buyerEmail);

    const ref = booking?.booking_ref?.trim() || null;
    attributionRow(
      refBuckets,
      `${currency}|${ref ?? ""}`,
      ref ?? "Unattributed",
      currency,
      grossCents,
      refundedCents
    );
    const tags = new Map<string, string>();
    for (const raw of Array.isArray(contact?.tags) ? contact.tags : []) {
      const tag = raw.trim();
      if (tag && !tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag);
    }
    for (const tag of tags.values()) {
      attributionRow(
        tagBuckets,
        `${currency}|${tag.toLowerCase()}`,
        tag,
        currency,
        grossCents,
        refundedCents
      );
    }
    if (!ref && tags.size === 0) {
      attributionRow(
        unattributedBuckets,
        currency,
        "Unattributed",
        currency,
        grossCents,
        refundedCents
      );
    }
  }

  return {
    windowDays: input.windowDays,
    clipped: input.clipped,
    hasConnection: input.connection !== null,
    lastSyncedAt: input.connection?.payments_synced_at ?? null,
    needsReconnect:
      input.connection !== null &&
      (input.connection.needs_reauth ||
        input.connection.payments_sync_error === SQUARE_SYNC_ERROR_INSUFFICIENT_SCOPES),
    paymentCount: payments.length,
    currencies: [...currencies.values()].sort(
      (a, b) => b.grossCents - a.grossCents || a.currency.localeCompare(b.currency)
    ),
    byRef: [...refBuckets.values()].sort(byNet),
    byTag: [...tagBuckets.values()].sort(byNet).slice(0, REVENUE_TAG_LIMIT),
    unattributed: [...unattributedBuckets.values()].sort(byNet)
  };
}

const PAYMENT_COLUMNS =
  "square_payment_id,status,amount_cents,tip_cents,refunded_cents,currency," +
  "buyer_email,buyer_phone,booking_payment_id,created_at_square";

/**
 * Fetch the ledger window plus the attribution joins. Null when the
 * business has no Square connection and no synced payments (the card
 * stays hidden). Throws on a read failure; the analytics page catches
 * and hides the card, matching every other fetcher there.
 */
export async function getSquareRevenueOverview(
  businessId: string,
  opts: { client?: SupabaseClient; now?: Date; windowDays?: number } = {}
): Promise<SquareRevenueOverview | null> {
  const db = opts.client ?? (await createSupabaseServiceClient());
  const now = opts.now ?? new Date();
  const windowDays = opts.windowDays ?? ANALYTICS_WINDOW_DAYS;
  const windowStart = analyticsWindowStart(now, windowDays);
  const limit = REVENUE_SCAN_LIMIT;

  const [connectionRes, paymentsRes] = await Promise.all([
    db
      .from("square_connections")
      .select("payments_synced_at,payments_sync_error,needs_reauth")
      .eq("business_id", businessId)
      .maybeSingle(),
    db
      .from("square_payments")
      .select(PAYMENT_COLUMNS)
      .eq("business_id", businessId)
      .gte("created_at_square", windowStart.toISOString())
      .order("created_at_square", { ascending: false })
      .limit(limit + 1)
  ]);
  if (connectionRes.error) {
    throw new Error(`getSquareRevenueOverview connection: ${connectionRes.error.message}`);
  }
  if (paymentsRes.error) {
    throw new Error(`getSquareRevenueOverview payments: ${paymentsRes.error.message}`);
  }
  const connection = (connectionRes.data as RevenueConnectionInfo | null) ?? null;
  const allPayments = (paymentsRes.data as unknown as RevenuePaymentRow[] | null) ?? [];
  if (!connection && allPayments.length === 0) return null;
  const payments = allPayments.slice(0, limit);
  let clipped = allPayments.length > limit;

  const checkoutIds = [
    ...new Set(
      payments.map((p) => p.booking_payment_id).filter((id): id is string => Boolean(id))
    )
  ];
  const checkouts: RevenueCheckoutRow[] = [];
  for (let i = 0; i < checkoutIds.length; i += IN_LIST_CHUNK) {
    const { data, error } = await db
      .from("square_booking_payments")
      .select("id,kind,booked_event_id")
      .eq("business_id", businessId)
      .in("id", checkoutIds.slice(i, i + IN_LIST_CHUNK));
    if (error) throw new Error(`getSquareRevenueOverview checkouts: ${error.message}`);
    checkouts.push(...((data as RevenueCheckoutRow[] | null) ?? []));
  }

  let bookings: RevenueBookingRow[] = [];
  if (payments.length > 0) {
    const bookingsRes = await db
      .from("calendar_booking_dedupe")
      .select("event_id,attendee_key,attendee_email,booking_ref,start_at")
      .eq("business_id", businessId)
      .not("event_id", "is", null)
      .gte("start_at", new Date(windowStart.getTime() - 90 * DAY_MS).toISOString())
      .lt("start_at", new Date(now.getTime() + 30 * DAY_MS).toISOString())
      .order("start_at", { ascending: false })
      .limit(limit + 1);
    if (bookingsRes.error) {
      throw new Error(`getSquareRevenueOverview bookings: ${bookingsRes.error.message}`);
    }
    const allBookings = (bookingsRes.data as unknown as RevenueBookingRow[] | null) ?? [];
    if (allBookings.length > limit) clipped = true;
    bookings = allBookings.slice(0, limit);

    // A checkout can point at a booking farther out than the window
    // scan above (an advance deposit): fetch those booked events
    // directly so their ref and contact attribution still lands.
    const knownEventIds = new Set(
      bookings.map((booking) => booking.event_id).filter((id): id is string => Boolean(id))
    );
    const missingEventIds = [
      ...new Set(
        checkouts
          .map((checkout) => checkout.booked_event_id)
          .filter((id): id is string => Boolean(id) && !knownEventIds.has(id as string))
      )
    ];
    for (let i = 0; i < missingEventIds.length; i += IN_LIST_CHUNK) {
      const { data, error } = await db
        .from("calendar_booking_dedupe")
        .select("event_id,attendee_key,attendee_email,booking_ref,start_at")
        .eq("business_id", businessId)
        .in("event_id", missingEventIds.slice(i, i + IN_LIST_CHUNK));
      if (error) {
        throw new Error(`getSquareRevenueOverview bookings: ${error.message}`);
      }
      bookings.push(...((data as RevenueBookingRow[] | null) ?? []));
    }
  }

  const phones = [
    ...new Set(
      [
        ...payments.map((p) => p.buyer_phone?.trim() || null),
        ...bookings.map((b) => bookingAttendeePhone(b))
      ].filter((phone): phone is string => Boolean(phone))
    )
  ];
  const emails = [
    ...new Set(
      [
        ...payments.map((p) => p.buyer_email?.trim().toLowerCase() || null),
        ...bookings.map((b) => bookingAttendeeEmail(b))
      ].filter((email): email is string => Boolean(email))
    )
  ];
  const contacts = await fetchBookingContacts(db, businessId, phones, emails);

  return buildSquareRevenueOverview({
    payments,
    checkouts,
    bookings,
    contacts,
    connection,
    now,
    windowDays,
    clipped
  });
}
