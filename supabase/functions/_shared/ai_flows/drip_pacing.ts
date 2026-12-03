/**
 * Drip pacing for bulk AiFlow enrollments.
 *
 * A flow with `definition.drip.intervalMinutes` spaces first sends at least
 * that far apart. The slot is written to `context.drip_slot_at` AND to
 * `earliest_claim_at`. The next enrollment anchors on the latest queued
 * step-0 slot of THIS flow. A marker wins. A row enrolled before the
 * marker existed anchors on `earliest_claim_at`.
 *
 * A follow-up hold (`context.follow_up_hold_until`) and any run past step 0
 * also write `earliest_claim_at`. Those used to become the anchor (one held
 * step-2 run pushed a 99-person tag batch days out). They are not anchors.
 * Canceled, failed, and done runs are excluded by `status = queued`.
 *
 * Node (`src/lib/ai-flows/db.ts`) and Edge (contact events, the birthday
 * sweep) both call this module so the two paths cannot drift.
 */
import {
  nextTimeOfDayMs,
  parseHHMM,
  timeWindowDecision,
  zonedClock,
  zonedWeekday,
  type FlowTimeWindowConfig
} from "./quiet_hours.ts";

/** Context key written when a drip slot is assigned. ISO-8601 UTC. */
export const DRIP_SLOT_AT_KEY = "drip_slot_at";

/**
 * Context key written when a follow-up start date holds the run past its
 * drip slot. Re-pace skips these. The hold is not an anchor.
 */
export const FOLLOW_UP_HOLD_UNTIL_KEY = "follow_up_hold_until";

/**
 * A queued marker further out than (queued drip-slotted count x interval)
 * plus this slack is ignored. The queue then starts at now, or at the next
 * open window. 15 minutes covers clock skew without letting a multi-day
 * hold survive the cap.
 */
export const DRIP_ANCHOR_SLACK_MS = 15 * 60_000;

export type DripWindow = FlowTimeWindowConfig;

export type DripPlan = {
  /** Written to earliest_claim_at. Null means claimable immediately. */
  earliestClaimAt: string | null;
  /** Written to context.drip_slot_at. Null means this run is not an anchor. */
  dripSlotAt: string | null;
  /** Written to context.follow_up_hold_until when a start date holds the run. */
  followUpHoldUntil: string | null;
};

export type DripAnchor = {
  /** Latest queued step-0 slot (marker, otherwise claim time), or null. */
  anchorMs: number | null;
  /** Earliest of those same slots, or null when nothing is queued. */
  firstSlotMs: number | null;
  /** How many of those markers parsed to a finite instant. */
  queuedCount: number;
};

export type DripQueueEstimate = {
  queuedCount: number;
  /** When the first queued send can go out. */
  firstSendMs: number;
  /** When the last queued send can go out, after the window and the interval. */
  lastSendMs: number;
};

/** Interval in ms, or null when drip is off or the value is not a real minute count. */
export function dripIntervalMs(intervalMinutes: unknown): number | null {
  if (typeof intervalMinutes !== "number" || !Number.isFinite(intervalMinutes) || intervalMinutes < 1) {
    return null;
  }
  return intervalMinutes * 60_000;
}

/**
 * The earliest instant a new first send may use: now when the flow window
 * is open (or there is no window), otherwise the next time it opens.
 * A genuinely unresolvable zone fails closed inside timeWindowDecision,
 * same as the worker, so the floor is an hour out and the run retries.
 * A "recipient" (or blank) window is not unresolvable: it resolves at run
 * time against the recipient clock, so the floor is now and the worker's
 * own window check enforces the window when the run is claimed.
 */
