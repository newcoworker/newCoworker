/**
 * Location busy versus a staff member's own calendar.
 *
 * The booking account (and the shared write calendar) is the room. A
 * connected account stored on a staff resource blocks only that person.
 * Imported lazily from the calendar core so this file can sit under the
 * booking page without a load-time cycle.
 */

import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import { getCaldavBusyBlocks } from "@/lib/calendar-tools/caldav";
import { readSelectedBusyByRef } from "@/lib/calendar-tools/busy-source-read";
import { mergeSetmoreBusy } from "@/lib/setmore/busy";
import type { Interval, RefBusy } from "@/lib/booking-page/capacity";

const PAGE_PROVIDERS = new Set(["google", "microsoft", "caldav"]);

export async function loadStaffCalendarPartition(
  businessId: string,
  windowStart: Date,
  windowEnd: Date
): Promise<{ locationBusy: Interval[]; byRef: RefBusy[] } | null> {
  const conn = await resolveCalendarConnection(businessId);
  if (!conn || !PAGE_PROVIDERS.has(conn.provider)) return null;

  let location: { busy: Interval[]; complete: boolean } | null = null;
  if (conn.provider === "caldav") {
    const res = await getCaldavBusyBlocks(businessId, windowStart, windowEnd);
    if (!res.ok) return null;
    location = await mergeSetmoreBusy(
      businessId,
      { busy: res.busy, complete: true },
      windowStart,
      windowEnd
    );
  } else {
    const { getWorkspaceBusyBlocks } = await import("@/lib/calendar-tools/handlers");
    const workspace = await getWorkspaceBusyBlocks(businessId, conn, windowStart, windowEnd, {
      skipSelectedSources: true
    });
    if (!workspace) return null;
    location = await mergeSetmoreBusy(businessId, workspace, windowStart, windowEnd);
  }
  if (!location.complete) return null;
  const byRef = await readSelectedBusyByRef(businessId, conn, windowStart, windowEnd);
  return { locationBusy: location.busy, byRef };
}
