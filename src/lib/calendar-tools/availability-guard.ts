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
  assertedBookingInstantsBySentence,
  availabilityQuestionRequestsMove,
  availabilityWindowIncludesSlot,
  currentCustomerTurn,
  customerTurnAsksAvailability,
  parseAvailabilityQuestionWindow,
  replyNeedsAvailabilityQuestionCheck,
  customerTurnClaimsExistingBooking,
  parseCustomerTurn,
  parseRequestedInstants,
  replyAssertsExistingBooking,
  replyMentionsBookingPage,
  replyNeedsAvailabilityCheck,
  tenantInstructionsForbidAutoReply,
  UNVERIFIED_TIME_REPLY,
  zonedWallToUtc,
  slotsFromUnknown,
  type AssertedBookingGroups,
  type AvailabilityEvidence,
  type ParsedRequest,
  type SlotInstant
} from "../../../supabase/functions/_shared/availability_confirmation";
import { inboundAsksToChangeBooking } from "../../../supabase/functions/_shared/knowledge_precedence";
import {
  notifyAvailabilityHandoff,
  notifyAvailabilityQuestionHandoff,
  type AvailabilityQuestionHandoff
} from "./availability-handoff";
import { schedulingLink } from "@/lib/booking-page/prompt-line";
import {
  findCalendarSlots,
  getWorkspaceBusyBlocks,
  type CalendarToolResult,
  type FindSlotsArgs
} from "./handlers";
import { searchWorkspaceCalendars } from "./event-search";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import {
  lateJoinDecision,
  lateJoinNeedsCalendarCheck,
  lateJoinRewriteReply,
  replyAffirmsLateJoin,
  type LateJoinCalendarEvidence
} from "../../../supabase/functions/_shared/late_join";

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
  lateJoinCalendar?: (
    businessId: string,
    ids: AttendeeIdentifiers,
    now: Date
  ) => Promise<LateJoinCalendarEvidence>;
  schedulingLink?: (businessId: string) => Promise<{ url: string } | null>;
  notifyAvailabilityQuestion?: (input: AvailabilityQuestionHandoff) => Promise<boolean>;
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
/** Global twin of DAY_LABEL_RE, for counting day labels in a turn. */
const DAY_LABEL_RE_G = new RegExp(DAY_LABEL_RE.source, "gi");

/**
 * True when an owner turn pastes staff schedules instead of naming one
 * slot: two or more shift ranges, one range plus other clock times, a
 * range in a multi-line message or next to more than one day label, or
 * two or more distinct clocks with no range at all. A single window on
 * one line ("2-3pm works for Dave") is one specific time, not a paste,
 * so it still runs through the check. A bare day label or a multi-line
 * message naming one specific time ("Monday 5pm works for Dave") is
 * likewise still checked, and so is a single range next to one day
 * label ("Monday 2-3pm works for Dave"): the day and line signals only
 * gate the single-range case, they never skip a check on their own (JBB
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
    if ((text.match(DAY_LABEL_RE_G) ?? []).length > 1) return true;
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

type AvailabilityQuestionOutcome = "open" | "none" | "unverified" | "tenant_no_auto_reply";

type AvailabilityGuardResult = {
  reply: string;
  rewritten: boolean;
  reason: string;
  /** Set when the deterministic availability-question guard handled the turn. */
  availabilityQuestionOutcome?: AvailabilityQuestionOutcome;
  /** True when a blanket tenant never-auto-reply instruction means no
   * reply may be sent at all; reply is empty and the caller closes the
   * turn without sending. */
  suppressReply?: boolean;
  /** True only when this guard sent the no-open-slot owner alert. */
  availabilityQuestionAlertSent?: boolean;
};

type AvailabilityGuardArgs = {
  businessId: string;
  reply: string;
  customerText: string;
  now?: Date;
  timezone?: string | null;
  customerPhone?: string | null;
  customerEmail?: string | null;
  currentTurnText?: string | null;
  audience?: "lead" | "owner";
  /** Per-booking reschedule link, when the caller knows the lead's booking. */
  rescheduleUrl?: string | null;
  /** Tenant identity and soul text: link rules, plus the blanket
   * never-auto-reply instruction check. Platform settings and flow
   * suppression upstream still decide every other reply decision. */
  tenantInstructionText?: string | null;
  leadLabel?: string | null;
  /** Inbound job arrival, the dedupe floor for an alert already sent. */
  alertSinceIso?: string | null;
};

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
 * The booked start rendered business-local with a named zone, so the model
 * never silently mis-converts it. No zone on file degrades to honest UTC
 * labeling; an unrecognized zone string falls back to the raw ISO rather
 * than throwing.
 */
function formatBookingStart(startIso: string, timeZone: string | null): string {
  const zone = (timeZone ?? "").trim() || "UTC";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short"
    }).format(new Date(startIso));
  } catch {
    return startIso;
  }
}