export function dripFloorMs(nowMs: number, window?: DripWindow | null): number {
  if (!window) return nowMs;
  // A "recipient" (or blank) window resolves at run time against the
  // recipient clock, so there is no zone to read at floor time. Do not
  // push the floor an hour out for it: the worker's own window check
  // enforces the window when the run is claimed. A genuinely unreadable
  // zone still fails closed below.
  const zone = window.timezone.trim();
  if (!zone || zone.toLowerCase() === "recipient") return nowMs;
  const decision = timeWindowDecision(nowMs, window);
  return decision.allowed ? nowMs : decision.resumeAtMs;
}

/**
 * Next first-send slot.
 *
 * The anchor counts only when it is at or before floor + count * interval
 * + slack. A marker days out (a hold that was wrongly stamped, or a queue
 * poisoned before this rule) is dropped and the batch starts at the floor.
 * The floor is now during an open window and the next open otherwise, so a
 * legitimate overnight queue (slots sitting at tomorrow's open) stays
 * inside the cap.
 */
export function nextDripSlotMs(args: {
  nowMs: number;
  intervalMs: number;
  anchorMs: number | null;
  queuedCount: number;
  window?: DripWindow | null;
  slackMs?: number;
}): number {
  const floor = dripFloorMs(args.nowMs, args.window);
  if (!Number.isFinite(args.intervalMs) || args.intervalMs <= 0) return floor;
  const slack = args.slackMs ?? DRIP_ANCHOR_SLACK_MS;
  const count = Number.isFinite(args.queuedCount) ? Math.max(0, args.queuedCount) : 0;
  const cap = floor + count * args.intervalMs + slack;
  const anchor = args.anchorMs;
  const usable = anchor !== null && Number.isFinite(anchor) && anchor <= cap ? anchor : null;
  if (usable === null) return floor;
  return Math.max(floor, usable + args.intervalMs);
}

/**
 * Decide the claim time and whether this enrollment is itself an anchor.
 *
 * An explicit caller slot (lead-backlog drip) wins and, when the flow has
 * drip configured, is the marker. A follow-up start date later than the
 * drip slot holds THIS run and does not mark it, so the next enrollment
 * does not wait out that person's delay. When the drip slot is already
 * later, the slot wins (the delay is not pulled forward, and neither is
 * the slot).
 */
export function planDripEnrollment(args: {
  nowMs: number;
  intervalMinutes: unknown;
  anchorMs: number | null;
  queuedCount: number;
  window?: DripWindow | null;
  notBeforeIso?: string | null;
  explicitClaimIso?: string | null;
}): DripPlan {
  const explicitMs = args.explicitClaimIso ? Date.parse(args.explicitClaimIso) : Number.NaN;
  const intervalMs = dripIntervalMs(args.intervalMinutes);
  if (Number.isFinite(explicitMs)) {
    const iso = new Date(explicitMs).toISOString();
    return {
      earliestClaimAt: iso,
      dripSlotAt: intervalMs ? iso : null,
      followUpHoldUntil: null
    };
  }
  const notBeforeMs = args.notBeforeIso ? Date.parse(args.notBeforeIso) : Number.NaN;
  if (!intervalMs) {
    if (!Number.isFinite(notBeforeMs)) {
      return { earliestClaimAt: null, dripSlotAt: null, followUpHoldUntil: null };
    }
    const iso = new Date(notBeforeMs).toISOString();
    return { earliestClaimAt: iso, dripSlotAt: null, followUpHoldUntil: iso };
  }
  const slotMs = nextDripSlotMs({
    nowMs: args.nowMs,
    intervalMs,
    anchorMs: args.anchorMs,
    queuedCount: args.queuedCount,
    window: args.window
  });
  const slotIso = new Date(slotMs).toISOString();
  if (Number.isFinite(notBeforeMs) && notBeforeMs > slotMs) {
    const holdIso = new Date(notBeforeMs).toISOString();
    return { earliestClaimAt: holdIso, dripSlotAt: null, followUpHoldUntil: holdIso };
  }
  return { earliestClaimAt: slotIso, dripSlotAt: slotIso, followUpHoldUntil: null };
}

