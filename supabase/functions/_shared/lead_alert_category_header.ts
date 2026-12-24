/**
 * Amy Laidlaw Real Estate (Amy, 2026-12-08): every New Coworker alert text
 * to Amy or her team about a NEW lead opens with
 *
 *   NEW LEAD!!
 *   ***
 *
 * and every follow-up alert (reminder ladder, still-unclaimed and
 * owner-fallback notices, follow-up checks and replies, follow-up call
 * summaries) opens with
 *
 *   FOLLOW-UP
 *   ***
 *
 * followed by the unchanged body. Other tenants are unchanged. Texts to
 * leads are unchanged. Team/owner texts that are neither a new lead nor a
 * follow-up (claimed notices, claim history, STOP alerts, billing, approval
 * prompts, coaching texts) are unchanged.
 *
 * Classification is by the send's idempotency key where the key names the
 * kind of text (offer, reminder round, owner fallback...), then by the
 * message's own headline wording for the generic notify steps. The voice
 * bridge cannot import this module (its image only contains
 * vps/voice-bridge), so vps/voice-bridge/src/lead-alert-category-header.ts
 * is a lockstep copy; tests/lead-alert-category-header.test.ts fails if the
 * two diverge.
 */

import { smsSegmentCount } from "./sms_text_units.ts";
import { STAR_ROW } from "./star_block.ts";

/** Telnyx rejects SMS bodies over 10 segments (error 40302). Same value as INTAKE_SMS_MAX_SEGMENTS in vps/voice-bridge/src/intake.ts. */
const INTAKE_SMS_SEGMENT_CAP = 10;

/** Amy Laidlaw Real Estate. */
export const LEAD_ALERT_HEADER_BUSINESS_IDS: ReadonlySet<string> = new Set([
  "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3"
]);

export type LeadAlertHeaderKind = "new_lead" | "follow_up";

export const NEW_LEAD_HEADER_LABEL = "NEW LEAD!!";
/** Pre-2026-12-24 label, recognized so a re-sent body is not re-headered. */
const LEGACY_NEW_LEAD_HEADER_LABEL = "NEW LEAD";
export const FOLLOW_UP_HEADER_LABEL = "FOLLOW-UP";
export const LEAD_ALERT_HEADER_RULE = "***";

export function leadAlertHeaderBlock(kind: LeadAlertHeaderKind): string {
  const label = kind === "new_lead" ? NEW_LEAD_HEADER_LABEL : FOLLOW_UP_HEADER_LABEL;
  return `${label}\n${LEAD_ALERT_HEADER_RULE}`;
}

/**
 * True when the body already opens with one of the two header blocks,
 * including the legacy "NEW LEAD" block rendered before 2026-12-24.
 */
export function hasLeadAlertHeader(body: string): boolean {
  const start = body.replace(/^\s+/, "");
  return (
    start.startsWith(`${NEW_LEAD_HEADER_LABEL}\n${LEAD_ALERT_HEADER_RULE}`) ||
    start.startsWith(`${LEGACY_NEW_LEAD_HEADER_LABEL}\n${LEAD_ALERT_HEADER_RULE}`) ||
    start.startsWith(`${FOLLOW_UP_HEADER_LABEL}\n${LEAD_ALERT_HEADER_RULE}`)
  );
}

const BANG = "\u203C\uFE0F";
const AIFLOW_PREFIX = "[aiflow]";
/** Generic owner-alert prefix from the notifications dispatchers. */
const NEW_COWORKER_ALERT_PREFIX = "new coworker alert:";
const HEARD_ON_CALL = "(heard on the call)";
/** Field labels whose "Label: value" lines sit above the headline. */
const FIELD_LABELS = ["lead type", "address", "phone", "email", "price", "lead source", "source"] as const;
/** Heads-up line above a multi-offer headline: "*You have 2 unclaimed leads.*". */
const MULTI_OFFER_HEADS_UP = /^\*You have \d+ unclaimed leads?\.\*/i;

/**
 * The line with a leading "[AiFlow]" prefix (and the spaces after it) removed.
 */
function stripAiFlowPrefix(line: string): string {
  const lower = line.toLowerCase();
  if (lower.startsWith(AIFLOW_PREFIX)) return line.slice(AIFLOW_PREFIX.length).trimStart();
  // "New Coworker Alert: <summary>" is a generic wrapper, not a headline: the
  // summary decides the kind ("New Coworker Alert: Flow ... Lead failed" is
  // not a new lead).
  if (lower.startsWith(NEW_COWORKER_ALERT_PREFIX)) {
    return line.slice(NEW_COWORKER_ALERT_PREFIX.length).trimStart();
  }
  return line;
}

/**
 * True when `line` is exactly one or more copies of the unclaimed banner
 * (U+203C U+FE0F). Walks the string once.
 */
function isBangBanner(line: string): boolean {
  if (line.length === 0 || line.length % BANG.length !== 0) return false;
  for (let i = 0; i < line.length; i += BANG.length) {
    if (!line.startsWith(BANG, i)) return false;
  }
  return true;
}

