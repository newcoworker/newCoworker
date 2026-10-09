/**
 * The public URL sales live facts may hand a lead.
 *
 * A booking page with two or more meetings on the menu is a chooser
 * ("what would you like to book?"). A sales text should not send that
 * chooser. It sends the meeting the owner listed first: lowest
 * sort_order, then the earliest created_at. That is the only primary
 * the booking page stores. There is no separate default-meeting column.
 *
 * Hidden meetings stay off this link. They are secret event types, not
 * the one a sales text should hand out. Disabled meetings stay off it
 * because their direct link tells the visitor the meeting is not available.
 *
 * Zero or one meeting on the menu keeps the page URL. The public page
 * already opens that single meeting and skips a one-item menu, so a
 * deeper link would change the text without changing what gets booked.
 */
import { parseBookingPageSlug } from "@/lib/booking-page/keys";
import { siteUrl } from "@/lib/marketing/site-url";

export type SalesBookingPageRef = {
  enabled: boolean;
  slug: string | null;
  token: string | null;
};

export type SalesBookingMeeting = {
  slug: string;
  enabled: boolean;
  hidden: boolean;
  sortOrder: number;
  createdAt: string;
};

type ListedMeeting = {
  slug: string;
  sortOrder: number;
  createdAt: string;
};

function listedMeetings(meetings: readonly SalesBookingMeeting[]): ListedMeeting[] {
  const listed: ListedMeeting[] = [];
  for (const meeting of meetings) {
    if (!meeting.enabled || meeting.hidden) continue;
    const slug = parseBookingPageSlug(meeting.slug);
    if (!slug) continue;
    listed.push({
      slug,
      sortOrder: meeting.sortOrder,
      createdAt: meeting.createdAt
    });
  }
  return listed;
}

/** True when `candidate` should be offered ahead of `current`. */
function listedEarlier(candidate: ListedMeeting, current: ListedMeeting): boolean {
  if (candidate.sortOrder !== current.sortOrder) {
    return candidate.sortOrder < current.sortOrder;
  }
  return candidate.createdAt < current.createdAt;
}

function primaryMeeting(meetings: readonly ListedMeeting[]): ListedMeeting {
  let best = meetings[0];
  for (let i = 1; i < meetings.length; i++) {
    if (listedEarlier(meetings[i], best)) best = meetings[i];
  }
  return best;
}

/**
 * Page URL, or /book/<page>/<meeting> when the page is a menu.
 * Null when the page is off or has no public ref.
 */
export function salesBookingUrl(
  page: SalesBookingPageRef | null,
  meetings: readonly SalesBookingMeeting[]
): string | null {
  if (!page || !page.enabled) return null;
  const slug = page.slug?.trim() ?? "";
  const token = page.token?.trim() ?? "";
  const ref = slug || token;
  if (!ref) return null;
  const base = siteUrl(`/book/${ref}`);
  const listed = listedMeetings(meetings);
  if (listed.length < 2) return base;
  return `${base}/${primaryMeeting(listed).slug}`;
}

/** Map a booking_meeting_types read into the rows the URL picker understands. */
export function salesBookingMeetingsFromRows(data: unknown): SalesBookingMeeting[] {
  if (!Array.isArray(data)) return [];
  const meetings: SalesBookingMeeting[] = [];
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.slug !== "string") continue;
    const sortOrder = row.sort_order;
    meetings.push({
      slug: row.slug,
      enabled: row.enabled === true,
      hidden: row.hidden === true,
      sortOrder:
        typeof sortOrder === "number" && Number.isFinite(sortOrder)
          ? sortOrder
          : Number.MAX_SAFE_INTEGER,
      createdAt: typeof row.created_at === "string" ? row.created_at : ""
    });
  }
  return meetings;
}
