/**
 * Coworker tool: search events by attendee email and optional name text
 * across every calendar the business reads.
 *
 * Google, Microsoft, and CalDAV come from event search. Cal.com, Acuity,
 * Vagaro, and Calendly come from their booking lookups, and only when an
 * email was given (those APIs do not take a name). A name-only search
 * still covers the workspace calendars.
 */
import { logger } from "@/lib/logger";
import {
  listCalendlyCalendarConnections,
  resolveCalendarConnection
} from "@/lib/voice-tools/connections";
import { ensureCalendarAccess } from "@/lib/calendar-tools/busy-source-store";
import { calendarAccessRef, resolveSearchWindowDays } from "@/lib/calendar-tools/calendar-access";
import { readBookingSearchHorizonDays } from "@/lib/booking-page/search-horizon";
import {
  lookupProviderBookingsForAttendee,
  type UpcomingAttendeeBooking
} from "@/lib/calendar-tools/attendee-bookings";
import { listCalUpcomingForAttendee } from "@/lib/calendar-tools/cal";
import { listAcuityUpcomingForAttendee } from "@/lib/calendar-tools/acuity";
import {
  searchWorkspaceCalendars,
  type CalendarEventHit,
  type CalendarEventQuery
} from "@/lib/calendar-tools/event-search";
import type { CalendarToolResult } from "@/lib/calendar-tools/handlers";

type CalendarSearchHit = {
  title: string;
  start: string | null;
  end: string | null;
  allDay: boolean;
  attendees: Array<{ name: string | null; email: string | null }>;
  calendar: { provider: string; label: string; ref: string };
};

const SCHEDULING = ["cal", "acuity", "vagaro", "calendly"] as const;
type SchedulingProvider = (typeof SCHEDULING)[number];

function isScheduling(provider: string): provider is SchedulingProvider {
  return (SCHEDULING as readonly string[]).includes(provider);
}

function excluded(exclusions: readonly string[], ref: string, bookingRef: string | null): boolean {
  if (bookingRef && ref === bookingRef) return false;
  return exclusions.includes(ref);
}

function fromWorkspace(hit: CalendarEventHit): CalendarSearchHit {
  return {
    title: hit.title,
    start: hit.start,
    end: hit.end,
    allDay: hit.allDay,
    attendees: hit.attendees,
    calendar: hit.calendar
  };
}

function fromBooking(
  booking: UpcomingAttendeeBooking,
  email: string,
  calendar: CalendarSearchHit["calendar"]
): CalendarSearchHit {
  return {
    title: booking.name ?? "",
    start: booking.startIso || null,
    end: null,
    allDay: false,
    attendees: [{ name: null, email }],
    calendar
  };
}

async function schedulingHits(
  businessId: string,
  email: string,
  exclusions: readonly string[],
  bookingRef: string | null
): Promise<{ hits: CalendarSearchHit[]; incomplete: boolean }> {
  const hits: CalendarSearchHit[] = [];
  let incomplete = false;
  const seen = new Set<string>();
  const conn = await resolveCalendarConnection(businessId);
  if (conn && isScheduling(conn.provider)) {
    const ref = calendarAccessRef(conn.provider, conn.connectionId);
    if (!excluded(exclusions, ref, bookingRef)) {
      seen.add(ref);
      const added = await oneScheduling(businessId, conn.provider, conn.connectionId, email, ref);
      incomplete = added.incomplete || incomplete;
      hits.push(...added.hits);
    }
  }
  const accounts = await listCalendlyCalendarConnections(businessId);
  for (const account of accounts) {
    const ref = calendarAccessRef("calendly", account.connectionId);
    if (excluded(exclusions, ref, bookingRef) || seen.has(ref)) continue;
    seen.add(ref);
    const added = await oneScheduling(businessId, "calendly", account.connectionId, email, ref);
    incomplete = added.incomplete || incomplete;
    hits.push(...added.hits);
  }
  return { hits, incomplete };
}

async function oneScheduling(
  businessId: string,
  provider: SchedulingProvider,
  connectionId: string,
  email: string,
  ref: string
): Promise<{ hits: CalendarSearchHit[]; incomplete: boolean }> {
  const calendar = { provider, label: provider, ref };
  try {
    if (provider === "cal") {
      const res = await listCalUpcomingForAttendee(businessId, { phones: [], email });
      if (!res.ok) return { hits: [], incomplete: true };
      return {
        hits: res.bookings.map((booking) => ({
          title: booking.name ?? "",
          start: booking.startIso || null,
          end: null,
          allDay: false,
          attendees: [{ name: null, email: booking.customerEmail ?? email }],
          calendar
        })),
        incomplete: false
      };
    }
    if (provider === "acuity") {
      const res = await listAcuityUpcomingForAttendee(businessId, { phones: [], email });
      if (!res.ok) return { hits: [], incomplete: true };
      return {
        hits: res.bookings.map((booking) => ({
          title: booking.name ?? "",
          start: booking.startIso || null,
          end: null,
          allDay: false,
          attendees: [{ name: null, email: booking.customerEmail ?? email }],
          calendar
        })),
        incomplete: false
      };
    }
    const conn = {
      provider,
      connectionId,
      providerConfigKey: provider === "calendly" ? "calendly-direct" : provider
    };
    const res = await lookupProviderBookingsForAttendee(
      businessId,
      conn,
      { phones: [], email },
      {},
      { mode: "existence" }
    );
    if (!res.ok) return { hits: [], incomplete: true };
    return {
      hits: res.bookings.map((booking) => fromBooking(booking, email, calendar)),
      incomplete: false
    };
  } catch (err) {
    logger.warn("calendar event search: scheduling lookup failed", {
      businessId,
      provider,
      error: err instanceof Error ? err.message : String(err)
    });
    return { hits: [], incomplete: true };
  }
}

async function searchAllCalendarEvents(
  businessId: string,
  query: CalendarEventQuery
): Promise<{ events: CalendarSearchHit[]; incomplete: boolean }> {
  const email = query.email?.trim().toLowerCase() ?? "";
  const workspace = await searchWorkspaceCalendars(businessId, query);
  const events: CalendarSearchHit[] = workspace.events.map(fromWorkspace);
  let incomplete = workspace.incomplete;
  if (email.includes("@")) {
    const policy = await ensureCalendarAccess(businessId);
    const booking = await resolveCalendarConnection(businessId);
    const bookingRef =
      booking && isScheduling(booking.provider)
        ? calendarAccessRef(booking.provider, booking.connectionId)
        : null;
    const extra = await schedulingHits(businessId, email, policy.readExclusions, bookingRef);
    if (extra.incomplete) incomplete = true;
    events.push(...extra.hits);
  }
  return { events, incomplete };
}

/**
 * Tool entry. Email or name is required. `days` defaults to Book up to
 * (14 when the business has no booking page) and cannot pass that window.
 */
export async function searchCalendarEventsTool(
  businessId: string,
  args: { email?: string; name?: string; days?: number }
): Promise<CalendarToolResult> {
  const email = args.email?.trim() ?? "";
  const name = args.name?.trim() ?? "";
  if (!email && !name) {
    return {
      ok: false,
      detail: "email_or_name_required",
      message: "Pass an attendee email, a name, or both."
    };
  }
  const horizon = await readBookingSearchHorizonDays(businessId);
  const days = resolveSearchWindowDays(args.days, horizon);
  const found = await searchAllCalendarEvents(businessId, {
    email: email || null,
    name: name || null,
    days
  });
  return {
    ok: true,
    data: { events: found.events, incomplete: found.incomplete, days }
  };
}
