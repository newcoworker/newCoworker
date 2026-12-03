/**
 * The MCP send_sms quiet-hours gate.
 *
 * When a business turns the setting on (businesses.mcp_sms_quiet_hours_enabled,
 * default OFF), an MCP text is held instead of going out immediately when it
 * would land outside 9:00 AM to 8:00 PM lead local time, and a text that
 * duplicates a confirmation or reminder an active reminder flow will send
 * for the same booking is skipped. The toggle is opt-in, so the default
 * path (OFF) returns "send" after one cheap settings read and nothing else
 * changes.
 *
 * Lead local follows the platform timezone model: contact zone, then the
 * business zone, then UTC. A zone that will not resolve falls through to
 * the next one; the model fails closed on an unresolvable zone, and here
 * the business zone is the last resolvable step before UTC.
 *
 * The duplicate check reuses the two lookups that already answer its
 * halves: `automaticReminderLeadMinutes` (an enabled event_start calendar
 * flow) and `findUpcomingBookingsForAttendee` (the contact's soonest
 * upcoming booking). A failed lookup fails OPEN to "send": a hiccup must
 * not swallow a text the owner asked to send, it just means no duplicate
 * was visible. A skip is always reported back to the model with the
 * booking time and the reminder lead, so the owner can see why nothing
 * went out and resend by hand if the call was wrong.
 */

import { wallClockInZone } from "@/lib/calendar-tools/wall-clock";
import { findUpcomingBookingsForAttendee } from "@/lib/calendar-tools/attendee-bookings";
import type { AttendeeBookingDeps } from "@/lib/calendar-tools/attendee-bookings";
import {
  getBusinessTimezone,
  isMcpTextQuietEnabled
} from "@/lib/db/businesses";
import { SCHEDULED_SMS_MIN_LEAD_MS } from "@/lib/plans/sms-tools";
import { automaticReminderLeadMinutes } from "@/lib/sms/schedule-text";
import { checkSmsOptOut } from "@/lib/sms/opt-outs";
import type { createSupabaseServiceClient } from "@/lib/supabase/server";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** The hold window, lead local: 9:00 AM to 8:00 PM. */
const MCP_TEXT_QUIET_START_HOUR = 9;
const MCP_TEXT_QUIET_END_HOUR = 20;
/** How far ahead a booking may start and still be the one an MCP text is about. */
const MCP_TEXT_DUPLICATE_BOOKING_HORIZON_HOURS = 48;
/** Who queued a held MCP text, so the dashboard queue can tell it apart. */
const MCP_TEXT_QUIET_CREATED_BY = "mcp";

export type McpTextQuietDecision =
  | { action: "send" }
  | {
      action: "schedule";
      /** UTC instant of the next 9:00 AM lead local. */
      sendAtIso: string;
      /** The same instant, lead local, for the model to quote back. */
      sendAtLocal: string;
      timeZone: string;
    }
  | {
      action: "skip";
      reason: "reminder_duplicate";
      detail: string;
      bookingStartIso: string;
      leadMinutes: number;
    };

export type McpTextQuietDeps = {
  isQuietEnabled?: typeof isMcpTextQuietEnabled;
  getBusinessTz?: typeof getBusinessTimezone;
  reminderLeadMinutes?: typeof automaticReminderLeadMinutes;
  findBookings?: typeof findUpcomingBookingsForAttendee;
  /** Injectable attendee-booking deps (tests). */
  bookingDeps?: AttendeeBookingDeps;
  checkOptOut?: typeof checkSmsOptOut;
  /** Injectable clock (tests). Defaults to Date.now(). */
  nowMs?: number;
};

/** True when Intl accepts the string as an IANA zone. */
export function isValidIanaZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The lead's zone: contact zone, then the business zone, then UTC. A
 * contact row that cannot be read degrades to the business zone, never to
 * a failed send. Also returns the contact email when the row has one, so
 * the booking lookup can match on email as well as phone.
 */
