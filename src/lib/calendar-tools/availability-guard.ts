/**
 * Recheck a customer-facing reply against the tenant's real booking source
 * before it is sent. Business hours are not a source. A failed lookup, a
 * link-only Setmore page, or an unreadable calendar rewrites the reply
 * instead of letting "that time works" through.
 */
import { listSlotsForBusiness } from "@/lib/booking-page/service";
import {
  findUpcomingBookingsForAttendee,
  type AttendeeIdentifiers,
  type UpcomingAttendeeBooking
} from "@/lib/calendar-tools/attendee-bookings";
import { getBusinessTimezone } from "@/lib/db/businesses";
import { logger } from "@/lib/logger";
import {
  applyAvailabilityEvidence,
  parseCustomerTurn,
  parseRequestedInstants,
  replyNeedsAvailabilityCheck,
  slotsFromUnknown,
  type AvailabilityEvidence,
  type ParsedRequest,
  type SlotInstant
} from "../../../supabase/functions/_shared/availability_confirmation";
import { notifyAvailabilityHandoff } from "./availability-handoff";
import { findCalendarSlots, type CalendarToolResult, type FindSlotsArgs } from "./handlers";

const DURATION_MINUTES = 30;
// After the requested instant misses, look forward this far for the next
// real openings. Seven days was short for a sparse book (a closed day, then
// nothing until the following week). Fourteen matches the native booking
// page's default horizon.
const WIDER_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const MATCH_MS = 2 * 60 * 1000;

type FindFn = (businessId: string, args: FindSlotsArgs) => Promise<CalendarToolResult>;
type NativeFn = (
  businessId: string,
  durationMinutes: number,
  opts?: { nowOverride?: Date }
) => Promise<{ ok: boolean; detail?: string; slots?: SlotInstant[]; timezone?: string }>;

type AvailabilityGuardDeps = {
  findSlots?: FindFn;
  nativeSlots?: NativeFn;
  businessTimezone?: (businessId: string) => Promise<string | null>;
  notifyTeam?: (businessId: string, reason: string) => Promise<void>;
  findUpcomingBookings?: (
    businessId: string,
    ids: AttendeeIdentifiers
  ) => Promise<UpcomingAttendeeBooking[]>;
};

/** Alert reason when the lead's own booking lookup fails outright. */
const BOOKING_LOOKUP_FAILED_REASON = "attendee_booking_lookup_failed";

type AvailabilityGuardResult = { reply: string; rewritten: boolean; reason: string };

const SPEAKER_LINE_RE = /^(?:\[(Visitor|Owner)\]:|Texter:)\s*(.*)$/;

/**
 * Current turn plus earlier visitor or owner lines from a replayed
 * transcript. A follow-up ("that link will not book") often drops the clock.
 */
export function customerTextWithHistory(args: { current: string; historyText?: string | null }): string {
  const prior: string[] = [];
  const history = args.historyText ?? "";
  for (const raw of history.split("\n")) {
    const match = raw.match(SPEAKER_LINE_RE);
    if (!match) continue;
    const line = match[2].trim();
    if (line.length === 0) continue;
    prior.push(match[1] === "Owner" ? `Owner: ${line}` : line);
  }
  const current = args.current.trim();
  if (current.length === 0) return prior.join("\n");
  prior.push(current);
  return prior.join("\n");
}

function providerOf(data: unknown): string {
  if (data && typeof data === "object" && typeof (data as { provider?: unknown }).provider === "string") {
    const provider = (data as { provider: string }).provider.trim();
    if (provider) return provider;
  }
  return "calendar";
}

function pageUrlOf(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const row = data as { bookingLink?: unknown; schedulingUrl?: unknown; pageUrl?: unknown };
  for (const value of [row.bookingLink, row.schedulingUrl, row.pageUrl]) {
    if (typeof value === "string" && /^https:\/\/\S+$/i.test(value.trim())) return value.trim();
  }
  return undefined;
}

function matches(startIso: string, instant: number): boolean {
  const ms = Date.parse(startIso);
  return Number.isFinite(ms) && Math.abs(ms - instant) <= MATCH_MS;
}

function covers(slots: SlotInstant[], instants: number[]): boolean {
  return instants.every((instant) => slots.some((slot) => matches(slot.startIso, instant)));
}