/**
 * Pull an instant into the flow window. A closed window waits until the
 * next open, the same decision the worker uses before a send. No window,
 * or a window that fails open, keeps the instant.
 */
function snapSendToWindow(ms: number, window?: DripWindow | null): number {
  if (!window) return ms;
  // No local clock to snap into. The worker defers the send. The queue
  // estimate keeps interval spacing, which is what the one-step walk checks.
  if (zonedClock(0, window.timezone) === null) return ms;
  const decision = timeWindowDecision(ms, window);
  if (decision.allowed) return ms;
  // A 24h hop across the autumn clock change can land an hour before the
  // window actually opens. One more check pulls that instant forward.
  const again = timeWindowDecision(decision.resumeAtMs, window);
  return again.allowed ? decision.resumeAtMs : again.resumeAtMs;
}

type WindowShape = {
  timezone: string;
  startMin: number;
  endMin: number;
  /** Null means every weekday. */
  days: Set<number> | null;
};

type CivilTime = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

const civilFormatters = new Map<string, Intl.DateTimeFormat>();

/**
 * A real send window, or null when the worker would ignore it (bad zone,
 * bad clock, empty day list). The estimate then spaces sends by the interval
 * alone, matching that fail-open.
 */
function windowShape(window: DripWindow): WindowShape | null {
  const startMin = parseHHMM(window.start);
  const endMin = parseHHMM(window.end);
  if (startMin === null || endMin === null || startMin === endMin) return null;
  if (zonedClock(0, window.timezone) === null || zonedWeekday(0, window.timezone) === null) {
    return null;
  }
  let days: Set<number> | null = null;
  if (window.daysOfWeek && window.daysOfWeek.length > 0) {
    days = new Set(
      window.daysOfWeek.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
    );
    if (days.size === 0) return null;
  }
  return { timezone: window.timezone, startMin, endMin, days };
}

function civilFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = civilFormatters.get(timeZone);
  if (cached) return cached;
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
  civilFormatters.set(timeZone, fmt);
  return fmt;
}

function civilParts(ms: number, timeZone: string): CivilTime | null {
  const parts = civilFormatter(timeZone).formatToParts(new Date(ms));
  const num = (type: string): number => {
    const value = Number(parts.find((part) => part.type === type)?.value);
    // hourCycle h23 can still render midnight as 24.
    return type === "hour" ? value % 24 : value;
  };
  const civil = {
    year: num("year"),
    month: num("month"),
    day: num("day"),
    hour: num("hour"),
    minute: num("minute"),
    second: num("second")
  };
  /* c8 ignore next -- Intl always emits numeric civil parts for a zone windowShape accepted */
  if (Object.values(civil).some((value) => !Number.isFinite(value))) return null;
  return civil;
}

/**
 * Local clock minus UTC, in whole milliseconds. Sub-second leftovers are
 * dropped so two instants in the same offset compare equal.
 */
function zoneOffsetMs(ms: number, timeZone: string): number | null {
  const civil = civilParts(ms, timeZone);
  /* c8 ignore next -- civilParts only fails when Intl omits a part, ignored above */
  if (!civil) return null;
  const asUtc = Date.UTC(
    civil.year,
    civil.month - 1,
    civil.day,
    civil.hour,
    civil.minute,
    civil.second
  );
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * UTC instant of a civil clock in a zone. Two passes correct a daylight-saving
 * offset. A skipped spring-forward hour may still land on a neighboring hour;
 * the caller snaps that into the window.
 */
function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): number | null {
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0);
  let utc = wall;
  for (let pass = 0; pass < 4; pass++) {
    const offset = zoneOffsetMs(utc, timeZone);
    /* c8 ignore next -- the zone already formatted an instant in windowShape */
    if (offset === null) return null;
    utc = wall - offset;
  }
  return utc;
}

