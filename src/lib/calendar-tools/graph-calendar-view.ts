/**
 * Microsoft Graph calendarView busy reads.
 *
 * Shared by the booking connection (default calendar fallback and the
 * shared write calendar) and by an extra connected account's main
 * calendar. The page budget and the Busy/Free filter live here once so
 * those two callers cannot drift.
 */
import { graphTimeIso } from "@/lib/ai-flows/calendar-poll";
import { logger } from "@/lib/logger";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import type { WorkspaceBusyRead } from "@/lib/calendar-tools/workspace-busy";

/**
 * Page size for calendarView busy reads, and the page budget behind it.
 *
 * Graph defaults calendarView to TEN items and hides the rest behind
 * `@odata.nextLink`. Ten is nothing across a booking window, and here the
 * truncation runs one way only: an event we never see reads as FREE, so a
 * first-page-only read hands out slots on top of real meetings. 250 matches
 * the calendarView read in reschedule.ts. The page budget bounds a pathological
 * mailbox; 1000 events inside one booking window is far past any real tenant.
 */
export const CALENDAR_VIEW_PAGE_SIZE = 250;
export const CALENDAR_VIEW_MAX_PAGES = 4;

/** Graph events that do NOT make the owner busy. */
export const GRAPH_FREE_SHOW_AS = new Set(["free", "workingElsewhere"]);

/**
 * True when the proxy error is a provider HTTP rejection (4xx/5xx).
 *
 * "this mailbox has no getSchedule" is worth retrying a different way,
 * while "we never reached Microsoft" is not, and trying anyway would turn one
 * timeout into two.
 */
export function isProviderRejection(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const response = (err as { response?: unknown }).response;
  if (!response || typeof response !== "object") return false;
  const status = (response as { status?: unknown }).status;
  return typeof status === "number" && status >= 400 && status <= 599;
}

/**
 * Busy blocks from a Graph calendarView window, following Graph's paging.
 *
 * Used for the shared booking calendar, as the personal account
 * substitute for getSchedule, and for another connected account's main
 * calendar. Unlike getSchedule, which returns availability directly, this
 * returns EVENTS, so `showAs` has to be honored here: an event the owner
 * marked free or working-elsewhere is not busy, and treating it as busy
 * would quietly delete real availability.
 *
 * Cancelled events are dropped for the same reason.
 *
 * Returns null when there is no usable connection. A read that ran out of page
 * budget comes back with `complete: false` instead: the blocks are real, there
 * are just more of them unread, and only the caller knows whether an
 * under-report is survivable.
 */
export async function readCalendarViewBusy(
  businessId: string,
  conn: { connectionId: string; providerConfigKey: string },
  endpoint: string,
  windowStart: Date,
  windowEnd: Date
): Promise<WorkspaceBusyRead | null> {
  type GraphView = {
    value?: Array<{
      start?: { dateTime: string };
      end?: { dateTime: string };
      showAs?: string;
      isCancelled?: boolean;
    }>;
    "@odata.nextLink"?: string;
  };

  const busy: Array<{ start: Date; end: Date }> = [];
  // The first page carries the window as params. Later pages come from
  // nextLink, which already embeds the window plus a $skiptoken, so it is sent
  // as a bare endpoint with nothing merged back on top of it.
  let next: string | null = null;

  for (let page = 0; page < CALENDAR_VIEW_MAX_PAGES; page += 1) {
    const res = await workspaceProxyForBusiness(
      businessId,
      { connectionId: conn.connectionId, providerConfigKey: conn.providerConfigKey },
      next
        ? { endpoint: next, method: "GET" }
        : {
            endpoint,
            method: "GET",
            params: {
              startDateTime: windowStart.toISOString(),
              endDateTime: windowEnd.toISOString(),
              $top: String(CALENDAR_VIEW_PAGE_SIZE)
            }
          }
    );
    if (!res) return null;

    const data = (res.data ?? null) as GraphView | null;
    for (const i of data?.value ?? []) {
      if (!i.start?.dateTime || !i.end?.dateTime) continue;
      if (i.isCancelled === true) continue;
      if (typeof i.showAs === "string" && GRAPH_FREE_SHOW_AS.has(i.showAs)) continue;
      busy.push({
        start: new Date(graphTimeIso({ dateTime: i.start.dateTime })!),
        end: new Date(graphTimeIso({ dateTime: i.end.dateTime })!)
      });
    }

    const link = data?.["@odata.nextLink"];
    if (!link) return { busy, complete: true };
    // nextLink is an absolute Graph URL; the proxy wants path + query.
    const u = new URL(link);
    next = u.pathname + u.search;
  }

  // Budget spent with pages still outstanding. The blocks gathered so far are
  // real, so they are handed back rather than discarded; `complete: false` is
  // what stops a caller from reading the gap as free time.
  logger.warn("calendarView exceeded its page budget; busy list is an under-report", {
    businessId,
    providerConfigKey: conn.providerConfigKey,
    pages: CALENDAR_VIEW_MAX_PAGES,
    eventsSeen: busy.length
  });
  return { busy, complete: false };
}
