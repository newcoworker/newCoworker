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
import { listSchedulingCalendarChoices } from "@/lib/calendar-tools/scheduling-access";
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

/** A dated booking past `days` is outside the tool window. A missing start stays. */
function withinAdvanceWindow(start: string | null, now: Date, days: number): boolean {
  if (!start) return true;
  const startMs = Date.parse(start);
  if (!Number.isFinite(startMs)) return true;
  return startMs < now.getTime() + days * 24 * 60 * 60 * 1000;
}

async function schedulingHits(
  businessId: string,
  email: string,
  exclusions: readonly string[],
  bookingRef: string | null,
  now: Date,
  days: number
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
  // Vagaro, Acuity, and Cal.com are one account each, and that account is
  // not always the precedence winner. The Bookings card still lists it, so
  // the search has to read it too. A needs-reauth extra is skipped: the
  // lookup would fail and mark an otherwise good search incomplete.
  try {
    const choices = await listSchedulingCalendarChoices(businessId);
    for (const choice of choices) {
      if (seen.has(choice.ref) || choice.needsReauth) continue;
      if (excluded(exclusions, choice.ref, bookingRef)) continue;
      seen.add(choice.ref);
      const connectionId = choice.ref.slice(choice.ref.indexOf(":") + 1);
      const added = await oneScheduling(
        businessId,
        choice.provider,
        connectionId,
        email,
        choice.ref
      );
      incomplete = added.incomplete || incomplete;
      hits.push(...added.hits);
    }
  } catch (err) {
    logger.warn("calendar event search: scheduling account list failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    incomplete = true;
  }
  return {
    hits: hits.filter((hit) => withinAdvanceWindow(hit.start, now, days)),
    incomplete
  };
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
  query: CalendarEventQuery & { days: number; now: Date }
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
    const extra = await schedulingHits(
      businessId,
      email,
      policy.readExclusions,
      bookingRef,
      query.now,
      query.days
    );
    if (extra.incomplete) incomplete = true;
    events.push(...extra.hits);
  }
  return { events, incomplete };
}

const CUSTOMER_CALENDAR_LABEL: Record<string, string> = {
  google: "Google",
  microsoft: "Microsoft 365",
  caldav: "CalDAV",
  cal: "Cal.com",
  acuity: "Acuity",
  vagaro: "Vagaro",
  calendly: "Calendly"
};

/**
 * A customer channel may only learn about the person it named. Other
 * guests, and the address of the connected account, stay off the result.
 */
function redactForCustomer(events: CalendarSearchHit[], email: string): CalendarSearchHit[] {
  const want = email.trim().toLowerCase();
  const kept: CalendarSearchHit[] = [];
  for (const event of events) {
    const self = event.attendees.find(
      (person) => person.email?.trim().toLowerCase() === want
    );
    if (!self) continue;
    kept.push({
      title: event.title,
      start: event.start,
      end: event.end,
      allDay: event.allDay,
      attendees: [{ name: self.name, email: want }],
      calendar: {
        provider: event.calendar.provider,
        label: CUSTOMER_CALENDAR_LABEL[event.calendar.provider] ?? event.calendar.provider,
        ref: event.calendar.ref
      }
    });
  }
  return kept;
}

/**
 * Tool entry. Email or name is required. `days` defaults to Book up to
 * (14 when the business has no booking page) and cannot pass that window.
 *
 * `audience: "customer"` is the website, phone, text, and email coworkers.
 * Those calls require an email and return only that person's own row.
 * Owner chat keeps the full attendee list. The default is the owner view.
 */
export async function searchCalendarEventsTool(
  businessId: string,
  args: { email?: string; name?: string; days?: number },
  options?: { audience?: "owner" | "customer"; now?: Date }
): Promise<CalendarToolResult> {
  const email = args.email?.trim() ?? "";
  const name = args.name?.trim() ?? "";
  const audience = options?.audience ?? "owner";
  if (audience === "customer" && !email.includes("@")) {
    return {
      ok: false,
      detail: "email_required",
      message:
        "Pass the email address of the person you are helping. A name alone cannot be searched on this channel."
    };
  }
  if (!email && !name) {
    return {
      ok: false,
      detail: "email_or_name_required",
      message: "Pass an attendee email, a name, or both."
    };
  }
  const horizon = await readBookingSearchHorizonDays(businessId);
  const days = resolveSearchWindowDays(args.days, horizon);
  const now = options?.now ?? new Date();
  const found = await searchAllCalendarEvents(businessId, {
    email: email || null,
    name: audience === "customer" ? null : name || null,
    days,
    now
  });
  const events = audience === "customer" ? redactForCustomer(found.events, email) : found.events;
  return {
    ok: true,
    data: { events, incomplete: found.incomplete, days }
  };
}
