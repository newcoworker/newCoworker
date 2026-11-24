/**
 * AiFlows quiet-hours math (pure, no IO).
 *
 * Two features share this module:
 *
 *   - route_to_team `offerWindow`: an agent offer sent during the owner's quiet
 *     window still goes out immediately, but its claim deadline is pushed to
 *     the morning resume time + a grace countdown (e.g. a lead at 2 AM Phoenix
 *     time gives the agent until 8:40 AM, not 2:10 AM).
 *   - send_sms `quietHours`: the LEAD must not be texted during the overnight
 *     window; the worker either emails instead (when the flow extracted a lead
 *     email) or defers the run until the resume time via earliest_claim_at.
 *
 * All wall-clock math uses Intl time-zone formatting (no date libraries).
 * A malformed clock (HH:MM) fails open: there is no window to enforce.
 * An unresolvable IANA zone fails closed on the contact gates
 * (smsQuietDecision, timeWindowDecision): defer, do not send. A corrupt
 * zone must not text or dial someone at an unknown local time. Offer
 * deadlines still fail open, because a bad zone must not erase the claim
 * timer on a staff offer.
 *
 * A contact whose zone is known but ambiguous (a multi-zone area code, a
 * split-state address) never resolves to one guessed zone: the multi-zone
 * decision below allows a send only when every candidate zone is outside
 * quiet hours, which is the intersection of the candidates' allowed
 * windows.
 */

/** How long a contact gate waits before it tries an unresolvable zone again. */
export const UNRESOLVED_ZONE_DEFER_MS = 60 * 60 * 1000;

export type OfferWindowConfig = {
  /** IANA zone the window is defined in, e.g. "America/Phoenix". */
  timezone: string;
  /** Window start, 24h "HH:MM" (e.g. "21:00"). */
  quietStart: string;
  /** Window end / morning resume, 24h "HH:MM" (e.g. "08:30"). */
  quietEnd: string;
  /** Countdown minutes granted after quietEnd. Default 10. */
  graceMinutes?: number;
};

export type SmsQuietHoursConfig = {
  timezone: string;
  /** Last sendable local time, 24h "HH:MM" (e.g. "22:00"). */
  noSendAfter: string;
  /** Morning local time texting resumes, 24h "HH:MM" (e.g. "08:30"). */
  resumeAt: string;
  /**
   * Ambiguous candidate zones for the contact (a multi-zone area code or a
   * split-state address). Two or more decide together: the send is allowed
   * only when every candidate zone is outside quiet hours, so a
   * known-but-ambiguous contact never falls through to the clinic or
   * business clock. Zero or one candidate behaves like timezone alone.
   */
  candidateTimezones?: string[];
};

export const DEFAULT_OFFER_GRACE_MINUTES = 10;

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** "HH:MM" → minutes since local midnight, or null when malformed. */
export function parseHHMM(value: string): number | null {
  const m = HHMM_RE.exec(value.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * The local wall-clock time (hours/minutes/seconds) of an instant in an IANA
 * zone, or null when the zone is invalid. Uses Intl so Deno/Node agree and no
 * date library is needed.
 */
export function zonedClock(
  ms: number,
  timeZone: string
): { minutesOfDay: number; seconds: number } | null {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    }).formatToParts(new Date(ms));
  } catch {
    return null;
  }
  const read = (type: string): number => {
    const part = parts.find((p) => p.type === type);
    /* c8 ignore next -- Intl always emits hour/minute/second parts for a valid zone */
    return part ? Number(part.value) : Number.NaN;
  };
  // Some Intl impls render midnight as "24" with hour12:false; normalize.
  const hour = read("hour") % 24;
  const minute = read("minute");
  const second = read("second");
  /* c8 ignore next -- Intl always yields numeric hour/minute/second for a valid zone */
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || !Number.isFinite(second)) return null;
  return { minutesOfDay: hour * 60 + minute, seconds: second };
}

/**
 * Is `minutesOfDay` inside [start, end)? Supports windows that cross midnight
 * (start > end, e.g. 21:00 → 08:30). A zero-length window (start === end)
 * matches nothing.
 */
