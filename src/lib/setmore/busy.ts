/**
 * Fold stored Setmore appointments into a scheduler busy read.
 *
 * A failed read marks the answer incomplete so an unread appointment cannot
 * become an open slot. Cancelled rows are already excluded by the query.
 */
import { getSetmoreConnection } from "@/lib/db/setmore-connections";
import { listSetmoreBusyAppointments } from "@/lib/setmore/client";
import { listSetmoreBusyBlocks } from "@/lib/setmore/db";
import { isSetmoreProEnabled } from "@/lib/setmore/flag";
import { logger } from "@/lib/logger";

type BusyRead = {
  busy: Array<{ start: Date; end: Date }>;
  complete: boolean;
};

export async function mergeSetmoreBusy(
  businessId: string,
  base: BusyRead,
  windowStart: Date,
  windowEnd: Date
): Promise<BusyRead> {
  try {
    const extra = await listSetmoreBusyBlocks(businessId, windowStart, windowEnd);
    let busy = base.busy.concat(extra.blocks);
    let complete = base.complete && extra.complete;
    if (isSetmoreProEnabled()) {
      try {
        const conn = await getSetmoreConnection(businessId);
        if (conn?.is_active) {
          const live = await listSetmoreBusyAppointments(conn, windowStart, windowEnd);
          busy = busy.concat(live);
        }
      } catch (err) {
        logger.warn("setmore live busy read failed", {
          businessId,
          error: err instanceof Error ? err.message : String(err)
        });
        complete = false;
      }
    }
    return { busy, complete };
  } catch (err) {
    logger.warn("setmore busy read failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { busy: base.busy, complete: false };
  }
}
