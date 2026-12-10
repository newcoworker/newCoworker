/**
 * Calendly provider cores for the calendar tools.
 *
 * Calendly's API is deliberately narrower than Google/Microsoft: it can list
 * an event type's bookable times, but it cannot CREATE a booking on the
 * invitee's behalf, invitees always confirm through a Calendly page. So:
 *
 *   - findCalendlySlots        → GET /event_type_available_times, mapped to
 *     the same `{slots, timezone}` shape the other providers return.
 *   - createCalendlyBookingLink → POST /scheduling_links with
 *     `max_event_count: 1`; the result carries `bookingLink` and the distinct
 *     detail `booking_link_created` so the model knows the appointment is NOT
 *     booked yet, it must send the link to the customer to finish.
 *
 * Both pick the owner's active event type whose duration is closest to the
 * requested duration (ties go to the earlier listing).
 *
 * One transport: CALENDLY_DIRECT_KEY (dashboard-pasted Personal Access
 * Token) → direct calls to api.calendly.com via src/lib/calendly/client.ts.
 * The legacy Nango OAuth transport was removed in the 2026-07 dead-code
 * sweep (production never had live Nango Calendly connections); a conn
 * carrying any other key maps to null = "not usable", the same semantics a
 * stale link always had.
 */

import { calendlyDirectRequest } from "@/lib/calendly/client";
import {
  getActiveCalendlyConnection,
  getCalendlyConnectionById
} from "@/lib/db/calendly-connections";
import {
  CALENDLY_DIRECT_KEY,
  type ResolvedVoiceConnection
} from "@/lib/voice-tools/connections";
// Country-code-tolerant phone comparison: our side holds E.164 ("+1548…")
// while Calendly may store the invitee's number nationally ("548…") or vice
// versa, so exact digit equality misses real matches (Bugbot on PR #584).
import { digitsOf, phoneDigitsMatch } from "@/lib/calendar-tools/phone-match";
import type { CalendarToolResult } from "@/lib/calendar-tools/handlers";

/** Calendly rejects availability queries spanning more than 7 days. */
export const CALENDLY_MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Calendly rejects start times in the past; nudge "now" forward a minute. */
export const CALENDLY_MIN_LEAD_MS = 60 * 1000;
/** Match the other providers: offer at most 3 candidate slots. */
const MAX_SLOTS = 3;

export type CalendlyEventType = {
  uri: string;
  name: string;
  /** Minutes. */
  duration: number;
  schedulingUrl: string | null;
};

export type CalendlyFindSlotsArgs = {
  windowStart: Date;
  windowEnd: Date;
  durationMinutes: number;
  purpose?: string;
  /** Already resolved (model choice → business tz → UTC) by the caller. */
  timezone: string;
};

export type CalendlyBookingLinkArgs = {
  startIso: string;
  endIso: string;
};

export type CalendlyRequestConfig = {
  endpoint: string;
  method: "GET" | "POST" | "DELETE";
  params?: Record<string, string>;
  data?: unknown;
};

/**
 * Direct-PAT request. Null means "not usable" (missing/inactive direct row,
 * revoked PAT, or a conn that isn't the direct key at all, legacy Nango
 * conns land here since the proxy transport was removed), which callers map
 * to `calendar_not_connected`. Exported for the AiFlow calendar-trigger
 * poller (src/lib/ai-flows/calendly-poll.ts) and the webhook-subscription
 * lifecycle, which share the transport.
 */
export async function calendlyRequest(
  businessId: string,
  conn: ResolvedVoiceConnection,
  config: CalendlyRequestConfig
): Promise<{ data: unknown } | null> {
  if (conn.providerConfigKey !== CALENDLY_DIRECT_KEY) return null;
  // conn.connectionId names WHICH calendly_connections row carries the PAT
  // (a business can link several accounts). A row that RESOLVES but is
  // disabled refuses, falling back to the primary here would query one
  // account's calendar with another account's token. Only an id that
  // matches no row at all (legacy conns from before ids were stamped,
  // injected test shapes) falls back to the primary connection, the
  // pre-multi behavior.
  const byId = conn.connectionId
    ? await getCalendlyConnectionById(businessId, conn.connectionId).catch(() => null)
    : null;
  if (byId) {
    if (!byId.is_active || byId.needs_reauth) return null;
    return calendlyDirectRequest(byId.accessToken, config);
  }
  const row = await getActiveCalendlyConnection(businessId);
  if (!row) return null;
  return calendlyDirectRequest(row.accessToken, config);
}

