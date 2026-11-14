/**
 * Warning, then system error, for one repeating or uncleared health incident.
 *
 * A streak is separate per alert kind, and per business when the alert is
 * per business. Voice reservations are one platform-wide streak: that sweep
 * writes system_logs with a null business_id.
 *
 * A new incident whose previous one opened within 24 hours continues the
 * streak. A gap longer than 24 hours, after the previous one has cleared,
 * starts again at 1. Counts 1 and 2 are warnings. Count 3 and above is a
 * system error (level "error", which is what the System Errors card reads).
 *
 * An open warning that is still in the bad state 2 hours after it opened
 * is escalated once, even when it is the first or second in the streak.
 * Two hours is past the bursts and send-window delays that clear in under
 * about an hour, and it does not leave a still-failing case as a warning
 * for the rest of the day. The queue and calendar sweeps run every 5
 * minutes, so the escalation lands on the first sweep at or after 2 hours.
 *
 * Voice does not use this timer. A reservation that is still active after
 * the settle attempt is an error immediately. A settle that succeeded is
 * a cleanup, and it is not promoted later.
 */

export const INCIDENT_STREAK_WINDOW_MS = 24 * 60 * 60 * 1000;
export const INCIDENT_UNCLEARED_ESCALATION_MS = 2 * 60 * 60 * 1000;
export const INCIDENT_ERROR_STREAK = 3;

export type IncidentSeverity = "warn" | "error";

export function severityForStreak(streak: number): IncidentSeverity {
  return streak >= INCIDENT_ERROR_STREAK ? "error" : "warn";
}

function parsedTime(value: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The streak number for an incident that is opening now, including this one.
 *
 * previousOpenedAt is when the previous incident opened. Null, blank, or
 * not a timestamp starts a new streak at 1. So does a gap longer than 24
 * hours. A previous incident that stored no streak still counts as one.
 */
export function nextIncidentStreak(args: {
  nowMs: number;
  previousOpenedAt: string | null;
  previousStreak: number | null;
}): number {
  const opened = parsedTime(args.previousOpenedAt);
  if (opened === null) return 1;
  if (args.nowMs - opened > INCIDENT_STREAK_WINDOW_MS) return 1;
  const prior = args.previousStreak;
  const counted =
    typeof prior === "number" && Number.isFinite(prior) && prior >= 1 ? prior : 1;
  return counted + 1;
}

/**
 * True when an open warning has stayed open long enough to page as a
 * system error. Anything that is not an explicit warning stays as it is:
 * legacy open incidents were already errors, and a missing open time is
 * not proof the warning is old.
 */
export function openWarningShouldEscalate(args: {
  nowMs: number;
  level: string | null;
  openedAt: string | null;
}): boolean {
  if (args.level !== "warn") return false;
  const opened = parsedTime(args.openedAt);
  if (opened === null) return false;
  return args.nowMs - opened >= INCIDENT_UNCLEARED_ESCALATION_MS;
}