async function nativeEvidence(
  native: NativeFn,
  businessId: string,
  parsed: ParsedRequest,
  now: Date,
  zone: string
): Promise<AvailabilityEvidence> {
  let listed: Awaited<ReturnType<NativeFn>>;
  try {
    listed = await native(businessId, DURATION_MINUTES, { nowOverride: now });
  } catch {
    return { status: "unverified", detail: "native_lookup_threw" };
  }
  if (!listed.ok || !listed.slots) {
    return { status: "unverified", detail: listed.detail ?? "native_unavailable" };
  }
  const slots = listed.slots.filter((slot) => typeof slot.startIso === "string");
  if (covers(slots, parsed.instants)) {
    return { status: "open", provider: "native", timezone: listed.timezone || zone, slots };
  }
  return { status: "closed", provider: "native", timezone: listed.timezone || zone, slots };
}

async function lookupEvidence(
  find: FindFn,
  native: NativeFn,
  businessId: string,
  parsed: ParsedRequest,
  now: Date,
  zone: string
): Promise<AvailabilityEvidence> {
  let provider = "calendar";
  let pageUrl: string | undefined;
  for (const instant of parsed.instants) {
    let result: CalendarToolResult;
    try {
      result = await find(businessId, {
        earliest: new Date(instant).toISOString(),
        latest: new Date(instant + DURATION_MINUTES * 60_000).toISOString(),
        durationMinutes: DURATION_MINUTES,
        timezone: zone
      });
    } catch {
      return { status: "unverified", detail: "lookup_threw" };
    }
    if (result.detail === "setmore_link_only") {
      return { status: "unverified", detail: "setmore_link_only", pageUrl: pageUrlOf(result.data) };
    }
    if (result.detail === "business_hours_only") {
      return { status: "unverified", detail: "business_hours_only" };
    }
    if (!result.ok && result.detail === "calendar_not_connected") {
      return nativeEvidence(native, businessId, parsed, now, zone);
    }
    if (!result.ok) {
      return { status: "unverified", detail: result.detail ?? "lookup_failed" };
    }
    provider = providerOf(result.data);
    pageUrl = pageUrl ?? pageUrlOf(result.data);
    if (!covers(slotsFromUnknown(result.data), [instant])) {
      return widerOrClosed(find, businessId, parsed, now, zone, provider, pageUrl);
    }
  }
  return {
    status: "open",
    provider,
    timezone: zone,
    slots: parsed.instants.map((instant) => ({ startIso: new Date(instant).toISOString() }))
  };
}

async function widerOrClosed(
  find: FindFn,
  businessId: string,
  parsed: ParsedRequest,
  now: Date,
  zone: string,
  provider: string,
  pageUrl: string | undefined
): Promise<AvailabilityEvidence> {
  let wider: CalendarToolResult;
  try {
    wider = await find(businessId, {
      earliest: now.toISOString(),
      latest: new Date(now.getTime() + WIDER_WINDOW_MS).toISOString(),
      durationMinutes: DURATION_MINUTES,
      timezone: zone
    });
  } catch {
    return { status: "unverified", detail: "lookup_threw" };
  }
  if (wider.detail === "setmore_link_only") {
    return { status: "unverified", detail: "setmore_link_only", pageUrl: pageUrlOf(wider.data) ?? pageUrl };
  }
  if (wider.detail === "business_hours_only") {
    return { status: "unverified", detail: "business_hours_only" };
  }
  if (!wider.ok) {
    return { status: "unverified", detail: wider.detail ?? "lookup_failed" };
  }
  const slots = slotsFromUnknown(wider.data);
  const nextProvider = providerOf(wider.data);
  const nextUrl = pageUrlOf(wider.data) ?? pageUrl;
  if (covers(slots, parsed.instants)) {
    return { status: "open", provider: nextProvider, timezone: zone, slots };
  }
  return { status: "closed", provider: nextProvider, timezone: zone, slots, pageUrl: nextUrl };
}

/**
 * The lead's identities for the own-booking lookup, or null when the caller
 * knows neither. A blank phone or email is the same as no identity: the
 * lookup is skipped, never run against an empty key.
 */
function attendeeIdentifiers(args: {
  customerPhone?: string | null;
  customerEmail?: string | null;
}): AttendeeIdentifiers | null {
  const phone = args.customerPhone?.trim() ?? "";
  const email = args.customerEmail?.trim().toLowerCase() ?? "";
  if (!phone && !email) return null;
  return { phones: phone ? [phone] : [], email: email || null };
}

/**
 * True when every confirmed instant is the start of one of the lead's own
 * upcoming bookings. A booking with no start cannot prove a time, and a
 * partial match does not pass: confirming two times when only one is
 * booked still needs the slot check for the other.
 *
 * KYP Ads, Oct 28 2026: the lead already held a 12 PM EDT Zoom booking,
 * but the slot lookup could not see it, so the guard denied a time the
 * business had already confirmed. A booking is a stronger fact than an
 * open-slot read, so a match passes before any slot lookup runs.
 */