/**
 * The connected account's user URI, the required `user` filter for the
 * event-types listing. Null when the connection is unusable (revoked PAT /
 * missing row).
 */
/**
 * A named Calendly row that exists but cannot be read is a failed check,
 * not "no calendar". "No calendar" is what lets the guard offer the native
 * booking page, or what used to happen after the resolver skipped a
 * needs_reauth primary and read a different account.
 */
async function calendlyReadDetail(
  businessId: string,
  conn: ResolvedVoiceConnection
): Promise<"calendar_lookup_failed" | "calendar_not_connected"> {
  if (conn.providerConfigKey !== CALENDLY_DIRECT_KEY || !conn.connectionId) {
    return "calendar_not_connected";
  }
  const row = await getCalendlyConnectionById(businessId, conn.connectionId).catch(() => null);
  return row ? "calendar_lookup_failed" : "calendar_not_connected";
}

async function resolveUserUri(
  businessId: string,
  conn: ResolvedVoiceConnection
): Promise<string | null> {
  const res = await calendlyRequest(businessId, conn, {
    endpoint: "/users/me",
    method: "GET"
  });
  if (!res) return null;
  const data = res.data as { resource?: { uri?: string } };
  const uri = data?.resource?.uri;
  return typeof uri === "string" && uri.length > 0 ? uri : null;
}

type EventTypesBody = {
  collection?: Array<{
    uri?: string;
    name?: string;
    duration?: number;
    active?: boolean;
    scheduling_url?: string;
  }>;
};

/**
 * The user's active event type whose duration is closest to the requested
 * duration. Returns:
 *   - `{ eventType }` on success,
 *   - `"not_connected"` when the proxy refuses the link,
 *   - `"no_event_types"` when the account has no active event types.
 */
export async function pickCalendlyEventType(
  businessId: string,
  conn: ResolvedVoiceConnection,
  durationMinutes: number
): Promise<{ eventType: CalendlyEventType } | "not_connected" | "no_event_types"> {
  const userUri = await resolveUserUri(businessId, conn);
  if (!userUri) return "not_connected";

  const res = await calendlyRequest(businessId, conn, {
    endpoint: "/event_types",
    method: "GET",
    params: { user: userUri, active: "true", count: "100" }
  });
  if (!res) return "not_connected";

  const items = ((res.data as EventTypesBody)?.collection ?? [])
    .filter(
      (e): e is { uri: string; name?: string; duration?: number; scheduling_url?: string } =>
        typeof e?.uri === "string" && e.uri.length > 0 && e.active !== false
    )
    .map((e) => ({
      uri: e.uri,
      name: typeof e.name === "string" ? e.name : "Appointment",
      duration: typeof e.duration === "number" && e.duration > 0 ? e.duration : 30,
      schedulingUrl: typeof e.scheduling_url === "string" ? e.scheduling_url : null
    }));
  if (items.length === 0) return "no_event_types";

  let best = items[0];
  for (const candidate of items.slice(1)) {
    const bestGap = Math.abs(best.duration - durationMinutes);
    const gap = Math.abs(candidate.duration - durationMinutes);
    if (gap < bestGap) best = candidate;
  }
  return { eventType: best };
}

type AvailableTimesBody = {
  collection?: Array<{
    status?: string;
    start_time?: string;
    scheduling_url?: string;
  }>;
};

/**
 * One available-times page. Calendly rejects a range longer than 7 days, so
 * a longer look-ahead is several of these, earliest first.
 */
function readAvailableStarts(data: unknown): Array<{ start_time: string }> {
  return ((data as AvailableTimesBody)?.collection ?? [])
    .filter(
      (t): t is { status?: string; start_time: string } =>
        typeof t?.start_time === "string" && (t.status === undefined || t.status === "available")
    );
}

/**
 * `calendar_find_slots` core for Calendly connections. Each request stays
 * inside Calendly's 7-day limit. When the caller asks for longer (the
 * confirmation guard uses 14 days), empty earlier weeks are followed by the
 * next week until 3 open times or the horizon.
 */
