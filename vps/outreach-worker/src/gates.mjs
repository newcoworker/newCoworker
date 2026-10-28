/**
 * Outreach pacing gates, ported from the central sweep.
 *
 * This module is a faithful Node.js port of the pure decision logic in:
 *   - src/lib/outreach/compliance.ts  (send window, weekday rule, UTC day)
 *   - src/lib/outreach/sweep.ts       (shared daily allowance, draft budget)
 *   - src/lib/outreach/followup.ts    (follow-up due windows, batch cap)
 *
 * It has no I/O, no Supabase client, and no secrets. That is deliberate:
 * these gates are the safety-critical part of the VPS worker. A worker that
 * gets the window or the cap wrong sends cold mail outside the tenant's
 * window or over their daily limit, which burns the sending domain's
 * reputation and breaks CAN-SPAM pacing promises. Porting the pure logic
 * first, with tests, lets the VPS worker prove it makes the same decisions
 * as the central sweep before it ever sends anything.
 *
 * Anything that touches the network (Places, Gemini, mailbox sends, AiFlow
 * handoff) lives in later phases; see EXECUTION_PORT_PLAN.md.
 */

/** Follow-ups per pass. Mirrors FOLLOWUP_BATCH in src/lib/outreach/followup.ts. */
export const FOLLOWUP_BATCH = 5;

/** Prospects probed per pass, as a multiple of the daily cap. Mirrors sweep.ts. */
export const DRAFT_BUDGET_MULTIPLIER = 2;

/** Floor on the per-pass draft budget, for tenants with a tiny cap. */
export const DRAFT_BUDGET_MIN = 4;

/** Days after a first pitch when each follow-up becomes due. */
export const FOLLOWUP_1_AFTER_DAYS = 3;
export const FOLLOWUP_2_AFTER_DAYS = 10;
/** Days after a first pitch when an unanswered prospect stops being nudged. */
export const FOLLOWUP_STALE_AFTER_DAYS = 21;

/**
 * Short weekday name to a Sunday-zero index. Mirrors compliance.ts: an
 * unrecognized name resolves to Sunday (0) rather than -1, which would read
 * as neither weekend nor weekday and quietly send outside the window.
 */
export function weekdayIndex(shortName) {
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const index = names.indexOf(shortName);
  return index === -1 ? 0 : index;
}

/** Weekday + hour of an instant in a timezone. Invalid zones fall back to UTC. */
export function localWeekdayAndHour(instant, timeZone) {
  const zone = (timeZone ?? "").trim() || "UTC";
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      weekday: "short",
      hour: "2-digit"
    }).formatToParts(instant);
  } catch {
    // An unknown zone must not stop a tenant's outreach; UTC is the honest
    // fallback and the window is still respected, just in UTC.
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      hourCycle: "h23",
      weekday: "short",
      hour: "2-digit"
    }).formatToParts(instant);
  }
  const weekdayName = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
  const hourText = parts.find((p) => p.type === "hour")?.value ?? "0";
  return { weekday: weekdayIndex(weekdayName), hour: Number(hourText) };
}

/**
 * True when now is inside the tenant's weekday send window. Weekends never
 * send: a cold email that lands on Saturday is read on Monday alongside the
 * weekend's spam, if at all. Start hour is inclusive, end hour exclusive.
 */
export function isWithinSendWindow(now, timeZone, startHour, endHour) {
  const { weekday, hour } = localWeekdayAndHour(now, timeZone);
  if (weekday === 0 || weekday === 6) return false;
  return hour >= startHour && hour < endHour;
}

/** Start of the current UTC day, the daily cap's window. */
export function utcDayStartIso(now) {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  ).toISOString();
}

/**
 * ONE allowance for the day, shared by first pitches and follow-ups: a nudge
 * is a cold email too, so both count against the tenant's limit. Mirrors the
 * sweepBusiness gate in src/lib/outreach/sweep.ts.
 */
export function dailyAllowance(dailyCap, sentToday, nudgedToday) {
  return dailyCap - sentToday - nudgedToday;
}

/** How many follow-ups this pass may send, given what is left of the allowance. */
export function followupAllowance(allowance, justSent) {
  return Math.min(allowance - justSent, FOLLOWUP_BATCH);
}

/** Prospects to probe per pass for a tenant with this daily cap. */
export function draftBudget(dailyCap) {
  return Math.max(dailyCap * DRAFT_BUDGET_MULTIPLIER, DRAFT_BUDGET_MIN);
}

/**
 * Follow-up due windows for a pass at `now`. A prospect is due for its day-3
 * bump when sent_at is at or before day3Iso, and for its day-10 bump when
 * sent_at is at or before day10Iso. Prospects older than staleIso stop being
 * nudged. Mirrors followupDueWindows in src/lib/outreach/followup.ts.
 */
export function followupDueWindows(now) {
  const day = 24 * 60 * 60 * 1000;
  return {
    staleIso: new Date(now.getTime() - FOLLOWUP_STALE_AFTER_DAYS * day).toISOString(),
    day10Iso: new Date(now.getTime() - FOLLOWUP_2_AFTER_DAYS * day).toISOString(),
    day3Iso: new Date(now.getTime() - FOLLOWUP_1_AFTER_DAYS * day).toISOString()
  };
}

/**
 * The full outbound gate for one pass, in the same order the central sweep
 * applies it (sweepBusiness in src/lib/outreach/sweep.ts):
 *   1. auto mode only (manual-mode tenants send with the Send button)
 *   2. inside the weekday send window
 *   3. daily allowance remaining
 *
 * Returns { ok: true, allowance } or { ok: false, reason } where reason is
 * one of "manual_mode" | "outside_send_window" | "daily_cap_reached".
 * Discovery, drafting, inbox-reply scans, and contacted reconciliation run
 * regardless of this gate; only first pitches and follow-ups are gated.
 */
export function outboundGate({
  mode,
  now,
  timeZone,
  sendWindowStartHour,
  sendWindowEndHour,
  dailyCap,
  sentToday,
  nudgedToday
}) {
  if (mode !== "auto") return { ok: false, reason: "manual_mode" };
  if (!isWithinSendWindow(now, timeZone, sendWindowStartHour, sendWindowEndHour)) {
    return { ok: false, reason: "outside_send_window" };
  }
  const allowance = dailyAllowance(dailyCap, sentToday, nudgedToday);
  if (allowance <= 0) return { ok: false, reason: "daily_cap_reached", allowance };
  return { ok: true, allowance };
}
