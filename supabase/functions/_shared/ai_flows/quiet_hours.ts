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
   * Days texting is allowed (0=Sun..6=Sat). Absent or empty means every
   * day. A closed day defers to the next open day at resumeAt, the same
   * way the flow time window's daysOfWeek works (see timeWindowDecision).
   */
  daysOfWeek?: number[];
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
 * Do two daily windows [start, end) overlap? Supports windows that cross
 * midnight (start > end, e.g. 22:00 to 06:00). A zero-length window
 * (start === end) overlaps nothing. Windows that only touch at a boundary
 * (e.g. 20:00-09:00 against 09:00-20:00) do not overlap: the shared
 * instant belongs to neither window.
 */
export function dailyWindowsOverlap(
  aStartMin: number,
  aEndMin: number,
  bStartMin: number,
  bEndMin: number
): boolean {
  if (aStartMin === aEndMin || bStartMin === bEndMin) return false;
  const a =
    aStartMin < aEndMin ? [[aStartMin, aEndMin]] : [[aStartMin, 1440], [0, aEndMin]];
  const b =
    bStartMin < bEndMin ? [[bStartMin, bEndMin]] : [[bStartMin, 1440], [0, bEndMin]];
  return a.some(([s1, e1]) => b.some(([s2, e2]) => s1 < e2 && s2 < e1));
}

/**
 * The UTC offset of `timeZone` at `ms` (the local wall-clock instant read
 * as UTC, minus the instant itself), or null when the zone is invalid.
 * Built on zonedClock + zonedCalendarDate, so no second Intl call and no
 * date library is needed.
 */