function addCalendarDays(
  year: number,
  month: number,
  day: number,
  days: number
): { year: number; month: number; day: number } {
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate()
  };
}

function civilDayIndex(year: number, month: number, day: number): number {
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

/** True when this instant is exactly the window's open, seconds included. */
function isWindowOpen(ms: number, shape: WindowShape): boolean {
  const clock = zonedClock(ms, shape.timezone);
  /* c8 ignore next -- windowShape already rejected a zone zonedClock cannot format */
  if (!clock) return false;
  return clock.minutesOfDay === shape.startMin && clock.seconds === 0 && ms % 1000 === 0;
}

/** How many sends at `intervalMs` fit at `pos`, `pos + interval`, ... before `close`. */
function sendsInStretch(pos: number, close: number, intervalMs: number): number {
  /* c8 ignore next -- stretchCloseMs does not report a close at or before pos */
  if (close <= pos) return 0;
  return Math.floor((close - 1 - pos) / intervalMs) + 1;
}

/* c8 ignore next -- exact nextTimeOfDayMs always lands the close on the
   real window boundary, so the minute before the close is always inside the
   window and this binary search never runs. It stays as the safety net for
   a future inexact close, the way the stretchCloseMs advance loop below
   used to pull an hour-off close back onto the real boundary. */
function firstBlockedMs(allowedMs: number, blockedMs: number, window: DripWindow): number {
  let lo = allowedMs;
  let hi = blockedMs;
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (timeWindowDecision(mid, window).allowed) lo = mid;
    else hi = mid;
  }
  return hi;
}

/**
 * First instant at which a send is outside the open stretch that contains
 * `pos`. Same-day windows end at `end`. A window that crosses midnight ends
 * at the next local midnight when that weekday is closed, otherwise at `end`.
 * nextTimeOfDayMs resolves the end exactly across a DST jump; the check
 * against `timeWindowDecision` still pulls the close back onto the real
 * boundary when the window closes on a closed weekday.
 */
function stretchCloseMs(pos: number, shape: WindowShape, window: DripWindow): number {
  /* c8 ignore next -- windowShape already rejected a zone nextTimeOfDayMs cannot format */
  let close = nextTimeOfDayMs(pos, shape.timezone, shape.endMin) ?? pos;
  if (shape.startMin > shape.endMin && shape.days) {
    const midnight = nextTimeOfDayMs(pos, shape.timezone, 0);
    /* c8 ignore next -- null only when the zone cannot format midnight, already rejected */
    const midnightMs = midnight ?? pos;
    if (midnightMs > pos && midnightMs < close) {
      const weekday = zonedWeekday(midnightMs, shape.timezone);
      if (weekday !== null && !shape.days.has(weekday)) close = midnightMs;
    }
  }
  /* c8 ignore next -- a send inside the window is strictly before the next end */
  if (close <= pos) return pos;
  for (let attempt = 0; attempt < 3; attempt++) {
    /* c8 ignore next -- exact nextTimeOfDayMs always lands the close on the
       real boundary, so the close is never still inside the window and this
       advance never runs. */
    if (!timeWindowDecision(close, window).allowed) break;
    /* c8 ignore next -- same: the advance below only ran on an hour-off close. */
    const next = nextTimeOfDayMs(close + 60_000, shape.timezone, shape.endMin);
    /* c8 ignore next -- the zone formatted pos, so the end clock resolves and moves forward */
    if (next === null || next <= close) break;
    /* c8 ignore next -- same: the advance below only ran on an hour-off close. */
    close = next;
  }
  const earlier = close - 60_000;
  /* c8 ignore next -- the minute before an exact close is always inside the
     window, so this fall-through to firstBlockedMs never runs. */
  if (earlier <= pos || timeWindowDecision(earlier, window).allowed) return close;
  /* c8 ignore next -- same: the pull-back below only ran on an hour-off close. */
  return firstBlockedMs(pos, close, window);
}

