/**
 * Start a Square checkout for a public booking, or report that this
 * business cannot collect yet.
 *
 * The appointment is not written here. The row holds the slot, and the
 * webhook writes the booking after Square says the payment completed.
 */
import { logger } from "@/lib/logger";
import { getSquareAppConfig, SQUARE_CHECKOUT_HOLD_MS } from "@/lib/square/config";
import { SquareOAuthError } from "@/lib/square/errors";
import { createSquarePaymentLink, upsertSquareCustomer } from "@/lib/square/api";
import type { SquareBookingIntent, SquarePaymentKind } from "@/lib/db/square-payments";
import {
  insertSquarePayment,
  saveSquareCheckoutLink,
  setSquarePaymentStatus
} from "@/lib/db/square-payments";
import { getActiveSquareConnection } from "@/lib/db/square-connections";

export async function squareCanCollect(businessId: string): Promise<boolean> {
  const conn = await getActiveSquareConnection(businessId);
  return !!conn && conn.locationId.length > 0;
}

export type SquareCheckoutInput = {
  businessId: string;
  meetingTypeId: string | null;
  kind: SquarePaymentKind;
  amountCents: number | null;
  currency: string;
  title: string;
  catalogObjectId: string | null;
  startAt: string;
  startLocal: string | null;
  name: string;
  email: string;
  phone: string;
  intent: SquareBookingIntent;
};

export type SquareCheckoutResult =
  | { ok: true; checkoutUrl: string }
  | { ok: false; detail: "payment_required" | "booking_failed" };

export async function beginSquareBookingCheckout(
  input: SquareCheckoutInput
): Promise<SquareCheckoutResult> {
  const conn = await getActiveSquareConnection(input.businessId);
  if (!conn || conn.locationId.length === 0) return { ok: false, detail: "payment_required" };
  if (
    input.amountCents === null ||
    !Number.isInteger(input.amountCents) ||
    input.amountCents < 50 ||
    input.amountCents > 5_000_000
  ) {
    return { ok: false, detail: "payment_required" };
  }
  const amountCents = input.amountCents;

  let config;
  try {
    config = getSquareAppConfig();
  } catch (err) {
    logger.warn("square checkout: application credentials missing", {
      businessId: input.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { ok: false, detail: "booking_failed" };
  }

  const inserted = await insertSquarePayment({
    businessId: input.businessId,
    meetingTypeId: input.meetingTypeId,
    kind: input.kind,
    amountCents,
    currency: input.currency,
    startAt: input.startAt,
    startLocal: input.startLocal,
    attendeeEmail: input.email,
    catalogObjectId: input.catalogObjectId,
    intent: input.intent,
    expiresAt: new Date(Date.now() + SQUARE_CHECKOUT_HOLD_MS)
  });
  if (inserted.row.checkout_url && Date.parse(inserted.row.expires_at) > Date.now()) {
    return { ok: true, checkoutUrl: inserted.row.checkout_url };
  }
  // An expired pending row must not be sent back to Square under its old
  // idempotency key: Square would return the stale link and the slot
  // would stay occupied. insertSquarePayment retires that row first.
  // Reaching here means the row is still the expired one.
  if (Date.parse(inserted.row.expires_at) <= Date.now()) {
    logger.warn("square checkout: expired pending checkout still holds the slot", {
      businessId: input.businessId,
      paymentId: inserted.row.id
    });
    return { ok: false, detail: "booking_failed" };
  }

  try {
    const customerId = await upsertSquareCustomer(conn, {
      name: input.name,
      email: input.email,
      phone: input.phone,
      idempotencyKey: `c-${inserted.row.id}`
    });
    const appBase = config.redirectUri.replace(/\/api\/integrations\/square\/callback$/, "");
    const link = await createSquarePaymentLink(conn, {
      idempotencyKey: inserted.row.id,
      amountCents,
      currency: input.currency,
      title: input.title,
      kind: input.kind,
      catalogObjectId: input.catalogObjectId,
      redirectUrl: `${appBase}/book/payment/${inserted.row.resume_token}`,
      referenceId: inserted.row.id,
      customerId
    });
    await saveSquareCheckoutLink(inserted.row.id, {
      url: link.url,
      linkId: link.id,
      orderId: link.orderId,
      customerId
    });
    return { ok: true, checkoutUrl: link.url };
  } catch (err) {
    logger.warn("square checkout: payment link failed", {
      businessId: input.businessId,
      paymentId: inserted.row.id,
      error: err instanceof SquareOAuthError ? err.message : err instanceof Error ? err.message : String(err)
    });
    try {
      await setSquarePaymentStatus(inserted.row.id, "failed");
    } catch (markErr) {
      logger.warn("square checkout: could not mark the payment failed", {
        businessId: input.businessId,
        error: markErr instanceof Error ? markErr.message : String(markErr)
      });
    }
    return { ok: false, detail: "booking_failed" };
  }
}
