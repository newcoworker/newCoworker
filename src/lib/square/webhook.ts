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
 * merchant and the payment matches no checkout row, attribution needs
 * a unique signal: the payment's location_id matching exactly one live
 * connection, or an existing ledger row naming the owning business.
 * With neither, the webhook skips it rather than guess (the sync is
 * equally conservative, so an unattributable shared-merchant POS sale
 * is never ingested into the wrong tenant). Refunds of already-ingested
 * payments always update their owning business, however old the
 * payment is, because the hourly sync only re-lists a one-day overlap.
 */
import { findSquarePaymentForWebhook, setSquarePaymentStatus } from "@/lib/db/square-payments";
import { listSquareConnectionsByMerchant } from "@/lib/db/square-connections";
import {
  listSquarePaymentOwnerBusinessIds,
  upsertSquarePayments
} from "@/lib/db/square-payment-ledger";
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

type LiveConnection = Awaited<ReturnType<typeof listSquareConnectionsByMerchant>>[number];

function liveConnections(rows: LiveConnection[]): LiveConnection[] {
  return rows.filter((row) => row.is_active && row.accessToken.length > 0);
}

/**
 * Businesses a payment event with no checkout row belongs to. A sole
 * live connection owns it when the location agrees (or it has none
 * recorded). On a shared merchant, a location_id matching exactly one
 * live connection attributes it, but only when every live connection
 * has a location recorded: a locationless sibling can see every
 * location, so the match proves nothing while one exists. Failing
 * that, the businesses already holding a ledger row for the payment
 * (usually one) get the update. Empty when nothing attributes it:
 * skip rather than leak across tenants.
 */
async function ledgerPaymentOwners(
  merchantId: string,
  payment: SquarePaymentRecord
): Promise<string[]> {
  const live = liveConnections(await listSquareConnectionsByMerchant(merchantId));
  if (live.length === 1) {
    const only = live[0];
    if (!only.locationId || payment.locationId === only.locationId) {
      return [only.business_id];
    }
    // Location mismatch: never insert this sale, but an existing
    // ledger row (ingested before the location was recorded, say)
    // still gets its update instead of going stale.
    return listSquarePaymentOwnerBusinessIds(payment.id);
  }
  if (payment.locationId && live.every((row) => row.locationId)) {
    const byLocation = live.filter((row) => row.locationId === payment.locationId);
    if (byLocation.length === 1) return [byLocation[0].business_id];
  }
  return listSquarePaymentOwnerBusinessIds(payment.id);
}

/** Ledger write for a payment event; false asks Square to retry. */
async function recordLedgerPayment(
  merchantId: string,
  businessId: string | null,
  payment: SquarePaymentRecord | null
): Promise<boolean> {
  if (!payment) return true;
  try {
    const owners = businessId
      ? [businessId]
      : await ledgerPaymentOwners(merchantId, payment);
    for (const owner of owners) {
      await upsertSquarePayments(owner, [{ ...payment, buyerPhone: null }]);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Ledger refresh for a completed refund: re-read the payment so
 * refunded_cents is Square's cumulative total, not one partial refund.
 * With a checkout row the owning business is known and any live
 * connection on the merchant can re-read the payment. Without one, a
 * sole connection owns it; on a shared merchant every business
 * already holding a ledger row for the payment gets its row refreshed
 * through its own connection, however old the payment is.
 */
async function recordLedgerRefund(
  merchantId: string,
  businessId: string | null,
  paymentId: string
): Promise<boolean> {
  try {
    const live = liveConnections(await listSquareConnectionsByMerchant(merchantId));
    if (businessId) {
      const conn = live.find((row) => row.business_id === businessId) ?? live[0] ?? null;
      if (!conn) return true;
      const { payment } = await getSquarePayment(conn, paymentId);
      if (payment) {
        await upsertSquarePayments(businessId, [{ ...payment, buyerPhone: null }]);
      }
      return true;
    }
    if (live.length === 1) {
      const only = live[0];
      const { payment } = await getSquarePayment(only, paymentId);
      // Same location guard as the payment event: the upsert inserts
      // missing rows, so a refund at another location must not insert
      // that sale (and its buyer identity) after the payment event
      // was rejected for the same mismatch. An existing ledger row
      // for this business is the exception: refresh it in place.
      if (payment) {
        const locationOk =
          !only.locationId || payment.locationId === only.locationId;
        if (
          locationOk ||
          (await listSquarePaymentOwnerBusinessIds(paymentId)).includes(
            only.business_id
          )
        ) {
          await upsertSquarePayments(only.business_id, [
            { ...payment, buyerPhone: null }
          ]);
        }
      }
      return true;
    }
    const owners = await listSquarePaymentOwnerBusinessIds(paymentId);
    for (const owner of owners) {
      const conn = live.find((row) => row.business_id === owner);
      if (!conn) continue;
      const { payment } = await getSquarePayment(conn, paymentId);
      if (payment) {
        await upsertSquarePayments(owner, [{ ...payment, buyerPhone: null }]);
      }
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
