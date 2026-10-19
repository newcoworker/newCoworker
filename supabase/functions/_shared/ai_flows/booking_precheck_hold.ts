/**
 * What to do when the pre-send booking check cannot read a calendar.
 *
 * A timeout, a thrown request, HTTP 429 or 5xx, or an incomplete calendar
 * search means the lead might already be booked. Hold the outreach message
 * and try again with backoff for up to 30 minutes. A successful read
 * proceeds: skip the message when the lead is booked, send it when they
 * are not. After 30 minutes still failing, send (the previous behavior).
 * A missing platform URL and any other 4xx stay on that previous send path.
 *
 * The worker persists `unreadSince` and the attempt count on the run, parks
 * with earliest_claim_at, and writes the log row. This module only decides.
 */
import {
  BOOKING_PRECHECK_BOOKED_VAR,
  BOOKING_PRECHECK_STAMP_VAR
} from "./calendar_check.ts";

/** How long an unreadable calendar may hold one outreach message. */
export const BOOKING_PRECHECK_HOLD_BUDGET_MS = 30 * 60 * 1000;
/** First unread answer in this hold, ISO timestamp. */
export const BOOKING_PRECHECK_UNREAD_SINCE_VAR = "__booking_precheck_unread_since";
/** Unread answers already recorded for this hold. */
export const BOOKING_PRECHECK_UNREAD_ATTEMPTS_VAR = "__booking_precheck_unread_attempts";

const HOLD_EVENT = "ai_flow_booking_precheck_calendar_hold";
/** 1 minute, then 2, 4, and 8, then stay at 8. */
const HOLD_BASE_MS = 60_000;
const HOLD_MAX_EXPONENT = 3;

export type BookingPrecheckUnreadCause =
  | "timeout"
  | "error"
  | "rate_limited"
  | "server_error"
  | "incomplete";

export type BookingPrecheckRead =
  | { kind: "booked" }
  | { kind: "clear" }
  | { kind: "unread"; cause: BookingPrecheckUnreadCause };

const UNREAD_PHRASE = {
  timeout: "the check timed out",
  error: "the check failed",
  rate_limited: "the calendar service returned 429",
  server_error: "the calendar service returned a server error",
  incomplete: "the calendar result was incomplete"
} as const satisfies Record<BookingPrecheckUnreadCause, string>;

export type BookingPrecheckHoldLog = {
  level: "info" | "warn";
  event: typeof HOLD_EVENT;
  message: string;
  payload: Record<string, unknown>;
};

export type BookingPrecheckHoldDecision =
  | {
      action: "hold";
      booked: false;
      resumeAtMs: number;
      unreadSinceIso: string;
      failedAttempts: number;
      log: BookingPrecheckHoldLog;
    }
  | {
      action: "proceed" | "send_unread";
      booked: boolean;
      resumeAtMs: null;
      unreadSinceIso: null;
      failedAttempts: number;
      log: BookingPrecheckHoldLog | null;
    };

export type BookingPrecheckFetchInput = {
  /** False when the worker has no platform URL or cron secret. */
  configured: boolean;
  error: unknown;
  httpStatus: number | null;
  booked: boolean;
  calendarUnread: boolean;
  bodyUnreadable: boolean;
};

