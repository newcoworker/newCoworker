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
  currentCustomerTurn,
  customerTurnClaimsExistingBooking,
  parseCustomerTurn,
  parseRequestedInstants,
  replyNeedsAvailabilityCheck,
  zonedWallToUtc,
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

/** A clock with a meridiem marker ("9am", "10:30 PM"). */
const CLOCK_WITH_MERIDIAN_RE = /\b\d{1,2}(?::[0-5]\d)?\s*(?:a\.m\.|p\.m\.|am|pm)\b/gi;
/** A shift range with a meridiem on at least one side ("9am-5pm", "9-5pm"). */
const SHIFT_RANGE_RE =
  /\b\d{1,2}(?::[0-5]\d)?\s*(?:a\.m\.|p\.m\.|am|pm)\s*[-\u2013\u2014]\s*\d{1,2}(?::[0-5]\d)?\s*(?:a\.m\.|p\.m\.|am|pm)?\b|\b\d{1,2}(?::[0-5]\d)?\s*[-\u2013\u2014]\s*\d{1,2}(?::[0-5]\d)?\s*(?:a\.m\.|p\.m\.|am|pm)\b/i;
/** Global twin of SHIFT_RANGE_RE, for counting ranges in a turn. */
const SHIFT_RANGE_RE_G = new RegExp(SHIFT_RANGE_RE.source, "gi");
/** A weekday label ("Mon", "Tuesday"): a schedule listing names days. */
const DAY_LABEL_RE =
  /\b(?:Mon|Monday|Tue|Tues|Tuesday|Wed|Wednesday|Thu|Thur|Thurs|Thursday|Fri|Friday|Sat|Saturday|Sun|Sunday)\b/i;

/**
 * True when an owner turn pastes staff schedules instead of naming one
 * slot: two or more shift ranges, one range plus other clock times, a
 * range in a multi-line message or next to a day label, or two or more
 * distinct clocks with no range at all. A single window on one line
 * ("2-3pm works for Dave") is one specific time, not a paste, so it
 * still runs through the check. A bare day label or a multi-line
 * message naming one specific time ("Monday 5pm works for Dave") is
 * likewise still checked: the day and line signals only gate the
 * single-range case, they never skip a check on their own (JBB
 * Healthcare, Nov 2026). A bare "9-5" with no meridiem is not counted:
 * it also reads as a date range, and the multi-clock rule covers the
 * usual pasted form.
 */
function ownerTurnPastesSchedule(text: string): boolean {
  const ranges = [...text.matchAll(SHIFT_RANGE_RE_G)];
  if (ranges.length >= 2) return true;
  if (ranges.length === 1) {
    const [range] = ranges;
    const rangeText = range[0];
    /* c8 ignore next -- matchAll always sets index on a match, so the fallback never runs */
    const rangeIndex = range.index ?? 0;
    const withoutRange =
      text.slice(0, rangeIndex) + " " + text.slice(rangeIndex + rangeText.length);
    if ((withoutRange.match(CLOCK_WITH_MERIDIAN_RE) ?? []).length > 0) return true;
    if (DAY_LABEL_RE.test(text)) return true;
    if (text.split("\n").filter((line) => line.trim().length > 0).length > 1) return true;
    return false;
  }
  const clocks = new Set(
    (text.match(CLOCK_WITH_MERIDIAN_RE) ?? []).map((clock) =>
      clock.toLowerCase().replace(/\s+/g, "")
    )
  );
  return clocks.size > 1;
}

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
 *
 * A booking is matched by UTC instant first, then by wall clock in the
 * requested zone: the same appointment can arrive as 10:30 AM CST and as
 * 11:30 AM EST (Tony Buzinski, Nov 3 2026), and a provider start with no
 * offset must not miss the instant it names. When the customer claims an
 * existing booking but names no instant at all, any upcoming booking of
 * theirs passes: the reply is confirming what they already hold, not a
 * new slot, so there is no instant left to check against free slots.
 */
function sameWallClock(startIso: string, instant: number, zone: string): boolean {
  const start = new Date(Date.parse(startIso));
  if (!Number.isFinite(start.getTime())) return false;
  // The zone is always a validated IANA zone here: the guard passes
  // effective.zone, and the parser only ever sets it from zoneHits or a
  // business timezone that passed isValidTimeZone. No try/catch: an
  // invalid zone cannot reach this point, and hiding one would mask a
  // parser bug as a silent non-match.
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
  return fmt.format(start) === fmt.format(new Date(instant));
}