/** True when every character of `line` is "*" and there are at least three. */
function isStarRow(line: string): boolean {
  if (line.length < 3) return false;
  for (const ch of line) {
    if (ch !== "*") return false;
  }
  return true;
}

/**
 * True when `line` is "<label>: ..." for one of the field labels, where the
 * address label may carry " (heard on the call)" and spaces may surround it.
 */
function isFieldLine(line: string): boolean {
  const lower = line.toLowerCase();
  for (const label of FIELD_LABELS) {
    if (!lower.startsWith(label)) continue;
    let rest = lower.slice(label.length).trimStart();
    if (label === "address" && rest.startsWith(HEARD_ON_CALL)) {
      rest = rest.slice(HEARD_ON_CALL.length).trimStart();
    }
    if (rest.startsWith(":")) return true;
  }
  return false;
}

/**
 * Structural lines the standard owner-alert header puts above the message's
 * own headline: the "[AiFlow]" prefix, the unclaimed banner, the star frame,
 * the multi-offer heads-up, and the Lead type / Address / Phone / Email /
 * Price lines. They are skipped when reading the headline so the headline
 * decides the kind.
 *
 * Written with string walks instead of one regex: the earlier regex had
 * adjacent optional whitespace runs around "[AiFlow]" and failed CodeQL
 * js/polynomial-redos. Every check here is linear in the line length.
 */
function isStructuralLine(rawLine: string): boolean {
  const line = stripAiFlowPrefix(rawLine);
  return (
    line === "" ||
    isBangBanner(line) ||
    isStarRow(line) ||
    MULTI_OFFER_HEADS_UP.test(line) ||
    isFieldLine(line)
  );
}

function contentLines(body: string): string[] {
  const lines = body
    .split("\n")
    .map((line) => stripAiFlowPrefix(line.trim()));
  let i = 0;
  while (i < lines.length && isStructuralLine(lines[i])) i++;
  return lines.slice(i);
}

/**
 * Follow-up wording, checked before new-lead wording: a reminder about a new
 * lead is a follow-up. Matched on the headline line unless noted.
 */