/**
 * The replacement for a booking-link nudge sent to a lead who already
 * holds a future booking: acknowledge or confirm the booked time, and
 * nothing else. No booking link, no nudge to grab a spot.
 */
function alreadyBookedLinkReply(
  booking: UpcomingAttendeeBooking,
  timeZone: string | null
): string {
  const name = (booking.name ?? "").trim();
  const startMs = Date.parse(booking.startIso);
  if (Number.isFinite(startMs)) {
    const when = formatBookingStart(booking.startIso, timeZone);
    const what = name ? `${name} on ${when}` : `on ${when}`;
    return (
      `Looks like you already have a booking: ${what}. ` +
      "You're all set, let me know if you need to move it."
    );
  }
  const what = name ? ` (${name})` : "";
  return (
    `Looks like you already have a booking${what}. ` +
    "You're all set, let me know if you need to move it."
  );
}

/**
 * True when this turn asks to move or drop a booking, in the words the
 * lead uses. inboundAsksToChangeBooking covers reschedule and cancel;
 * "change my appointment" is the same ask in plainer words, and it is
 * not covered there, so the change pattern joins it here. The rest are
 * the reschedule phrasings leads actually use: push or bump the booking,
 * move it back, a different time or day, another day or time, not being
 * able to do a named day, and "something came up" (NCPO review, Nov 20
 * 2026). "Another day" is a different day for the same booking, not a
 * second booking: the additional-booking check only fires on another
 * appointment, session, or booking word, so the two never collide.
 */