export function inDailyWindow(minutesOfDay: number, startMin: number, endMin: number): boolean {
  if (startMin === endMin) return false;
  if (startMin < endMin) return minutesOfDay >= startMin && minutesOfDay < endMin;
  return minutesOfDay >= startMin || minutesOfDay < endMin;
}

/**
 * The next instant (>= now) whose local wall-clock time in `timeZone` is
 * `targetMinutes` since midnight, with seconds zeroed. Returns null on invalid
 * zone. Minute-delta arithmetic is exact for fixed-offset zones (Phoenix has
 * no DST) and within an hour around a DST jump elsewhere, fine for a
 * quiet-hours boundary, which is a courtesy line, not a contract.
 */
export function nextTimeOfDayMs(
  nowMs: number,
  timeZone: string,
  targetMinutes: number
): number | null {
  const clock = zonedClock(nowMs, timeZone);
  if (!clock) return null;
  const deltaMin = (targetMinutes - clock.minutesOfDay + 1440) % 1440;
  return nowMs - clock.seconds * 1000 - (nowMs % 1000) + deltaMin * 60_000;
}

/**
 * Absolute claim deadline (epoch ms) for a route_to_team offer sent at `nowMs`.
 * Inside the quiet window the countdown starts at quietEnd, so the deadline is
 * quietEnd + graceMinutes; outside it (or on bad config) it is the normal
 * now + responseMinutes.
 */
export function offerRespondByMs(
  nowMs: number,
  responseMinutes: number,
  window?: OfferWindowConfig
): number {
  const normal = nowMs + responseMinutes * 60_000;
  if (!window) return normal;
  const start = parseHHMM(window.quietStart);
  const end = parseHHMM(window.quietEnd);
  const clock = start !== null && end !== null ? zonedClock(nowMs, window.timezone) : null;
  if (start === null || end === null || !clock) return normal;
  if (!inDailyWindow(clock.minutesOfDay, start, end)) return normal;
  const resume = nextTimeOfDayMs(nowMs, window.timezone, end);
  /* c8 ignore next -- zonedClock succeeded above, so the same zone can't fail here */
  if (resume === null) return normal;
  const grace = window.graceMinutes ?? DEFAULT_OFFER_GRACE_MINUTES;
  return resume + Math.max(0, grace) * 60_000;
}

export type SmsQuietDecision =
  | { allowed: true }
  | { allowed: false; resumeAtMs: number; resumeTimeZone?: string };

/**
 * May the lead be texted right now? Inside [noSendAfter, resumeAt) the answer
 * is no, with the next resume instant for an earliest_claim_at deferral.
 * A malformed clock fails open (no window). An unresolvable zone fails
 * closed: defer UNRESOLVED_ZONE_DEFER_MS and try again, rather than send.
 * With two or more candidate zones the multi-zone decision applies instead.
 */
export function smsQuietDecision(nowMs: number, cfg: SmsQuietHoursConfig): SmsQuietDecision {
  const candidates = (cfg.candidateTimezones ?? [])
    .map((zone) => (typeof zone === "string" ? zone.trim() : ""))
    .filter((zone) => zone !== "");
  if (candidates.length >= 2) {
    return smsQuietDecisionMultiZone(nowMs, {
      timezones: candidates,
      noSendAfter: cfg.noSendAfter,
      resumeAt: cfg.resumeAt
    });
  }
  const start = parseHHMM(cfg.noSendAfter);
  const end = parseHHMM(cfg.resumeAt);
  if (start === null || end === null) return { allowed: true };
  const clock = zonedClock(nowMs, cfg.timezone);
  if (!clock) return { allowed: false, resumeAtMs: nowMs + UNRESOLVED_ZONE_DEFER_MS };
  if (!inDailyWindow(clock.minutesOfDay, start, end)) return { allowed: true };
  const resumeAtMs = nextTimeOfDayMs(nowMs, cfg.timezone, end);
  /* c8 ignore next -- zonedClock succeeded above, so the same zone can't fail here */
  if (resumeAtMs === null) return { allowed: true };
  return { allowed: false, resumeAtMs };
}