const FOLLOW_UP_HEADLINE: readonly RegExp[] = [
  /^\*?REMINDER\b/i,
  /^FINAL REMINDER\b/i,
  /^FOLLOW-?UP\b/i,
  /^\*Follow-up requested\*/i,
  /^READY\b.*\bAI hands it over\b/i,
  /^AI HANDOFF\b/i,
  /^AI FOLLOW-UP CALL SUMMARY\b/i,
  /^AI follow-up call\b/i,
  /AI follow-up call summary/i,
  /^\[Coworker\] Follow up with\b/i,
  /\b(nobody|no one|no agent)\b.{0,60}\b(claimed|didn't claim)\b/i,
  /\breleased this lead\b/i,
  /\bhasn't been reached yet\b/i,
  /^HomeLight contact (details|update)\b/i,
  /^The claim is confirmed and the full property address is available\b/i,
  /^HomeLight still has no phone\b/i
];

/** New-lead wording on the headline line. */
const NEW_LEAD_HEADLINE: readonly RegExp[] = [
  /^New\b.{0,60}\b(lead|referral)\b/i,
  /\blead assigned to you\b/i,
  /\bjust arrived\b/i,
  /\blead arrived\b/i,
  /^HIGH DOLLAR\b/i,
  /^LIVE TRANSFER\b/i,
  /\bon the line NOW\b/i,
  /:\s*New (live-transfer lead|HomeLight claim call)\b/i,
  /:\s*Live-transfer referral\b/i,
  /\bNew ShowcaseMLS Lead\b/i,
  /^Claim this lead by hand\b/i,
  /^A lead just came in\b/i
];

/**
 * Team texts that are neither: claim confirmations, claim history, STOP and
 * billing alerts, coaching. Checked first so a claim notice that mentions
 * "follow-up" ("the lead the AI follow-up promoted") stays unlabeled.
 */
const UNLABELED_HEADLINE: readonly RegExp[] = [
  /\bclaimed this lead, you're all set\b/i,
  /(?<!\bno )(?<!\bone )(?<!\bnobody )(?<!\bagent )\bclaimed (the |a )?.{0,40}\b(lead|referral)\b/i,
  /\btook the unreachable\b/i,
  /\bconfirmed they spoke\b/i,
  /^What .{1,80} has said so far:/i,
  /asked not to be contacted/i,
  /\bAI chat budget\b/i,
  /\bRemember you may not need to give them these numbers\b/i
];

/**
 * Idempotency-key prefixes whose kind is fixed by the send itself. Order
 * matters only for readability; prefixes do not overlap.
 */
const KEY_KINDS: ReadonlyArray<[prefix: string, kind: LeadAlertHeaderKind | "none"]> = [
  ["aiflow-offer-reminder-", "follow_up"],
  ["aiflow-owner-fallback:", "follow_up"],
  ["aiflow-owner-nudge-", "follow_up"],
  ["aiflow-unclaimed:", "follow_up"],
  ["aiflow-street-address-", "follow_up"],
  ["aiflow-homelight-late-details-", "follow_up"],
  ["aiflow-fu-pending", "follow_up"],
  ["ringout-owner:", "follow_up"],
  ["ringout-copy:", "follow_up"],
  ["aiflow-offer:", "new_lead"],
  ["aiflow-assign:", "new_lead"],
  ["aiflow-solo-owner:", "new_lead"],
  ["aiflow-owner-assign:", "new_lead"],
  ["aiflow-owner-direct:", "new_lead"],
  ["warm-offer-", "new_lead"],
  ["aiflow-broadcast-lost:", "none"],
  ["aiflow-claim-history:", "none"],
  ["aiflow-approval:", "none"],
  ["aiflow-claimed:", "none"],
  ["aiflow-late-claimed:", "none"],
  ["aiflow-selfphone:", "none"],
  ["aiflow-selfname:", "none"]
];

export type LeadAlertHeaderHints = {
  idempotencyKey?: string | null;
  /** Forces the kind (voice bridge knows inbound live transfer vs outbound). */
  explicit?: LeadAlertHeaderKind | null;
};

function kindFromKey(key: string | null | undefined): LeadAlertHeaderKind | "none" | null {
  if (!key) return null;
  for (const [prefix, kind] of KEY_KINDS) {
    if (key.startsWith(prefix)) return kind;
  }
  return null;
}

export function classifyLeadAlertHeaderByContent(body: string): LeadAlertHeaderKind | null {
  const lines = contentLines(body);
  if (lines.length === 0) return null;
  const headline = lines[0];
  if (/\bNew ShowcaseMLS Lead!/i.test(body)) return "new_lead";
  if (UNLABELED_HEADLINE.some((re) => re.test(headline))) return null;
  if (FOLLOW_UP_HEADLINE.some((re) => re.test(headline))) return "follow_up";
  if (NEW_LEAD_HEADLINE.some((re) => re.test(headline))) return "new_lead";
  // End-of-run "AiFlow handled a X lead." summary: a follow-up when the
  // outcome says nobody claimed it, otherwise a status note with no header.
  if (/^AiFlow handled a\b.*\blead\.?$/i.test(headline)) {
    return /\b(no agent claimed|nobody claimed|no one claimed)\b/i.test(body) ? "follow_up" : null;
  }
  // End-of-run HomeLight summary that says the referral was not claimed.
  if (/^HomeLight referral:/i.test(headline) && /\bNot claimed\b/i.test(body)) {
    return "follow_up";
  }
  return null;
}

export function classifyLeadAlertHeader(
  businessId: string | null | undefined,
  body: string,
  hints: LeadAlertHeaderHints = {}
): LeadAlertHeaderKind | null {
  if (!businessId || !LEAD_ALERT_HEADER_BUSINESS_IDS.has(businessId)) return null;
  if (!body.trim()) return null;
  if (hints.explicit) return hints.explicit;
  const byKey = kindFromKey(hints.idempotencyKey);
  if (byKey === "none") return null;
  const byContent = classifyLeadAlertHeaderByContent(body);
  // A first offer from a follow-up flow (Ready lead handed over, follow-up
  // check, follow-up requested) is a follow-up even though it rides the
  // offer key.
  if (byKey === "new_lead" && byContent === "follow_up") return "follow_up";
  if (byKey) return byKey;
  return byContent;
}

/**
 * Put the header block at the very top of a team/owner alert when this
 * business opted in and the text is a new lead or a follow-up. Idempotent.
 */
export function applyLeadAlertCategoryHeader(
  businessId: string | null | undefined,
  body: string,
  hints: LeadAlertHeaderHints = {}
): string {
  const kind = classifyLeadAlertHeader(businessId, body, hints);
  if (!kind) return body;
  if (hasLeadAlertHeader(body)) return body;
  return `${leadAlertHeaderBlock(kind)}\n${body}`;
}

/**
 * The Amy-only NEW LEAD!! / FOLLOW-UP header is added after the intake summary
 * has already been trimmed to Telnyx's 10-segment cap, so a summary sitting
 * on the cap could become 11 segments and be rejected (error 40302). When
 * the header pushed it over, drop just enough characters from the end of
 * the summary (before a closing star row, when the summary is star-framed)
 * to fit again. Unchanged when no header was added or the text still fits.
 */
export function fitCategoryHeaderToIntakeCap(original: string, headered: string): string {
  if (headered === original) return headered;
  if (smsSegmentCount(headered) <= INTAKE_SMS_SEGMENT_CAP) return headered;
  const prefix = headered.slice(0, headered.length - original.length);
  const starClose = `\n${STAR_ROW}`;
  const framed = original.startsWith(`${STAR_ROW}\n`) && original.endsWith(starClose);
  let body = framed ? original.slice(0, original.length - starClose.length) : original;
  const join = (b: string) => (framed ? `${prefix}${b}${starClose}` : `${prefix}${b}`);
  let out = join(body);
  // The header is at most 15 characters and one segment holds at least 67,
  // so this loop runs a handful of times at most.
  while (smsSegmentCount(out) > INTAKE_SMS_SEGMENT_CAP && body.length > 0) {
    body = body.slice(0, body.length - 1).trimEnd();
    out = join(body);
  }
  return out;
}