const CHANGE_BOOKING_RE =
  /\bchange\s+(?:my|the|our|this|a|an)\s+(?:(?:booked|scheduled|existing|upcoming|current|confirmed)\s+)?(?:appointment|booking|meeting|time|call|session|visit)\b|\bpush\s+(?:it\b|(?:my|the|our|this|a|an)\s+(?:appointment|booking|call|meeting|session|visit)\b)|\bbump\s+(?:it\b|(?:my|the|our|this|a|an)\s+(?:appointment|booking|call|meeting|session|visit)\b)|\bmove\s+(?:it\s+back\b|back\s+(?:my|the|our|this|a|an)\s+(?:appointment|booking|call|meeting|session|visit)\b)|\bdifferent\s+(?:time|day)(?!\s+zone)\b|\banother\s+(?:day|time)\b|\bcan(?:'t|not| not)\s+do\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today)\b|\bsomething\s+came\s+up\b/i;

function customerTurnRequestsReschedule(text: string): boolean {
  return inboundAsksToChangeBooking(text) || CHANGE_BOOKING_RE.test(text);
}

/**
 * True when this turn asks for one more booking on top of the one the
 * lead already holds: "another appointment", "a second session", or a
 * booking for someone else ("book one for my wife"). A bare "another
 * day" is not an additional booking, it is a different day for the same
 * one, and "for my wife" with no booking word is not a booking ask.
 */
const ADDITIONAL_BOOKING_RE =
  /\b(?:another|second|one more|an additional|a second)\b[^.?!]{0,40}\b(?:appointment|booking|meeting|call|session|visit|slot|time|one)\b/i;
const BOOK_FOR_PERSON_RE =
  /\bfor my (?:wife|husband|kid|kids|son|daughter|partner|mom|mother|dad|father|friend|brother|sister)\b/i;
const BOOKING_WORD_RE = /\b(?:book|schedule|reserve|appointment|booking|session|meeting)\b/i;

function customerTurnRequestsAdditionalBooking(text: string): boolean {
  if (ADDITIONAL_BOOKING_RE.test(text)) return true;
  return BOOK_FOR_PERSON_RE.test(text) && BOOKING_WORD_RE.test(text);
}

/**
 * True when this URL opens one specific booking to change it, rather
 * than the general page for starting a new booking. Calendly mints
 * per-booking reschedule and cancel URLs; Cal.com points at the
 * booking's manage page; Acuity points at the appointment's own
 * confirmation page, marked by action=appt with an appointment id.
 * The general pages (a Calendly event link, a Cal.com event link, an
 * Acuity scheduling page with only an owner id) are not per-booking.
 */
function isPerBookingChangeLink(url: string): boolean {
  const lower = url.toLowerCase();
  if (/calendly\.com\/(?:reschedulings|cancellations)\//.test(lower)) return true;
  if (/cal\.com\/booking\//.test(lower)) return true;
  // Acuity: the appointment's own confirmation page, schedule.php with
  // an appointment action. The host and path are checked first, then the
  // query params on their own: no wildcard spans the query, so the
  // match stays linear on uncontrolled input (CodeQL polynomial regex,
  // Nov 20 2026).
  if (!/(?:acuityscheduling\.com|\.as\.me)\/schedule\.php\?/.test(lower)) return false;
  return (
    /(?:^|[?&])action=appt(?:[&#]|$)/.test(lower) || /(?:^|[?&])apptId=/i.test(lower)
  );
}

/** True when every booking link in the reply is a per-booking change link. */
function replyHasOnlyPerBookingChangeLinks(reply: string): boolean {
  const urls = [...reply.matchAll(/https?:\/\/[^\s)]+/gi)].map((match) => match[0]);
  const bookingUrls = urls.filter((url) => replyMentionsBookingPage(url));
  if (bookingUrls.length === 0) return false;
  return bookingUrls.every(isPerBookingChangeLink);
}

/**
 * True when the booking-link guard must not fire for this turn. A
 * reschedule, cancel, or change needs its link to move the booking the
 * lead already holds; an additional booking needs the link to start the
 * second one; and a reply whose only link is a per-booking change link
 * is already pointing at the booking it may change, not pitching a new
 * one. The knowledge document tells the AI to send the scheduling link
 * for a reschedule when no per-booking link exists, so the turn-level
 * skips come first: the link shape alone cannot tell that case apart
 * from a nudge.
 */
function bookingLinkGuardSkipped(reply: string, customerText: string): boolean {
  const currentTurn = currentCustomerTurn(customerText);
  if (customerTurnRequestsReschedule(currentTurn)) return true;
  if (customerTurnRequestsAdditionalBooking(currentTurn)) return true;
  if (replyHasOnlyPerBookingChangeLinks(reply)) return true;
  return false;
}

/**
 * True when this sentence pitches a new booking: it names a booking
 * page that is not a per-booking change link. A reschedule-link
 * sentence names a booking page too, but it points at the booking the
 * lead already holds, so it is kept.
 */
function sentenceHasGeneralBookingLink(sentence: string): boolean {
  const urls = [...sentence.matchAll(/https?:\/\/[^\s)]+/gi)].map((match) => match[0]);
  return urls
    .filter((url) => replyMentionsBookingPage(url))
    .some((url) => !isPerBookingChangeLink(url));
}

/**
 * The reply with only its booking-nudge sentences removed, the rest
 * kept verbatim. Sentences split the same way the shared confirmation
 * module splits them, on sentence-ending punctuation followed by space,
 * and the separator between two kept sentences is preserved, so a line
 * break in the original reply survives the strip instead of collapsing
 * to a space.
 */
function stripBookingNudgeSentences(reply: string): string {
  const parts = reply.split(/(?<=[.!?])(\s+)/);
  const kept: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    // No empty-sentence guard: a segment can only be empty when the whole
    // reply is empty or whitespace, and the caller only strips replies
    // that mention a booking page, so every segment here is non-empty.
    const sentence = parts[i].trim();
    if (sentenceHasGeneralBookingLink(sentence)) continue;
    kept.push(sentence + (parts[i + 1] ?? ""));
  }
  return kept.join("").trim();
}

type BookingLinkGuardCheck = {
  /** The rewritten reply, or null when the reply passes through untouched. */
  result: AvailabilityGuardResult | null;
  /** True when the lead holds at least one future booking. */
  hasUpcoming: boolean;
};

/**
 * The booking-link guard shared by the link-nudge block and the
 * existing-booking claim branch: when the lead already holds a future
 * booking, a booking link in the reply is a nudge they do not need.
 * Only the nudge sentences are stripped, so the rest of the reply
 * still goes out, and the booked-time acknowledgement is appended
 * after whatever text is left, so a stripped reply never goes out as
 * a fragment (NCPO review, Nov 20 2026). When the reply was nothing
 * but the nudge, the acknowledgement is the whole reply. Skips
 * (reschedule, cancel, change, additional booking, per-booking-only
 * link) pass the reply through untouched. A lookup that found no
 * future booking passes through too, so the caller can tell that case
 * apart from a skip.
 */
async function checkBookingLinkNudge(
  args: {
    businessId: string;
    reply: string;
    customerText: string;
    timezone?: string | null;
  },
  bookings: UpcomingAttendeeBooking[],
  nowMs: number,
  deps?: AvailabilityGuardDeps
): Promise<BookingLinkGuardCheck> {
  const upcoming = bookings.filter((booking) => {
    const ms = Date.parse(booking.startIso);
    return !Number.isFinite(ms) || ms > nowMs;
  });
  if (upcoming.length === 0) return { result: null, hasUpcoming: false };
  // The skips run before the link gate: a reschedule turn passes through
  // whether or not the reply carries a link, and the only-link check
  // also runs on link-less replies from the claim branch.
  if (bookingLinkGuardSkipped(args.reply, args.customerText)) {
    return { result: null, hasUpcoming: true };
  }
  if (!replyMentionsBookingPage(args.reply)) return { result: null, hasUpcoming: true };
  const stripped = stripBookingNudgeSentences(args.reply);
  let zone = args.timezone ?? null;
  if (args.timezone === undefined) {
    try {
      const load = deps?.businessTimezone ?? getBusinessTimezone;
      zone = await load(args.businessId);
    } catch {
      zone = null;
    }
  }
  const timed = upcoming
    .filter((booking) => Number.isFinite(Date.parse(booking.startIso)))
    .sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso));
  const first = timed[0] ?? upcoming[0]!;
  const bookedLine = alreadyBookedLinkReply(first, zone);
  const reply = stripped.length > 0 ? `${stripped} ${bookedLine}` : bookedLine;
  return {
    result: { reply, rewritten: true, reason: "already_booked_link_removed" },
    hasUpcoming: true
  };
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

/** True when one instant is the start of one of the lead's own upcoming bookings. */
function bookingMatchesInstant(
  bookings: UpcomingAttendeeBooking[],
  instant: number,
  zone?: string | null
): boolean {
  return bookings.some((booking) => {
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
  });
}

function existingBookingMatches(
  bookings: UpcomingAttendeeBooking[],
  instants: number[],
  zone?: string | null
): boolean {
  if (instants.length === 0) return bookings.length > 0;
  return instants.every((instant) => bookingMatchesInstant(bookings, instant, zone));
}

/**
 * True when at least one instant in one asserted sentence is the start
 * of one of the lead's own upcoming bookings. The sentence's hours
 * clocks are already blanked out before parsing, so one match passes
 * the sentence and only no match at all rewrites it (fix brief 3,
 * per-sentence in fix brief 4). The other callers keep the
 * every-instant rule: confirming two times when only one is booked
 * still needs the slot check for the other.
 */
function existingBookingMatchesAny(
  bookings: UpcomingAttendeeBooking[],
  instants: number[],
  zone?: string | null
): boolean {
  // No empty guard: [].some() is false, which is the fail-closed answer
  // for no instants, and the caller already rewrites on empty instants.
  return instants.some((instant) => bookingMatchesInstant(bookings, instant, zone));
}

/**
 * An asserted booking time ("see you tomorrow at 11:30") claims the lead
 * already holds a booking at that time. An open slot does not prove a
 * booking exists, so this never falls through to the slot check: the
 * booking lookup decides. No matching booking rewrites the reply to the
 * booking-page handover with reason "no_upcoming_booking", and a lookup
 * error fails closed the same way with reason "booking_lookup_failed"
 * (Connor, KYP Ads Nov 26). An asserted time that does not parse also
 * fails closed: nothing can prove the booking. Two cases pass through
 * instead (fix brief 2): owner chat is never rewritten by this check,
 * and web chat with no identity cannot be proven or disproven, so it
 * passes the reply through with reason "no_identity_to_check" rather
 * than handing the visitor the booking-page reply. Lead SMS with a
 * phone or email keeps the fail-closed behavior. A matching booking
 * passes the reply untouched with reason "existing_booking", and no
 * slot lookup runs in any of these cases. The decision is per
 * asserted sentence (fix brief 4): within one sentence, one clock
 * matching is enough once the hours clocks are gone ("See you
 * tomorrow at 2 PM (we close at 5 PM)" still passes on a 2 PM
 * booking), but every asserted sentence must pass, so an unbacked
 * second sentence cannot ride along on the first one's match.
 */
async function checkAssertedBooking(
  args: {
    businessId: string;
    reply: string;
    customerPhone?: string | null;
    customerEmail?: string | null;
    audience?: "lead" | "owner";
  },
  replyParsed: AssertedBookingGroups,
  deps?: AvailabilityGuardDeps
): Promise<{ result: AvailabilityGuardResult; bookingLookup: string }> {
  const rewrite = (reason: string): AvailabilityGuardResult => ({
    reply: UNVERIFIED_TIME_REPLY,
    rewritten: true,
    reason
  });
  const alert = async (reason: string): Promise<void> => {
    // No owner check here: owner audience returns before any rewrite
    // above, so this alert only ever fires for a lead-facing rewrite.
    // The slot path's finish() keeps its own owner check.
    const notify = deps?.notifyTeam ?? notifyAvailabilityHandoff;
    try {
      await notify(args.businessId, reason);
    } catch (err) {
      logger.warn("availability handoff notify failed", {
        businessId: args.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  };
  // Owner chat is never rewritten by this check: the reply is
  // owner-facing, and the owner is stating their own booking.
  if (args.audience === "owner") {
    return {
      result: { reply: args.reply, rewritten: false, reason: "owner_audience" },
      bookingLookup: "skipped"
    };
  }
  const identifiers = attendeeIdentifiers(args);
  // No identity to look up: web chat cannot be proven or disproven, so
  // the reply passes through instead of failing closed.
  if (!identifiers) {
    return {
      result: { reply: args.reply, rewritten: false, reason: "no_identity_to_check" },
      bookingLookup: "skipped"
    };
  }
  // A sentence whose only clocks were hours clocks asserts no time:
  // it is skipped, and when no sentence has a clock left the reply
  // asserts nothing checkable, so it rewrites like an unparsed time.
  const sentenceGroups = replyParsed.groups.filter((group) => group.length > 0);
  if (replyParsed.ambiguous || sentenceGroups.length === 0) {
    const result = rewrite("no_upcoming_booking");
    await alert(result.reason);
    return { result, bookingLookup: "none" };
  }
  const lookup = deps?.findUpcomingBookings ?? findUpcomingBookingsForAttendee;
  let bookings: UpcomingAttendeeBooking[] = [];
  try {
    bookings = await lookup(args.businessId, identifiers);
  } catch (err) {
    logger.warn("availability guard attendee booking lookup failed", {
      businessId: args.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    const result = rewrite("booking_lookup_failed");
    await alert(result.reason);
    return { result, bookingLookup: "failed" };
  }
  // Every asserted sentence must pass (fix brief 4): within one
  // sentence, one clock matching is enough once the hours clocks are
  // gone, but an unbacked sentence rewrites the reply even when
  // another sentence matched.
  const everySentenceBacked = sentenceGroups.every((group) =>
    existingBookingMatchesAny(bookings, group, replyParsed.zone)
  );
  if (everySentenceBacked) {
    logger.info("availability confirmation passed on existing booking", {
      businessId: args.businessId
    });
    return {
      result: { reply: args.reply, rewritten: false, reason: "existing_booking" },
      bookingLookup: "matched"
    };
  }
  const result = rewrite("no_upcoming_booking");
  await alert(result.reason);
  return { result, bookingLookup: "none" };
}


/**
 * Calendar evidence for a late-join invitation. The contact search proves
 * whether their meeting is the active event; workspace busy blocks prove
 * whether another event starts in the next 15 minutes. Any incomplete read
 * is unreadable, so the caller fails closed instead of confirming a join.
 */
async function readLateJoinCalendarEvidence(
  businessId: string,
  ids: AttendeeIdentifiers,
  now: Date
): Promise<LateJoinCalendarEvidence> {
  const windowStart = new Date(now.getTime() - 3 * 60 * 60 * 1000);
  const search = await searchWorkspaceCalendars(businessId, {
    email: ids.email,
    phone: ids.phones,
    days: 1,
    now: windowStart
  });
  if (search.incomplete || search.unreadable) {
    return { readable: false, contactMeetingActive: false };
  }
  const activeStarts: number[] = [];
  let contactMeetingActive = false;
  for (const event of search.events) {
    if (event.allDay || !event.start) continue;
    const startMs = Date.parse(event.start);
    if (!Number.isFinite(startMs) || startMs > now.getTime()) continue;
    const endMs = event.end ? Date.parse(event.end) : startMs + 60 * 60 * 1000;
    if (Number.isFinite(endMs) && endMs > now.getTime()) {
      contactMeetingActive = true;
      activeStarts.push(startMs);
    }
  }
  const conn = await resolveCalendarConnection(businessId);
  if (!conn || conn.needsReauth || (conn.provider !== "google" && conn.provider !== "microsoft")) {
    return { readable: false, contactMeetingActive };
  }
  const busy = await getWorkspaceBusyBlocks(
    businessId,
    conn,
    windowStart,
    new Date(now.getTime() + 15 * 60 * 1000)
  );
  if (!busy || !busy.complete) return { readable: false, contactMeetingActive };
  const next = busy.busy
    .map((block) => block.start.getTime())
    .filter(
      (startMs) =>
        Number.isFinite(startMs) &&
        startMs > now.getTime() &&
        startMs <= now.getTime() + 15 * 60 * 1000 &&
        !activeStarts.some((activeMs) => Math.abs(activeMs - startMs) <= MATCH_MS)
    )
    .sort((a, b) => a - b)[0];
  return {
    readable: true,
    contactMeetingActive,
    nextEventStartsAt: next ? new Date(next).toISOString() : null
  };
}


function httpsLink(value: string | null | undefined): string | undefined {
  const url = value?.trim() ?? "";
  return /^https:\/\/\S+$/i.test(url) ? url : undefined;
}

function tenantNamedBookingLinks(text: string): { explicit?: string; named?: string } {
  const urls: string[] = [];
  let explicit: string | undefined;
  for (const line of text.split("\n")) {
    const found = [...line.matchAll(/https:\/\/[^\s)]+/gi)].map((match) =>
      match[0].replace(/[.,;]+$/, "")
    );
    for (const url of found) {
      if (!/(?:calendly\.com|cal\.com|setmore\.com|acuityscheduling\.com|vagaro\.com|\/book\/|book|schedule|reschedul)/i.test(url)) {
        continue;
      }
      if (!urls.includes(url)) urls.push(url);
      if (
        !explicit &&
        /\b(?:always|must|only)\b[^.\n]{0,60}\b(?:send|use)\b|\b(?:send|use)\s+(?:this|the following)\s+(?:booking\s+|scheduling\s+|reschedule\s+)?link\b/i.test(line)
      ) {
        explicit = url;
      }
    }
  }
  return { explicit, named: urls.length === 1 ? urls[0] : undefined };
}

async function resolveAvailabilityQuestionLink(
  args: AvailabilityGuardArgs,
  providerPageUrl: string | undefined,
  deps?: AvailabilityGuardDeps
): Promise<string | undefined> {
  // Latest turn only, through the one shared move matcher the SMS
  // fallback also uses: an earlier reschedule mention in the
  // transcript must not turn a later new-booking question into a
  // reschedule-link answer, and "can't make" / "push" wording counts
  // the same here as in the fallback (Bugbot, PR #2590).
  const moveContext = availabilityQuestionRequestsMove(args.customerText);
  const reschedule = httpsLink(args.rescheduleUrl);
  if (moveContext && reschedule) return reschedule;
  const tenant = tenantNamedBookingLinks(args.tenantInstructionText ?? "");
  if (tenant.explicit) return tenant.explicit;
  if (providerPageUrl) return providerPageUrl;
  try {
    const load = deps?.schedulingLink ?? schedulingLink;
    const link = await load(args.businessId);
    const url = httpsLink(link?.url);
    if (url) return url;
  } catch (err) {
    logger.warn("availability question scheduling link lookup failed", {
      businessId: args.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  // A new-booking ask never falls back to the reschedule link when no
  // booking link exists; only a move ask may end on it.
  return tenant.named ?? (moveContext ? reschedule : undefined);
}

function availabilityQuestionReply(args: {
  outcome: "open" | "none" | "unverified";
  windowLabel: string;
  link?: string;
  slots: SlotInstant[];
  timezone: string | null;
}): string {
  if (args.outcome === "none") {
    return (
      `I checked the calendar for ${args.windowLabel} and do not see an open time in that window. ` +
      "The owner will reach out to you about the schedule."
    );
  }
  if (args.outcome === "unverified") {
    return args.link
      ? "I can't confirm availability from the calendar right now. " +
          `Please use this booking link, which only shows times that are actually open: ${args.link}`
      : "I can't confirm availability from the calendar right now, and I do not have a booking link to send here.";
  }
  if (args.link) {
    return (
      `Yes, there are open times ${args.windowLabel}. ` +
      `You can pick one here: ${args.link}`
    );
  }
  const named = args.slots
    .slice(0, 3)
    .map((slot) => formatBookingStart(slot.startIso, args.timezone))
    .join(", ");
  return `Yes, the calendar shows these open times ${args.windowLabel}: ${named}.`;
}

async function handleAvailabilityQuestion(
  args: AvailabilityGuardArgs,
  deps?: AvailabilityGuardDeps
): Promise<AvailabilityGuardResult> {
  const now = args.now ?? new Date();
  let timezone = args.timezone ?? null;
  if (!timezone) {
    try {
      const load = deps?.businessTimezone ?? getBusinessTimezone;
      timezone = await load(args.businessId);
    } catch {
      timezone = null;
    }
  }
  const window = parseAvailabilityQuestionWindow(args.customerText, timezone, now);
  if (window.status === "unverified") {
    const link = await resolveAvailabilityQuestionLink(args, undefined, deps);
    return {
      reply: availabilityQuestionReply({
        outcome: "unverified",
        windowLabel: window.label,
        link,
        slots: [],
        timezone: window.timezone
      }),
      rewritten: true,
      reason: `availability_question_${window.detail}`,
      availabilityQuestionOutcome: "unverified",
      availabilityQuestionAlertSent: false
    };
  }

  // A provider read that cannot cover the whole asked window can prove
  // an opening, never the absence of one. Cap the search at 62 days and
  // treat a truncated empty read as unverified below.
  const searchLatestMs = Math.min(window.latestMs, window.earliestMs + 62 * 86400000);
  const truncated = searchLatestMs < window.latestMs;
  const find = deps?.findSlots ?? findCalendarSlots;
  const native = deps?.nativeSlots ?? listSlotsForBusiness;
  let slots: SlotInstant[] = [];
  let pageUrl: string | undefined;
  let detail: string | null = null;
  let nativeHorizonTruncated = false;
  try {
    const result = await find(args.businessId, {
      earliest: new Date(window.earliestMs).toISOString(),
      latest: new Date(searchLatestMs).toISOString(),
      durationMinutes: DURATION_MINUTES,
      timezone: window.timezone
    });
    pageUrl = pageUrlOf(result.data);
    if (result.detail === "setmore_link_only" || result.detail === "business_hours_only") {
      detail = result.detail;
    } else if (!result.ok && result.detail === "calendar_not_connected") {
      let listed: Awaited<ReturnType<NativeFn>>;
      try {
        listed = await native(args.businessId, DURATION_MINUTES, { nowOverride: now });
      } catch {
        listed = { ok: false, detail: "native_lookup_threw" };
      }
      if (!listed.ok || !listed.slots) {
        detail = listed.detail ?? "native_unavailable";
      } else {
        slots = listed.slots;
        nativeHorizonTruncated = window.latestMs > now.getTime() + 16 * 86400000;
      }
    } else if (!result.ok) {
      detail = result.detail ?? "lookup_failed";
    } else {
      slots = slotsFromUnknown(result.data);
    }
  } catch {
    detail = "lookup_threw";
  }

  const openSlots = slots
    .filter((slot) => availabilityWindowIncludesSlot(window, Date.parse(slot.startIso)))
    .sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso));

  if (!detail && openSlots.length > 0) {
    const link = await resolveAvailabilityQuestionLink(args, pageUrl, deps);
    return {
      reply: availabilityQuestionReply({
        outcome: "open",
        windowLabel: window.label,
        link,
        slots: openSlots,
        timezone: window.timezone
      }),
      rewritten: true,
      reason: "availability_question_open",
      availabilityQuestionOutcome: "open",
      availabilityQuestionAlertSent: false
    };
  }

  if (detail || truncated || nativeHorizonTruncated) {
    const link = await resolveAvailabilityQuestionLink(args, pageUrl, deps);
    return {
      reply: availabilityQuestionReply({
        outcome: "unverified",
        windowLabel: window.label,
        link,
        slots: [],
        timezone: window.timezone
      }),
      rewritten: true,
      reason: `availability_question_${detail ?? "window_truncated"}`,
      availabilityQuestionOutcome: "unverified",
      availabilityQuestionAlertSent: false
    };
  }

  let alertSent = false;
  try {
    const notify = deps?.notifyAvailabilityQuestion ?? notifyAvailabilityQuestionHandoff;
    alertSent = await notify({
      businessId: args.businessId,
      reason: "availability_question_no_open_slots",
      leadLabel: args.leadLabel,
      customerPhone: args.customerPhone,
      windowLabel: window.label,
      inboundPreview: currentCustomerTurn(args.customerText),
      alertSinceIso: args.alertSinceIso
    });
  } catch (err) {
    logger.warn("availability question handoff notify failed", {
      businessId: args.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  return {
    reply: availabilityQuestionReply({
      outcome: "none",
      windowLabel: window.label,
      slots: [],
      timezone: window.timezone
    }),
    rewritten: true,
    reason: "availability_question_no_open_slots",
    availabilityQuestionOutcome: "none",
    availabilityQuestionAlertSent: alertSent
  };
}

export async function guardOutgoingTimeConfirmation(
  args: AvailabilityGuardArgs,
  deps?: AvailabilityGuardDeps
): Promise<AvailabilityGuardResult> {
  const currentTurn = currentCustomerTurn(args.customerText);
  if (args.audience !== "owner" && customerTurnAsksAvailability(args.customerText)) {
    // Brian, Dec 30 2026: a tenant whose instructions say never
    // auto-reply (KYP's RULE ZERO, exactly as James set it) must not
    // start getting booking-link replies from this guard, whatever the
    // model drafted. Only the small blanket-phrase set matches; a
    // qualified rule never suppresses. No calendar read, no alert: the
    // owner answers inbound texts himself, as configured.
    if (tenantInstructionsForbidAutoReply(args.tenantInstructionText ?? "")) {
      const result: AvailabilityGuardResult = {
        reply: "",
        rewritten: true,
        reason: "availability_question_tenant_no_auto_reply",
        availabilityQuestionOutcome: "tenant_no_auto_reply",
        availabilityQuestionAlertSent: false,
        suppressReply: true
      };
      logger.info("availability guard decision", {
        businessId: args.businessId,
        surface: "availability_guard",
        intent: "availability_question",
        rewritten: result.rewritten,
        reason: result.reason,
        hasPhone: Boolean(args.customerPhone?.trim()),
        hasEmail: Boolean(args.customerEmail?.trim()),
        bookingLookup: "skipped"
      });
      return result;
    }
    if (replyNeedsAvailabilityQuestionCheck(args.reply, args.customerText)) {
      const result = await handleAvailabilityQuestion(args, deps);
      logger.info("availability guard decision", {
        businessId: args.businessId,
        surface: "availability_guard",
        intent: "availability_question",
        rewritten: result.rewritten,
        reason: result.reason,
        hasPhone: Boolean(args.customerPhone?.trim()),
        hasEmail: Boolean(args.customerEmail?.trim()),
        bookingLookup: "skipped"
      });
      return result;
    }
  }
  const claimsExistingBooking = customerTurnClaimsExistingBooking(currentTurn);
  // An asserted booking time is not an availability affirmation, so
  // replyNeedsAvailabilityCheck stays silent on it (fix brief 1: the
  // voice path must not change). The SMS-only trigger lives here: an
  // asserted time still enters the guard, where checkAssertedBooking
  // below verifies it against live bookings instead of slots.
  const needsCheck =
    replyNeedsAvailabilityCheck(args.reply, args.customerText) ||
    replyAssertsExistingBooking(args.reply);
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
  const lateJoin =
    args.audience !== "owner" &&
    lateJoinNeedsCalendarCheck({ customerText: currentTurn, reply: args.reply }) &&
    replyAffirmsLateJoin(args.reply);
  if (lateJoin) {
    const now = args.now ?? new Date();
    const identifiers = attendeeIdentifiers(args);
    let evidence: LateJoinCalendarEvidence = {
      readable: false,
      contactMeetingActive: false
    };
    if (identifiers) {
      try {
        const read = deps?.lateJoinCalendar ?? readLateJoinCalendarEvidence;
        evidence = await read(args.businessId, identifiers, now);
      } catch (err) {
        logger.warn("availability guard late-join calendar lookup failed", {
          businessId: args.businessId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
    const decision = lateJoinDecision({ evidence, now });
    if (decision.allowed && !needsCheck) {
      const result = { reply: args.reply, rewritten: false, reason: decision.reason };
      logDecision(result, "matched");
      return result;
    }
    if (decision.allowed) {
      // The join is fine, but the reply also confirms a clock time. That
      // time still owes the slot or booking verification below; an
      // allowed join must not wave an unverified time through.
    } else {
      const result = {
        reply: lateJoinRewriteReply(evidence.bookingLink),
        rewritten: true,
        reason: decision.reason
      };
      const notify = deps?.notifyTeam ?? notifyAvailabilityHandoff;
      try {
        await notify(args.businessId, decision.reason);
      } catch (err) {
        logger.warn("availability handoff notify failed", {
          businessId: args.businessId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      logDecision(result, evidence.readable ? "matched" : "failed");
      return result;
    }
  }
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
            // The claim pass no longer lets a booking link through
            // unguarded: "I already booked" plus a link nudge still
            // sends the nudge. The link check runs on the bookings
            // already fetched, and a reschedule or additional booking
            // still passes through untouched.
            const nowMs = (args.now ?? new Date()).getTime();
            const linkCheck = await checkBookingLinkNudge(args, bookings, nowMs, deps);
            if (linkCheck.result) {
              logDecision(linkCheck.result, bookingLookup);
              return linkCheck.result;
            }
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
    // A reply that only nudges toward the booking page names no time, so
    // the slot check below never runs, yet it is still a booking pitch: a
    // lead who already holds a future booking must not get it (KYP / Duane
    // Bull, Nov 15 2026: booked, then the SMS coworker sent "grab a quick
    // spot on James's calendar"). The lookup matches on the texter's phone
    // (E.164) as well as the email, so a booking under a different email
    // still counts (Dougie Mckay). A failed lookup fails open to the reply,
    // exactly like the preamble: an outage must not silence booking links
    // for every other lead. A hit strips only the nudge sentences and
    // keeps the rest of the reply, then appends the booked-time
    // acknowledgement, so the reply never goes out as a fragment; when
    // the reply was nothing but the nudge, the acknowledgement is the
    // whole reply, with no link and no team alert: the guard worked,
    // nobody needs to follow up. A reschedule, cancel, change, or
    // additional booking skips the guard: the link is how the lead moves
    // the booking they hold, or starts the second one.
    if (replyMentionsBookingPage(args.reply)) {
      const linkIdentifiers = attendeeIdentifiers(args);
      if (linkIdentifiers) {
        const lookup = deps?.findUpcomingBookings ?? findUpcomingBookingsForAttendee;
        try {
          const bookings = await lookup(args.businessId, linkIdentifiers);
          const nowMs = (args.now ?? new Date()).getTime();
          const linkCheck = await checkBookingLinkNudge(args, bookings, nowMs, deps);
          if (linkCheck.result) {
            logDecision(linkCheck.result, "matched");
            return linkCheck.result;
          }
          bookingLookup = linkCheck.hasUpcoming ? "skipped" : "none";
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
  // An asserted booking time is not a slot confirmation: the reply claims
  // the lead already holds a booking at that time. An open slot does not
  // prove a booking exists, so this never falls through to the slot check.
  // The booking lookup decides, and a lookup error fails closed
  // (Connor, KYP Ads Nov 26). Only the asserted sentence's clocks are
  // checked: a second clock in another sentence ("We close at 5 PM.")
  // must not block a real booking (fix brief 2), and the decision is
  // per asserted sentence, so an unbacked sentence cannot ride along
  // on another sentence's match (fix brief 4).
  if (replyAssertsExistingBooking(args.reply)) {
    const assertedParsed = assertedBookingInstantsBySentence(args.reply, businessTimezone, now);
    const asserted = await checkAssertedBooking(args, assertedParsed, deps);
    logDecision(asserted.result, asserted.bookingLookup);
    return asserted.result;
  }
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
