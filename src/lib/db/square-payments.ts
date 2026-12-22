/**
 * Square checkout rows (`square_booking_payments`).
 *
 * A pending row is the hold on a slot. The public page lists those starts
 * as busy. The webhook claims the row, then the booking write confirms it.
 * Service-role only.
 */
import { randomBytes } from "node:crypto";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { holdIsActive, isUuid } from "@/lib/square/payloads";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type SquarePaymentStatus =
  | "pending"
  | "fulfilling"
  | "booked"
  | "failed"
  | "canceled"
  | "needs_refund"
  | "refunded";

export type SquarePaymentKind = "full" | "deposit";

export type SquareBookingIntent = {
  token: string;
  startIso: string;
  durationMinutes: number;
  name: string;
  phone: string;
  email: string;
  note?: string;
  intakeAnswers?: unknown;
  notifyEarlier?: boolean;
  visitorTimeZone?: string | null;
  locale?: string | null;
  meetingTypeSlug?: string | null;
  /** Sanitized campaign attribution, carried through payment to the stamp. */
  bookingRef?: string | null;
  /** Tracked SMS short code (?l=), resolved to a link id at fulfillment. */
  bookingLinkCode?: string | null;
};

export type SquarePaymentRow = {
  id: string;
  business_id: string;
  resume_token: string;
  meeting_type_id: string | null;
  kind: SquarePaymentKind;
  amount_cents: number;
  currency: string;
  status: SquarePaymentStatus;
  start_at: string;
  start_local: string | null;
  attendee_email: string;
  square_payment_id: string | null;
  square_order_id: string | null;
  square_payment_link_id: string | null;
  checkout_url: string | null;
  square_customer_id: string | null;
  catalog_object_id: string | null;
  intent: SquareBookingIntent;
  expires_at: string;
  paid_at: string | null;
  booked_event_id: string | null;
  manage_link: string | null;
  created_at: string;
  updated_at: string;
};

const ALL_COLUMNS =
  "id,business_id,resume_token,meeting_type_id,kind,amount_cents,currency,status," +
  "start_at,start_local,attendee_email,square_payment_id,square_order_id," +
  "square_payment_link_id,checkout_url,square_customer_id,catalog_object_id,intent," +
  "expires_at,paid_at,booked_event_id,manage_link,created_at,updated_at";

export function parseSquareBookingIntent(value: unknown): SquareBookingIntent | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.token !== "string" || row.token.length === 0) return null;
  if (typeof row.startIso !== "string" || row.startIso.length === 0) return null;
  if (typeof row.durationMinutes !== "number" || !Number.isInteger(row.durationMinutes)) return null;
  if (typeof row.name !== "string" || typeof row.email !== "string" || typeof row.phone !== "string") {
    return null;
  }
  return {
    token: row.token,
    startIso: row.startIso,
    durationMinutes: row.durationMinutes,
    name: row.name,
    phone: row.phone,
    email: row.email,
    ...(typeof row.note === "string" ? { note: row.note } : {}),
    ...(row.intakeAnswers !== undefined ? { intakeAnswers: row.intakeAnswers } : {}),
    ...(typeof row.notifyEarlier === "boolean" ? { notifyEarlier: row.notifyEarlier } : {}),
    ...(typeof row.visitorTimeZone === "string" || row.visitorTimeZone === null
      ? { visitorTimeZone: row.visitorTimeZone as string | null }
      : {}),
    ...(typeof row.locale === "string" || row.locale === null
      ? { locale: row.locale as string | null }
      : {}),
    ...(typeof row.meetingTypeSlug === "string" || row.meetingTypeSlug === null
      ? { meetingTypeSlug: row.meetingTypeSlug as string | null }
      : {}),
    ...(typeof row.bookingRef === "string" ? { bookingRef: row.bookingRef } : {}),
    ...(typeof row.bookingLinkCode === "string"
      ? { bookingLinkCode: row.bookingLinkCode }
      : {})
  };
}