/**
 * The multi-zone quiet-hours decision: allowed only when EVERY candidate
 * zone is outside [noSendAfter, resumeAt). When any candidate is inside,
 * the resume is the next instant allowed in ALL zones: hop to the latest
 * resume among the blocking zones, then re-check, so a zone that was open
 * when the check started cannot have gone quiet by the time the last
 * blocker resumes. Bounded, like the time-window scan below. A malformed
 * clock fails open (no window); a zone that cannot be read fails closed
 * with the one-hour deferral, and an empty candidate list does the same.
 * resumeTimeZone names the zone whose resume set the deferred instant,
 * for the email-fallback note that renders it.
 */
export function smsQuietDecisionMultiZone(
  nowMs: number,
  cfg: { timezones: string[]; noSendAfter: string; resumeAt: string }
): SmsQuietDecision {
  const start = parseHHMM(cfg.noSendAfter);
  const end = parseHHMM(cfg.resumeAt);
  if (start === null || end === null) return { allowed: true };
  const zones = [...new Set(cfg.timezones.map((zone) => zone.trim()).filter(Boolean))];
  if (zones.length === 0) {
    return { allowed: false, resumeAtMs: nowMs + UNRESOLVED_ZONE_DEFER_MS };
  }
  for (const zone of zones) {
    if (zonedClock(nowMs, zone) === null) {
      return { allowed: false, resumeAtMs: nowMs + UNRESOLVED_ZONE_DEFER_MS };
    }
  }
  let atMs = nowMs;
  let resumeZone: string | undefined;
  for (let hop = 0; hop < 8; hop++) {
    let blocked: { zone: string; resumeAtMs: number } | null = null;
    for (const zone of zones) {
      const decision = smsQuietDecision(atMs, {
        timezone: zone,
        noSendAfter: cfg.noSendAfter,
        resumeAt: cfg.resumeAt
      });
      if (!decision.allowed && (blocked === null || decision.resumeAtMs > blocked.resumeAtMs)) {
        blocked = { zone, resumeAtMs: decision.resumeAtMs };
      }
    }
    if (blocked === null) {
      if (hop === 0) return { allowed: true };
      // resumeZone is always set by a prior blocking hop: reaching a later
      // hop means an earlier hop found a blocker and recorded its zone.
      return { allowed: false, resumeAtMs: atMs, resumeTimeZone: resumeZone };
    }
    atMs = blocked.resumeAtMs;
    resumeZone = blocked.zone;
  }
  // Same: eight blocking hops ran, so resumeZone was set on the first one.
  return { allowed: false, resumeAtMs: atMs, resumeTimeZone: resumeZone };
}

/**
 * Local weekday (0=Sun..6=Sat) of an instant in an IANA zone, or null when the
 * zone is invalid. Same Intl-only approach as zonedClock.
 */
export function zonedWeekday(ms: number, timeZone: string): number | null {
  let name: string;
  try {
    name = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" }).format(new Date(ms));
  } catch {
    return null;
  }
  const idx = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(name);
  /* c8 ignore next -- Intl always emits a known short weekday name for a valid zone */
  return idx === -1 ? null : idx;
}

export type FlowTimeWindowConfig = {
  timezone: string;
  /** Window opens, 24h "HH:MM". */
  start: string;
  /** Window closes, 24h "HH:MM". */
  end: string;
  /** Days the window is open (0=Sun..6=Sat). Default: every day. */
  daysOfWeek?: number[];
};

export type TimeWindowDecision =
  | { allowed: true }
  | {
      allowed: false;
      resumeAtMs: number;
      resumeTimeZone?: string;
      /**
       * True when the zone itself could not be read, so the deferral is the
       * one-hour fail-closed retry rather than a real window close. Callers
       * that permanently skip outside the window (place_ai_call with
       * outside: "skip") must defer instead: skip is only for a clock that
       * is actually outside the window.
       */
      unresolvedZone?: boolean;
    };

