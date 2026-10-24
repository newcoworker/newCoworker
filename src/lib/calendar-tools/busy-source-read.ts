/**
 * Busy time from accounts the owner checked, read with each account's
 * own token.
 *
 * The booking connection's read (primary and the shared write calendar)
 * stays where it is. This only adds the main calendar of each OTHER
 * selected account. A failure here marks the merged answer incomplete.
 * It does not discard the booking account's blocks.
 */
import { graphTimeIso } from "@/lib/ai-flows/calendar-poll";
import { getCaldavBusyBlocks } from "@/lib/calendar-tools/caldav";
import { freeBusyCalendarWarnings, type FreeBusyCalendarEntry } from "@/lib/calendar-tools/busy-calendars";
import { readGoogleOutOfOfficeBusy } from "@/lib/calendar-tools/google-ooo";
import {
  GRAPH_FREE_SHOW_AS,
  isProviderRejection,
  readCalendarViewBusy
} from "@/lib/calendar-tools/graph-calendar-view";
import {
  listSelectedBusyConnections,
  type SelectedBusyConnection
} from "@/lib/calendar-tools/busy-source-store";
import type { WorkspaceBusyRead } from "@/lib/calendar-tools/workspace-busy";
import { getBusinessTimezone } from "@/lib/db/businesses";
import { logger } from "@/lib/logger";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";

type BookingLink = {
  provider: string;
  connectionId: string;
  providerConfigKey: string;
};

