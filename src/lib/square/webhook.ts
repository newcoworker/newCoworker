/**
 * Square webhook events for a connected business.
 *
 * payment.updated / payment.created turn a completed charge into a booking.
 * A failed charge releases the hold. refund.updated records a refund Square
 * finished. oauth.authorization.revoked drops every business that shared
 * that merchant. Anything else is ignored so Square stops retrying it.
 */
import { findSquarePaymentForWebhook, setSquarePaymentStatus } from "@/lib/db/square-payments";
import { revokeSquareMerchant } from "@/lib/square/disconnect";
import { fulfillSquarePayment } from "@/lib/square/fulfill";
import { parseSquarePaymentEvent, paymentEventAction } from "@/lib/square/payloads";

export type SquareWebhookOutcome = "ok" | "retry";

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
    }
    return "ok";
  }

  if (event.type !== "payment.updated" && event.type !== "payment.created") return "ok";

  const row = await findSquarePaymentForWebhook({
    referenceId: event.referenceId,
    orderId: event.orderId,
    paymentId: event.paymentId
  });
  if (!row) return "ok";

  const action = paymentEventAction(row.status, event.paymentStatus ?? "");
  if (action === "ignore") return "ok";
  if (action === "fail") {
    await setSquarePaymentStatus(row.id, "failed", {
      ...(event.paymentId ? { squarePaymentId: event.paymentId } : {})
    });
    return "ok";
  }

  const outcome = await fulfillSquarePayment(row, event.paymentId);
  return outcome.kind === "retry" ? "retry" : "ok";
}
