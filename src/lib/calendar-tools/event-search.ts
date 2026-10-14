/**
 * Event search across the calendars this business reads.
 *
 * Slot finding only sees busy blocks. This module reads event details
 * (title, start, end, attendees) on every included Google, Microsoft, and
 * CalDAV calendar. Scheduling platforms keep their own booking lookups.
 *
 * Google `events.list` is covered by the existing `calendar.events` grant.
 * No new OAuth scope.
 */
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import {
  normalizeGoogleEvent,
  normalizeGraphEvent
} from "@/lib/ai-flows/calendar-poll";
import type { CalendarEventInput } from "@/lib/ai-flows/trigger-eval";
import { getActiveCaldavConnection } from "@/lib/db/caldav-connections";
import { fetchCaldavEvents, type ICalEventDetails } from "@/lib/caldav/client";
import { logger } from "@/lib/logger";
import { clampCalendarSearchDays } from "@/lib/calendar-tools/calendar-access";
import {
  listEventReadConnections,
  type EventReadConnection
} from "@/lib/calendar-tools/busy-source-store";

/** One page. A full page means the calendar may have more, so the search is incomplete. */
const SEARCH_PAGE_SIZE = 100;
/** Matches returned to a tool call or a guard. Further matches set incomplete. */
const CALENDAR_SEARCH_RESULT_MAX = 25;

const GRAPH_VIEW_SELECT =
  "id,subject,bodyPreview,location,organizer,attendees,start,end,isCancelled,isAllDay";
const GRAPH_UTC_HEADERS = { Prefer: 'outlook.timezone="UTC"' };

type CalendarEventAttendee = { name: string | null; email: string | null };

export type CalendarEventHit = {
  id: string;
  title: string;
  start: string | null;
  end: string | null;
  allDay: boolean;
  attendees: CalendarEventAttendee[];
  calendar: {
    provider: "google" | "microsoft" | "caldav";
    label: string;
    ref: string;
  };
};

export type CalendarEventSearch = {
  events: CalendarEventHit[];
  /** A calendar failed, needed reauth, or returned a full page. */
  incomplete: boolean;
};

export type CalendarEventQuery = {
  email?: string | null;
  name?: string | null;
  days?: number;
  now?: Date;
};

/** "Name <email>" or a bare email. A bare name stays a name. */
function splitAttendeeDisplay(raw: string): CalendarEventAttendee {
  const trimmed = raw.trim();
  const angled = trimmed.match(/^(.*)<([^>]+)>$/);
  if (angled) {
    const name = angled[1].trim();
    const email = angled[2].trim().toLowerCase();
    return {
      name: name.length > 0 ? name : null,
      email: email.includes("@") ? email : null
    };
  }
  if (trimmed.includes("@")) return { name: null, email: trimmed.toLowerCase() };
  return { name: trimmed.length > 0 ? trimmed : null, email: null };
}

function attendeesOf(event: CalendarEventInput): CalendarEventAttendee[] {
  const people = (event.attendees ?? []).map(splitAttendeeDisplay);
  const organizer = event.organizerEmail?.trim().toLowerCase() ?? "";
  if (organizer.includes("@") && !people.some((person) => person.email === organizer)) {
    people.push({ name: null, email: organizer });
  }
  return people;
}

/**
 * Email is an exact attendee or organizer match. Name is a case-insensitive
 * substring of the title or an attendee display name. Either match counts.
 */
function calendarEventMatches(
  event: { title: string; attendees: CalendarEventAttendee[] },
  query: { email: string | null; name: string | null }
): boolean {
  if (query.email && event.attendees.some((person) => person.email === query.email)) return true;
  const name = query.name;
  if (!name) return false;
  if (event.title.toLowerCase().includes(name)) return true;
  return event.attendees.some((person) => (person.name ?? "").toLowerCase().includes(name));
}

function overlapsWindow(startIso: string | null, endIso: string | null, startMs: number, endMs: number): boolean {
  if (!startIso) return false;
  const start = Date.parse(startIso);
  if (!Number.isFinite(start) || start >= endMs) return false;
  const end = endIso ? Date.parse(endIso) : start;
  const endAt = Number.isFinite(end) ? end : start;
  return endAt > startMs;
}

