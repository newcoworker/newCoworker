/**
 * Turn a completed Square payment into a booking.
 *
 * The claim is the lock: two webhook deliveries cannot both write the
 * appointment. If the slot is gone by the time the money lands, the
 * charge is refunded and the row says so. A refund that cannot be sent
 * (the grant is already dead) stays needs_refund for the owner to finish
 * in Square.
 */
import { logger } from "@/lib/logger";
import { refundSquarePayment } from "@/lib/square/api";
import { SquareOAuthError } from "@/lib/square/errors";
import { getActiveSquareConnection } from "@/lib/db/square-connections";
import {
  claimSquarePaymentFulfillment,
  parseSquareBookingIntent,
  setSquarePaymentStatus,
  type SquarePaymentRow
} from "@/lib/db/square-payments";
import { submitPaidSquareBooking } from "@/lib/booking-page/service";

export type FulfillOutcome =
  | { kind: "booked" }
  | { kind: "already" }
  | { kind: "wait" }
  | { kind: "refunded" }
  | { kind: "retry" }
  | { kind: "ignored" };

async function refundUnbooked(row: SquarePaymentRow, squarePaymentId: string): Promise<void> {
  const conn = await getActiveSquareConnection(row.business_id);
  if (!conn) {
    await setSquarePaymentStatus(row.id, "needs_refund", { squarePaymentId });
    return;
  }
  try {
    await refundSquarePayment(conn, {
      paymentId: squarePaymentId,
      amountCents: row.amount_cents,
      currency: row.currency,
      idempotencyKey: `r-${row.id}`
    });
    await setSquarePaymentStatus(row.id, "refunded", { squarePaymentId });
  } catch (err) {
    logger.warn("square fulfill: refund failed", {
      businessId: row.business_id,
      paymentId: row.id,
      error: err instanceof SquareOAuthError ? err.message : err instanceof Error ? err.message : String(err)
    });
    await setSquarePaymentStatus(row.id, "needs_refund", { squarePaymentId });
  }
}

export async function fulfillSquarePayment(
  row: SquarePaymentRow,
  squarePaymentId: string | null
): Promise<FulfillOutcome> {
  const claimed = await claimSquarePaymentFulfillment(row.id);
  if (claimed.decision === "already") return { kind: "already" };
  if (claimed.decision === "wait") return { kind: "wait" };
  if (claimed.decision === "ignore" || !claimed.row) return { kind: "ignored" };

  const intent = parseSquareBookingIntent(claimed.row.intent);
  if (!intent) {
    await setSquarePaymentStatus(row.id, "failed", { squarePaymentId });
    return { kind: "ignored" };
  }

  let booked;
  try {
    booked = await submitPaidSquareBooking(intent.token, intent, row.id);
  } catch (err) {
    logger.warn("square fulfill: booking write threw", {
      businessId: row.business_id,
      paymentId: row.id,
      error: err instanceof Error ? err.message : String(err)
    });
    await setSquarePaymentStatus(row.id, "pending", { squarePaymentId });
    return { kind: "retry" };
  }

  if (booked.ok && !booked.paymentPending) {
    await setSquarePaymentStatus(row.id, "booked", {
      squarePaymentId,
      paidAt: new Date().toISOString(),
      bookedEventId: null,
      manageLink: booked.manageLink
    });
    return { kind: "booked" };
  }

  if (!booked.ok && (booked.detail === "slot_taken" || booked.detail === "already_booked")) {
    if (squarePaymentId) {
      await refundUnbooked(claimed.row, squarePaymentId);
      return { kind: "refunded" };
    }
    await setSquarePaymentStatus(row.id, "needs_refund");
    return { kind: "refunded" };
  }

  logger.warn("square fulfill: booking was not confirmed", {
    businessId: row.business_id,
    paymentId: row.id,
    detail: booked.ok ? "pending" : booked.detail
  });
  await setSquarePaymentStatus(row.id, "pending", { squarePaymentId });
  return { kind: "retry" };
}