async function businessTimeZone(businessId: string): Promise<string> {
  try {
    const zone = (await getBusinessTimezone(businessId)) ?? "UTC";
    Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

async function readGooglePrimaryBusy(
  businessId: string,
  link: SelectedBusyConnection,
  windowStart: Date,
  windowEnd: Date
): Promise<WorkspaceBusyRead | null> {
  const conn = { connectionId: link.connectionId, providerConfigKey: link.providerConfigKey };
  const timeZone = await businessTimeZone(businessId);
  const [res, ooo] = await Promise.all([
    workspaceProxyForBusiness(businessId, conn, {
      endpoint: "/calendar/v3/freeBusy",
      method: "POST",
      data: {
        timeMin: windowStart.toISOString(),
        timeMax: windowEnd.toISOString(),
        items: [{ id: "primary" }]
      }
    }),
    readGoogleOutOfOfficeBusy(businessId, conn, "primary", windowStart, windowEnd, timeZone).catch(
      (err) => {
        logger.warn("selected account out-of-office read failed", {
          businessId,
          ref: link.ref,
          error: err instanceof Error ? err.message : String(err)
        });
        return null;
      }
    )
  ]);
  if (!res) return null;
  const data = (res.data ?? null) as { calendars?: Record<string, FreeBusyCalendarEntry> } | null;
  const warnings = freeBusyCalendarWarnings(data?.calendars, ["primary"]);
  const blocks = Object.values(data?.calendars ?? {}).flatMap((calendar) => calendar.busy ?? []);
  const busy = blocks.map((block) => ({ start: new Date(block.start), end: new Date(block.end) }));
  if (!ooo) return { busy, complete: false };
  if (warnings.length > 0) {
    logger.warn("selected account freeBusy could not read primary", { businessId, ref: link.ref, warnings });
  }
  busy.push(...ooo.busy);
  return { busy, complete: warnings.length === 0 && ooo.complete };
}

async function readMicrosoftPrimaryBusy(
  businessId: string,
  link: SelectedBusyConnection,
  windowStart: Date,
  windowEnd: Date
): Promise<WorkspaceBusyRead | null> {
  const conn = { connectionId: link.connectionId, providerConfigKey: link.providerConfigKey };
  let res: Awaited<ReturnType<typeof workspaceProxyForBusiness>> = null;
  let getScheduleFailed = false;
  try {
    res = await workspaceProxyForBusiness(businessId, conn, {
      endpoint: "/v1.0/me/calendar/getSchedule",
      method: "POST",
      data: {
        startTime: { dateTime: windowStart.toISOString(), timeZone: "UTC" },
        endTime: { dateTime: windowEnd.toISOString(), timeZone: "UTC" },
        availabilityViewInterval: 30,
        schedules: ["me"]
      }
    });
  } catch (err) {
    if (!isProviderRejection(err)) throw err;
    getScheduleFailed = true;
    logger.info("selected account getSchedule unavailable; falling back to calendarView", {
      businessId,
      ref: link.ref
    });
  }
  if (getScheduleFailed) {
    // The mailbox default only. The shared write calendar belongs to the
    // booking connection and is already in that read.
    return readCalendarViewBusy(
      businessId,
      conn,
      "/v1.0/me/calendarView",
      windowStart,
      windowEnd
    );
  }
  if (!res) return null;
  type GraphBusy = {
    value?: Array<{
      scheduleItems?: Array<{
        status?: string;
        start?: { dateTime: string };
        end?: { dateTime: string };
      }>;
    }>;
  };
  const data = res.data as GraphBusy;
  const items = data?.value?.[0]?.scheduleItems ?? [];
  const busy = items
    .filter((item) => item.start?.dateTime && item.end?.dateTime)
    .filter((item) => !(typeof item.status === "string" && GRAPH_FREE_SHOW_AS.has(item.status)))
    .map((item) => ({
      start: new Date(graphTimeIso({ dateTime: item.start!.dateTime })!),
      end: new Date(graphTimeIso({ dateTime: item.end!.dateTime })!)
    }));
  return { busy, complete: true };
}

/**
 * One selected account's main calendar. Null means the read failed.
 */
export async function readSelectedConnectionPrimaryBusy(
  businessId: string,
  link: SelectedBusyConnection,
  windowStart: Date,
  windowEnd: Date
): Promise<WorkspaceBusyRead | null> {
  if (link.provider === "google") {
    return readGooglePrimaryBusy(businessId, link, windowStart, windowEnd);
  }
  if (link.provider === "microsoft") {
    return readMicrosoftPrimaryBusy(businessId, link, windowStart, windowEnd);
  }
  const caldav = await getCaldavBusyBlocks(businessId, windowStart, windowEnd);
  if (!caldav.ok) return null;
  return { busy: caldav.busy, complete: true };
}

/**
 * Union `base` with every selected account that is not the booking
 * connection. A stale ref or a failed read sets `complete` false and
 * keeps every block that did come back.
 */
export async function withSelectedBusySources(
  businessId: string,
  booking: BookingLink,
  base: WorkspaceBusyRead,
  windowStart: Date,
  windowEnd: Date
): Promise<WorkspaceBusyRead> {
  let listed: { connections: SelectedBusyConnection[]; stale: boolean };
  try {
    listed = await listSelectedBusyConnections(businessId, booking);
  } catch (err) {
    logger.warn("selected busy accounts could not be listed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { busy: base.busy, complete: false };
  }
  if (listed.connections.length === 0 && !listed.stale) return base;

  const reads = await Promise.all(
    listed.connections.map(async (link) => {
      try {
        return await readSelectedConnectionPrimaryBusy(businessId, link, windowStart, windowEnd);
      } catch (err) {
        logger.warn("selected account busy read failed", {
          businessId,
          ref: link.ref,
          error: err instanceof Error ? err.message : String(err)
        });
        return null;
      }
    })
  );

  const busy = [...base.busy];
  let complete = base.complete && !listed.stale;
  for (const read of reads) {
    if (!read) {
      complete = false;
      continue;
    }
    busy.push(...read.busy);
    complete = complete && read.complete;
  }
  return { busy, complete };
}

/**
 * Each selected account's busy, still labeled by its ref, so a staff
 * member's calendar can block that person without closing the room.
 * A failed read is incomplete: the caller blocks that resource rather
 * than offering a time it could not check.
 */
export async function readSelectedBusyByRef(
  businessId: string,
  booking: BookingLink,
  windowStart: Date,
  windowEnd: Date
): Promise<Array<{ ref: string; busy: Array<{ start: Date; end: Date }>; complete: boolean }>> {
  let listed: { connections: SelectedBusyConnection[]; stale: boolean };
  try {
    listed = await listSelectedBusyConnections(businessId, booking);
  } catch (err) {
    logger.warn("selected busy accounts could not be listed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return [];
  }
  return Promise.all(
    listed.connections.map(async (link) => {
      try {
        const read = await readSelectedConnectionPrimaryBusy(
          businessId,
          link,
          windowStart,
          windowEnd
        );
        if (!read) return { ref: link.ref, busy: [], complete: false };
        return { ref: link.ref, busy: read.busy, complete: read.complete && !listed.stale };
      } catch (err) {
        logger.warn("selected account busy read failed", {
          businessId,
          ref: link.ref,
          error: err instanceof Error ? err.message : String(err)
        });
        return { ref: link.ref, busy: [], complete: false };
      }
    })
  );
}