function asPaymentRow(data: unknown): SquarePaymentRow {
  const row = data as SquarePaymentRow;
  const intent = parseSquareBookingIntent(row.intent);
  if (!intent) throw new Error("square payment intent is unreadable");
  return { ...row, intent };
}

export type NewSquarePayment = {
  businessId: string;
  meetingTypeId: string | null;
  kind: SquarePaymentKind;
  amountCents: number;
  currency: string;
  startAt: string;
  startLocal: string | null;
  attendeeEmail: string;
  catalogObjectId: string | null;
  intent: SquareBookingIntent;
  expiresAt: Date;
};

function pendingCheckoutExpired(row: SquarePaymentRow, now = Date.now()): boolean {
  return row.status === "pending" && Date.parse(row.expires_at) <= now;
}

/**
 * Move an expired pending row off the open-slot unique index. A fulfill
 * in flight (or a row whose expiry changed) is left alone. True only when
 * this update changed the row.
 */
async function retireExpiredPendingSquarePayment(
  id: string,
  expiresAt: string,
  client: SupabaseClient
): Promise<boolean> {
  const { data, error } = await client
    .from("square_booking_payments")
    .update({ status: "canceled", updated_at: new Date().toISOString() })
    .eq("id", id)
    .eq("status", "pending")
    .eq("expires_at", expiresAt)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`retireExpiredPendingSquarePayment: ${error.message}`);
  return data != null;
}

/**
 * Reuse an open checkout row after a slot collision. A visitor who returns
 * through a tagged ?ref= / ?l= link and pays the reused checkout would
 * otherwise lose the later visit's attribution, so a still-pending row
 * takes the newer non-empty attribution fields (existing ones are kept
 * when the new visit omits them). Attribution is decoration: a failed or
 * raced update returns the row as found rather than failing checkout.
 * The update must not touch updated_at: fulfillment claims the row with
 * a compare-and-swap on updated_at, and a missed claim is treated as
 * "wait" (the webhook still returns 200, so Square never retries), so
 * bumping it here could strand a payment that lands during reuse. No
 * DB trigger bumps updated_at on this table, so omitting it is enough.
 */
async function reuseOpenSquarePayment(
  existing: SquarePaymentRow,
  input: NewSquarePayment,
  db: SupabaseClient
): Promise<{ row: SquarePaymentRow; reused: boolean }> {
  const bookingRef = input.intent.bookingRef ?? existing.intent.bookingRef ?? null;
  const bookingLinkCode =
    input.intent.bookingLinkCode ?? existing.intent.bookingLinkCode ?? null;
  const unchanged =
    bookingRef === (existing.intent.bookingRef ?? null) &&
    bookingLinkCode === (existing.intent.bookingLinkCode ?? null);
  if (existing.status !== "pending" || unchanged) return { row: existing, reused: true };
  const { data, error } = await db
    .from("square_booking_payments")
    .update({ intent: { ...existing.intent, bookingRef, bookingLinkCode } })
    .eq("id", existing.id)
    .eq("status", "pending")
    .select(ALL_COLUMNS)
    .maybeSingle();
  if (error || !data) return { row: existing, reused: true };
  return { row: asPaymentRow(data), reused: true };
}