async function resolveLeadZone(
  businessId: string,
  phoneE164: string,
  db: SupabaseClient,
  getBusinessTz: typeof getBusinessTimezone = getBusinessTimezone
): Promise<{ timeZone: string; email: string | null }> {
  let contactZone: string | null = null;
  let email: string | null = null;
  try {
    const { data, error } = await db
      .from("contacts")
      .select("timezone, email")
      .eq("business_id", businessId)
      .or(`customer_e164.eq.${phoneE164},alias_e164s.cs.{${phoneE164}}`)
      .maybeSingle();
    if (!error && data) {
      const row = data as { timezone?: string | null; email?: string | null };
      const tz = (row.timezone ?? "").trim();
      if (tz.length > 0 && isValidIanaZone(tz)) contactZone = tz;
      const em = (row.email ?? "").trim().toLowerCase();
      if (em.includes("@")) email = em;
    }
  } catch {
    // A contacts hiccup never fails the send, it just narrows the zone.
  }
  if (contactZone) return { timeZone: contactZone, email };
  try {
    const businessTz = await getBusinessTz(businessId, db);
    if (businessTz && isValidIanaZone(businessTz)) {
      return { timeZone: businessTz, email };
    }
  } catch {
    // Fall through to UTC.
  }
  return { timeZone: "UTC", email };
}

/** Local wall clock parts for an instant in a zone. */
export function leadLocalParts(
  timeZone: string,
  nowMs: number
): { date: string; hour: number; minute: number } {
  const wall = wallClockInZone(new Date(nowMs), timeZone);
  const [date, time] = wall.split("T");
  /* c8 ignore next -- wallClockInZone always emits "YYYY-MM-DDTHH:mm:ss", so time is always present */
  const [hour, minute] = (time ?? "00:00").split(":").map(Number);
  return { date, hour: hour || 0, minute: minute || 0 };
}

/**
 * UTC instant of a local wall time ("HH:mm:ss") on a local date
 * ("YYYY-MM-DD") in a zone. Two-pass offset convergence, the same shape as
 * zonedMidnightUtc: a DST jump between the guess and the target settles on
 * the second pass, and a wall time the jump skips lands within the hour
 * beside it, which is deep in the night for a 9:00 AM target.
 */
export function zonedWallTimeUtc(
  dateStr: string,
  timeStr: string,
  timeZone: string
): Date {
  const utcGuess = Date.parse(`${dateStr}T${timeStr}Z`);
  if (!Number.isFinite(utcGuess)) return new Date(Number.NaN);
  let ms = utcGuess;
  for (let pass = 0; pass < 2; pass += 1) {
    const wallMs = Date.parse(`${wallClockInZone(new Date(ms), timeZone)}Z`);
    if (wallMs === utcGuess) break;
    ms -= wallMs - utcGuess;
  }
  return new Date(ms);
}

/**
 * The next instant a held text may go out in the lead's zone. Before
 * 9:00 AM local that is today at 9:00 AM, pushed out to now plus the
 * one-minute queue lead when 9:00 AM is closer than the lead (so 8:59:59
 * queues 9:00:59 today, not tomorrow 9:00 AM). It stands as long as it is
 * still before today's 8:00 PM close; once the window is closed the next
 * open is tomorrow 9:00 AM.
 */
