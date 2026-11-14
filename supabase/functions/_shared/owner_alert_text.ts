/**
 * Last-mile guard for owner-facing alerts.
 *
 * Flow waits store reason codes (`customer_called`, `no_reply`, `not_placed`,
 * `no_answer`, `not_a_number`) so a branch can test them. A template that
 * quotes the var then sends that token to the owner. Amy Laidlaw's team
 * received `They said: "customer_called"` for inbound calls instead of what
 * the caller asked. The call-summary loader fills `customer_called` with the
 * voice pipeline's summary before this runs. Anything still here becomes a
 * plain sentence, on SMS, email, push, and the dashboard.
 *
 * The voice bridge cannot import this module. vps/voice-bridge/src/owner-alert-text.ts
 * is a lockstep copy of the guard. tests/owner-alert-text.test.ts fails if
 * the two outputs diverge.
 */

export const OWNER_ALERT_REASON_CODES = [
  "customer_called",
  "no_reply",
  "not_placed",
  "no_answer",
  "not_a_number"
] as const;

export type OwnerAlertReasonCode = (typeof OWNER_ALERT_REASON_CODES)[number];

/** Used when a call happened and neither a summary nor the caller's words exist. */
export const CALL_ALERT_MISSING =
  "They called. A summary of what they said is not available yet.";

const REASON_PHRASE: Record<OwnerAlertReasonCode, string> = {
  customer_called: CALL_ALERT_MISSING,
  no_reply: "they did not reply",
  not_placed: "the call was not placed",
  no_answer: "there was no answer",
  not_a_number: "a number could not be read"
};

const PAYLOAD_TEXT_KEYS = ["summary", "message", "quote", "activitySummary"] as const;

function reasonPattern(flags: string): RegExp {
  return new RegExp(`\\b(?:${OWNER_ALERT_REASON_CODES.join("|")})\\b`, flags);
}

export function ownerAlertHasReasonCode(text: string): boolean {
  return reasonPattern("i").test(text);
}

/**
 * Replace every internal reason code. `customer_called` uses the supplied
 * call text when the voice pipeline (or the caller's own words) produced
 * one, and the missing-summary sentence otherwise.
 */
export function guardOwnerFacingAlertText(
  text: string,
  opts?: { customer_called?: string | null }
): string {
  if (!text || !ownerAlertHasReasonCode(text)) return text;
  const call = opts?.customer_called?.trim() || CALL_ALERT_MISSING;
  return text.replace(reasonPattern("gi"), (token) => {
    const key = token.toLowerCase();
    if (key === "customer_called") return call;
    if (key === "no_reply") return REASON_PHRASE.no_reply;
    if (key === "not_placed") return REASON_PHRASE.not_placed;
    if (key === "no_answer") return REASON_PHRASE.no_answer;
    return REASON_PHRASE.not_a_number;
  });
}

/** Guard a field that may be absent. Null and undefined stay absent. */
export function guardOwnerAlertField(
  text: string | null | undefined
): string | null | undefined {
  if (typeof text !== "string") return text;
  return guardOwnerFacingAlertText(text);
}

function scrubPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const record = payload as Record<string, unknown>;
  let next: Record<string, unknown> | null = null;
  for (const key of PAYLOAD_TEXT_KEYS) {
    const value = record[key];
    if (typeof value !== "string") continue;
    const guarded = guardOwnerFacingAlertText(value);
    if (guarded === value) continue;
    if (!next) next = { ...record };
    next[key] = guarded;
  }
  return next ?? record;
}

/**
 * Dashboard rows are written by many producers. Scrub the headline and the
 * free-text payload fields the list actually shows. A clean row is returned
 * as-is.
 */
export function scrubOwnerNotification<T extends { summary?: string | null; payload?: unknown }>(
  row: T
): T {
  const summary =
    typeof row.summary === "string" ? guardOwnerFacingAlertText(row.summary) : row.summary;
  const payload = scrubPayload(row.payload);
  if (summary === row.summary && payload === row.payload) return row;
  return { ...row, summary, payload };
}
