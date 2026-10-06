/**
 * Google out-of-office events, which freeBusy cannot be trusted to report.
 *
 * freeBusy only carries OPAQUE spans, and that rule is honored on purpose
 * for ordinary events: a timed or all-day event the owner marks Free stays
 * bookable, and Google defaults all-day events to Free, so a plain all-day
 * banner blocks only once the owner flips it to Busy (the founder's Aug 19
 * 2026 call, over blocking every all-day event and eating false positives
 * from decorative reminders). A real out-of-office event carries intent no
 * flag can soften, Google auto-declines meetings inside it, yet freeBusy's
 * coverage of the type is inconsistent across account types: the Aug 2026
 * report was the founder's own out-of-office day being offered to visitors.
 * So out-of-office is read explicitly; a block freeBusy also reported is
 * harmless to every consumer.
 *
 * The eventTypes filter narrows the listing SERVER-side. That is what keeps
 * the page budget honest: an unfiltered listing spends it on ordinary timed
 * meetings and can starve out the very events this read exists to find.
 * Date-form events resolve at business-local midnights; same page budget as
 * the Graph calendarView read, same `complete: false` under-report contract.
 */
import { logger } from "@/lib/logger";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import {
  CALENDAR_VIEW_MAX_PAGES,
  CALENDAR_VIEW_PAGE_SIZE
} from "@/lib/calendar-tools/graph-calendar-view";
import { zonedMidnightUtc } from "@/lib/calendar-tools/wall-clock";
import type { WorkspaceBusyRead } from "@/lib/calendar-tools/workspace-busy";

export async function readGoogleOutOfOfficeBusy(
  businessId: string,
  conn: { connectionId: string; providerConfigKey: string },
  calendarId: string,
  windowStart: Date,
  windowEnd: Date,
  timeZone: string
): Promise<WorkspaceBusyRead | null> {
  type GoogleEventsPage = {
    items?: Array<{
      status?: string;
      eventType?: string;
      start?: { date?: string; dateTime?: string };
      end?: { date?: string; dateTime?: string };
    }>;
    nextPageToken?: string;
  };

  const busy: Array<{ start: Date; end: Date }> = [];
  let pageToken: string | null = null;
  for (let page = 0; page < CALENDAR_VIEW_MAX_PAGES; page += 1) {
    const res = await workspaceProxyForBusiness(businessId, conn, {
      endpoint: `/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
      method: "GET",
      params: {
        timeMin: windowStart.toISOString(),
        timeMax: windowEnd.toISOString(),
        // Recurring out-of-office ("every Friday off") arrives expanded.
        singleEvents: "true",
        eventTypes: "outOfOffice",
        maxResults: String(CALENDAR_VIEW_PAGE_SIZE),
        fields: "nextPageToken,items(status,eventType,start,end)",
        ...(pageToken ? { pageToken } : {})
      }
    });
    if (!res) return null;

    const data = (res.data ?? null) as GoogleEventsPage | null;
    for (const i of data?.items ?? []) {
      if (i.status === "cancelled") continue;
      // Belt and braces under the server-side filter: a proxy or API
      // revision that ignored eventTypes would otherwise turn every plain
      // meeting into a block here.
      if (i.eventType !== "outOfOffice") continue;
      if (i.start?.date && i.end?.date) {
        // Date-form: bare dates, end exclusive. A malformed date (a shape
        // Google does not send) drops the event rather than pushing an
        // Invalid Date block, which compares as never-clear and would
        // silently freeze the whole window.
        const start = zonedMidnightUtc(i.start.date, timeZone);
        const end = zonedMidnightUtc(i.end.date, timeZone);
        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) continue;
        busy.push({ start, end });
        continue;
      }
      if (i.start?.dateTime && i.end?.dateTime) {
        busy.push({ start: new Date(i.start.dateTime), end: new Date(i.end.dateTime) });
      }
    }

    const next = data?.nextPageToken;
    if (!next) return { busy, complete: true };
    pageToken = next;
  }

  logger.warn("google out-of-office read exceeded its page budget; busy list is an under-report", {
    businessId,
    calendarId,
    pages: CALENDAR_VIEW_MAX_PAGES,
    eventsSeen: busy.length
  });
  return { busy, complete: false };
}