export function nextQuietOpenMs(timeZone: string, nowMs: number): number {
  const parts = leadLocalParts(timeZone, nowMs);
  const addDays = (dateStr: string, days: number): string => {
    const d = new Date(`${dateStr}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };
  const openToday = zonedWallTimeUtc(parts.date, "09:00:00", timeZone).getTime();
  const closeToday = zonedWallTimeUtc(parts.date, "20:00:00", timeZone).getTime();
  // The later of today's 9:00 AM and now plus the queue lead: a target
  // exactly the lead out is fine for the sweep, so only a target inside
  // the lead is pushed out, and only to now plus the lead.
  const candidate = Math.max(openToday, nowMs + SCHEDULED_SMS_MIN_LEAD_MS);
  if (candidate < closeToday) return candidate;
  return zonedWallTimeUtc(addDays(parts.date, 1), "09:00:00", timeZone).getTime();
}

/** A clock-time mention, e.g. "10:30 AM" or "2 pm". */
const TIME_MENTION = /\b\d{1,2}(:\d{2})?\s*(am|pm)\b/i;
/** Booking-confirmation language. Kept narrow on purpose: a vague text
 * must send, only a confirmation or reminder for a booking is a duplicate. */
const CONFIRMATION_WORDS =
  /\b(confirm|confirmation|confirmed|confirming|reminder|remind|appointment|booking|booked|scheduled)\b|see you|looking forward/i;
/** Reschedule, change, or cancel wording: the text carries a new time the
 * reminder flow does not know about, so it is never a reminder duplicate. */
const RESCHEDULE_WORDS =
  /\b(moved|rescheduled|changed|cancelled|canceled)\b|\bnew time\b/i;
/** A question or an offer of a new booking: the text asks for or offers a
 * booking the reminder flow does not know about, so it is never a reminder
 * duplicate. "book a" is word-bounded, so "book an appointment" does not
 * match it; "reschedule" is listed even though RESCHEDULE_WORDS already
 * catches "rescheduled", because the bare verb is an offer too. */
const NEW_BOOKING_WORDS =
  /\b(book another|book a|schedule another|new appointment|reschedule)\b/i;

export function looksLikeBookingConfirmation(text: string): boolean {
  const body = text.toLowerCase();
  // A reschedule, change, or cancel is new information, never a duplicate
  // of the reminder the flow will send for the old time.
  if (RESCHEDULE_WORDS.test(body)) return false;
  // A question asks for something, and an offer of a new booking is not a
  // confirmation of the existing one, so neither is a reminder duplicate.
  if (body.includes("?") || NEW_BOOKING_WORDS.test(body)) return false;
  if (CONFIRMATION_WORDS.test(body)) return true;
  // A bare time plus a call or visit word is a confirmation in practice
  // ("your call is at 10:30 AM"), while a time alone is not.
  return TIME_MENTION.test(body) && /\b(call|visit|session|class|tour|showing)\b/.test(body);
}

/** Local label for the model to quote back, GSM-7 safe. */
export function formatLocalLabel(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "long",
      month: "long",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short"
    })
      .format(new Date(iso))
      .replace(/ /g, " ");
  } catch {
    return iso;
  }
}

/**
 * The gate: send, hold to 9:00 AM lead local, or skip as a reminder
 * duplicate. Reads only; the handler owns the queue insert for a hold.
 * Every lookup that can fail fails OPEN to "send" except the toggle
 * itself, which fails CLOSED to OFF inside isMcpTextQuietEnabled.
 */
export async function decideMcpTextQuiet(args: {
  businessId: string;
  to: string;
  text: string;
  db: SupabaseClient;
  deps?: McpTextQuietDeps;
}): Promise<McpTextQuietDecision> {
  const { businessId, to, text, db } = args;
  const deps = args.deps ?? {};
  const nowMs = deps.nowMs ?? Date.now();

  const isEnabled = deps.isQuietEnabled ?? isMcpTextQuietEnabled;
  let enabled = false;
  try {
    enabled = await isEnabled(businessId, db);
  } catch {
    enabled = false;
  }
  if (!enabled) return { action: "send" };

  /* c8 ignore next -- production default; tests inject getBusinessTz */
  const { timeZone, email } = await resolveLeadZone(
    businessId,
    to,
    db,
    deps.getBusinessTz ?? getBusinessTimezone
  );

  // Duplicate first: a confirmation the reminder flow will send anyway is
  // skipped outright, never queued to 9:00 AM.
  /* c8 ignore next -- production default; tests inject reminderLeadMinutes */
  const leadMinutesFn = deps.reminderLeadMinutes ?? automaticReminderLeadMinutes;
  let leadMinutes: number | null = null;
  try {
    leadMinutes = await leadMinutesFn(businessId, db);
  } catch {
    leadMinutes = null;
  }
  if (leadMinutes !== null && looksLikeBookingConfirmation(text)) {
    /* c8 ignore next -- production default; tests inject findBookings */
    const findBookings = deps.findBookings ?? findUpcomingBookingsForAttendee;
    try {
      const bookings = await findBookings(
        businessId,
        { phones: [to], email },
        deps.bookingDeps ?? {},
        { mode: "existence" }
      );
      const horizonMs = nowMs + MCP_TEXT_DUPLICATE_BOOKING_HORIZON_HOURS * 60 * 60 * 1000;
      const upcoming = bookings.filter((b) => {
        const startMs = Date.parse(b.startIso);
        // Only a reminder that has not gone out yet is a duplicate: the
        // reminder goes out leadMinutes before the start, so the start must
        // still be more than the lead away. A booking whose reminder already
        // went out leaves the MCP text as the only reminder, so it sends.
        return (
          Number.isFinite(startMs) &&
          startMs - leadMinutes * 60 * 1000 > nowMs &&
          startMs <= horizonMs
        );
      });
      if (upcoming.length > 0) {
        const soonest = upcoming[0];
        const when = formatLocalLabel(soonest.startIso, timeZone);
        return {
          action: "skip",
          reason: "reminder_duplicate",
          detail:
            `Skipped: a reminder already goes out ${leadMinutes} minutes before the ` +
            `appointment on ${when}, so this confirmation would be a second one. ` +
            `The reminder flow will send it; send a different message if this one ` +
            `still needs to go out.`,
          bookingStartIso: soonest.startIso,
          leadMinutes
        };
      }
    } catch {
      // A booking lookup that fails cannot prove a duplicate, so send.
    }
  }

  const parts = leadLocalParts(timeZone, nowMs);
  const insideWindow =
    parts.hour >= MCP_TEXT_QUIET_START_HOUR && parts.hour < MCP_TEXT_QUIET_END_HOUR;
  if (insideWindow) return { action: "send" };

  const sendAtMs = nextQuietOpenMs(timeZone, nowMs);
  const sendAtIso = new Date(sendAtMs).toISOString();
  return {
    action: "schedule",
    sendAtIso,
    sendAtLocal: formatLocalLabel(sendAtIso, timeZone),
    timeZone
  };
}

/**
 * Queue a held MCP text. Fails closed on the STOP list, the same posture
 * as every other outbound path: an opted-out number is never queued, and
 * an unreadable opt-out list refuses the queue rather than risking a
 * send to someone who opted out.
 */
export async function queueHeldMcpText(args: {
  businessId: string;
  to: string;
  text: string;
  sendAtIso: string;
  db: SupabaseClient;
  deps?: McpTextQuietDeps;
}): Promise<{ id: string }> {
  const { businessId, to, text, sendAtIso, db } = args;
  /* c8 ignore next -- production default; tests inject deps */
  const deps = args.deps ?? {};
  /* c8 ignore next -- production default; tests inject checkOptOut */
  const checkOptOut = deps.checkOptOut ?? checkSmsOptOut;
  const optOut = await checkOptOut(businessId, to, db);
  if (!optOut.ok) {
    throw new Error(
      "The do-not-text list could not be checked, so nothing was queued. " +
        "Do not promise a later text."
    );
  }
  if (optOut.optedOut) {
    throw new Error(
      "This person has opted out of texts from this business, so nothing " +
        "was queued for them."
    );
  }
  const { data, error } = await db
    .from("scheduled_sms")
    .insert({
      business_id: businessId,
      to_e164: to,
      body: text,
      send_at: sendAtIso,
      created_by: MCP_TEXT_QUIET_CREATED_BY
    })
    .select("id")
    .single();
  if (error || !data) {
    throw new Error(`The text could not be queued: ${error?.message ?? "insert failed"}`);
  }
  return { id: (data as { id: string }).id };
}