export async function insertSquarePayment(
  input: NewSquarePayment,
  client?: SupabaseClient,
  attempt = 0
): Promise<{ row: SquarePaymentRow; reused: boolean }> {
  const db = client ?? (await createSupabaseServiceClient());
  const email = input.attendeeEmail.trim().toLowerCase();
  const { data, error } = await db
    .from("square_booking_payments")
    .insert({
      business_id: input.businessId,
      resume_token: randomBytes(24).toString("base64url"),
      meeting_type_id: input.meetingTypeId,
      kind: input.kind,
      amount_cents: input.amountCents,
      currency: input.currency,
      status: "pending",
      start_at: input.startAt,
      start_local: input.startLocal,
      attendee_email: email,
      catalog_object_id: input.catalogObjectId,
      intent: input.intent,
      expires_at: input.expiresAt.toISOString()
    })
    .select(ALL_COLUMNS)
    .single();
  if (!error) return { row: asPaymentRow(data), reused: false };
  if ((error as { code?: string }).code !== "23505") {
    throw new Error(`insertSquarePayment: ${error.message}`);
  }
  const existing = await findOpenSquarePayment(input.businessId, email, input.startAt, db);
  if (!existing) throw new Error("insertSquarePayment: open checkout row was not readable");
  if (pendingCheckoutExpired(existing)) {
    // One retry. A second expired collision means the row would not leave
    // the unique index, so a fresh checkout cannot start.
    if (attempt >= 1) {
      throw new Error("insertSquarePayment: expired checkout could not be retired");
    }
    const retired = await retireExpiredPendingSquarePayment(existing.id, existing.expires_at, db);
    if (!retired) {
      const again = await findOpenSquarePayment(input.businessId, email, input.startAt, db);
      if (again && !pendingCheckoutExpired(again)) {
        return reuseOpenSquarePayment(again, input, db);
      }
      if (again) throw new Error("insertSquarePayment: expired checkout could not be retired");
    }
    return insertSquarePayment(input, db, attempt + 1);
  }
  return reuseOpenSquarePayment(existing, input, db);
}

async function findOpenSquarePayment(
  businessId: string,
  email: string,
  startAt: string,
  client: SupabaseClient
): Promise<SquarePaymentRow | null> {
  const { data, error } = await client
    .from("square_booking_payments")
    .select(ALL_COLUMNS)
    .eq("business_id", businessId)
    .eq("attendee_email", email.trim().toLowerCase())
    .eq("start_at", startAt)
    .in("status", ["pending", "fulfilling"])
    .maybeSingle();
  if (error) throw new Error(`findOpenSquarePayment: ${error.message}`);
  if (!data) return null;
  return asPaymentRow(data);
}

export async function getSquarePaymentByResume(
  resumeToken: string,
  client?: SupabaseClient
): Promise<SquarePaymentRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("square_booking_payments")
    .select(ALL_COLUMNS)
    .eq("resume_token", resumeToken)
    .maybeSingle();
  if (error) throw new Error(`getSquarePaymentByResume: ${error.message}`);
  if (!data) return null;
  return asPaymentRow(data);
}

async function getSquarePaymentById(
  id: string,
  client?: SupabaseClient
): Promise<SquarePaymentRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("square_booking_payments")
    .select(ALL_COLUMNS)
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(`getSquarePaymentById: ${error.message}`);
  if (!data) return null;
  return asPaymentRow(data);
}

export async function findSquarePaymentForWebhook(
  keys: { referenceId: string | null; orderId: string | null; paymentId: string | null },
  client?: SupabaseClient
): Promise<SquarePaymentRow | null> {
  if (keys.referenceId && isUuid(keys.referenceId)) {
    const byId = await getSquarePaymentById(keys.referenceId, client);
    if (byId) return byId;
  }
  const db = client ?? (await createSupabaseServiceClient());
  if (keys.orderId) {
    const { data, error } = await db
      .from("square_booking_payments")
      .select(ALL_COLUMNS)
      .eq("square_order_id", keys.orderId)
      .maybeSingle();
    if (error) throw new Error(`findSquarePaymentForWebhook: ${error.message}`);
    if (data) return asPaymentRow(data);
  }
  if (keys.paymentId) {
    const { data, error } = await db
      .from("square_booking_payments")
      .select(ALL_COLUMNS)
      .eq("square_payment_id", keys.paymentId)
      .maybeSingle();
    if (error) throw new Error(`findSquarePaymentForWebhook: ${error.message}`);
    if (data) return asPaymentRow(data);
  }
  return null;
}

export async function saveSquareCheckoutLink(
  id: string,
  link: { url: string; linkId: string; orderId: string | null; customerId: string | null },
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("square_booking_payments")
    .update({
      checkout_url: link.url,
      square_payment_link_id: link.linkId,
      square_order_id: link.orderId,
      square_customer_id: link.customerId,
      updated_at: new Date().toISOString()
    })
    .eq("id", id);
  if (error) throw new Error(`saveSquareCheckoutLink: ${error.message}`);
}