/**
 * Instants in (start, end] where the zone offset changes. Steps of 60 days
 * hold at most one real transition: the two clock changes in a year are
 * months apart, so a step cannot hide a pair whose net offset is zero.
 */
function offsetChanges(startMs: number, endMs: number, timeZone: string): number[] {
  const found: number[] = [];
  let lo = startMs;
  let previous = zoneOffsetMs(lo, timeZone);
  while (lo < endMs) {
    const hi = Math.min(endMs, lo + 60 * 86_400_000);
    const offset = zoneOffsetMs(hi, timeZone);
    if (previous !== null && offset !== null && offset !== previous) {
      found.push(firstOffsetChange(lo, hi, timeZone, previous));
    }
    previous = offset;
    lo = hi;
  }
  return found;
}

function firstOffsetChange(lo: number, hi: number, timeZone: string, loOffset: number): number {
  let low = lo;
  let high = hi;
  while (high - low > 1000) {
    const mid = low + Math.floor((high - low) / 2);
    const offset = zoneOffsetMs(mid, timeZone);
    if (offset === loOffset) low = mid;
    else high = mid;
  }
  return high;
}

function transitionHitsWindow(ms: number, window: DripWindow): boolean {
  if (timeWindowDecision(ms, window).allowed) return true;
  return timeWindowDecision(ms - 1, window).allowed;
}

function civilDaysBetween(fromMs: number, toMs: number, timeZone: string): number {
  const from = civilParts(fromMs, timeZone);
  const to = civilParts(toMs, timeZone);
  /* c8 ignore next -- both instants are in a zone windowShape already accepted */
  if (!from || !to) return 0;
  return civilDayIndex(to.year, to.month, to.day) - civilDayIndex(from.year, from.month, from.day);
}

/**
 * How many whole weeks from `pos` stay clear of a daylight-saving change that
 * falls inside an open stretch. The week that contains the change is left
 * for a direct measurement.
 */
function weeksBeforeTransition(
  pos: number,
  weeks: number,
  shape: WindowShape,
  window: DripWindow
): number {
  const horizon = pos + (weeks * 7 + 2) * 86_400_000;
  let limit = weeks;
  for (const change of offsetChanges(pos + 1, horizon, shape.timezone)) {
    if (!transitionHitsWindow(change, window)) continue;
    const weekIndex = Math.floor(civilDaysBetween(pos, change, shape.timezone) / 7);
    if (weekIndex < limit) limit = weekIndex;
  }
  return limit;
}

/**
 * Sends in one weekly pattern starting at `pos`, which is a window open.
 * The walk follows the same snap the worker uses, so a closed weekday and an
 * overnight window are counted the way a real queue would send them.
 */
function measureWeek(
  pos: number,
  intervalMs: number,
  shape: WindowShape,
  window: DripWindow
): { sends: number } | null {
  const startWeekday = zonedWeekday(pos, shape.timezone);
  const startClock = zonedClock(pos, shape.timezone);
  /* c8 ignore next -- windowShape already rejected a zone these formatters cannot read */
  if (startWeekday === null || !startClock) return null;
  let cursor = pos;
  let sends = 0;
  for (let step = 0; step < 8; step++) {
    const close = stretchCloseMs(cursor, shape, window);
    const fit = sendsInStretch(cursor, close, intervalMs);
    /* c8 ignore next -- an open stretch always holds the send that starts it */
    if (fit < 1) return null;
    const next = snapSendToWindow(cursor + fit * intervalMs, window);
    /* c8 ignore next -- the next open is later than the send that missed this stretch */
    if (next <= cursor) return null;
    sends += fit;
    cursor = next;
    const weekday = zonedWeekday(cursor, shape.timezone);
    const clock = zonedClock(cursor, shape.timezone);
    if (
      weekday === startWeekday &&
      clock !== null &&
      clock.minutesOfDay === startClock.minutesOfDay &&
      clock.seconds === startClock.seconds
    ) {
      return { sends };
    }
  }
  /* c8 ignore next -- seven weekdays always repeat inside the eight-step walk */
  return null;
}