/** Offset-less provider start ("2026-11-03T10:30:00") read as wall time in the zone. */
function naiveWallMs(startIso: string, zone: string): number | null {
  const m = startIso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const date = zonedWallToUtc(
    Number(m[1]),
    Number(m[2]),
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    zone
  );
  /* c8 ignore next -- zonedWallToUtc returns null only for an invalid zone, and the zone here passed isValidTimeZone in the parser */
  return date ? date.getTime() : null;
}

function existingBookingMatches(
  bookings: UpcomingAttendeeBooking[],
  instants: number[],
  zone?: string | null
): boolean {
  if (instants.length === 0) return bookings.length > 0;
  return instants.every((instant) =>
    bookings.some((booking) => {
      const ms = Date.parse(booking.startIso);
      if (Number.isFinite(ms) && Math.abs(ms - instant) <= MATCH_MS) return true;
      /* c8 ignore next -- a wall-clock match with a UTC mismatch only happens in a DST fold: the same wall minute in one zone is the same instant otherwise, and the UTC check above already covers sub-two-minute differences */
      if (zone && sameWallClock(booking.startIso, instant, zone)) return true;
      /* c8 ignore next -- the parser only yields instants with a zone, so zone is never null here */
      if (zone) {
        const wallMs = naiveWallMs(booking.startIso, zone);
        if (wallMs !== null && Math.abs(wallMs - instant) <= MATCH_MS) return true;
      }
      return false;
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
    /**
     * The current turn on its own, when the caller knows it. The box
     * chat worker builds customerText from the whole history, so it
     * passes the owner's current turn separately: the paste detector
     * runs on this, never on an earlier turn's pasted schedule. When
     * absent, the whole customerText is the turn, which is what the
     * inline owner chat already passes.
     */
    currentTurnText?: string | null;
    /**
     * Who the reply goes to. "owner" is dashboard owner chat: the reply
     * is owner-facing, so a rewrite never fires the "lead accepted a
     * time" alert, and a pasted staff schedule never runs the check.
     * Every other caller is lead-facing and defaults to "lead".
     */
    audience?: "lead" | "owner";
  },
  deps?: AvailabilityGuardDeps
): Promise<AvailabilityGuardResult> {
  const currentTurn = currentCustomerTurn(args.customerText);
  const claimsExistingBooking = customerTurnClaimsExistingBooking(currentTurn);
  const needsCheck = replyNeedsAvailabilityCheck(args.reply, args.customerText);
  const intent = !needsCheck
    ? "not_a_confirmation"
    : claimsExistingBooking
      ? "existing_booking_claim"
      : "slot_confirmation";
  const logDecision = (result: AvailabilityGuardResult, bookingLookup: string): void => {
    logger.info("availability guard decision", {
      businessId: args.businessId,
      surface: "availability_guard",
      intent,
      rewritten: result.rewritten,
      reason: result.reason,
      hasPhone: Boolean(args.customerPhone?.trim()),
      hasEmail: Boolean(args.customerEmail?.trim()),
      bookingLookup
    });
  };
  // The lead's own booking passes before the slot lookup runs, so a time
  // the business already confirmed is never denied by a slot read that
  // cannot see it (a Zoom add-on booking, a calendar that needs a
  // reconnect). This runs even when no instant parsed: "i already made an
  // appointment" names no clock, yet the booking itself is the fact the
  // reply is confirming (Tony Buzinski, Nov 3 2026: calendar-origin event,
  // no ledger row, free slots exclude the booked time). A failed lookup is
  // fail-open for the reply but still alerts: the slot check below decides
  // the reply, the owner still hears that the booking read broke.
  let bookingLookupFailed = false;
  let bookingLookup = "skipped";
  if (!needsCheck) {
    // A claimed existing booking is still verified when the lead's identity
    // is known: the reply passes either way, but a verified booking is
    // reported as existing_booking (with its lookup outcome logged) instead
    // of silently passing as not_a_confirmation.
    if (claimsExistingBooking) {
      const identifiers = attendeeIdentifiers(args);
      if (identifiers) {
        const lookup = deps?.findUpcomingBookings ?? findUpcomingBookingsForAttendee;
        try {
          const bookings = await lookup(args.businessId, identifiers);
          bookingLookup = "none";
          if (existingBookingMatches(bookings, [], null)) {
            bookingLookup = "matched";
            logger.info("availability confirmation passed on existing booking", {
              businessId: args.businessId
            });
            const result = { reply: args.reply, rewritten: false, reason: "existing_booking" };
            logDecision(result, bookingLookup);
            return result;
          }
        } catch (err) {
          bookingLookupFailed = true;
          bookingLookup = "failed";
          logger.warn("availability guard attendee booking lookup failed", {
            businessId: args.businessId,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
    }
    const result = { reply: args.reply, rewritten: false, reason: "not_a_confirmation" };
    logDecision(result, bookingLookup);
    return result;
  }
  // Owner chat is not a lead turn: a pasted staff schedule names many
  // times, never one specific slot, so the check never runs on it (JBB
  // Healthcare, Nov 2026). The detector reads the current owner turn
  // only: the worker builds customerText from the whole history, so a
  // paste from an earlier turn must not suppress the check on this
  // turn ("tell Dave 5pm works"). A genuine single-clock operational
  // ask ("Tell Dave that 5pm works for him") still runs through the
  // check.
  const pasteSource = args.currentTurnText ?? args.customerText;
  if (args.audience === "owner" && ownerTurnPastesSchedule(pasteSource)) {
    const result = { reply: args.reply, rewritten: false, reason: "owner_schedule_paste" };
    logDecision(result, bookingLookup);
    return result;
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
  // The lead's own booking passes before the slot lookup runs, so a time
  // the business already confirmed is never denied by a slot read that
  // cannot see it (a Zoom add-on booking, a calendar that needs a
  // reconnect). This runs even when no instant parsed: "i already made an
  // appointment" names no clock, yet the booking itself is the fact the
  // reply is confirming (Tony Buzinski, Nov 3 2026: calendar-origin event,
  // no ledger row, free slots exclude the booked time). A failed lookup is
  // fail-open for the reply but still alerts: the slot check below decides
  // the reply, the owner still hears that the booking read broke.
  const identifiers = attendeeIdentifiers(args);
  if (identifiers && (effective.instants.length > 0 || claimsExistingBooking)) {
    const lookup = deps?.findUpcomingBookings ?? findUpcomingBookingsForAttendee;
    let bookings: UpcomingAttendeeBooking[] = [];
    try {
      bookings = await lookup(args.businessId, identifiers);
      bookingLookup = "none";
    } catch (err) {
      bookingLookupFailed = true;
      bookingLookup = "failed";
      logger.warn("availability guard attendee booking lookup failed", {
        businessId: args.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    if (!bookingLookupFailed && existingBookingMatches(bookings, effective.instants, effective.zone)) {
      bookingLookup = "matched";
      logger.info("availability confirmation passed on existing booking", {
        businessId: args.businessId
      });
      const result = { reply: args.reply, rewritten: false, reason: "existing_booking" };
      logDecision(result, bookingLookup);
      return result;
    }
  }
  if (effective.ambiguous || effective.instants.length === 0) {
    const result = await finish(
      args,
      now,
      businessTimezone,
      { status: "unverified", detail: "ambiguous_time" },
      deps,
      bookingLookupFailed
    );
    logDecision(result, bookingLookup);
    return result;
  }
  // A parsed instant always carries the zone that produced it.
  const zone = effective.zone as string;
  const find = deps?.findSlots ?? findCalendarSlots;
  const native = deps?.nativeSlots ?? listSlotsForBusiness;
  const evidence = await lookupEvidence(find, native, args.businessId, effective, now, zone);
  const result = await finish(args, now, businessTimezone, evidence, deps, bookingLookupFailed);
  logDecision(result, bookingLookup);
  return result;
}

async function finish(
  args: {
    businessId: string;
    reply: string;
    customerText: string;
    audience?: "lead" | "owner";
  },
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
  // Owner chat never alerts: the "lead accepted a time" alert is about a
  // lead, and no lead accepted anything in an owner turn (JBB Healthcare,
  // Nov 2026). The rewrite itself still happens there.
  const alertReason = result.rewritten
    ? result.reason
    : bookingLookupFailed
      ? BOOKING_LOOKUP_FAILED_REASON
      : null;
  if (alertReason && args.audience !== "owner") {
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