/**
 * Flow-level time window: may a communication step execute right now? Allowed
 * iff the local time in cfg.timezone is inside [start, end) AND the current
 * local day is in daysOfWeek (absent = every day). When blocked, resumeAtMs is
 * the next instant the window opens (the next occurrence of `start` on an
 * allowed day, scanning up to a week ahead in 24h hops, exact for
 * fixed-offset zones and within an hour around a DST jump, fine for a
 * business-hours line). A malformed clock, a zero-length window, or an empty
 * day list fails open (no window). An unresolvable zone fails closed:
 * defer UNRESOLVED_ZONE_DEFER_MS and try again, rather than send or dial
 * at an unknown local time.
 */
export function timeWindowDecision(nowMs: number, cfg: FlowTimeWindowConfig): TimeWindowDecision {
  const start = parseHHMM(cfg.start);
  const end = parseHHMM(cfg.end);
  if (start === null || end === null || start === end) return { allowed: true };
  const clock = zonedClock(nowMs, cfg.timezone);
  const weekday = zonedWeekday(nowMs, cfg.timezone);
  if (!clock || weekday === null) {
    return {
      allowed: false,
      resumeAtMs: nowMs + UNRESOLVED_ZONE_DEFER_MS,
      unresolvedZone: true
    };
  }
  const days =
    cfg.daysOfWeek && cfg.daysOfWeek.length > 0
      ? new Set(cfg.daysOfWeek.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))
      : null;
  if (days && days.size === 0) return { allowed: true };
  const dayAllowed = (d: number) => days === null || days.has(d);
  if (dayAllowed(weekday) && inDailyWindow(clock.minutesOfDay, start, end)) {
    return { allowed: true };
  }
  // Next open instant: the next occurrence of `start`, then 24h hops until an
  // allowed weekday (max 7). nextTimeOfDayMs never fails here, zonedClock
  // already succeeded for this zone.
  let resume = nextTimeOfDayMs(nowMs, cfg.timezone, start);
  /* c8 ignore next -- zonedClock succeeded above, so the same zone can't fail here */
  if (resume === null) return { allowed: true };
  for (let i = 0; i < 8; i++) {
    const d = zonedWeekday(resume, cfg.timezone);
    /* c8 ignore next -- the zone was valid above; a weekday always resolves */
    if (d === null) return { allowed: true };
    if (dayAllowed(d)) return { allowed: false, resumeAtMs: resume };
    resume += 24 * 60 * 60_000;
  }
  /* c8 ignore next 2 -- unreachable: 8 daily hops always hit one of <=7 allowed weekdays */
  return { allowed: true };
}

/**
 * The multi-zone flow-level time window: allowed only when EVERY candidate
 * zone is inside [start, end) on an allowed day. When any candidate is
 * outside, the resume is the next instant allowed in ALL zones: hop to the
 * latest resume among the blocking zones, then re-check, so a zone that
 * was open when the check started cannot have gone quiet by the time the
 * last blocker resumes. Bounded, like the quiet-hours scan above. A
 * malformed clock fails open (no window); a zone that cannot be read fails
 * closed with the one-hour deferral, and an empty candidate list does the
 * same. resumeTimeZone names the zone whose resume set the deferred
 * instant, for the calendar-reminder hold that dates the resume.
 */
