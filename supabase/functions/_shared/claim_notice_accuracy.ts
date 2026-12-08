/**
 * Claim and accept notices must describe what actually happened (Joseph
 * Fellenz, Amy Laidlaw, 2026-12-02): after Gabrielle Mota claimed Joseph,
 * Amy got a claim notice ending with "The AI has stopped working this
 * lead." The cadence outreach did stop, but SMS auto-replies did not:
 * Joseph stayed on "Text replies: Auto-reply" and the coworker kept
 * answering him the next day. The notice sounded like all AI work had
 * stopped.
 *
 * This module is the send-time accuracy check. It is rewrite-only: a
 * notice that claims no stop is returned byte-for-byte, and a notice
 * that over-claims has the over-claiming line dropped and an accurate
 * two-fact line appended, one fact for whether cadence/outreach stopped
 * and one for whether SMS auto-replies will continue. It applies even
 * when a custom template over-claims, and to the default templates too.
 */

import type { SmsReplyMode } from "./contact_reply_mode.ts";

export type ClaimNoticeFacts = {
  /** Whether claiming stopped the cadence/outreach for this contact. */
  cadenceStopped: boolean;
  /** The contact's SMS reply mode, which decides the auto-reply fact. */
  smsReplyMode: SmsReplyMode;
};

/**
 * Lines that over-claim what a claim stopped. Each pattern names the
 * stop itself ("stopped working", "stopped calling", "no longer ..."),
 * so a line that only reports the claim ("Dave claimed Joe.") never
 * matches, and a line that accurately reports a stop the platform really
 * made is rewritten with the two facts rather than left to imply the
 * auto-replies stopped too.
 */
const OVER_CLAIM_LINE: RegExp[] = [
  /\bstopped working\b/i,
  /\bstopped calling\b/i,
  /\bstopped texting\b/i,
  /\bstopped following up\b/i,
  /\bno longer working\b/i,
  /\bno longer calling\b/i,
  /\bno longer texting\b/i,
  /\bno longer following up\b/i,
  /\bno longer reaching out\b/i,
  /\bwill no longer (call|text|contact|reach out|follow up)\b/i,
  /\bwon't (call|text|contact|reach out|follow up)\b/i,
  /\bstopped (contacting|reaching out to)\b/i
];

/** The accurate two-fact line: did outreach stop, and do auto-replies continue. */
function accurateClaimLine(facts: ClaimNoticeFacts): string {
  const stop = facts.cadenceStopped
    ? "Automated follow-up calls and texts have stopped."
    : "Automated follow-up continues.";
  const replies =
    facts.smsReplyMode === "suppress"
      ? "SMS auto-replies are off for this contact."
      : facts.smsReplyMode === "forward_owner"
        ? "SMS replies will be forwarded to the owner instead of auto-answered."
        : "SMS auto-replies will continue.";
  return `${stop} ${replies}`;
}

/**
 * Correct a claim/accept notice in place. A notice with no over-claim is
 * returned unchanged; a notice with one has the over-claiming line (or
 * lines) dropped and the accurate two-fact line appended.
 */
export function correctClaimNotice(body: string, facts: ClaimNoticeFacts): string {
  if (!body.trim()) return body;
  const lines = body.split("\n");
  const kept = lines.filter((line) => !OVER_CLAIM_LINE.some((re) => re.test(line)));
  if (kept.length === lines.length) return body;
  const cleaned = kept.join("\n").trimEnd();
  const accurate = accurateClaimLine(facts);
  return cleaned ? `${cleaned}\n${accurate}` : accurate;
}