function rangeHitsWindow(startMs: number, endMs: number, shape: WindowShape, window: DripWindow): boolean {
  return offsetChanges(startMs + 1, endMs, shape.timezone).some((change) =>
    transitionHitsWindow(change, window)
  );
}

/** The same local clock `weeks` later. Civil days, so a clock change does not drift the hour. */
function addLocalWeeks(pos: number, weeks: number, shape: WindowShape, window: DripWindow): number {
  const civil = civilParts(pos, shape.timezone);
  /* c8 ignore next -- pos is in a zone windowShape already accepted */
  if (!civil) return pos;
  const date = addCalendarDays(civil.year, civil.month, civil.day, weeks * 7);
  const utc = zonedTimeToUtc(date.year, date.month, date.day, civil.hour, civil.minute, shape.timezone);
  /* c8 ignore next -- zonedTimeToUtc only fails when the zone offset cannot be read */
  if (utc === null) return pos;
  return snapSendToWindow(utc, window);
}

/**
 * Last send. Inside one open stretch the sends are `intervalMs` apart, so
 * the count is division. A queue that crosses a close jumps to the next open
 * and then repeats the measured week. A week that contains a daylight-saving
 * change inside the window is measured on its own, because that day is an
 * hour longer or shorter.
 */
function projectLastSend(
  firstSendMs: number,
  count: number,
  intervalMs: number,
  window?: DripWindow | null
): number {
  if (!window || count === 1) return firstSendMs + (count - 1) * intervalMs;
  const shape = windowShape(window);
  if (!shape) return firstSendMs + (count - 1) * intervalMs;

  let pos = firstSendMs;
  let left = count;
  for (let hop = 0; hop < 64 && left > 1; hop++) {
    const close = stretchCloseMs(pos, shape, window);
    const fit = sendsInStretch(pos, close, intervalMs);
    if (fit >= left) return pos + (left - 1) * intervalMs;
    /* c8 ignore next -- fit is at least 1 when the stretch close is after pos */
    if (fit < 1) {
      pos = snapSendToWindow(pos + intervalMs, window);
      left -= 1;
      continue;
    }
    if (isWindowOpen(pos, shape)) {
      const week = measureWeek(pos, intervalMs, shape, window);
      const weekEnd = addLocalWeeks(pos, 1, shape, window);
      if (
        week &&
        week.sends > 0 &&
        weekEnd > pos &&
        !rangeHitsWindow(pos, weekEnd, shape, window)
      ) {
        const maxWeeks = Math.floor((left - 1) / week.sends);
        if (maxWeeks >= 1) {
          const safeWeeks = Math.min(maxWeeks, weeksBeforeTransition(pos, maxWeeks, shape, window));
          // A week that rangeHitsWindow already called clean starts at least
          // one full week before the next in-window clock change.
          /* c8 ignore else */
          if (safeWeeks >= 1) {
            left -= safeWeeks * week.sends;
            pos = addLocalWeeks(pos, safeWeeks, shape, window);
            continue;
          }
        }
      }
    }
    left -= fit;
    pos = snapSendToWindow(pos + fit * intervalMs, window);
  }
  return pos + (left - 1) * intervalMs;
}

/**
 * When the queued drip sends will go out.
 *
 * The first send is the earliest slot, or now when that slot is already
 * claimable, then snapped into the window. When the queue already has a
 * latest slot (the import release speed, or the flow interval, already
 * written onto the runs), the last send is that slot snapped into the
 * window. Otherwise the last send is the first instant plus the paced
 * gaps. Returns null when drip is off or the queue is empty.
 */