export function timeWindowDecisionMultiZone(
  nowMs: number,
  cfg: { timezones: string[]; start: string; end: string; daysOfWeek?: number[] }
): TimeWindowDecision {
  const start = parseHHMM(cfg.start);
  const end = parseHHMM(cfg.end);
  if (start === null || end === null || start === end) return { allowed: true };
  const zones = [...new Set(cfg.timezones.map((zone) => zone.trim()).filter(Boolean))];
  if (zones.length === 0) {
    return {
      allowed: false,
      resumeAtMs: nowMs + UNRESOLVED_ZONE_DEFER_MS,
      unresolvedZone: true
    };
  }
  for (const zone of zones) {
    if (zonedClock(nowMs, zone) === null || zonedWeekday(nowMs, zone) === null) {
      return {
        allowed: false,
        resumeAtMs: nowMs + UNRESOLVED_ZONE_DEFER_MS,
        unresolvedZone: true
      };
    }
  }
  let atMs = nowMs;
  let resumeZone: string | undefined;
  for (let hop = 0; hop < 8; hop++) {
    let blocked: { zone: string; resumeAtMs: number } | null = null;
    for (const zone of zones) {
      const decision = timeWindowDecision(atMs, {
        timezone: zone,
        start: cfg.start,
        end: cfg.end,
        daysOfWeek: cfg.daysOfWeek
      });
      if (!decision.allowed && (blocked === null || decision.resumeAtMs > blocked.resumeAtMs)) {
        blocked = { zone, resumeAtMs: decision.resumeAtMs };
      }
    }
    if (blocked === null) {
      if (hop === 0) return { allowed: true };
      // resumeZone is always set by a prior blocking hop: reaching a later
      // hop means an earlier hop found a blocker and recorded its zone.
      return { allowed: false, resumeAtMs: atMs, resumeTimeZone: resumeZone };
    }
    atMs = blocked.resumeAtMs;
    resumeZone = blocked.zone;
  }
  // Same: eight blocking hops ran, so resumeZone was set on the first one.
  return { allowed: false, resumeAtMs: atMs, resumeTimeZone: resumeZone };
}

/**
 * Spread a wall-clock resume instant with additive jitter.
 *
 * timeWindowDecision and nextTimeOfDayMs compute the SAME second for every
 * deferred run ("resume when the window opens at 08:30"), which phase-locks
 * whole cohorts of runs onto one instant: on 2026-08-16 three flows' deferred
 * calls all dialed at 08:30:0x Phoenix and the third hit the Telnyx
 * concurrent-channel limit. Adding 0..maxJitterMs AFTER the computed resume
 * keeps every run inside its window (jitter only ever pushes later, never
 * earlier) while de-correlating the herd.
 *
 * `rand` is injected for tests; defaults to Math.random. Non-positive
 * maxJitterMs returns the instant unchanged.
 */
export function applyResumeJitter(
  resumeAtMs: number,
  maxJitterMs: number,
  rand: () => number = Math.random
): number {
  if (!Number.isFinite(maxJitterMs) || maxJitterMs <= 0) return resumeAtMs;
  const unit = Math.min(Math.max(rand(), 0), 1);
  return resumeAtMs + Math.floor(unit * maxJitterMs);
}

/**
 * Local calendar date (YYYY-MM-DD) of an instant in an IANA zone, or null
 * when the zone is invalid. Used to keep a "today" reminder on the event's day.
 */
export function zonedCalendarDate(ms: number, timeZone: string): string | null {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(new Date(ms));
  } catch {
    return null;
  }
  const read = (type: string): string => {
    const part = parts.find((p) => p.type === type);
    /* c8 ignore next -- Intl always emits year/month/day parts for a valid zone */
    return part ? part.value : "";
  };
  const year = read("year");
  const month = read("month");
  const day = read("day");
  /* c8 ignore next -- Intl always emits year/month/day for a valid zone */
  if (!year || !month || !day) return null;
  return `${year}-${month}-${day}`;
}

function sameLocalDay(aMs: number, bMs: number, timeZone: string): boolean {
  const a = zonedCalendarDate(aMs, timeZone);
  const b = zonedCalendarDate(bMs, timeZone);
  return a !== null && a === b;
}