function zonedOffsetMs(ms: number, timeZone: string): number | null {
  const clock = zonedClock(ms, timeZone);
  const date = zonedCalendarDate(ms, timeZone);
  /* c8 ignore next -- callers already validated the zone via zonedClock */
  if (!clock || !date) return null;
  const [year, month, day] = date.split("-").map(Number);
  const asUtc = Date.UTC(
    year,
    month - 1,
    day,
    Math.floor(clock.minutesOfDay / 60),
    clock.minutesOfDay % 60,
    clock.seconds
  );
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * Every instant on the local calendar date (`year`-`month`-`day`) whose
 * wall-clock time in `timeZone` is `targetMinutes` since midnight, in
 * ascending order. Usually one instant; two across a fall-back fold (the
 * repeated hour); none when that wall-clock time does not occur on that
 * date (a spring-forward skipped hour). Each candidate is built from a
 * zone offset in effect around the target and re-checked against the
 * wall clock, so a DST jump between now and the target cannot shift it.
 * The offsets are collected by probing either side of the target. The
 * offset at the target-as-UTC alone only yields the later pass when
 * the zone's offset is zero or positive, because that instant is already
 * past the fold. The probes bracket any fold: a transition relevant to
 * the target lies within 14h before it (the largest positive offset)
 * and 12h after it (the largest negative offset), so probing 15h before
 * and 13h after catches both offsets. When the two probes agree there is
 * no transition nearby, and the single candidate costs no more than the
 * old single-offset resolution.
 */
function resolveTargetsOnLocalDate(
  year: number,
  month: number,
  day: number,
  targetMinutes: number,
  timeZone: string
): number[] {
  const targetAsUtc = Date.UTC(
    year,
    month - 1,
    day,
    Math.floor(targetMinutes / 60),
    targetMinutes % 60
  );
  const offsetBefore = zonedOffsetMs(targetAsUtc - 15 * 3_600_000, timeZone);
  /* c8 ignore next -- callers already validated the zone via zonedClock */
  if (offsetBefore === null) return [];
  const offsetAfter = zonedOffsetMs(targetAsUtc + 13 * 3_600_000, timeZone);
  /* c8 ignore next -- callers already validated the zone via zonedClock */
  if (offsetAfter === null) return [];
  if (offsetBefore === offsetAfter) {
    // No transition near the target: one candidate, as before. The wall
    // clock always matches here, because no transition means the target
    // occurs exactly once; the empty case below is only a guard.
    const candidate = targetAsUtc - offsetBefore;
    const clock = zonedClock(candidate, timeZone);
    /* c8 ignore next -- the zone was valid above, so the candidate always reads */
    if (!clock) return [];
    /* c8 ignore next -- no transition nearby means the target always occurs */
    return clock.minutesOfDay === targetMinutes ? [candidate] : [];
  }
  // A transition sits near the target: enumerate from each offset.
  const found = new Set<number>();
  for (const offset of [offsetBefore, offsetAfter]) {
    const candidate = targetAsUtc - offset;
    const offsetAtCandidate = zonedOffsetMs(candidate, timeZone);
    /* c8 ignore next -- callers already validated the zone via zonedClock */
    if (offsetAtCandidate === null) return [];
    const resolved = offsetAtCandidate === offset ? candidate : targetAsUtc - offsetAtCandidate;
    const clock = zonedClock(resolved, timeZone);
    /* c8 ignore next -- the zone was valid above, so the candidate always reads */
    if (!clock) continue;
    if (clock.minutesOfDay === targetMinutes) found.add(resolved);
  }
  return [...found].sort((a, b) => a - b);
}

/**
 * The earliest instant on the local calendar date (`year`-`month`-`day`)
 * whose wall-clock time in `timeZone` is `targetMinutes` since midnight,
 * or null when that wall-clock time does not occur on that date (a
 * spring-forward skipped hour).
 */
function resolveTargetOnLocalDate(
  year: number,
  month: number,
  day: number,
  targetMinutes: number,
  timeZone: string
): number | null {
  const occurrences = resolveTargetsOnLocalDate(year, month, day, targetMinutes, timeZone);
  return occurrences.length > 0 ? occurrences[0] : null;
}

/**
 * Resolve the target on the local date `dayOffset` days after
 * (`year`, `month`, `day`).
 */
function resolveTargetOnDayOffset(
  year: number,
  month: number,
  day: number,
  dayOffset: number,
  targetMinutes: number,
  timeZone: string
): number | null {
  const at = new Date(Date.UTC(year, month - 1, day) + dayOffset * 86_400_000);
  return resolveTargetOnLocalDate(
    at.getUTCFullYear(),
    at.getUTCMonth() + 1,
    at.getUTCDate(),
    targetMinutes,
    timeZone
  );
}

/**
 * The next instant (>= now) whose local wall-clock time in `timeZone` is
 * `targetMinutes` since midnight, with seconds zeroed. Returns null on
 * invalid zone. The wall-clock time is resolved in the target IANA zone
 * (the Intl offset at the candidate instant, then a re-check that the
 * candidate's wall clock really is the target), so the result is exact
 * across a DST jump: a 9 AM resume computed before the spring-forward
 * lands at 9 AM, not 10 AM, and one computed in the first pass through
 * the fall-back's repeated hour lands at 9 AM, not 8 AM. A target inside
 * a skipped hour never occurs that day, so it resolves to the next day's
 * occurrence; a target inside the repeated hour takes the earliest pass
 * still ahead (the second pass when the first has already passed, the
 * first pass when it has not). Already sitting inside the target
 * minute returns that minute's second-aligned start, as before.
 */
export function nextTimeOfDayMs(
  nowMs: number,
  timeZone: string,
  targetMinutes: number
): number | null {
  const clock = zonedClock(nowMs, timeZone);
  if (!clock) return null;
  const date = zonedCalendarDate(nowMs, timeZone);
  /* c8 ignore next -- zonedClock succeeded above, so the same zone can't fail here */
  if (date === null) return null;
  const [year, month, day] = date.split("-").map(Number);
  // Already sitting inside the target minute: "that minute" is the
  // current occurrence, so return this minute's second-aligned start,
  // the same rule as the previous minute-delta version. This comes first:
  // when now is inside the first pass of a repeated hour, the second pass
  // is still ahead but is NOT the answer.
  if (clock.minutesOfDay === targetMinutes) {
    return nowMs - clock.seconds * 1000 - (nowMs % 1000);
  }
  // Every occurrence of the target on this local date, earliest first.
  // The first one at or after now is the next occurrence. Across a
  // fall-back fold that is the second pass when the first has passed, and
  // the first pass when it has not. The later pass is not always one hour
  // after the first (some folds are not 60 minutes), so the occurrences
  // are enumerated, not computed by adding an hour.
  const occurrences = resolveTargetsOnLocalDate(year, month, day, targetMinutes, timeZone);
  for (const occurrence of occurrences) {
    if (occurrence >= nowMs) return occurrence;
  }
  // Tomorrow's occurrence: the target already passed today, or never
  // occurs today (a spring-forward skipped hour).
  const tomorrow = resolveTargetOnDayOffset(year, month, day, 1, targetMinutes, timeZone);
  // Tomorrow's target can itself be skipped (e.g. asking on Mar 7 for
  // 02:30 when Mar 8 skips it), so resolve on the day after.
  if (tomorrow === null) return resolveTargetOnDayOffset(year, month, day, 2, targetMinutes, timeZone);
  return tomorrow;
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
 * With daysOfWeek set, a closed day also defers, to the next open day at
 * resumeAt (scanning up to a week ahead in 24h hops, like
 * timeWindowDecision; exact for fixed-offset zones and within an hour
 * around a DST jump).
 */
export function smsQuietDecision(nowMs: number, cfg: SmsQuietHoursConfig): SmsQuietDecision {
  const candidates = (cfg.candidateTimezones ?? [])
    .map((zone) => (typeof zone === "string" ? zone.trim() : ""))
    .filter((zone) => zone !== "");
  if (candidates.length >= 2) {
    return smsQuietDecisionMultiZone(nowMs, {
      timezones: candidates,
      noSendAfter: cfg.noSendAfter,
      resumeAt: cfg.resumeAt,
      ...(cfg.daysOfWeek ? { daysOfWeek: cfg.daysOfWeek } : {})
    });
  }
  const start = parseHHMM(cfg.noSendAfter);
  const end = parseHHMM(cfg.resumeAt);
  if (start === null || end === null) return { allowed: true };
  const clock = zonedClock(nowMs, cfg.timezone);
  if (!clock) return { allowed: false, resumeAtMs: nowMs + UNRESOLVED_ZONE_DEFER_MS };
  const days =
    cfg.daysOfWeek && cfg.daysOfWeek.length > 0
      ? new Set(cfg.daysOfWeek.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))
      : null;
  if (days && days.size === 0) return { allowed: true };
  if (days) {
    const weekday = zonedWeekday(nowMs, cfg.timezone);
    /* c8 ignore next -- zonedClock succeeded above, so the weekday always resolves */
    if (weekday === null) return { allowed: false, resumeAtMs: nowMs + UNRESOLVED_ZONE_DEFER_MS };
    if (!days.has(weekday)) {
      // Next open day at resumeAt: the next occurrence of resumeAt, then
      // 24h hops until an allowed weekday (max 7). nextTimeOfDayMs never
      // fails here, zonedClock already succeeded for this zone.
      let resume = nextTimeOfDayMs(nowMs, cfg.timezone, end);
      /* c8 ignore next -- zonedClock succeeded above, so the same zone can't fail here */
      if (resume === null) return { allowed: true };
      for (let i = 0; i < 8; i++) {
        const d = zonedWeekday(resume, cfg.timezone);
        /* c8 ignore next -- zonedClock succeeded above, so the same zone can't fail here */
        if (d === null) return { allowed: true };
        if (days.has(d)) return { allowed: false, resumeAtMs: resume };
        resume += 24 * 60 * 60_000;
      }
      /* c8 ignore next 2 -- unreachable: 8 daily hops always hit one of <=7 allowed weekdays */
      return { allowed: true };
    }
  }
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
  cfg: { timezones: string[]; noSendAfter: string; resumeAt: string; daysOfWeek?: number[] }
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
        resumeAt: cfg.resumeAt,
        ...(cfg.daysOfWeek ? { daysOfWeek: cfg.daysOfWeek } : {})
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

/**
 * One entry of a FlowTimeWindowConfig `windows` list: a half-open
 * [start, end) range on its own days of the week (0=Sun..6=Sat; absent
 * means every day). Same shape as CallWindowEntry in types.ts, kept
 * structurally identical (no cross-file import) so the two stay assignable.
 */
export type TimeWindowListEntry = {
  start: string;
  end: string;
  daysOfWeek?: number[];
};

export type FlowTimeWindowConfig = {
  timezone: string;
  /** Window opens, 24h "HH:MM". */
  start: string;
  /** Window closes, 24h "HH:MM". */
  end: string;
  /** Days the window is open (0=Sun..6=Sat). Default: every day. */
  daysOfWeek?: number[];
  /**
   * Optional list of windows, each with its own days and [start, end)
   * range. When present it IS the allowed set: the single start/end/
   * daysOfWeek above are ignored. A list with no valid entry fails open,
   * like a malformed single window.
   */
  windows?: TimeWindowListEntry[];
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
 * The valid entries of a `windows` list. An entry needs a parseable
 * start/end that differ, and a day list that is absent, empty (every day),
 * or has at least one valid day (0-6). A non-object entry, a non-string
 * clock, a zero-length range, a non-array day list, or a day list with no
 * valid day is skipped. A list with no valid entry is empty, and the
 * caller fails open.
 */
function validListEntries(windows: unknown): {
  start: number;
  end: number;
  days: Set<number> | null;
}[] {
  if (!Array.isArray(windows)) return [];
  const entries: { start: number; end: number; days: Set<number> | null }[] = [];
  for (const raw of windows) {
    if (typeof raw !== "object" || raw === null) continue;
    const { start, end, daysOfWeek } = raw as {
      start?: unknown;
      end?: unknown;
      daysOfWeek?: unknown;
    };
    if (typeof start !== "string" || typeof end !== "string") continue;
    // A day list that is present but not an array is malformed: skip the entry.
    if (daysOfWeek !== undefined && !Array.isArray(daysOfWeek)) {
      continue;
    }
    const s = parseHHMM(start);
    const e = parseHHMM(end);
    if (s === null || e === null || s === e) continue;
    const days =
      Array.isArray(daysOfWeek) && daysOfWeek.length > 0
        ? new Set(daysOfWeek.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))
        : null;
    if (days !== null && days.size === 0) continue;
    entries.push({ start: s, end: e, days });
  }
  return entries;
}

/**
 * Next instant a single window entry opens at or after nowMs: the next
 * occurrence of the entry's `start` on an allowed weekday, or, for an
 * overnight entry, midnight on an allowed weekday whose previous day is
 * not allowed (the morning tail opens there: the entry is closed just
 * before that midnight, because the previous day's evening piece does
 * not run into it). The earlier of the two, scanning up to 8 days.
 * nextTimeOfDayMs never fails here, zonedClock already succeeded for
 * this zone.
 */
function nextOpenForEntry(
  nowMs: number,
  timezone: string,
  entry: { start: number; end: number; days: Set<number> | null }
): number | null {
  let resume: number | null = null;
  let start = nextTimeOfDayMs(nowMs, timezone, entry.start);
  /* c8 ignore next -- zonedClock succeeded before this is called, so the same zone can't fail here */
  if (start === null) return null;
  for (let i = 0; i < 8; i++) {
    const d = zonedWeekday(start, timezone);
    /* c8 ignore next -- the zone was valid above; a weekday always resolves */
    if (d === null) return null;
    if (entry.days === null || entry.days.has(d)) {
      resume = start;
      break;
    }
    start += 24 * 60 * 60_000;
  }
  /* c8 ignore next -- unreachable: 8 daily hops always hit one of <=7 allowed weekdays */
  if (resume === null) return null;
  // An overnight entry also opens at midnight on an allowed weekday
  // (its morning tail), when the previous weekday is not allowed; that
  // opening can precede the next start, and the resume must be the
  // earliest opening, not just the next start. Without it the resume
  // skips the tail's intersection with 9-8 (see
  // firstTouchWindowDecision). No tail opening exists when every day is
  // allowed (the previous evening runs straight into midnight) or the
  // tail is empty.
  if (entry.end < entry.start && entry.end > 0 && entry.days !== null) {
    let midnight = nextTimeOfDayMs(nowMs, timezone, 0);
    /* c8 ignore next -- zonedClock succeeded before this is called, so the same zone can't fail here */
    if (midnight === null) return resume;
    for (let i = 0; i < 8; i++) {
      const d = zonedWeekday(midnight, timezone);
      /* c8 ignore next -- the zone was valid above; a weekday always resolves */
      if (d === null) return resume;
      if (entry.days.has(d) && !entry.days.has((d + 6) % 7)) {
        if (midnight < resume) resume = midnight;
        break;
      }
      midnight += 24 * 60 * 60_000;
    }
  }
  return resume;
}

/**
 * Shared core of timeWindowDecision: allowed iff the local time is inside
 * ANY entry (its own days + half-open [start, end)); when blocked, the
 * resume is the earliest next opening across the entries. An unresolvable
 * zone fails closed: defer UNRESOLVED_ZONE_DEFER_MS and try again, rather
 * than send or dial at an unknown local time.
 */
function timeWindowDecisionEntries(
  nowMs: number,
  timezone: string,
  entries: { start: number; end: number; days: Set<number> | null }[]
): TimeWindowDecision {
  const clock = zonedClock(nowMs, timezone);
  const weekday = zonedWeekday(nowMs, timezone);
  if (!clock || weekday === null) {
    return {
      allowed: false,
      resumeAtMs: nowMs + UNRESOLVED_ZONE_DEFER_MS,
      unresolvedZone: true
    };
  }
  for (const entry of entries) {
    const dayAllowed = entry.days === null || entry.days.has(weekday);
    if (dayAllowed && inDailyWindow(clock.minutesOfDay, entry.start, entry.end)) {
      return { allowed: true };
    }
  }
  let resume: number | null = null;
  for (const entry of entries) {
    const next = nextOpenForEntry(nowMs, timezone, entry);
    if (next !== null && (resume === null || next < resume)) resume = next;
  }
  /* c8 ignore next -- nextOpenForEntry returns null only when the zone fails, and it succeeded above */
  if (resume === null) return { allowed: true };
  return { allowed: false, resumeAtMs: resume };
}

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
 *
 * A `windows` list governs when present: the allowed set is the list, and
 * the single start/end/daysOfWeek are ignored. The list is parsed before
 * the zone check, so a malformed list fails open the same way a malformed
 * single window does. When blocked, resumeAtMs is the earliest instant any
 * listed window opens.
 */
export function timeWindowDecision(nowMs: number, cfg: FlowTimeWindowConfig): TimeWindowDecision {
  if (cfg.windows !== undefined) {
    const entries = validListEntries(cfg.windows);
    if (entries.length === 0) return { allowed: true };
    return timeWindowDecisionEntries(nowMs, cfg.timezone, entries);
  }
  const start = parseHHMM(cfg.start);
  const end = parseHHMM(cfg.end);
  if (start === null || end === null || start === end) return { allowed: true };
  const days =
    cfg.daysOfWeek && cfg.daysOfWeek.length > 0
      ? new Set(cfg.daysOfWeek.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))
      : null;
  if (days && days.size === 0) return { allowed: true };
  return timeWindowDecisionEntries(nowMs, cfg.timezone, [{ start, end, days }]);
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
  cfg: {
    timezones: string[];
    start: string;
    end: string;
    daysOfWeek?: number[];
    windows?: TimeWindowListEntry[];
  }
): TimeWindowDecision {
  // A `windows` list governs when present: the single start/end are
  // ignored, so a malformed legacy pair must not fail the list open.
  if (cfg.windows === undefined) {
    const start = parseHHMM(cfg.start);
    const end = parseHHMM(cfg.end);
    if (start === null || end === null || start === end) return { allowed: true };
  }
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
        daysOfWeek: cfg.daysOfWeek,
        windows: cfg.windows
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
/**
 * Platform default first-touch window: 9 AM to 8 PM lead local time.
 *
 * The first outbound text / first outbound AI call of a run holds to 9 AM
 * when the lead's local time is before 9 AM or after 8 PM, unless the step
 * carries a window of its own: a step window fully inside 9-8 governs on
 * its own, and a step window with no overlap with 9-8 governs on its own
 * too (the tenant's evening or overnight window is the only time the lead
 * may be reached). A step window that overlaps 9-8 is narrowed to the
 * intersection for the first touch only, resuming at the later open, so
 * the two windows never disagree about when the run may proceed. Owner
 * and staff alerts are exempt by construction (they are not
 * send_sms/place_ai_call steps). The 9-8 default is read in the lead's
 * resolved clock (contact, then location, then business); the step window
 * is read in its own zone (the zone its own gate uses, e.g. the zone
 * typed into the step's quietHours, or the contact zone for a callWindow
 * under the Nov 23 rule), and the two are compared by instant, so a
 * window authored in the business zone with a lead in another zone cannot
 * ping-pong the run between the gates. Area-code inference is not
 * built on main yet (see #2307), so a lead known only by area code falls
 * back to the business zone.
 *
 * Fails open like the rest of this module: an unresolvable zone, or a
 * malformed step window, lets the send proceed (the step's own gate still
 * applies).
 */
export const FIRST_TOUCH_WINDOW_START = "09:00";
export const FIRST_TOUCH_WINDOW_END = "20:00";
export const FIRST_TOUCH_WINDOW_START_MIN = 9 * 60;
export const FIRST_TOUCH_WINDOW_END_MIN = 20 * 60;
export const FIRST_TOUCH_DEFER_REASON = "first_touch_window";

/**
 * A step's own allowed window as HH:MM bounds: send_sms quietHours as
 * [resumeAt, noSendAfter], place_ai_call callWindow as [start, end]. A
 * place_ai_call callWindow may also carry a `windows` list: when present
 * it IS the step window the first-touch decision reads, the same effective
 * set the step's own gate enforces, and the legacy pair is ignored.
 */
export type FirstTouchStepWindow = {
  start: string;
  end: string;
  windows?: TimeWindowListEntry[];
};

/**
 * The step window's bounds as lead-zone wall-clock minutes, for the
 * relationship check against the 9-8 default. Same zone: the bounds
 * themselves. Different zones: the wall-clock minutes the step window's
 * next span opens/closes at in the lead zone, so a window authored in
 * the business zone classifies against the lead's 9-8 by instant, not by
 * wall-clock coincidence (a 20:30-22:00 Phoenix window is 22:30-00:00
 * Eastern, disjoint from 9-8 Eastern either way, but its resume must be
 * computed in Phoenix, not Eastern). Returns null when a zone is
 * unresolvable. The conversion characterizes the daily pattern, not one
 * span: the offset between two zones is constant within a day except
 * across a DST jump, where the module already tolerates within-an-hour
 * imprecision.
 */
function stepWindowInLeadMinutes(
  nowMs: number,
  stepZone: string,
  leadZone: string,
  stepStart: number,
  stepEnd: number
): [number, number] | null {
  if (stepZone === leadZone) return [stepStart, stepEnd];
  const openMs = nextTimeOfDayMs(nowMs, stepZone, stepStart);
  if (openMs === null) return null;
  const closeMs = nextTimeOfDayMs(openMs, stepZone, stepEnd);
  /* c8 ignore next -- openMs succeeded, so the same zone cannot fail for the close */
  if (closeMs === null) return null;
  const openClock = zonedClock(openMs, leadZone);
  if (!openClock) return null;
  const closeClock = zonedClock(closeMs, leadZone);
  /* c8 ignore next -- openClock succeeded, so the same zone cannot fail for the close */
  if (!closeClock) return null;
  return [openClock.minutesOfDay, closeClock.minutesOfDay];
}

/**
 * Does one list entry's span meet the 9-8 default on a day the entry
 * covers? A non-overnight entry meets it exactly when its clock range
 * overlaps 9-8 (9-8 applies every day). An overnight entry's evening
 * piece sits on a listed day, and its morning tail sits on a listed day
 * too: timeWindowDecision opens the tail on the listed day itself (an
 * overnight range matches both the evening and the early morning on a
 * listed day), so a tail that runs past 9 AM meets 9-8 on that day.
 * `relStart`/`relEnd` are the entry's bounds as lead-zone wall-clock
 * minutes. The day list does not gate the tail: the tail is open on
 * every listed day, and the entry always lists at least one.
 */
function entryOverlapsDefault(relStart: number, relEnd: number): boolean {
  if (relStart < relEnd) {
    return dailyWindowsOverlap(
      relStart,
      relEnd,
      FIRST_TOUCH_WINDOW_START_MIN,
      FIRST_TOUCH_WINDOW_END_MIN
    );
  }
  // Overnight: the evening piece [relStart, 24:00) meets 9-8 when it
  // starts before 8 PM; the morning tail [00:00, relEnd) meets 9-8 when
  // it runs past 9 AM, on a listed day itself. The day list does not
  // gate the tail: the tail is open on every listed day, and the entry
  // always lists at least one (null = every day).
  if (relStart < FIRST_TOUCH_WINDOW_END_MIN) return true;
  if (relEnd <= FIRST_TOUCH_WINDOW_START_MIN) return false;
  return true;
}

/**
 * The first-touch window for a run's first outbound text / call, given the
 * step's own allowed window (send_sms quietHours as [resumeAt,
 * noSendAfter], place_ai_call callWindow as [start, end], or its `windows`
 * list when present: the list IS the effective window set, the same one
 * the step's own gate enforces, and the legacy pair is ignored).
 *
 * - No step window, a malformed / zero-length one, or an empty / malformed
 *   list: the 9-8 default governs (fails open like the rest of this module).
 * - A step window fully inside 9-8 governs on its own: the decision is
 *   allowed and the step's own gate defers per its window. With a list,
 *   every entry must sit inside 9-8.
 * - A step window with no overlap with 9-8 governs on its own: allowed
 *   inside it, and outside it the run resumes at the step window's open,
 *   not 9 AM. Without this a disjoint window (e.g. 8:30-10 PM, or an
 *   overnight 10 PM-6 AM window) loops forever: at the step's open the
 *   default parks to 9 AM, at 9 AM the step parks to its own open, and at
 *   that open the default parks to 9 AM again. With a list, no entry may
 *   overlap 9-8. An overnight entry's morning tail counts toward the
 *   overlap when it runs past 9 AM: the tail sits on a listed day itself,
 *   the same weekday rule timeWindowDecision uses.
 * - A step window that overlaps 9-8 is narrowed to the intersection: the
 *   default decides, and the resume is the later open.
 *
 * The step window is read in its own zone (`stepWindowZone`: the zone its
 * own gate uses, e.g. the zone typed into the step's quietHours, or the
 * contact zone for a callWindow under the Nov 23 rule), while the 9-8
 * default is read in the lead zone (`timeZone`). The relationship to 9-8
 * is compared by instant, and every resume is computed in the zone that
 * owns the window it resumes to. Without this a window like 20:30-22:00
 * America/Phoenix with a lead in Eastern ping-pongs: the first-touch
 * gate reads the window in Eastern and parks the run to 8:30 PM
 * Eastern, where the step's own gate (Phoenix) parks it back to 8:30 PM
 * Phoenix, forever. When `stepWindowZone` is absent it defaults to the
 * lead zone (the old single-zone callers).
 *
 * Bounded check: the decision must never return a resume time that the
 * step's own window would immediately push back, nor one that 9-8 would
 * immediately push back. The resume hops between the two gates until it
 * lands when both windows are open, so the next attempt sends instead of
 * deferring again: when the default resume (9 AM) falls outside the step
 * window, the decision falls through to the step window and resumes at
 * its next open after 9 AM, and when that open falls outside 9-8 it
 * hops to the next 9 AM after it. The hop is bounded (the pattern
 * repeats weekly, so sixteen hops cover more than a full week even when
 * each day costs two hops); when no joint instant exists within the
 * bound the step window never meets 9-8, so it governs on its own and
 * the decision allows (the step's own gate still enforces it, and the
 * worker only calls here when the step is open now). That makes two
 * consecutive first-touch defers on the same run impossible by
 * construction: every resume lands when both windows are open, so the
 * next attempt sends instead of deferring again.
 */
export function firstTouchWindowDecision(
  nowMs: number,
  timeZone: string,
  stepWindow?: FirstTouchStepWindow | null,
  stepWindowZone?: string | null
): TimeWindowDecision {
  // The zone the step window is read in: the zone its own gate uses.
  const zone = stepWindowZone ?? timeZone;
  // The effective step window set: the `windows` list when present (and
  // with at least one valid entry), else the legacy [start, end] pair. A
  // malformed or empty list fails open like timeWindowDecision: no step
  // window, so only the 9-8 default governs. Each entry's bounds are
  // converted to lead-zone wall-clock minutes for the relationship check
  // against 9-8; an overnight entry's morning tail counts toward that
  // relationship when it runs past 9 AM on a listed day itself (see
  // entryOverlapsDefault), and the step's own gate still enforces the
  // entry's days.
  let effective: {
    start: string;
    end: string;
    windows?: TimeWindowListEntry[];
    rels: [number, number][];
    overlapsDefault: boolean[];
  } | null = null;
  if (stepWindow) {
    if (stepWindow.windows !== undefined) {
      const entries = validListEntries(stepWindow.windows);
      if (entries.length > 0) {
        const rels: [number, number][] = [];
        const overlapsDefault: boolean[] = [];
        for (const entry of entries) {
          const rel = stepWindowInLeadMinutes(nowMs, zone, timeZone, entry.start, entry.end);
          if (rel === null) return { allowed: true };
          rels.push(rel);
          overlapsDefault.push(entryOverlapsDefault(rel[0], rel[1]));
        }
        effective = { start: stepWindow.start, end: stepWindow.end, windows: stepWindow.windows, rels, overlapsDefault };
      }
    } else {
      const stepStart = parseHHMM(stepWindow.start);
      const stepEnd = parseHHMM(stepWindow.end);
      if (stepStart !== null && stepEnd !== null && stepStart !== stepEnd) {
        // Relationship to 9-8, compared by instant: the step window's
        // bounds as lead-zone wall-clock minutes.
        const rel = stepWindowInLeadMinutes(nowMs, zone, timeZone, stepStart, stepEnd);
        if (rel === null) return { allowed: true };
        effective = {
          start: stepWindow.start,
          end: stepWindow.end,
          rels: [rel],
          overlapsDefault: [
            dailyWindowsOverlap(
              rel[0],
              rel[1],
              FIRST_TOUCH_WINDOW_START_MIN,
              FIRST_TOUCH_WINDOW_END_MIN
            )
          ]
        };
      }
    }
  }
  if (effective) {
    // A stricter window (fully inside 9-8) governs on its own; the default
    // does not apply.
    if (
      effective.rels.every(
        ([relStart, relEnd]) =>
          relStart < relEnd &&
          relStart >= FIRST_TOUCH_WINDOW_START_MIN &&
          relEnd <= FIRST_TOUCH_WINDOW_END_MIN
      )
    ) {
      return { allowed: true };
    }
    // A window with no overlap with 9-8 governs on its own: inside it the
    // send proceeds, outside it the run resumes at the step window's open.
    if (!effective.overlapsDefault.some(Boolean)) {
      return timeWindowDecision(nowMs, {
        timezone: zone,
        start: effective.start,
        end: effective.end,
        windows: effective.windows
      });
    }
  }
  const decision = timeWindowDecision(nowMs, {
    timezone: timeZone,
    start: FIRST_TOUCH_WINDOW_START,
    end: FIRST_TOUCH_WINDOW_END
  });
  // Bounded check: never return a resume that either gate would
  // immediately push back. An unresolvable 9-8 zone fails closed with
  // the default's own one-hour deferral, not a hop.
  if (!decision.allowed && decision.unresolvedZone) return decision;
  if (!decision.allowed && effective) {
    // Hop between the two gates until the resume lands when both windows
    // are open. `atMs` is always a 9 AM instant (the default's resume),
    // so when the step window is open there both gates are open; when it
    // is closed the hop goes to its next open, and when that open sits
    // outside 9-8 it hops to the next 9 AM after it. Each hop advances
    // at least to the next 9 AM, so sixteen hops cover more than a full
    // week. When no joint instant exists within the bound the step
    // window never meets 9-8, so it governs on its own.
    let atMs = decision.resumeAtMs;
    for (let hop = 0; hop < 16; hop++) {
      const stepAt = timeWindowDecision(atMs, {
        timezone: zone,
        start: effective.start,
        end: effective.end,
        windows: effective.windows
      });
      if (stepAt.allowed) return { allowed: false, resumeAtMs: atMs };
      const defaultAtOpen = timeWindowDecision(stepAt.resumeAtMs, {
        timezone: timeZone,
        start: FIRST_TOUCH_WINDOW_START,
        end: FIRST_TOUCH_WINDOW_END
      });
      if (defaultAtOpen.allowed) return { allowed: false, resumeAtMs: stepAt.resumeAtMs };
      atMs = defaultAtOpen.resumeAtMs;
    }
    /* c8 ignore next -- unreachable: a genuine overlap (see
       entryOverlapsDefault) recurs weekly, and each hop advances at
       least to the next 9 AM, so sixteen hops cover more than a full
       week; reaching here means the step window never meets 9-8. */
    return { allowed: true };
  }
  return decision;
}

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
  const zone = input.timeZone.trim();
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
