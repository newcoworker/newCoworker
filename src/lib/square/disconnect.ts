/**
 * Disconnect Square without stranding a checkout.
 *
 * Open payment links are deleted while the token still works, then the
 * pending rows are canceled so the slots open up. Already booked
 * appointments stay. A Square-side revoke does the same per merchant,
 * and a failed revoke call still clears the local grant.
 *
 * Square's RevokeToken cancels every access token for that merchant and
 * this application, then emits oauth.authorization.revoked. That webhook
 * clears every business sharing the merchant. An owner disconnect revokes
 * only when this business is the last local grant.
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

/**
 * True when another business still has this Square merchant connected.
 * A failed lookup is treated as shared so we do not revoke the sibling.
 */
async function siblingSharesMerchant(businessId: string, merchantId: string): Promise<boolean> {
  try {
    const rows = await listSquareConnectionsByMerchant(merchantId);
    return rows.some((row) => row.business_id !== businessId);
  } catch (err) {
    logger.warn("square disconnect: could not check other businesses on this merchant", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return true;
  }
}

/** Owner clicked Disconnect. The row is removed. */
export async function disconnectSquare(businessId: string): Promise<void> {
  const conn = await getSquareConnection(businessId);
  await dropOpenLinks(businessId);
  if (conn && conn.accessToken.length > 0) {
    const shared = await siblingSharesMerchant(businessId, conn.merchant_id);
    if (!shared) await revokeSquareToken(conn.accessToken);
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
