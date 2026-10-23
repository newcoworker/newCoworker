/**
 * Disconnect Square without stranding a checkout.
 *
 * Open payment links are deleted while the token still works, then the
 * pending rows are canceled so the slots open up. Already booked
 * appointments stay. A Square-side revoke does the same per merchant,
 * and a failed revoke call still clears the local grant.
 */
import { logger } from "@/lib/logger";
import { deleteSquarePaymentLink } from "@/lib/square/api";
import { revokeSquareToken } from "@/lib/square/oauth";
import {
  deleteSquareConnection,
  getSquareConnection,
  listSquareConnectionsByMerchant,
  markSquareNeedsReauth
} from "@/lib/db/square-connections";
import {
  cancelOpenSquarePayments,
  listOpenSquarePaymentLinks
} from "@/lib/db/square-payments";

async function dropOpenLinks(businessId: string): Promise<void> {
  const conn = await getSquareConnection(businessId);
  const links = await listOpenSquarePaymentLinks(businessId);
  if (conn && conn.accessToken.length > 0) {
    for (const link of links) {
      try {
        await deleteSquarePaymentLink(conn, link.linkId);
      } catch (err) {
        logger.warn("square disconnect: payment link delete failed", {
          businessId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
  }
  await cancelOpenSquarePayments(businessId);
}

/** Owner clicked Disconnect. The row is removed. */
export async function disconnectSquare(businessId: string): Promise<void> {
  const conn = await getSquareConnection(businessId);
  await dropOpenLinks(businessId);
  if (conn && conn.accessToken.length > 0) {
    await revokeSquareToken(conn.accessToken);
  }
  await deleteSquareConnection(businessId);
}

/**
 * Square told us the merchant revoked the app. Every business that
 * connected that merchant loses the grant. Booked rows stay.
 */
export async function revokeSquareMerchant(merchantId: string): Promise<number> {
  const rows = await listSquareConnectionsByMerchant(merchantId);
  for (const row of rows) {
    try {
      await dropOpenLinks(row.business_id);
    } catch (err) {
      logger.warn("square revoke: could not cancel open checkouts", {
        businessId: row.business_id,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    await markSquareNeedsReauth(row.business_id);
  }
  return rows.length;
}
