/**
 * Fold stored Setmore appointments into a scheduler busy read.
 *
 * A failed read marks the answer incomplete so an unread appointment cannot
 * become an open slot. Cancelled rows are already excluded by the query.
 */
import { listSetmoreBusyBlocks } from "@/lib/setmore/db";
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
    return {
      busy: base.busy.concat(extra.blocks),
      complete: base.complete && extra.complete
    };
  } catch (err) {
    logger.warn("setmore busy read failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { busy: base.busy, complete: false };
  }
}