function hitFromInput(
  event: CalendarEventInput,
  connection: EventReadConnection
): CalendarEventHit | null {
  if (event.cancelled) return null;
  return {
    id: event.id,
    title: event.title,
    start: event.startIso ?? null,
    end: event.endIso ?? null,
    allDay: event.allDay === true,
    attendees: attendeesOf(event),
    calendar: { provider: connection.provider, label: connection.label, ref: connection.ref }
  };
}

type Page = { events: CalendarEventInput[]; failed: boolean; overflowed: boolean };

async function fetchWorkspacePage(
  businessId: string,
  connection: EventReadConnection,
  timeMin: string,
  timeMax: string
): Promise<Page> {
  const link = {
    connectionId: connection.connectionId,
    providerConfigKey: connection.providerConfigKey
  };
  try {
    if (connection.provider === "google") {
      const res = await workspaceProxyForBusiness(businessId, link, {
        endpoint:
          `/calendar/v3/calendars/primary/events?timeMin=${encodeURIComponent(timeMin)}` +
          `&timeMax=${encodeURIComponent(timeMax)}&singleEvents=true&orderBy=startTime` +
          `&maxResults=${SEARCH_PAGE_SIZE}`,
        method: "GET"
      });
      if (!res) return { events: [], failed: true, overflowed: false };
      const items = ((res.data as { items?: unknown[] })?.items ?? [])
        .map((raw) => {
          const source = raw as {
            attendees?: Array<{ email?: string; displayName?: string; responseStatus?: string }>;
          };
          if (Array.isArray(source.attendees)) {
            source.attendees = source.attendees.filter((person) => person.responseStatus !== "declined");
          }
          return normalizeGoogleEvent(raw as never, "primary");
        })
        .filter((event): event is CalendarEventInput => event !== null);
      return { events: items, failed: false, overflowed: items.length >= SEARCH_PAGE_SIZE };
    }
    const res = await workspaceProxyForBusiness(businessId, link, {
      endpoint:
        `/v1.0/me/calendarView?startDateTime=${encodeURIComponent(timeMin)}` +
        `&endDateTime=${encodeURIComponent(timeMax)}` +
        `&$top=${SEARCH_PAGE_SIZE}&$select=${GRAPH_VIEW_SELECT}`,
      method: "GET",
      headers: GRAPH_UTC_HEADERS
    });
    if (!res) return { events: [], failed: true, overflowed: false };
    const items = ((res.data as { value?: unknown[] })?.value ?? [])
      .map((raw) => {
        const source = raw as {
          attendees?: Array<{ status?: { response?: string } }>;
        };
        if (Array.isArray(source.attendees)) {
          source.attendees = source.attendees.filter((person) => person.status?.response !== "declined");
        }
        return normalizeGraphEvent(raw as never, "primary");
      })
      .filter((event): event is CalendarEventInput => event !== null);
    return { events: items, failed: false, overflowed: items.length >= SEARCH_PAGE_SIZE };
  } catch (err) {
    logger.warn("calendar event search: workspace read failed", {
      businessId,
      ref: connection.ref,
      error: err instanceof Error ? err.message : String(err)
    });
    return { events: [], failed: true, overflowed: false };
  }
}

function hitFromCaldav(event: ICalEventDetails, connection: EventReadConnection): CalendarEventHit | null {
  if (event.cancelled) return null;
  const id = event.uid?.trim() || "";
  if (!id) return null;
  return {
    id,
    title: event.summary,
    start: event.start ? event.start.toISOString() : null,
    end: event.end ? event.end.toISOString() : null,
    allDay: event.allDay,
    attendees: event.attendees,
    calendar: { provider: "caldav", label: connection.label, ref: connection.ref }
  };
}