function isPrecheckTimeout(error: object): boolean {
  if (!("name" in error)) return false;
  const name = (error as { name: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

/**
 * Turn one platform response into booked, clear, or unread.
 * Missing config and non-429 4xx stay clear so the worker sends.
 */
export function bookingPrecheckReadFromFetch(input: BookingPrecheckFetchInput): BookingPrecheckRead {
  if (!input.configured) return { kind: "clear" };
  if (input.error != null) {
    const timeout = typeof input.error === "object" && isPrecheckTimeout(input.error);
    return { kind: "unread", cause: timeout ? "timeout" : "error" };
  }
  if (input.bodyUnreadable) return { kind: "unread", cause: "error" };
  if (input.httpStatus === 429) return { kind: "unread", cause: "rate_limited" };
  if (input.httpStatus !== null && input.httpStatus >= 500) {
    return { kind: "unread", cause: "server_error" };
  }
  if (input.httpStatus !== null && input.httpStatus >= 400) return { kind: "clear" };
  if (input.booked) return { kind: "booked" };
  if (input.calendarUnread) return { kind: "unread", cause: "incomplete" };
  return { kind: "clear" };
}

export function bookingPrecheckHoldState(
  vars: Record<string, unknown>,
  nowMs: number
): { nowMs: number; unreadSinceIso: string | null; failedAttempts: number } {
  const since = vars[BOOKING_PRECHECK_UNREAD_SINCE_VAR];
  const raw = vars[BOOKING_PRECHECK_UNREAD_ATTEMPTS_VAR];
  let failedAttempts = 0;
  if (typeof raw === "number") failedAttempts = raw;
  else if (typeof raw === "string" && raw.trim()) failedAttempts = Number(raw);
  return {
    nowMs,
    unreadSinceIso: typeof since === "string" ? since : null,
    failedAttempts
  };
}

function attemptsOf(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function holdDelayMs(failedAttempts: number): number {
  const exponent = Math.min(failedAttempts - 1, HOLD_MAX_EXPONENT);
  return HOLD_BASE_MS * 2 ** exponent;
}

function holdLog(
  level: "info" | "warn",
  message: string,
  payload: Record<string, unknown>
): BookingPrecheckHoldLog {
  return { level, event: HOLD_EVENT, message, payload };
}

/**
 * Decide whether this read releases the message or parks the run.
 * `failedAttempts` is how many unread answers are already stored.
 */
export function decideBookingPrecheckHold(
  read: BookingPrecheckRead,
  state: { nowMs: number; unreadSinceIso: string | null; failedAttempts: number }
): BookingPrecheckHoldDecision {
  const parsed = state.unreadSinceIso === null ? Number.NaN : Date.parse(state.unreadSinceIso);
  const sinceValid = Number.isFinite(parsed);
  const sinceMs = sinceValid ? parsed : state.nowMs;
  const priorAttempts = attemptsOf(state.failedAttempts);

  if (read.kind === "unread") {
    const elapsed = state.nowMs - sinceMs;
    const failedAttempts = priorAttempts + 1;
    if (sinceValid && elapsed >= BOOKING_PRECHECK_HOLD_BUDGET_MS) {
      return {
        action: "send_unread",
        booked: false,
        resumeAtMs: null,
        unreadSinceIso: null,
        failedAttempts,
        log: holdLog(
          "warn",
          `The calendar still could not be read after 30 minutes (${UNREAD_PHRASE[read.cause]}), so this outreach message was sent.`,
          {
            outcome: "send_unread",
            cause: read.cause,
            failed_attempts: failedAttempts,
            resume_at: null,
            booked: false
          }
        )
      };
    }
    const resumeAtMs = Math.min(
      state.nowMs + holdDelayMs(failedAttempts),
      sinceMs + BOOKING_PRECHECK_HOLD_BUDGET_MS
    );
    const unreadSinceIso = new Date(sinceMs).toISOString();
    const resumeIso = new Date(resumeAtMs).toISOString();
    return {
      action: "hold",
      booked: false,
      resumeAtMs,
      unreadSinceIso,
      failedAttempts,
      log: holdLog(
        "warn",
        `Held this outreach message because ${UNREAD_PHRASE[read.cause]}. Next try at ${resumeIso}.`,
        {
          outcome: "retry",
          cause: read.cause,
          failed_attempts: failedAttempts,
          resume_at: resumeIso,
          booked: false
        }
      )
    };
  }

  const booked = read.kind === "booked";
  if (!sinceValid) {
    return {
      action: "proceed",
      booked,
      resumeAtMs: null,
      unreadSinceIso: null,
      failedAttempts: priorAttempts,
      log: null
    };
  }
  return {
    action: "proceed",
    booked,
    resumeAtMs: null,
    unreadSinceIso: null,
    failedAttempts: priorAttempts,
    log: holdLog(
      "info",
      booked
        ? "The calendar read succeeded after a hold. This lead already has an upcoming booking, so the outreach message was skipped."
        : "The calendar read succeeded after a hold. No upcoming booking was found, so the outreach message was sent.",
      {
        outcome: "readable",
        cause: null,
        failed_attempts: priorAttempts,
        resume_at: null,
        booked
      }
    )
  };
}

/** Write the decision onto the run vars. A hold does not stamp a fresh answer. */
export function applyBookingPrecheckHoldVars(
  vars: Record<string, unknown>,
  decision: BookingPrecheckHoldDecision,
  nowIso: string
): void {
  if (decision.action === "hold") {
    vars[BOOKING_PRECHECK_UNREAD_SINCE_VAR] = decision.unreadSinceIso;
    vars[BOOKING_PRECHECK_UNREAD_ATTEMPTS_VAR] = decision.failedAttempts;
    return;
  }
  delete vars[BOOKING_PRECHECK_UNREAD_SINCE_VAR];
  delete vars[BOOKING_PRECHECK_UNREAD_ATTEMPTS_VAR];
  vars[BOOKING_PRECHECK_STAMP_VAR] = nowIso;
  vars[BOOKING_PRECHECK_BOOKED_VAR] = decision.booked ? "1" : "0";
}
