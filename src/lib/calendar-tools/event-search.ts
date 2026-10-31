/**
 * Event search across the calendars this business reads.
 *
 * Slot finding only sees busy blocks. This module reads event details
 * (title, start, end, attendees) on every included Google, Microsoft, and
 * CalDAV calendar. Scheduling platforms keep their own booking lookups.
 *
 * Google and Outlook accounts are searched calendar by calendar, not only
 * the primary calendar. `calendarList` (Google) and `/me/calendars`
 * (Outlook) can need a broader scope than the existing events grant. A 403
 * there falls back to the primary calendar and is logged. The connection
 * is not marked for reauth, so an older grant keeps working.
 */
import { workspaceProxyForBusiness, workspaceProxyStatusForBusiness } from "@/lib/workspace/proxy";
import { DirectTransportUnreachable } from "@/lib/workspace/direct-transport";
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
import {
  eventMatchesQuery,
  searchQueryParts
} from "@/lib/calendar-tools/event-search-match";
import {
  loadCaldavSnapshot,
  loadEventPageSnapshot,
  loadListSnapshot,
  type CalendarReadDeps
} from "@/lib/calendar-tools/event-snapshot";

/** One page. A full page means the calendar may have more, so the search is incomplete. */
const SEARCH_PAGE_SIZE = 100;
/** Matches returned to a tool call or a guard. Further matches set incomplete. */
const CALENDAR_SEARCH_RESULT_MAX = 25;
/** Calendar-list pages followed before the rest are reported as unread. */
const CALENDAR_LIST_PAGE_CAP = 5;
/**
 * Live provider calls in one search. Six accounts must not open every
 * calendar socket at once. The cap is shared by account lists and event
 * reads.
 */
export const CALENDAR_SEARCH_CONCURRENCY = 4;
/**
 * Budget for one calendar provider attempt: the connection lookup, token
 * refresh, the HTTP call, and the body. Shorter than the worker's 8s
 * precheck. The slot is released when this elapses. The HTTP socket uses
 * the same budget. A token refresh that is already in flight still ends
 * on its own cap. It does not keep the slot.
 */
export const CALENDAR_PROVIDER_CALL_TIMEOUT_MS = 2_500;

type CallGate = {
  acquire(): Promise<void>;
  release(): void;
};

type SearchDeps = CalendarReadDeps & {
  callConcurrency?: number;
  providerCallTimeoutMs?: number;
  /**
   * Attempts that took a concurrency slot: a calendar-list page, an event
   * page, or a CalDAV read. A timeout counts. A snapshot hit does not.
   */
  stats?: { providerCalls: number };
  callGate?: CallGate;
};

function createCallGate(concurrency: number): CallGate {
  let active = 0;
  const waiters: Array<() => void> = [];
  return {
    acquire() {
      if (active < concurrency) {
        active += 1;
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        waiters.push(() => {
          active += 1;
          resolve();
        });
      });
    },
    release() {
      active -= 1;
      const next = waiters.shift();
      if (next) next();
    }
  };
}

function withCallGate(deps?: SearchDeps): SearchDeps & { callGate: CallGate } {
  if (deps?.callGate) return deps as SearchDeps & { callGate: CallGate };
  const concurrency = deps?.callConcurrency ?? CALENDAR_SEARCH_CONCURRENCY;
  return { ...deps, callGate: createCallGate(concurrency) };
}

/**
 * One live provider attempt under the shared cap.
 *
 * The deadline covers the connection lookup and the wait for a token.
 * Its AbortSignal is the only thing that cancels the provider fetch.
 * Token refresh is not aborted: a refresh already started finishes on
 * its own cap, and the fetch is not started once this signal has aborted.
 */
async function limitedProviderCall<T>(
  deps: SearchDeps & { callGate: CallGate },
  run: (timeoutMs: number, signal: AbortSignal) => Promise<T>
): Promise<T> {
  const timeoutMs = deps.providerCallTimeoutMs ?? CALENDAR_PROVIDER_CALL_TIMEOUT_MS;
  await deps.callGate.acquire();
  const ac = new AbortController();
  const gate: { timer: ReturnType<typeof setTimeout> | undefined } = { timer: undefined };
  const attempt = run(timeoutMs, ac.signal).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );
  try {
    if (deps.stats) deps.stats.providerCalls += 1;
    const winner = await Promise.race([
      attempt,
      new Promise<never>((_, reject) => {
        gate.timer = setTimeout(() => {
          ac.abort();
          reject(
            new DirectTransportUnreachable("upstream_timeout", "Provider request timed out")
          );
        }, timeoutMs);
      })
    ]);
    if (!winner.ok) throw winner.error;
    return winner.value;
  } finally {
    clearTimeout(gate.timer);
    deps.callGate.release();
  }
}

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
  /** Kept for matching. Tool results omit these. */
  description?: string;
  location?: string;
  calendar: {
    provider: "google" | "microsoft" | "caldav";
    label: string;
    ref: string;
  };
};