async function fetchCaldavPage(
  businessId: string,
  connection: EventReadConnection,
  windowStart: Date,
  windowEnd: Date
): Promise<{ hits: CalendarEventHit[]; failed: boolean }> {
  try {
    const row = await getActiveCaldavConnection(businessId);
    if (!row?.calendar_url || row.id !== connection.connectionId) {
      return { hits: [], failed: true };
    }
    const events = await fetchCaldavEvents(
      { serverUrl: row.server_url, username: row.username, password: row.password },
      row.calendar_url,
      windowStart,
      windowEnd
    );
    return {
      hits: events
        .map((event) => hitFromCaldav(event, connection))
        .filter((hit): hit is CalendarEventHit => hit !== null),
      failed: false
    };
  } catch (err) {
    logger.warn("calendar event search: caldav read failed", {
      businessId,
      ref: connection.ref,
      error: err instanceof Error ? err.message : String(err)
    });
    return { hits: [], failed: true };
  }
}

function queryParts(query: CalendarEventQuery): { email: string | null; name: string | null } {
  const email = query.email?.trim().toLowerCase() ?? "";
  const name = query.name?.trim().toLowerCase() ?? "";
  return {
    email: email.includes("@") ? email : null,
    name: name.length > 0 ? name : null
  };
}

/**
 * Events on one included calendar. Callers that already hold the connection
 * (the Google/Microsoft/CalDAV attendee adapters) use this directly.
 */
export async function searchOneReadConnection(
  businessId: string,
  connection: EventReadConnection,
  query: CalendarEventQuery
): Promise<CalendarEventSearch> {
  const parts = queryParts(query);
  if (!parts.email && !parts.name) return { events: [], incomplete: false };
  if (connection.needsReauth) return { events: [], incomplete: true };
  const days = clampCalendarSearchDays(query.days);
  const now = query.now ?? new Date();
  const windowEnd = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  const startMs = now.getTime();
  const endMs = windowEnd.getTime();

  let incomplete = false;
  let hits: CalendarEventHit[] = [];
  if (connection.provider === "caldav") {
    const page = await fetchCaldavPage(businessId, connection, now, windowEnd);
    incomplete = page.failed;
    hits = page.hits;
  } else {
    const page = await fetchWorkspacePage(
      businessId,
      connection,
      now.toISOString(),
      windowEnd.toISOString()
    );
    incomplete = page.failed || page.overflowed;
    hits = page.events
      .map((event) => hitFromInput(event, connection))
      .filter((hit): hit is CalendarEventHit => hit !== null);
  }

  const matched = hits.filter(
    (hit) =>
      overlapsWindow(hit.start, hit.end, startMs, endMs) &&
      calendarEventMatches({ title: hit.title, attendees: hit.attendees }, parts)
  );
  return { events: matched, incomplete };
}

/**
 * Events on every calendar the coworker reads, soonest first.
 * More than {@link CALENDAR_SEARCH_RESULT_MAX} matches sets `incomplete`.
 */
export async function searchWorkspaceCalendars(
  businessId: string,
  query: CalendarEventQuery
): Promise<CalendarEventSearch> {
  const parts = queryParts(query);
  if (!parts.email && !parts.name) return { events: [], incomplete: false };
  const { connections } = await listEventReadConnections(businessId);
  let incomplete = false;
  const events: CalendarEventHit[] = [];
  const seen = new Set<string>();
  for (const connection of connections) {
    const page = await searchOneReadConnection(businessId, connection, query);
    if (page.incomplete) incomplete = true;
    for (const hit of page.events) {
      const key = `${hit.calendar.ref}:${hit.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      events.push(hit);
    }
  }
  events.sort((a, b) => Date.parse(a.start as string) - Date.parse(b.start as string));
  if (events.length > CALENDAR_SEARCH_RESULT_MAX) {
    return { events: events.slice(0, CALENDAR_SEARCH_RESULT_MAX), incomplete: true };
  }
  return { events, incomplete };
}

/**
 * How far the book-duplicate guard looks on Google, Microsoft, and CalDAV.
 * Separate from Book up to: a second booking is refused when one already
 * exists in the next 30 days, even if the page only offers 7.
 */
export const WORKSPACE_ATTENDEE_SEARCH_DAYS = 30;
