/**
 * Box-side predicate for the send-time availability gate.
 *
 * The worker cannot import the TypeScript module, so this is a superset:
 * when it returns true the worker asks /api/internal/availability-confirmation
 * and, if that call fails, replaces the reply with UNVERIFIED_TIME_REPLY.
 * tests/availability-confirmation.test.ts pins the sentence
 * and requires every confirming fixture to trip this predicate.
 */

export const UNVERIFIED_TIME_REPLY =
  "I can't confirm that time until I can see an open slot on the calendar. I'll have someone from the team check and follow up.";

const AFFIRM_RE =
  /\bthat time works\b|\bthis time works\b|\bthat works\b|\bworks for\b|\byou(?:'re| are) (?:all )?set\b|\bsee you (?:then|at)\b|\b(?:booked|confirmed|scheduled)\b|\blocked in\b|\byou(?:'re| are) booked\b|\b(?:is|it's|it is) (?:open|free|available)\b/i;

const LINK_RE =
  /https?:\/\/\S*(?:calendly\.com|cal\.com|setmore\.com|acuityscheduling\.com|vagaro\.com|newcoworker\.com\/s\/|\/book\/)/i; // pragma: allowlist secret

const CLOCK_RE =
  /\b\d{1,2}(?::[0-5]\d)?\s*(?:a\.m\.|p\.m\.|am|pm)\b|\b(?:at|by)\s+\d{1,2}\b|\b(?:[01]?\d|2[0-3]):[0-5]\d\b/i;

/**
 * @param {string} reply
 * @param {string} customerText
 * @returns {boolean}
 */
export function mightConfirmTime(reply, customerText) {
  if (typeof reply !== "string" || reply.trim().length === 0) return false;
  const named = CLOCK_RE.test(`${reply}\n${customerText ?? ""}`) || /\btime\b/i.test(`${reply}\n${customerText ?? ""}`);
  if (LINK_RE.test(reply) && named) return true;
  return AFFIRM_RE.test(reply) && named;
}