export type CalendarEventSearch = {
  events: CalendarEventHit[];
  /**
   * A calendar failed, needed reauth, returned a full page, or the match
   * list was capped. Callers that only need "might have missed something"
   * use this. Callers that retry a failed read use `unreadable`.
   */
  incomplete: boolean;
  /**
   * A calendar read failed (thrown, null, or an error page). A connection
   * that needs reauth, a full page, and a capped match list set
   * `incomplete` without this: retrying those does not make the read succeed.
   */
  unreadable: boolean;
};

export type CalendarEventQuery = {
  email?: string | null;
  name?: string | null;
  /** One phone, or several. Any match counts. */
  phone?: string | readonly string[] | null;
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
    description: event.description ?? "",
    location: event.location ?? "",
    calendar: { provider: connection.provider, label: connection.label, ref: connection.ref }
  };
}

type ListedCalendar = { id: string; name: string };
type SearchTarget = { id: string | null; name: string };
type ListOutcome =
  | { kind: "listed"; calendars: ListedCalendar[]; truncated: boolean }
  | { kind: "primary"; incomplete: boolean };

type ParsedList = { calendars: ListedCalendar[]; next: string | null; badNext: boolean };

function googleListEndpoint(pageToken: string | null): string {
  const base =
    "/calendar/v3/users/me/calendarList?maxResults=250&showHidden=true&showDeleted=false&minAccessRole=reader";
  return pageToken ? `${base}&pageToken=${encodeURIComponent(pageToken)}` : base;
}

function namedCalendar(id: string, name: unknown): ListedCalendar {
  return { id, name: typeof name === "string" ? name.trim() : "" };
}

function googleCalendars(data: unknown): ParsedList {
  const body =
    data && typeof data === "object"
      ? (data as { items?: unknown; nextPageToken?: unknown })
      : null;
  const items = Array.isArray(body?.items) ? body.items : [];
  const calendars: ListedCalendar[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as { id?: unknown; summary?: unknown; deleted?: unknown; accessRole?: unknown };
    if (typeof row.id !== "string" || row.id.length === 0) continue;
    if (row.deleted === true) continue;
    if (row.accessRole === "freeBusyReader") continue;
    calendars.push(namedCalendar(row.id, row.summary));
  }
  const next =
    typeof body?.nextPageToken === "string" && body.nextPageToken.length > 0
      ? body.nextPageToken
      : null;
  return { calendars, next, badNext: false };
}