export async function findCalendlySlots(
  businessId: string,
  conn: ResolvedVoiceConnection,
  args: CalendlyFindSlotsArgs
): Promise<CalendarToolResult> {
  const picked = await pickCalendlyEventType(businessId, conn, args.durationMinutes);
  if (picked === "not_connected") {
    return { ok: false, detail: await calendlyReadDetail(businessId, conn) };
  }
  if (picked === "no_event_types") return { ok: false, detail: "calendly_no_event_types" };
  const { eventType } = picked;

  const startMs = Math.max(args.windowStart.getTime(), Date.now() + CALENDLY_MIN_LEAD_MS);
  const horizonEnd = Math.min(args.windowEnd.getTime(), startMs + CALENDLY_MAX_WINDOW_MS * 2);
  if (horizonEnd <= startMs) {
    // The requested window is entirely in the past.
    return { ok: false, detail: "invalid_window" };
  }

  const durationMs = eventType.duration * 60_000;
  const found: Array<{ start_time: string }> = [];
  let cursor = startMs;
  while (cursor < horizonEnd && found.length < MAX_SLOTS) {
    const chunkEnd = Math.min(horizonEnd, cursor + CALENDLY_MAX_WINDOW_MS);
    const res = await calendlyRequest(businessId, conn, {
      endpoint: "/event_type_available_times",
      method: "GET",
      params: {
        event_type: eventType.uri,
        start_time: new Date(cursor).toISOString(),
        end_time: new Date(chunkEnd).toISOString()
      }
    });
    if (!res) {
      if (found.length === 0) {
        return { ok: false, detail: await calendlyReadDetail(businessId, conn) };
      }
      break;
    }
    for (const row of readAvailableStarts(res.data)) {
      if (found.length >= MAX_SLOTS) break;
      found.push(row);
    }
    cursor = chunkEnd;
  }

  const slots = found.map((t) => {
    const start = new Date(t.start_time);
    return {
      startIso: start.toISOString(),
      endIso: new Date(start.getTime() + durationMs).toISOString()
    };
  });

  return {
    ok: true,
    data: {
      slots,
      timezone: args.timezone,
      purpose: args.purpose ?? null,
      // Calendly event types have a FIXED duration; echo the real one so the
      // model presents accurate times even when the request asked for another.
      durationMinutes: eventType.duration,
      provider: "calendly",
      eventTypeName: eventType.name,
      schedulingUrl: eventType.schedulingUrl
    }
  };
}

type SchedulingLinkBody = {
  resource?: { booking_url?: string };
};

// ── Appointment lifecycle (reschedule / cancel) ─────────────────────────────
//
// A Calendly "booking" is completed by the INVITEE on a Calendly page, so no
// event id ever lands in our booking ledger, lifecycle operations locate the
// scheduled event through Calendly's own API instead: list the user's active
// upcoming events, then match an invitee by email or SMS-reminder number.
//
//   - cancel      → POST /scheduled_events/{uuid}/cancellation: a REAL
//     cancellation; Calendly emails the invitee exactly one notice.
//   - reschedule  → Calendly cannot move an event on the invitee's behalf
//     (same constraint as booking). Every invitee carries a reschedule_url,
//     so the core returns it with the distinct detail
//     `reschedule_link_created`, the model sends the link and must never
//     describe the reschedule as done (mirrors booking_link_created).

/** Upcoming events scanned when matching the customer. */
const LIFECYCLE_EVENT_SCAN = 20;


type ScheduledEventsBody = {
  collection?: Array<{ uri?: string; start_time?: string }>;
};

type InviteesBody = {
  collection?: Array<{
    email?: string;
    text_reminder_number?: string;
    reschedule_url?: string;
    cancel_url?: string;
    status?: string;
  }>;
};

export type CalendlyLocatedEvent = {
  /** Full event URI (https://api.calendly.com/scheduled_events/UUID). */
  eventUri: string;
  /** Bare UUID, used for the cancellation POST. */
  eventUuid: string;
  rescheduleUrl: string | null;
};

function calendlyHttpStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null || !("status" in err)) return undefined;
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

function toLocatedEvent(
  eventUri: string,
  eventUuid: string,
  match: { reschedule_url?: string }
): CalendlyLocatedEvent {
  return {
    eventUri,
    eventUuid,
    rescheduleUrl:
      typeof match.reschedule_url === "string" && match.reschedule_url.length > 0
        ? match.reschedule_url
        : null
  };
}