/** The reply says "today" or "today's" (straight or curly apostrophe). */
function messageSaysToday(body: string): boolean {
  return /\btoday(?:['’]s)?\b/i.test(body);
}

/**
 * The body is still pitching a call or appointment that has not happened
 * yet ("coming up today", "reminder"), as opposed to a recap or a
 * post-event note. "Heads up" alone is not enough: owner alerts use it
 * for no-shows and failed calls that are supposed to go out afterward.
 */
function upcomingReminder(body: string): boolean {
  return /\b(?:coming up|reminder|don'?t forget|do not forget|still good to|hop on|today at)\b/i.test(
    body
  );
}

/**
 * A "today" line that is still pitching the event as upcoming. A booking
 * confirmation or a thank-you can say "today" without being that reminder.
 */
function todayUpcoming(body: string | null | undefined): boolean {
  return typeof body === "string" && messageSaysToday(body) && upcomingReminder(body);
}

/** Parse trigger.starts_at. Null when this run is not anchored to an event. */
export function calendarEventStartMs(
  trigger: { starts_at?: unknown } | null | undefined
): number | null {
  const raw = trigger && typeof trigger.starts_at === "string" ? trigger.starts_at : "";
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export type CalendarReminderHold =
  | { action: "hold" }
  | { action: "send_now" }
  | { action: "skip"; reason: "today_on_another_day" };

/**
 * A flow queued a reminder before an event, then held the send until a
 * fixed local clock time (a flow window, quiet hours, or sleep untilTime).
 *
 * When that clock time is at or after the event start, do not wait: send
 * now if the event has not started. A body that says "today" is skipped
 * when the send would land on a different local day than the event.
 * A follow-up whose event has already started keeps its ordinary hold,
 * except that same "today" day rule. A missing or unreadable zone cannot
 * prove the day (sameLocalDay is false for it), so the day rule never
 * skips there: the reminder is deferred, not dropped, mirroring
 * calendarReminderSendDecision.
 */
export function calendarReminderHoldDecision(input: {
  nowMs: number;
  heldSendMs: number;
  eventStartMs: number | null;
  timeZone: string;
  body?: string | null;
}): CalendarReminderHold {
  const start = input.eventStartMs;
  if (start === null || !Number.isFinite(start)) return { action: "hold" };
  const saysToday = todayUpcoming(input.body);
  const zone = (input.timeZone ?? "").trim();
  const dayKnown = zone !== "" && zonedCalendarDate(input.nowMs, zone) !== null;
  const wrongDay = (ms: number) => saysToday && dayKnown && !sameLocalDay(ms, start, zone);
  if (input.nowMs >= start) {
    if (wrongDay(input.heldSendMs)) {
      return { action: "skip", reason: "today_on_another_day" };
    }
    return { action: "hold" };
  }
  if (input.heldSendMs >= start) {
    if (wrongDay(input.nowMs)) {
      return { action: "skip", reason: "today_on_another_day" };
    }
    return { action: "send_now" };
  }
  if (wrongDay(input.heldSendMs)) {
    return { action: "skip", reason: "today_on_another_day" };
  }
  return { action: "hold" };
}

export type CalendarReminderSend =
  | { send: true }
  | { send: false; reason: "today_on_another_day" | "reminder_after_event" };

/**
 * Whether a message that is about to go out may name the event as "today"
 * or still pitch it as upcoming. No event start means this is not that
 * reminder, so the send proceeds. A missing zone cannot prove the day, so
 * the day check does not skip. The day check and the after-start check
 * only apply to a line that says "today" and still pitches the call as
 * upcoming. A confirmation, a thank-you, or a post-event "reminder" still sends.
 */
export function calendarReminderSendDecision(input: {
  nowMs: number;
  eventStartMs: number | null;
  timeZone: string | null | undefined;
  body: string;
}): CalendarReminderSend {
  const start = input.eventStartMs;
  if (start === null || !Number.isFinite(start)) return { send: true };
  const zone = input.timeZone?.trim() ?? "";
  const upcomingToday = todayUpcoming(input.body);
  if (zone && upcomingToday && !sameLocalDay(input.nowMs, start, zone)) {
    return { send: false, reason: "today_on_another_day" };
  }
  if (input.nowMs >= start && upcomingToday) {
    return { send: false, reason: "reminder_after_event" };
  }
  return { send: true };
}

/**
 * Human copy for an instant in the owner's zone, e.g. "8:40 AM on Jun 12",
 * what `{{offer.deadline}}` renders to inside offer templates. Falls back to
 * the UTC ISO string when the zone is invalid.
 */
export function formatInTimeZone(ms: number, timeZone: string): string {
  try {
    const time = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "numeric",
      minute: "2-digit",
      hour12: true
    }).format(new Date(ms));
    const day = new Intl.DateTimeFormat("en-US", {
      timeZone,
      month: "short",
      day: "numeric"
    }).format(new Date(ms));
    return `${time} on ${day}`;
  } catch {
    return new Date(ms).toISOString();
  }
}