/** Graph nextLink is absolute. The proxy wants the path and query only. */
function graphEndpoint(nextLink: string): string | null {
  try {
    const url = new URL(nextLink);
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

function outlookCalendars(data: unknown): ParsedList {
  const body =
    data && typeof data === "object"
      ? (data as { value?: unknown; "@odata.nextLink"?: unknown })
      : null;
  const items = Array.isArray(body?.value) ? body.value : [];
  const calendars: ListedCalendar[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as { id?: unknown; name?: unknown };
    if (typeof row.id !== "string" || row.id.length === 0) continue;
    calendars.push(namedCalendar(row.id, row.name));
  }
  const link = body?.["@odata.nextLink"];
  if (typeof link !== "string" || link.length === 0) {
    return { calendars, next: null, badNext: false };
  }
  const next = graphEndpoint(link);
  if (!next) return { calendars, next: null, badNext: true };
  return { calendars, next, badNext: false };
}

/**
 * Every calendar on the account. A 403 means the events grant cannot list
 * calendars: search the primary calendar and do not mark the connection
 * for reauth. Any other list failure still searches primary, and the
 * result is incomplete because a calendar may have been missed.
 */
async function listAccountCalendars(
  businessId: string,
  connection: EventReadConnection,
  deps: SearchDeps & { callGate: CallGate }
): Promise<ListOutcome> {
  const link = {
    connectionId: connection.connectionId,
    providerConfigKey: connection.providerConfigKey
  };
  const calendars: ListedCalendar[] = [];
  let cursor: string | null = null;
  try {
    for (let page = 0; page < CALENDAR_LIST_PAGE_CAP; page++) {
      const endpoint =
        connection.provider === "google"
          ? googleListEndpoint(cursor)
          : (cursor ?? "/v1.0/me/calendars?$top=100");
      const res = await limitedProviderCall(
        deps,
        (_timeoutMs, signal): ReturnType<typeof workspaceProxyStatusForBusiness> =>
          workspaceProxyStatusForBusiness(businessId, link, {
            endpoint,
            method: "GET",
            signal
          })
      );
      if (!res) {
        logger.warn(
          "calendar event search: calendar list unavailable, searching the primary calendar only",
          { businessId, ref: connection.ref, provider: connection.provider }
        );
        return { kind: "primary", incomplete: true };
      }
      if (res.status === 403) {
        logger.warn(
          "calendar event search: calendar list needs a broader scope, searching the primary calendar only",
          { businessId, ref: connection.ref, provider: connection.provider, status: res.status }
        );
        return { kind: "primary", incomplete: false };
      }
      if (res.status < 200 || res.status >= 300) {
        logger.warn(
          "calendar event search: calendar list failed, searching the primary calendar only",
          { businessId, ref: connection.ref, provider: connection.provider, status: res.status }
        );
        return { kind: "primary", incomplete: true };
      }
      const parsed =
        connection.provider === "google" ? googleCalendars(res.data) : outlookCalendars(res.data);
      calendars.push(...parsed.calendars);
      if (parsed.badNext) return { kind: "listed", calendars, truncated: true };
      if (!parsed.next) break;
      if (page === CALENDAR_LIST_PAGE_CAP - 1) {
        return { kind: "listed", calendars, truncated: true };
      }
      cursor = parsed.next;
    }
  } catch (err) {
    logger.warn("calendar event search: calendar list failed, searching the primary calendar only", {
      businessId,
      ref: connection.ref,
      provider: connection.provider,
      error: err instanceof Error ? err.message : String(err)
    });
    return { kind: "primary", incomplete: true };
  }
  if (calendars.length === 0) return { kind: "primary", incomplete: false };
  return { kind: "listed", calendars, truncated: false };
}

function eventsEndpoint(
  provider: "google" | "microsoft",
  calendarId: string | null,
  timeMin: string,
  timeMax: string
): string {
  if (provider === "google") {
    const id = encodeURIComponent(calendarId ?? "primary");
    return (
      `/calendar/v3/calendars/${id}/events?timeMin=${encodeURIComponent(timeMin)}` +
      `&timeMax=${encodeURIComponent(timeMax)}&singleEvents=true&orderBy=startTime` +
      `&maxResults=${SEARCH_PAGE_SIZE}`
    );
  }
  const query =
    `startDateTime=${encodeURIComponent(timeMin)}` +
    `&endDateTime=${encodeURIComponent(timeMax)}` +
    `&$top=${SEARCH_PAGE_SIZE}&$select=${GRAPH_VIEW_SELECT}`;
  if (calendarId) return `/v1.0/me/calendars/${encodeURIComponent(calendarId)}/calendarView?${query}`;
  return `/v1.0/me/calendarView?${query}`;
}

function googleEvents(data: unknown): CalendarEventInput[] {
  const items = ((data as { items?: unknown[] } | null)?.items ?? []);
  return items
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
}

function graphEvents(data: unknown): CalendarEventInput[] {
  const items = ((data as { value?: unknown[] } | null)?.value ?? []);
  return items
    .map((raw) => {
      const source = raw as { attendees?: Array<{ status?: { response?: string } }> };
      if (Array.isArray(source.attendees)) {
        source.attendees = source.attendees.filter((person) => person.status?.response !== "declined");
      }
      return normalizeGraphEvent(raw as never, "primary");
    })
    .filter((event): event is CalendarEventInput => event !== null);
}

type EventPage = { events: CalendarEventInput[]; failed: boolean; overflowed: boolean };

async function fetchOneCalendarLive(
  businessId: string,
  connection: EventReadConnection,
  calendarId: string | null,
  timeMin: string,
  timeMax: string,
  deps: SearchDeps & { callGate: CallGate }
): Promise<EventPage> {
  const provider = connection.provider === "microsoft" ? "microsoft" : "google";
  const link = {
    connectionId: connection.connectionId,
    providerConfigKey: connection.providerConfigKey
  };
  try {
    // Direct Google or Graph. `signal` is the search deadline. It cancels
    // this fetch and does not start a new timer after token refresh.
    // A leftover nango row never leaves the proxy.
    const res = await limitedProviderCall(
      deps,
      (_timeoutMs, signal): ReturnType<typeof workspaceProxyForBusiness> =>
        workspaceProxyForBusiness(businessId, link, {
          endpoint: eventsEndpoint(provider, calendarId, timeMin, timeMax),
          method: "GET",
          signal,
          ...(provider === "microsoft" ? { headers: GRAPH_UTC_HEADERS } : {})
        })
    );
    if (!res) return { events: [], failed: true, overflowed: false };
    const events = provider === "google" ? googleEvents(res.data) : graphEvents(res.data);
    return { events, failed: false, overflowed: events.length >= SEARCH_PAGE_SIZE };
  } catch (err) {
    logger.warn("calendar event search: workspace read failed", {
      businessId,
      ref: connection.ref,
      error: err instanceof Error ? err.message : String(err)
    });
    return { events: [], failed: true, overflowed: false };
  }
}

async function fetchOneCalendar(
  businessId: string,
  connection: EventReadConnection,
  calendarId: string | null,
  timeMin: string,
  timeMax: string,
  deps: SearchDeps & { callGate: CallGate }
): Promise<EventPage> {
  // This calendar only. A failed read is not replaced with another calendar.
  return loadEventPageSnapshot({
    businessId,
    provider: connection.provider,
    connectionId: connection.connectionId,
    calendarId,
    timeMin,
    timeMax,
    deps,
    fetch: (window) =>
      fetchOneCalendarLive(businessId, connection, calendarId, window.start, window.end, deps)
  });
}

function withCalendarName(hit: CalendarEventHit, calendar: SearchTarget): CalendarEventHit {
  if (calendar.id === null) return hit;
  const suffix = calendar.name.length > 0 ? calendar.name : calendar.id;
  return {
    ...hit,
    calendar: { ...hit.calendar, label: `${hit.calendar.label} (${suffix})` }
  };
}

type WorkspacePage = { hits: CalendarEventHit[]; failed: boolean; overflowed: boolean };

async function fetchWorkspacePage(
  businessId: string,
  connection: EventReadConnection,
  timeMin: string,
  timeMax: string,
  deps: SearchDeps & { callGate: CallGate }
): Promise<WorkspacePage> {
  const listed = await loadListSnapshot({
    businessId,
    provider: connection.provider,
    connectionId: connection.connectionId,
    deps,
    fetch: () => listAccountCalendars(businessId, connection, deps)
  });
  const targets: SearchTarget[] =
    listed.kind === "listed" ? listed.calendars : [{ id: null, name: "" }];
  let failed = listed.kind === "primary" ? listed.incomplete : false;
  let overflowed = listed.kind === "listed" ? listed.truncated : false;
  const hits: CalendarEventHit[] = [];
  const pages = await Promise.all(
    targets.map((calendar) =>
      fetchOneCalendar(businessId, connection, calendar.id, timeMin, timeMax, deps)
    )
  );
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]!;
    const calendar = targets[i]!;
    if (page.failed) failed = true;
    if (page.overflowed) overflowed = true;
    for (const event of page.events) {
      const hit = hitFromInput(event, connection);
      if (!hit) continue;
      hits.push(withCalendarName(hit, calendar));
    }
  }
  return { hits, failed, overflowed };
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
    description: event.description,
    location: event.location ?? "",
    calendar: { provider: "caldav", label: connection.label, ref: connection.ref }
  };
}