export function estimateDripQueue(args: {
  nowMs: number;
  intervalMs: number;
  queuedCount: number;
  earliestSlotMs: number | null;
  /** Latest queued slot. The import release speed can differ from intervalMs. */
  latestSlotMs?: number | null;
  window?: DripWindow | null;
}): DripQueueEstimate | null {
  if (!Number.isFinite(args.intervalMs) || args.intervalMs <= 0) return null;
  const count = Math.floor(args.queuedCount);
  if (!Number.isFinite(count) || count < 1) return null;
  const earliest =
    args.earliestSlotMs !== null && Number.isFinite(args.earliestSlotMs)
      ? args.earliestSlotMs
      : null;
  const startFrom = earliest === null ? args.nowMs : Math.max(earliest, args.nowMs);
  const firstSendMs = snapSendToWindow(startFrom, args.window);
  const latest =
    typeof args.latestSlotMs === "number" && Number.isFinite(args.latestSlotMs)
      ? args.latestSlotMs
      : null;
  const lastSendMs =
    latest === null
      ? projectLastSend(firstSendMs, count, args.intervalMs, args.window)
      : snapSendToWindow(Math.max(latest, firstSendMs), args.window);
  return { queuedCount: count, firstSendMs, lastSendMs };
}

/** Context keys to merge onto a new run. Empty when this enrollment is unmarked. */
export function dripContextFields(plan: DripPlan): Record<string, string> {
  const fields: Record<string, string> = {};
  if (plan.dripSlotAt) fields[DRIP_SLOT_AT_KEY] = plan.dripSlotAt;
  if (plan.followUpHoldUntil) fields[FOLLOW_UP_HOLD_UNTIL_KEY] = plan.followUpHoldUntil;
  return fields;
}

/**
 * Drop the drip marker and record the hold, keeping every other context key
 * (the trigger payload included). A held run must not stay in the anchor set.
 */
export function contextAfterFollowUpHold(
  context: Record<string, unknown> | null | undefined,
  holdIso: string
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(context ?? {}) };
  delete next[DRIP_SLOT_AT_KEY];
  next[FOLLOW_UP_HOLD_UNTIL_KEY] = holdIso;
  return next;
}

const KEPT_DRIP_CONTEXT_KEYS = [DRIP_SLOT_AT_KEY, FOLLOW_UP_HOLD_UNTIL_KEY] as const;

/**
 * Keep drip enrollment fields when the worker rebuilds context from vars
 * and the trigger. The calendar backoff does that, then moves
 * earliest_claim_at later. Dropping drip_slot_at makes the next claim
 * treat an SMS drip as live, so it skips the shared wait. Dropping
 * follow_up_hold_until lets that later claim time become the anchor.
 */
export function contextKeepingDripFields(
  rebuilt: Record<string, unknown>,
  prior: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  if (!prior) return rebuilt;
  let next: Record<string, unknown> | null = null;
  for (const key of KEPT_DRIP_CONTEXT_KEYS) {
    const value = prior[key];
    if (typeof value !== "string" || value.length === 0) continue;
    if (!next) next = { ...rebuilt };
    next[key] = value;
  }
  return next ?? rebuilt;
}

/** A follow-up start date, not a quiet-hours push and not a bare claim time. */
function isFollowUpHold(context: Record<string, unknown> | null | undefined): boolean {
  const hold = context?.[FOLLOW_UP_HOLD_UNTIL_KEY];
  return typeof hold === "string" && Number.isFinite(Date.parse(hold));
}

/**
 * Re-pace touches every queued step-0 run that is not a follow-up hold.
 *
 * The marker is optional. Rows enrolled before `drip_slot_at` existed are
 * included, and the rewrite stamps the marker. A hold, any later step, and
 * any non-queued status are left alone.
 */