/**
 * A ledger bookingId already names the Calendly event. Read that event
 * directly. The upcoming-events list is the wrong place: it is only the
 * first page of future events, so a later page, an event that already
 * started, or a name-only row (no phone and no email) would miss it.
 */
async function locateNamedCalendlyEvent(
  businessId: string,
  conn: ResolvedVoiceConnection,
  eventUuid: string,
  phoneDigits: string,
  emailLc: string
): Promise<{ event: CalendlyLocatedEvent } | "not_connected" | "not_found"> {
  let eventRes: { data: unknown } | null;
  try {
    eventRes = await calendlyRequest(businessId, conn, {
      endpoint: `/scheduled_events/${encodeURIComponent(eventUuid)}`,
      method: "GET"
    });
  } catch (err) {
    if (calendlyHttpStatus(err) === 404) return "not_found";
    throw err;
  }
  if (!eventRes) return "not_connected";
  const resource = (eventRes.data as { resource?: { uri?: string; status?: string } } | null)
    ?.resource;
  const uri = resource?.uri;
  if (typeof uri !== "string" || uri.length === 0 || resource?.status === "canceled") {
    return "not_found";
  }
  const inviteesRes = await calendlyRequest(businessId, conn, {
    endpoint: `/scheduled_events/${encodeURIComponent(eventUuid)}/invitees`,
    method: "GET",
    params: { count: "10" }
  });
  if (!inviteesRes) return "not_connected";
  const invitees = ((inviteesRes.data as InviteesBody)?.collection ?? []).filter(
    (i) => !!i && i.status !== "canceled"
  );
  const phoneMatch =
    phoneDigits.length > 0
      ? invitees.find((i) => {
          const inviteePhone =
            typeof i.text_reminder_number === "string" ? digitsOf(i.text_reminder_number) : "";
          return inviteePhone.length > 0 && phoneDigitsMatch(inviteePhone, phoneDigits);
        })
      : undefined;
  const emailMatch =
    emailLc.length > 0
      ? invitees.find((i) => typeof i.email === "string" && i.email.toLowerCase() === emailLc)
      : undefined;
  // The first invitee is only safe when the booking named nobody: a name-only
  // ledger row has no phone or email to match. A supplied identity that
  // matches nobody must not receive another invitee's reschedule link.
  const identified = phoneDigits.length > 0 || emailLc.length > 0;
  const invitee = phoneMatch ?? emailMatch ?? (identified ? undefined : invitees[0]);
  if (!invitee) return "not_found";
  return { event: toLocatedEvent(uri, eventUuid, invitee) };
}

/**
 * The customer's next upcoming active event, matched by invitee SMS number
 * or email. When BOTH identities are supplied, a phone match is
 * authoritative and wins over any email-only match on an earlier event: the
 * phone is the surface-verified identity (the number that texted us), while
 * the model-supplied email can be stale or shared, an OR across
 * earliest-first events would let the wrong booking win (Bugbot on PR #584).
 * A caller that already named the event (eventUuid from a ledger bookingId)
 * reads that event instead of this scan.
 * Returns:
 *   - `{ event }` on a match,
 *   - `"not_connected"` when the transport refuses,
 *   - `"not_found"` when no upcoming event has a matching active invitee.
 */