async function fetchCaldavPageLive(
  businessId: string,
  connection: EventReadConnection,
  windowStart: Date,
  windowEnd: Date,
  deps: SearchDeps & { callGate: CallGate }
): Promise<{ hits: CalendarEventHit[]; failed: boolean }> {
  try {
    const row = await getActiveCaldavConnection(businessId);
    if (!row?.calendar_url || row.id !== connection.connectionId) {
      return { hits: [], failed: true };
    }
    const calendarUrl = row.calendar_url;
    const creds = { serverUrl: row.server_url, username: row.username, password: row.password };
    const events = await limitedProviderCall(
      deps,
      (_timeoutMs, _signal): ReturnType<typeof fetchCaldavEvents> =>
        fetchCaldavEvents(creds, calendarUrl, windowStart, windowEnd)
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

async function fetchCaldavPage(
  businessId: string,
  connection: EventReadConnection,
  windowStart: Date,
  windowEnd: Date,
  deps: SearchDeps & { callGate: CallGate }
): Promise<{ hits: CalendarEventHit[]; failed: boolean; overflowed: boolean }> {
  return loadCaldavSnapshot({
    businessId,
    connectionId: connection.connectionId,
    timeMin: windowStart.toISOString(),
    timeMax: windowEnd.toISOString(),
    deps,
    fetch: (window) =>
      fetchCaldavPageLive(
        businessId,
        connection,
        new Date(window.start),
        new Date(window.end),
        deps
      )
  });
}

function hasQuery(query: CalendarEventQuery): boolean {
  const parts = searchQueryParts(query);
  return Boolean(parts.email || parts.name || parts.phones.length > 0);
}

/**
 * Events on one included calendar account. Callers that already hold the
 * connection (the Google/Microsoft/CalDAV attendee adapters) use this
 * directly. Google and Outlook accounts are read calendar by calendar.
 */
export async function searchOneReadConnection(
  businessId: string,
  connection: EventReadConnection,
  query: CalendarEventQuery,
  deps?: SearchDeps
): Promise<CalendarEventSearch> {
  if (!hasQuery(query)) return { events: [], incomplete: false, unreadable: false };
  if (connection.needsReauth) return { events: [], incomplete: true, unreadable: false };
  const shared = withCallGate(deps);
  const days = clampCalendarSearchDays(query.days);
  const now = query.now ?? new Date();
  const windowEnd = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  const startMs = now.getTime();
  const endMs = windowEnd.getTime();

  let incomplete = false;
  let unreadable = false;
  let hits: CalendarEventHit[] = [];
  if (connection.provider === "caldav") {
    const page = await fetchCaldavPage(businessId, connection, now, windowEnd, shared);
    incomplete = page.failed || page.overflowed;
    unreadable = page.failed;
    hits = page.hits;
  } else {
    const page = await fetchWorkspacePage(
      businessId,
      connection,
      now.toISOString(),
      windowEnd.toISOString(),
      shared
    );
    incomplete = page.failed || page.overflowed;
    unreadable = page.failed;
    hits = page.hits;
  }

  const matched = hits.filter(
    (hit) =>
      overlapsWindow(hit.start, hit.end, startMs, endMs) &&
      eventMatchesQuery(
        {
          title: hit.title,
          description: hit.description,
          location: hit.location,
          attendees: hit.attendees
        },
        query
      )
  );
  return { events: matched, incomplete, unreadable };
}

/**
 * Events on every calendar the coworker reads, soonest first.
 * More than {@link CALENDAR_SEARCH_RESULT_MAX} matches sets `incomplete`.
 * Read exclusions are already applied by {@link listEventReadConnections}:
 * an excluded account is omitted, and every calendar inside an included
 * account is searched.
 */
export async function searchWorkspaceCalendars(
  businessId: string,
  query: CalendarEventQuery,
  deps?: SearchDeps
): Promise<CalendarEventSearch> {
  if (!hasQuery(query)) return { events: [], incomplete: false, unreadable: false };
  const { connections } = await listEventReadConnections(businessId);
  const shared = withCallGate(deps);
  let incomplete = false;
  let unreadable = false;
  const events: CalendarEventHit[] = [];
  const seen = new Set<string>();
  const pages = await Promise.all(
    connections.map((connection) => searchOneReadConnection(businessId, connection, query, shared))
  );
  for (const page of pages) {
    if (page.incomplete) incomplete = true;
    if (page.unreadable) unreadable = true;
    for (const hit of page.events) {
      const key = `${hit.calendar.ref}:${hit.calendar.label}:${hit.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      events.push(hit);
    }
  }
  events.sort((a, b) => Date.parse(a.start as string) - Date.parse(b.start as string));
  if (events.length > CALENDAR_SEARCH_RESULT_MAX) {
    return { events: events.slice(0, CALENDAR_SEARCH_RESULT_MAX), incomplete: true, unreadable };
  }
  return { events, incomplete, unreadable };
}

/**
 * How far the book-duplicate guard looks on Google, Microsoft, and CalDAV.
 * Separate from Book up to: a second booking is refused when one already
 * exists in the next 30 days, even if the page only offers 7.
 */
export const WORKSPACE_ATTENDEE_SEARCH_DAYS = 30;