export function isDripRepaceEligible(run: {
  status: string;
  current_step: number;
  /** Present on real rows. Eligibility does not read it: a missing marker still qualifies. */
  earliest_claim_at?: string | null;
  context?: Record<string, unknown> | null;
}): boolean {
  if (run.status !== "queued" || run.current_step !== 0) return false;
  return !isFollowUpHold(run.context);
}

type AnchorRow = {
  earliest_claim_at?: string | null;
  context?: Record<string, unknown> | null;
};

/**
 * The instant this queued step-0 row occupies in the drip chain, or null
 * when it is a follow-up hold or has no usable time.
 *
 * A marker wins over earliest_claim_at, so a later quiet-hours push on a
 * marked run does not become the anchor. A legacy row has no marker: its
 * claim time is the slot the old pacer wrote.
 */
function dripAnchorInstantMs(row: AnchorRow): number | null {
  const context = row.context ?? undefined;
  if (isFollowUpHold(context)) return null;
  const slot = context?.drip_slot_at;
  if (typeof slot === "string") {
    const slotMs = Date.parse(slot);
    if (Number.isFinite(slotMs)) return slotMs;
  }
  if (typeof row.earliest_claim_at === "string") {
    const claimMs = Date.parse(row.earliest_claim_at);
    if (Number.isFinite(claimMs)) return claimMs;
  }
  return null;
}

/** Same rule the ai_flow_drip_anchor SQL function applies, for tests and mocks. */
export function summarizeDripAnchor(rows: readonly AnchorRow[]): DripAnchor {
  const slots: number[] = [];
  for (const row of rows) {
    const ms = dripAnchorInstantMs(row);
    if (ms !== null) slots.push(ms);
  }
  if (slots.length === 0) return { anchorMs: null, firstSlotMs: null, queuedCount: 0 };
  return {
    anchorMs: Math.max(...slots),
    firstSlotMs: Math.min(...slots),
    queuedCount: slots.length
  };
}

type DripAnchorRpcRow = {
  anchor?: string | null;
  first_slot?: string | null;
  queued_count?: number | string | null;
};

/**
 * Latest drip slot and how many queued step-0 drip sends this flow has.
 *
 * One aggregate (`ai_flow_drip_anchor`), not a page of context blobs.
 * A bulk enrollment used to re-read every earlier marker, once per new
 * run. The function returns the max slot, the min slot, and the count.
 *
 * Filters, applied in SQL:
 *   status = queued (canceled / failed / done never anchor)
 *   current_step = 0 (a later step waiting on a delay never anchors)
 * A missing drip_slot_at does not drop the row. Legacy first sends anchor
 * on earliest_claim_at. A follow_up_hold_until row is not an anchor.
 *
 * Throws on a read error so the caller can fail open (enqueue now, no
 * marker) instead of pacing off an empty answer that is really a failure.
 */
type DripAnchorRpcResult = {
  data?: unknown;
  error?: { message?: string } | null;
};

export async function readDripAnchor(
  // The service client returns a thenable builder, not a bare Promise.
  supabase: {
    rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<DripAnchorRpcResult>;
  },
  flowId: string,
  businessId: string
): Promise<DripAnchor> {
  const { data, error } = await supabase.rpc("ai_flow_drip_anchor", {
    p_flow_id: flowId,
    p_business_id: businessId
  });
  if (error) throw new Error(error.message);
  const row = (Array.isArray(data) ? data[0] : data) as DripAnchorRpcRow | null;
  const countRaw = row?.queued_count;
  const queuedCount = typeof countRaw === "number" ? countRaw : Number(countRaw);
  const anchorMs = row?.anchor ? Date.parse(row.anchor) : Number.NaN;
  const firstMs = row?.first_slot ? Date.parse(row.first_slot) : Number.NaN;
  return {
    anchorMs: Number.isFinite(anchorMs) ? anchorMs : null,
    firstSlotMs: Number.isFinite(firstMs) ? firstMs : null,
    queuedCount: Number.isFinite(queuedCount) ? queuedCount : 0
  };
}
