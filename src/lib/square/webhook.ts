/**
 * Square webhook events for a connected business.
 *
 * payment.updated / payment.created turn a completed charge into a booking.
 * A failed charge releases the hold. refund.updated records a refund Square
 * finished. oauth.authorization.revoked drops every business that shared
 * that merchant. Anything else is ignored so Square stops retrying it.
 *
 * The same events also feed the square_payments revenue ledger: a payment
 * event carries the full Payment object, so POS sales land on the revenue
 * card within seconds instead of waiting for the hourly sync. A refund
 * event carries only the refund, so the payment is re-read from Square to
 * get the cumulative refunded total. When several businesses share one
 * merchant and the payment matches no checkout row, the webhook cannot
 * tell whose sale it is; the per-connection sync attributes it instead.
 */
import { findSquarePaymentForWebhook, setSquarePaymentStatus } from "@/lib/db/square-payments";
import { listSquareConnectionsByMerchant } from "@/lib/db/square-connections";
import { upsertSquarePayments } from "@/lib/db/square-payment-ledger";
import { getSquarePayment } from "@/lib/square/api";
import { SquareOAuthError } from "@/lib/square/errors";
import { revokeSquareMerchant } from "@/lib/square/disconnect";
import { fulfillSquarePayment } from "@/lib/square/fulfill";
import {
  parseSquarePaymentEvent,
  paymentEventAction,
  type SquarePaymentRecord
} from "@/lib/square/payloads";

export type SquareWebhookOutcome = "ok" | "retry";

/**
 * The one live connection for a merchant, or null when there is none or
 * several businesses share it (attribution would be a guess).
 */
async function soleMerchantConnection(merchantId: string) {
  const rows = await listSquareConnectionsByMerchant(merchantId);
  const live = rows.filter((row) => row.is_active && row.accessToken.length > 0);
  return live.length === 1 ? live[0] : null;
}

/** Ledger write for a payment event; false asks Square to retry. */
async function recordLedgerPayment(
  merchantId: string,
  businessId: string | null,
  payment: SquarePaymentRecord | null
): Promise<boolean> {
  if (!payment) return true;
  try {
    const owner = businessId ?? (await soleMerchantConnection(merchantId))?.business_id ?? null;
    if (!owner) return true;
    await upsertSquarePayments(owner, [{ ...payment, buyerPhone: null }]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ledger refresh for a completed refund: re-read the payment so
 * refunded_cents is Square's cumulative total, not one partial refund.
 */
async function recordLedgerRefund(
  merchantId: string,
  businessId: string | null,
  paymentId: string
): Promise<boolean> {
  try {
    const rows = await listSquareConnectionsByMerchant(merchantId);
    const live = rows.filter((row) => row.is_active && row.accessToken.length > 0);
    const conn = businessId
      ? (live.find((row) => row.business_id === businessId) ?? null)
      : live.length === 1
        ? live[0]
        : null;
    if (!conn) return true;
    const { payment } = await getSquarePayment(conn, paymentId);
    if (payment) {
      await upsertSquarePayments(conn.business_id, [{ ...payment, buyerPhone: null }]);
    }
    return true;
  } catch (err) {
    // A grant that cannot read payments (403) or a payment Square no
    // longer returns (404) will fail every retry the same way; the
    // hourly sync records the scope state for the card instead.
    if (err instanceof SquareOAuthError && (err.status === 403 || err.status === 404)) {
      return true;
    }
    return false;
  }
}

export async function processSquareWebhook(body: unknown): Promise<SquareWebhookOutcome> {
  const event = parseSquarePaymentEvent(body);
  if (!event) return "ok";

  if (event.type === "oauth.authorization.revoked") {
    await revokeSquareMerchant(event.merchantId);
    return "ok";
  }

  if (event.type === "refund.updated") {
    if (event.refundStatus === "COMPLETED" && event.paymentId) {
      const row = await findSquarePaymentForWebhook({
        referenceId: null,
        orderId: null,
        paymentId: event.paymentId
      });
      if (row && row.status !== "refunded" && row.status !== "canceled") {
        await setSquarePaymentStatus(row.id, "refunded", { squarePaymentId: event.paymentId });
      }
      const recorded = await recordLedgerRefund(
        event.merchantId,
        row?.business_id ?? null,
        event.paymentId
      );
      return recorded ? "ok" : "retry";
    }
    return "ok";
  }

  if (event.type !== "payment.updated" && event.type !== "payment.created") return "ok";

  const row = await findSquarePaymentForWebhook({
    referenceId: event.referenceId,
    orderId: event.orderId,
    paymentId: event.paymentId
  });
  if (!row) {
    // Not a booking checkout: an in-person sale (or another app's). The
    // revenue ledger still wants it when the merchant maps to one tenant.
    const recorded = await recordLedgerPayment(event.merchantId, null, event.payment);
    return recorded ? "ok" : "retry";
  }

  const action = paymentEventAction(row.status, event.paymentStatus ?? "");
  if (action === "ignore") {
    const recorded = await recordLedgerPayment(event.merchantId, row.business_id, event.payment);
    return recorded ? "ok" : "retry";
  }
  if (action === "fail") {
    await setSquarePaymentStatus(row.id, "failed", {
      ...(event.paymentId ? { squarePaymentId: event.paymentId } : {})
    });
    const recorded = await recordLedgerPayment(event.merchantId, row.business_id, event.payment);
    return recorded ? "ok" : "retry";
  }

  const outcome = await fulfillSquarePayment(row, event.paymentId);
  if (outcome.kind === "retry") return "retry";
  const recorded = await recordLedgerPayment(event.merchantId, row.business_id, event.payment);
  return recorded ? "ok" : "retry";
}
