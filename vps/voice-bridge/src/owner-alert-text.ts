/**
 * Lockstep copy of the owner-alert guard in
 * supabase/functions/_shared/owner_alert_text.ts.
 *
 * The bridge image only contains this package, so it cannot import the
 * shared module. tests/owner-alert-text.test.ts fails if the two guards
 * diverge. Keep the reason codes and the sentences identical.
 */

export const OWNER_ALERT_REASON_CODES = [
  "customer_called",
  "no_reply",
  "not_placed",
  "no_answer",
  "not_a_number"
] as const;

export const CALL_ALERT_MISSING =
  "They called. A summary of what they said is not available yet.";

const REASON_PHRASE = {
  customer_called: CALL_ALERT_MISSING,
  no_reply: "they did not reply",
  not_placed: "the call was not placed",
  no_answer: "there was no answer",
  not_a_number: "a number could not be read"
} as const;

function reasonPattern(flags: string): RegExp {
  return new RegExp(`\\b(?:${OWNER_ALERT_REASON_CODES.join("|")})\\b`, flags);
}

export function ownerAlertHasReasonCode(text: string): boolean {
  return reasonPattern("i").test(text);
}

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