export async function setSquarePaymentStatus(
  id: string,
  status: SquarePaymentStatus,
  extra: {
    squarePaymentId?: string | null;
    paidAt?: string | null;
    bookedEventId?: string | null;
    manageLink?: string | null;
  } = {},
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("square_booking_payments")
    .update({
      status,
      updated_at: new Date().toISOString(),
      ...(extra.squarePaymentId !== undefined ? { square_payment_id: extra.squarePaymentId } : {}),
      ...(extra.paidAt !== undefined ? { paid_at: extra.paidAt } : {}),
      ...(extra.bookedEventId !== undefined ? { booked_event_id: extra.bookedEventId } : {}),
      ...(extra.manageLink !== undefined ? { manage_link: extra.manageLink } : {})
    })
    .eq("id", id);
  if (error) throw new Error(`setSquarePaymentStatus: ${error.message}`);
}

/**
 * Move a pending, failed, canceled, or stale fulfilling row to fulfilling.
 * A fresh fulfilling row belongs to a webhook that is still working: wait.
 * Failed and canceled rows are reopened because the Square link can still
 * be paid after we closed the row.
 */
export async function claimSquarePaymentFulfillment(
  id: string,
  now = Date.now(),
  client?: SupabaseClient
): Promise<{ decision: "claim" | "already" | "wait" | "ignore"; row: SquarePaymentRow | null }> {
  const row = await getSquarePaymentById(id, client);
  if (!row) return { decision: "ignore", row: null };
  if (row.status === "booked" || row.status === "refunded" || row.status === "needs_refund") {
    return { decision: "already", row };
  }
  if (
    row.status === "fulfilling" &&
    now - Date.parse(row.updated_at) < 2 * 60 * 1000
  ) {
    return { decision: "wait", row };
  }
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("square_booking_payments")
    .update({ status: "fulfilling", updated_at: new Date(now).toISOString() })
    .eq("id", id)
    .eq("updated_at", row.updated_at)
    .select(ALL_COLUMNS)
    .maybeSingle();
  if (error) throw new Error(`claimSquarePaymentFulfillment: ${error.message}`);
  if (!data) return { decision: "wait", row };
  return { decision: "claim", row: asPaymentRow(data) };
}

export async function listPendingSquareHoldStarts(
  businessId: string,
  fromIso: string,
  toIso: string,
  excludePaymentId?: string,
  now = Date.now(),
  client?: SupabaseClient
): Promise<Date[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("square_booking_payments")
    .select("id,start_at,status,expires_at")
    .eq("business_id", businessId)
    .in("status", ["pending", "fulfilling"])
    .gte("start_at", fromIso)
    .lt("start_at", toIso);
  if (error) throw new Error(`listPendingSquareHoldStarts: ${error.message}`);
  const rows = (data ?? []) as Array<{
    id: string;
    start_at: string;
    status: string;
    expires_at: string;
  }>;
  return rows
    .filter(
      (row) =>
        row.id !== excludePaymentId && holdIsActive(row.status, Date.parse(row.expires_at), now)
    )
    .map((row) => new Date(row.start_at));
}

export async function listOpenSquarePaymentLinks(
  businessId: string,
  client?: SupabaseClient
): Promise<Array<{ id: string; linkId: string }>> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("square_booking_payments")
    .select("id,square_payment_link_id")
    .eq("business_id", businessId)
    .in("status", ["pending", "fulfilling"]);
  if (error) throw new Error(`listOpenSquarePaymentLinks: ${error.message}`);
  return ((data ?? []) as Array<{ id: string; square_payment_link_id: string | null }>)
    .filter((row) => typeof row.square_payment_link_id === "string" && row.square_payment_link_id.length > 0)
    .map((row) => ({ id: row.id, linkId: row.square_payment_link_id as string }));
}

export async function cancelOpenSquarePayments(
  businessId: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("square_booking_payments")
    .update({ status: "canceled", updated_at: new Date().toISOString() })
    .eq("business_id", businessId)
    .in("status", ["pending", "fulfilling"]);
  if (error) throw new Error(`cancelOpenSquarePayments: ${error.message}`);
}