function existingBookingMatches(bookings: UpcomingAttendeeBooking[], instants: number[]): boolean {
  return instants.every((instant) =>
    bookings.some((booking) => {
      const ms = Date.parse(booking.startIso);
      return Number.isFinite(ms) && Math.abs(ms - instant) <= MATCH_MS;
    })
  );
}

export async function guardOutgoingTimeConfirmation(
  args: {
    businessId: string;
    reply: string;
    customerText: string;
    now?: Date;
    timezone?: string | null;
    customerPhone?: string | null;
    customerEmail?: string | null;
  },
  deps?: AvailabilityGuardDeps
): Promise<AvailabilityGuardResult> {
  if (!replyNeedsAvailabilityCheck(args.reply, args.customerText)) {
    return { reply: args.reply, rewritten: false, reason: "not_a_confirmation" };
  }
  const now = args.now ?? new Date();
  let businessTimezone = args.timezone ?? null;
  if (args.timezone === undefined) {
    try {
      const load = deps?.businessTimezone ?? getBusinessTimezone;
      businessTimezone = await load(args.businessId);
    } catch {
      businessTimezone = null;
    }
  }
  const replyParsed = parseRequestedInstants(args.reply, businessTimezone, now);
  const customerParsed = parseCustomerTurn(args.customerText, businessTimezone, now);
  const effective = replyParsed.instants.length > 0 || replyParsed.ambiguous ? replyParsed : customerParsed;
  if (effective.ambiguous || effective.instants.length === 0) {
    return finish(args, now, businessTimezone, { status: "unverified", detail: "ambiguous_time" }, deps);
  }
  // The lead's own booking passes before the slot lookup runs, so a time
  // the business already confirmed is never denied by a slot read that
  // cannot see it (a Zoom add-on booking, a calendar that needs a
  // reconnect). A failed lookup is fail-open for the reply but still
  // alerts: the slot check below decides the reply, the owner still hears
  // that the booking read broke.
  const identifiers = attendeeIdentifiers(args);
  let bookingLookupFailed = false;
  if (identifiers) {
    const lookup = deps?.findUpcomingBookings ?? findUpcomingBookingsForAttendee;
    let bookings: UpcomingAttendeeBooking[] = [];
    try {
      bookings = await lookup(args.businessId, identifiers);
    } catch (err) {
      bookingLookupFailed = true;
      logger.warn("availability guard attendee booking lookup failed", {
        businessId: args.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    if (!bookingLookupFailed && existingBookingMatches(bookings, effective.instants)) {
      logger.info("availability confirmation passed on existing booking", {
        businessId: args.businessId
      });
      return { reply: args.reply, rewritten: false, reason: "existing_booking" };
    }
  }
  // A parsed instant always carries the zone that produced it.
  const zone = effective.zone as string;
  const find = deps?.findSlots ?? findCalendarSlots;
  const native = deps?.nativeSlots ?? listSlotsForBusiness;
  const evidence = await lookupEvidence(find, native, args.businessId, effective, now, zone);
  return finish(args, now, businessTimezone, evidence, deps, bookingLookupFailed);
}

async function finish(
  args: { businessId: string; reply: string; customerText: string },
  now: Date,
  businessTimezone: string | null,
  evidence: AvailabilityEvidence,
  deps?: AvailabilityGuardDeps,
  bookingLookupFailed?: boolean
): Promise<AvailabilityGuardResult> {
  const result = applyAvailabilityEvidence({
    reply: args.reply,
    customerText: args.customerText,
    evidence,
    businessTimezone,
    now
  });
  if (result.rewritten) {
    logger.info("availability confirmation rewritten", {
      businessId: args.businessId,
      reason: result.reason
    });
  }
  // Exactly one alert per turn, deduped: a rewrite alerts with its own
  // reason (every rewrite reason alerts, not just the ones a fixed list
  // happened to name), and a booking lookup failure alerts even when the
  // slot check still passes, so a broken booking read never goes quiet.
  // When both happen, the rewrite reason wins and the failure is logged.
  const alertReason = result.rewritten
    ? result.reason
    : bookingLookupFailed
      ? BOOKING_LOOKUP_FAILED_REASON
      : null;
  if (alertReason) {
    const notify = deps?.notifyTeam ?? notifyAvailabilityHandoff;
    try {
      await notify(args.businessId, alertReason);
    } catch (err) {
      logger.warn("availability handoff notify failed", {
        businessId: args.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
  return result;
}