export async function findCalendlyScheduledEvent(
  businessId: string,
  conn: ResolvedVoiceConnection,
  attendee: { phone?: string | null; email?: string | null; eventUuid?: string | null }
): Promise<{ event: CalendlyLocatedEvent } | "not_connected" | "not_found"> {
  const phoneDigits = attendee.phone?.trim() ? digitsOf(attendee.phone) : "";
  const emailLc = attendee.email?.trim().toLowerCase() ?? "";
  const namedUuid = attendee.eventUuid?.trim() ?? "";
  if (namedUuid) {
    return locateNamedCalendlyEvent(businessId, conn, namedUuid, phoneDigits, emailLc);
  }
  if (!phoneDigits && !emailLc) return "not_found";

  const userUri = await resolveUserUri(businessId, conn);
  if (!userUri) return "not_connected";

  const eventsRes = await calendlyRequest(businessId, conn, {
    endpoint: "/scheduled_events",
    method: "GET",
    params: {
      user: userUri,
      status: "active",
      min_start_time: new Date().toISOString(),
      sort: "start_time:asc",
      count: String(LIFECYCLE_EVENT_SCAN)
    }
  });
  if (!eventsRes) return "not_connected";

  const events = ((eventsRes.data as ScheduledEventsBody)?.collection ?? []).filter(
    (e): e is { uri: string } => typeof e?.uri === "string" && e.uri.length > 0
  );
  const toLocated = (
    event: { uri: string },
    eventUuid: string,
    match: { reschedule_url?: string }
  ): CalendlyLocatedEvent => toLocatedEvent(event.uri, eventUuid, match);

  // Earliest event with an email-only match, used ONLY if no event in the
  // whole scan matches the phone.
  let emailFallback: CalendlyLocatedEvent | null = null;

  for (const event of events) {
    const eventUuid = event.uri.slice(event.uri.lastIndexOf("/") + 1);
    if (!eventUuid) continue;
    const inviteesRes = await calendlyRequest(businessId, conn, {
      endpoint: `/scheduled_events/${encodeURIComponent(eventUuid)}/invitees`,
      method: "GET",
      params: { count: "10" }
    });
    if (!inviteesRes) return "not_connected";
    const invitees = ((inviteesRes.data as InviteesBody)?.collection ?? []).filter(
      (i) => i?.status !== "canceled"
    );

    const phoneMatch =
      phoneDigits.length > 0
        ? invitees.find((i) => {
            const inviteePhone =
              typeof i.text_reminder_number === "string" ? digitsOf(i.text_reminder_number) : "";
            return inviteePhone.length > 0 && phoneDigitsMatch(inviteePhone, phoneDigits);
          })
        : undefined;
    if (phoneMatch) return { event: toLocated(event, eventUuid, phoneMatch) };

    if (!emailFallback && emailLc.length > 0) {
      const emailMatch = invitees.find(
        (i) => typeof i.email === "string" && i.email.toLowerCase() === emailLc
      );
      if (emailMatch) emailFallback = toLocated(event, eventUuid, emailMatch);
    }
  }
  return emailFallback ? { event: emailFallback } : "not_found";
}

/**
 * `calendar_cancel_appointment` core for Calendly connections: a real
 * API-side cancellation, Calendly emails the invitee ONE notice.
 */
export async function cancelCalendlyAppointment(
  businessId: string,
  conn: ResolvedVoiceConnection,
  attendee: { phone?: string | null; email?: string | null; eventUuid?: string | null }
): Promise<CalendarToolResult> {
  const located = await findCalendlyScheduledEvent(businessId, conn, attendee);
  if (located === "not_connected") return { ok: false, detail: "calendar_not_connected" };
  if (located === "not_found") return { ok: false, detail: "booking_not_found" };

  const res = await calendlyRequest(businessId, conn, {
    endpoint: `/scheduled_events/${encodeURIComponent(located.event.eventUuid)}/cancellation`,
    method: "POST",
    data: { reason: "Canceled at the customer's request via the business's assistant." }
  });
  // The locate steps succeeded moments ago, so an unusable response here is
  // a failed MUTATION on a connected account, reporting it as a missing
  // calendar would steer the model to "you cannot cancel any appointment"
  // (Bugbot on PR #584; same rationale as the Graph mutations on PR #577).
  if (!res) return { ok: false, detail: "calendar_cancel_failed" };

  return {
    ok: true,
    data: { eventId: located.event.eventUuid, provider: "calendly", canceled: true }
  };
}

/**
 * `calendar_reschedule_appointment` core for Calendly connections: returns
 * the invitee's own reschedule link (detail `reschedule_link_created`),
 * Calendly cannot move an event on the invitee's behalf, so the customer
 * picks the new time themselves and the SAME event is updated by Calendly.
 */
export async function createCalendlyRescheduleLink(
  businessId: string,
  conn: ResolvedVoiceConnection,
  attendee: { phone?: string | null; email?: string | null; eventUuid?: string | null }
): Promise<CalendarToolResult> {
  const located = await findCalendlyScheduledEvent(businessId, conn, attendee);
  if (located === "not_connected") return { ok: false, detail: "calendar_not_connected" };
  if (located === "not_found") return { ok: false, detail: "booking_not_found" };
  if (!located.event.rescheduleUrl) {
    // An active invitee without a reschedule_url is unexpected; treat it as
    // a failed reschedule so the model escalates instead of inventing links.
    return { ok: false, detail: "calendar_reschedule_failed" };
  }

  return {
    ok: true,
    detail: "reschedule_link_created",
    data: {
      eventId: located.event.eventUuid,
      provider: "calendly",
      rescheduleLink: located.event.rescheduleUrl,
      rescheduled: false
    }
  };
}

/**
 * `calendar_book_appointment` core for Calendly connections. Creates a
 * SINGLE-USE scheduling link for the best-matching event type. The result is
 * ok:true with detail `booking_link_created`, the appointment does not exist
 * until the customer completes the Calendly page, and the tool copy tells the
 * model to send `bookingLink` onward rather than confirm a booked time.
 */
export async function createCalendlyBookingLink(
  businessId: string,
  conn: ResolvedVoiceConnection,
  args: CalendlyBookingLinkArgs
): Promise<CalendarToolResult> {
  const startMs = Date.parse(args.startIso);
  if (!Number.isFinite(startMs) || startMs < Date.now() + CALENDLY_MIN_LEAD_MS) {
    return {
      ok: false,
      detail: "invalid_window",
      message:
        "That start is not a bookable future time. Do not say that time works and do not send a booking link for it."
    };
  }
  const requestedMinutes = Math.max(
    1,
    Math.round((new Date(args.endIso).getTime() - new Date(args.startIso).getTime()) / 60_000)
  );
  const picked = await pickCalendlyEventType(businessId, conn, requestedMinutes);
  if (picked === "not_connected") {
    return { ok: false, detail: await calendlyReadDetail(businessId, conn) };
  }
  if (picked === "no_event_types") return { ok: false, detail: "calendly_no_event_types" };
  const { eventType } = picked;

  // A single-use link does not hold the requested start. Refuse it unless
  // that start is actually in the event type's open times (KYP Ads, Oct 26
  // 2026: the coworker sent a link for 5pm Pacific, which was not open).
  const endMs = Math.min(startMs + 36 * 60 * 60 * 1000, startMs + CALENDLY_MAX_WINDOW_MS);
  const times = await calendlyRequest(businessId, conn, {
    endpoint: "/event_type_available_times",
    method: "GET",
    params: {
      event_type: eventType.uri,
      start_time: new Date(startMs).toISOString(),
      end_time: new Date(endMs).toISOString()
    }
  });
  if (!times) return { ok: false, detail: await calendlyReadDetail(businessId, conn) };
  const openStarts = ((times.data as AvailableTimesBody)?.collection ?? [])
    .filter(
      (t): t is { status?: string; start_time: string } =>
        typeof t?.start_time === "string" && (t.status === undefined || t.status === "available")
    )
    .map((t) => new Date(t.start_time))
    .filter((d) => Number.isFinite(d.getTime()));
  const matched = openStarts.some((d) => Math.abs(d.getTime() - startMs) <= 2 * 60 * 1000);
  if (!matched) {
    const alternatives = openStarts.slice(0, MAX_SLOTS).map((d) => ({
      startIso: d.toISOString(),
      endIso: new Date(d.getTime() + eventType.duration * 60_000).toISOString()
    }));
    return {
      ok: false,
      detail: "slot_unavailable",
      message:
        "That start is not an open time on the calendar. Do not say that time works and do not send a booking link for it. Offer only the returned open slots, or say someone from the team will confirm.",
      data: { slots: alternatives, provider: "calendly" }
    };
  }

  const res = await calendlyRequest(businessId, conn, {
    endpoint: "/scheduling_links",
    method: "POST",
    data: {
      max_event_count: 1,
      owner: eventType.uri,
      owner_type: "EventType"
    }
  });
  if (!res) return { ok: false, detail: "calendar_not_connected" };

  const bookingUrl = (res.data as SchedulingLinkBody)?.resource?.booking_url;
  if (typeof bookingUrl !== "string" || bookingUrl.length === 0) {
    return { ok: false, detail: "calendar_book_failed" };
  }

  return {
    ok: true,
    detail: "booking_link_created",
    data: {
      // Keep the Google/Microsoft success keys so downstream consumers that
      // read eventId/htmlLink/provider/calendar keep working.
      eventId: null,
      htmlLink: bookingUrl,
      provider: "calendly",
      calendar: "calendly",
      bookingLink: bookingUrl,
      eventTypeName: eventType.name,
      verifiedStartIso: args.startIso
    }
  };
}
