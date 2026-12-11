/**
 * Do-not-contact: a contact who clearly asks to stop being contacted is
 * removed from follow-up outreach.
 *
 * Carrier STOP/START stays on sms_opt_outs (telnyx-sms-inbound). This flag
 * is the follow-up gate: pending AiFlow runs are canceled, queued texts and
 * outreach are dropped, and later call/SMS outreach steps skip the contact.
 * A conversation they start themselves is still answered.
 *
 * The model decision is parsed here. The Gemini call lives in Next.js
 * (src/lib/do-not-contact/classify.ts) because that is where the metered
 * generateContent client lives. Exact STOP keywords skip the model and
 * call applyDoNotContact directly.
 */

import { NO_EM_DASH_PROMPT_LINE, US_SPELLING_PROMPT_LINE } from "./sms_prompt_lines.ts";
import { edgeMessage, type EdgeLocale } from "./edge_messages.ts";
import { emailContactKey, emailIlikePattern } from "./contact_key.ts";
import {
  INBOUND_INTENT_LABELS,
  fastPathInboundIntent,
  mentionsHumanPreference,
  type InboundIntentAction
} from "./inbound_intent.ts";

// deno-lint-ignore no-explicit-any
export type DoNotContactClient = any;

/** notifications.kind and the step-skip token. */
export const DO_NOT_CONTACT_KIND = "do_not_contact";

/** Logged on a skipped call or SMS outreach step. */
export const DO_NOT_CONTACT_SKIP_REASON = "do_not_contact";

/** How many classifier attempts a call gets before the sweep leaves it. */
export const DO_NOT_CONTACT_MAX_ATTEMPTS = 3;

/** Verbatim excerpt stored on the contact and shown to the owner. */
export const DO_NOT_CONTACT_QUOTE_MAX = 160;

/**
 * Same non-terminal run states as cancelPendingRunsForLead. Kept here
 * because the Deno webhook cannot import the Node module. A lockstep test
 * fails if the two lists drift.
 */
export const DO_NOT_CONTACT_STOPPABLE_STATUSES = [
  "queued",
  "running",
  "awaiting_reply",
  "awaiting_call",
  "awaiting_approval",
  "awaiting_agent"
] as const;

/** Outreach rows that have not finished. A sent row can still get one nudge. */
export const DO_NOT_CONTACT_PROSPECT_STATUSES = [
  "discovered",
  "drafted",
  "queued",
  "sent"
] as const;

const E164 = /^\+[1-9]\d{7,14}$/;
const MAX_RUNS = 25;

export type DoNotContactSource = "voice_call" | "sms" | "sms_stop";

export type DoNotContactDecision =
  | { doNotContact: true; quote: string }
  | { doNotContact: false; quote: null };

export const DO_NOT_CONTACT_SYSTEM_INSTRUCTION = `You decide whether the CUSTOMER (the caller or the texter, never the assistant) is clearly asking not to be contacted again.

Return STRICT JSON: {"do_not_contact": boolean, "quote": string | null}

Set do_not_contact to true only when they clearly ask to stop calls, texts, or all contact. That includes "please stop calling me", "stop calling my number", "don't call me again", "remove me", "take me off your list", the same request in any language, and profane variants of that request.

Set do_not_contact to false when they are pausing, deferring, or using those words for something else. Examples that are NOT a request to stop contact: "stop, I'll call you back", "call me later", "stop by the office", "don't stop calling", "hold on", "wait", "I'm busy right now".

A complaint that they have been called a lot is a request to stop only when they also ask you to stop. Frustration alone is not enough.

quote: when do_not_contact is true, copy a short verbatim excerpt of the customer's own words that ask to stop, at most ${DO_NOT_CONTACT_QUOTE_MAX} characters. When do_not_contact is false, quote must be null.

Only the customer's words count. If the assistant offered to stop and the customer did not agree, do_not_contact is false.

${NO_EM_DASH_PROMPT_LINE}
${US_SPELLING_PROMPT_LINE}`;

/** Collapse whitespace and cap the excerpt. Empty input becomes "". */
export function clipQuote(raw: string): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned.length <= DO_NOT_CONTACT_QUOTE_MAX) return cleaned;
  return `${cleaned.slice(0, DO_NOT_CONTACT_QUOTE_MAX - 3).trimEnd()}...`;
}

/**
 * Tags that mean "keep following up". A contact who asked to stop must not
 * carry them: the board would keep showing them as an active lead, and a
 * tag-triggered flow could re-enroll them. Stripped by applyDoNotContact
 * (case-insensitively); every other tag survives untouched.
 */
export const DO_NOT_CONTACT_STRIP_TAGS = ["Needs Follow Up", "Engaged"] as const;

/**
 * Deterministic high-confidence explicit-stop detector for natural-language
 * SMS. Bare STOP keywords never reach this (telnyx-sms-inbound handles them
 * first); this is for sentences like Susan Nelson's "I don't need a
 * realtor. Please stop now." (Nov 4, job 8bb51e8c), which the old path let
 * through to a cadence resume, a not_ready classification, and a false
 * "I have removed you from our list" reply.
 *
 * Conservative by construction, and deliberately narrower than the model
 * classifier: it fires only on explicit stop-contact phrasing, and the
 * deny list below excludes every benign use the classifier's system
 * instruction names ("stop by the office", "stop, I'll call you back",
 * "don't stop calling"). Anything ambiguous falls through to the model.
 */
const EXPLICIT_STOP_DENY_PATTERNS: RegExp[] = [
  /\bstop by\b/,
  /\bcall (you|me) back\b/,
  /\bcall me later\b/,
  /\b(calling|texting|contacting) me later\b/,
  // A negated stop: "never stop calling", "won't stop calling", "don't
  // ever stop calling". Without this, "stop calling" inside the phrase
  // matches the explicit-stop list and an engaged caller is flagged as
  // opted out (Bugbot, PR #2436). Covers the negator class, not just
  // "don't stop" / "do not stop": never, won't / will not, can't /
  // cannot, and "ever" between the negator and "stop".
  //
  // Scoped to the stop phrase itself: the deny only fires when the
  // negated "stop" is followed by the same tail the stop list matches
  // (calling / texting / contacting / messaging / emailing, "now", or
  // "sending me texts"). A negated stop with any other verb ("never
  // stop getting these calls", "cannot stop thinking about it") does
  // NOT deny the text, so a separate real stop later in the same
  // message ("Please stop calling me") still flags. The broad form
  // matched a negator before any "stop" and one hit rejected the whole
  // text, hiding real opt-outs (Bugbot follow-up, PR #2436, thread
  // c7A-Eg6). The bare "don't stop" / "do not stop" forms are folded
  // into this pattern for the same reason: bare, they vetoed a real
  // stop later in the message too.
  /\b(don'?t|do not|never|not|won'?t|will not|can'?t|cannot)(\s+ever)*\s+stop\s+((texting|calling|contacting|messaging|emailing)(\s+me)?|now|sending(\s+me)?\s+(texts|messages|emails|sms))\b/,
  /\bkeep (texting|calling|contacting|messaging)\b/,
  /\bhold on\b/,
  // A channel preference, not a stop: "don't call me, just text me".
  /\bdon'?t call me\b.*\btext me\b/,
  /\btext me instead\b/,
  /\bjust text me\b/,
  // "take me off the Tuesday waitlist" is not "take me off your list".
  /\b(take|remove) me off the \w+ waitlist\b/
];

const EXPLICIT_STOP_PATTERNS: RegExp[] = [
  // "please stop" and "stop sending" alone are not enough. "Please stop
  // the reminders for the 3pm class" is a schedule ask. Susan Nelson's
  // "Please stop now." still matches "stop now" below.
  /\bstop (texting|calling|contacting|messaging|emailing) me\b/,
  /\bstop contacting\b/,
  /\bstop calling\b/,
  /\bstop now\b/,
  /\bstop sending (me )?(texts|messages|emails|sms)\b/,
  /\bdo not (text|call|contact|message|email) me\b/,
  /\bdon'?t (text|call|contact|message|email) me\b/,
  /\bnever (text|call|contact|message|email) me\b/,
  // "remove me" and "take me off" alone match a class or a session.
  // Only a list or a mailing is an unambiguous opt-out.
  /\bremove me from (your|the) (contact |mailing )?list\b/,
  /\btake me off (your|the) (contact |mailing )?list\b/,
  /\bleave me alone\b/,
  /\bquit (texting|calling|contacting|messaging) me\b/,
  /\bunsubscribe me\b/,
  /\bno more (texts|calls|messages)\b/
];

/** Lowercase, straighten smart apostrophes, collapse whitespace. */
function normalizeStopText(text: string): string {
  // iOS Smart Punctuation sends U+2019. The deny list is written with a
  // straight apostrophe, so a curly one used to miss "don't stop" and
  // then match "stop calling".
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019\u201B\u2032]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** True when the text is a high-confidence explicit request to stop contact. */
export function matchesExplicitStopRequest(text: string): boolean {
  const normalized = normalizeStopText(text);
  if (!normalized) return false;
  // Bare stop with only polite words or "out" ("Stop.", "Stop out") is an
  // explicit stop too: the carrier keyword check misses the punctuation
  // and the phrase list below has no bare form (Hannah, Margarita, Dec 4
  // audit). The fast path applies its own deny list first, so "stop by
  // the office" and "don't stop calling" still fall through to the deny
  // check below and return false.
  if (fastPathInboundIntent(text)?.intent === "opt_out") return true;
  for (const deny of EXPLICIT_STOP_DENY_PATTERNS) {
    if (deny.test(normalized)) return false;
  }
  return EXPLICIT_STOP_PATTERNS.some((pattern) => pattern.test(normalized));
}

/** "already sold" half of the spoken already-sold-plus-cancel combination. */
const ALREADY_SOLD_RE = /\balready sold\b/;

/** "cancel" half of the spoken already-sold-plus-cancel combination. */
const CANCEL_RE = /\bcancel\b/;

/** A negated cancel in the combination turn: "don't cancel", "do not cancel". */
const NEGATED_CANCEL_RE = /\b(don'?t|do not|never|not)(\s+ever)?\s+cancel\b/;

/**
 * A negated sale in the combination turn: "not already sold", "hasn't
 * already sold". Did-forms are deliberately absent: "I didn't already
 * sold it" is Barry's ungrammatical affirmation, not a negation (see
 * matchSpokenOptOut).
 */
const NEGATED_SALE_RE =
  /\b(not|never|hasn'?t|haven'?t|isn'?t|aren'?t|wasn'?t|weren'?t)\s+already\s+sold\b/;

/**
 * Deterministic spoken opt-out detector for voice calls. Same explicit-stop
 * patterns and deny list as matchesExplicitStopRequest, plus the
 * call-specific "already sold + cancel" combination: a caller who says the
 * house already sold and asks to cancel is opting out, while "cancel" alone
 * could be a reschedule and "already sold" alone is just a status update.
 *
 * Takes the CALLER's lines only. Only the customer's words count: an
 * assistant offering to remove the caller must never trigger a flag.
 * Returns the verbatim caller line that matched, for the stored quote.
 */
export function matchSpokenOptOut(callerText: string): {
  matched: boolean;
  quote: string;
} {
  const no = (): { matched: boolean; quote: string } => ({ matched: false, quote: "" });
  const lines = callerText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return no();
  const normalized = normalizeStopText(callerText);
  // The explicit-stop patterns read the whole call: a "don't stop calling"
  // in any turn vetoes them, as before. The already-sold-plus-cancel
  // combination below is scoped to one turn instead, so a deny phrase in
  // another turn does not veto it; its own deny and negation checks run on
  // the combination turn.
  const denied = EXPLICIT_STOP_DENY_PATTERNS.some((deny) => deny.test(normalized));
  if (!denied) {
    // The verbatim caller line(s) that matched. When the match spans a
    // turn boundary ("stop" on one line, "calling me" on the next),
    // return the joined span of the turns that actually matched, not the
    // first line of the whole call (which can be unrelated speech).
    const lineMatching = (pattern: RegExp): string => {
      const single = lines.find((line) => pattern.test(normalizeStopText(line)));
      if (single) return single;
      for (let span = 2; span <= lines.length; span++) {
        for (let start = 0; start + span <= lines.length; start++) {
          const joined = lines.slice(start, start + span).join("\n");
          if (pattern.test(normalizeStopText(joined))) return joined;
        }
      }
      /* v8 ignore next -- unreachable: the full span is the whole text,
         which the caller already matched, so the loop above always finds
         a span. Kept so the function returns on every path. */
      return lines[0];
    };
    for (const pattern of EXPLICIT_STOP_PATTERNS) {
      if (pattern.test(normalized)) {
        return { matched: true, quote: lineMatching(pattern) };
      }
    }
  }
  // The call-specific combination: "already sold" and "cancel" must sit in
  // the SAME caller turn. "We already sold" in one turn and "cancel my
  // appointment" in another is a status update plus a reschedule, not an
  // opt-out. The deny list and the negation check run on that turn, so
  // "don't cancel" or a negated sale ("hasn't already sold", "not already
  // sold") never flags. Did-forms are not negators here: Barry's Dec 2
  // transcript reads "I didn't already sold it. Cancel, please." and is a
  // real opt-out, so "didn't already sold" reads as an affirmation.
  for (const line of lines) {
    const turn = normalizeStopText(line);
    if (!ALREADY_SOLD_RE.test(turn) || !CANCEL_RE.test(turn)) continue;
    if (EXPLICIT_STOP_DENY_PATTERNS.some((deny) => deny.test(turn))) continue;
    if (NEGATED_CANCEL_RE.test(turn) || NEGATED_SALE_RE.test(turn)) continue;
    return { matched: true, quote: line };
  }
  // "I cancelled it" on a voice call is the caller ending the relationship,
  // not a reschedule. "cancel the appointment" and a cancel that names a
  // new time stay off this path (those are the existing already-sold tests
  // and a showing move). The sweep then sets do-not-contact, which strips
  // Needs Follow Up and cancels scheduled follow-ups.
  const CANCELLED_IT_RE =
    /\bi(?:'ve| have)?(?: already)? (?:cancelled|canceled)(?: it| this| everything| that)?\b/;
  const RESCHEDULE_RE =
    /\b(?:reschedule|rebook|another time|different time|new time|move (?:it|the|my)|book (?:me|another|a))\b/;
  const APPOINTMENT_WORD_RE = /\b(?:appointment|showing|meeting|slot|tour)\b/;
  const NAMED_CLOCK_RE = /\b(?:at|for)\s+\d{1,2}(?::\d{2})?\b/;
  for (const line of lines) {
    const turn = normalizeStopText(line);
    if (!CANCELLED_IT_RE.test(turn)) continue;
    if (NEGATED_CANCEL_RE.test(turn)) continue;
    if (RESCHEDULE_RE.test(turn)) continue;
    if (APPOINTMENT_WORD_RE.test(turn)) continue;
    if (NAMED_CLOCK_RE.test(turn)) continue;
    return { matched: true, quote: line }; // pragma: allowlist secret
  }
  return no();
}

/**
 * The neutral acknowledgment for a stop request that could NOT be
 * persisted. It thanks the sender and says the request was passed on, and
 * deliberately claims no removal: the Susan Nelson reply ("I have removed
 * you from our list...") was sent while the flag write had failed.
 */
export const DO_NOT_CONTACT_NEUTRAL_ACK =
  "Thanks for letting us know. I have passed your request to the team.";

/**
 * The fixed reply for a natural-language stop, chosen ONLY on whether the
 * opt-out and the do-not-contact flag were both stored. `true` is one plain
 * confirmation ("Understood, you won't hear from us again."). It is not the
 * carrier STOP boilerplate, and it is not a model sentence: the model reply
 * to Gina Consul (BA Fitness, Nov 12, "Stop texting me.") was "Please stop
 * messaging me. I have removed you from our list...", which speaks as the
 * customer and claims a removal the database did not hold. `false` is the
 * neutral acknowledgment, which names no removal. Callers send this only
 * after the writes, or after the retry budget is spent.
 */
export function stopReplyText(persisted: boolean, locale: EdgeLocale = "en"): string {
  if (!persisted) {
    return locale === "es"
      ? edgeMessage("SMS_NATURAL_STOP_NEUTRAL", "es")
      : DO_NOT_CONTACT_NEUTRAL_ACK;
  }
  return edgeMessage("SMS_NATURAL_STOP_REPLY", locale);
}

/**
 * Head plus a longer tail. The ask to stop is usually at the end of the
 * call ("please stop calling me"), so the tail is the part we keep.
 */
export function clampForDoNotContact(text: string, maxChars = 12_000): string {
  if (text.length <= maxChars) return text;
  const tail = Math.floor(maxChars * 0.7);
  const head = maxChars - tail;
  return `${text.slice(0, head)}\n[... omitted ...]\n${text.slice(text.length - tail)}`;
}

/**
 * Conservative parse. True only with a real boolean and a non-empty quote.
 * Anything else, including a confident true with no excerpt, is not a match:
 * a missing quote is the false-positive case we refuse to act on.
 */
export function parseDoNotContactDecision(raw: string): DoNotContactDecision {
  const no = (): DoNotContactDecision => ({ doNotContact: false, quote: null });
  const stripped = raw.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
  // A JSON array is not a decision, even when the first element looks like one.
  if (stripped.trim().startsWith("[")) return no();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end <= start) return no();
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped.slice(start, end + 1));
  } catch {
    return no();
  }
  // A slice that starts with "{" only parses as an object, so the cast is safe.
  const rec = parsed as { do_not_contact?: unknown; quote?: unknown };
  if (rec.do_not_contact !== true) return no();
  if (typeof rec.quote !== "string") return no();
  const quote = clipQuote(rec.quote);
  if (!quote) return no();
  return { doNotContact: true, quote };
}

export function isDialableE164(value: string): boolean {
  return E164.test(value.trim());
}

function contactMatchOr(phone: string): string {
  return `customer_e164.eq.${phone},alias_e164s.cs.{${phone}}`;
}

type DbError = { message: string; code?: string };
type DbResult = { data: unknown; error: DbError | null };

function asRows(data: unknown): Record<string, unknown>[] {
  return Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
}

/**
 * A phone can be the primary number on one contact and an alias on another.
 * Read a few matches and keep a flagged row when one exists, so limit-1
 * cannot hide the flag behind an unflagged duplicate.
 */
const CONTACT_MATCH_LIMIT = 8;

function preferFlagged(rows: Record<string, unknown>[]): Record<string, unknown> | undefined {
  return rows.find((row) => row.do_not_contact === true) ?? rows[0];
}

/**
 * True when any tag on the contact reads "DNC", in full or abbreviated, or
 * reads "Opted out" in any spelling. Normalize each tag by lowercasing it
 * and dropping every character that is not a letter or digit, then match
 * exactly: "donotcontact", "dnc", "optedout" or "optout". So "Do Not
 * Contact", "dnc", " DNC ", "D.N.C." and "Do-Not-Contact" all match, as do
 * "Opted out", "Opt out" and "Opted-out" in any case or spacing, while
 * "Contacted", "DNC list" and "Unsubscribed" never do: the match is exact
 * after normalizing, never a substring. Non-string values are ignored, and
 * a non-array input never matches.
 *
 * Case: Margarita Romero (KYP) texted "Stop out" on Nov 26 2026 and carries
 * the tags "Opted out" and "Do Not Contact", but contacts.do_not_contact is
 * false and there is no sms_opt_outs row, so every outbound gate let her
 * through until the tag itself was honored.
 */
export function tagsHaveDncTag(tags: unknown): boolean {
  if (!Array.isArray(tags)) return false;
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    const normalized = tag.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (
      normalized === "donotcontact" ||
      normalized === "dnc" ||
      normalized === "optedout" ||
      normalized === "optout"
    )
      return true;
  }
  return false;
}

export type DoNotContactMatch = {
  blocked: boolean;
  /** Which signal did the work: the flag, the tag, or neither. */
  matchedBy: "flag" | "tag" | null;
};

/** Pure flag OR tag rule over matched contact rows: any matched row counts. */
export function contactDoNotContactMatch(rows: Record<string, unknown>[]): DoNotContactMatch {
  if (rows.some((row) => row.do_not_contact === true)) {
    return { blocked: true, matchedBy: "flag" };
  }
  if (rows.some((row) => tagsHaveDncTag(row.tags))) {
    return { blocked: true, matchedBy: "tag" };
  }
  return { blocked: false, matchedBy: null };
}

/**
 * True when this number, or a contact that lists it as an alias, is flagged
 * OR carries a DNC tag. Throws when the read fails so a caller can fail
 * closed instead of dialing. A non-dialable value is not flagged (there is
 * nothing to look up).
 */
export async function isContactDoNotContact(
  client: DoNotContactClient,
  businessId: string,
  phoneE164: string
): Promise<boolean> {
  return (await checkContactDoNotContact(client, businessId, phoneE164)).blocked;
}

/** Detail variant of {@link isContactDoNotContact}: which signal blocked. */
export async function checkContactDoNotContact(
  client: DoNotContactClient,
  businessId: string,
  phoneE164: string
): Promise<DoNotContactMatch> {
  const phone = phoneE164.trim();
  if (!isDialableE164(phone)) return { blocked: false, matchedBy: null };
  const { data, error } = (await client
    .from("contacts")
    .select("do_not_contact, tags")
    .eq("business_id", businessId)
    .or(contactMatchOr(phone))
    .limit(CONTACT_MATCH_LIMIT)) as DbResult;
  if (error) throw new Error(`do_not_contact lookup: ${error.message}`);
  return contactDoNotContactMatch(asRows(data));
}

/**
 * Email twin of {@link isContactDoNotContact}: true when the contact with
 * this address is flagged OR carries a DNC tag. Matches the `email` column
 * case-insensitively plus `customer_e164` rows keyed `email:<address>`; an
 * `email:`-keyed row always carries the address in its `email` column too,
 * so the ilike already covers those rows and the OR is belt and braces.
 * Throws when the read fails so a caller can fail closed. A bare string
 * with no @ is not a lookup (there is nothing to match). An address
 * `emailContactKey` refuses is blocked WITHOUT a lookup: it carries a
 * PostgREST filter metacharacter and cannot be matched safely.
 */
export async function isContactEmailDoNotContact(
  client: DoNotContactClient,
  businessId: string,
  email: string
): Promise<boolean> {
  return (await checkContactEmailDoNotContact(client, businessId, email)).blocked;
}

/** Detail variant of {@link isContactEmailDoNotContact}: which signal blocked. */
export async function checkContactEmailDoNotContact(
  client: DoNotContactClient,
  businessId: string,
  email: string
): Promise<DoNotContactMatch> {
  const address = email.trim().toLowerCase();
  if (!address.includes("@")) return { blocked: false, matchedBy: null };
  const key = emailContactKey(address);
  // A rejected key means the address carries a PostgREST filter
  // metacharacter (comma, parens, quote, asterisk) or is otherwise not a
  // contact-key address, so it cannot be looked up safely: `*` cannot be
  // escaped at all (PostgREST translates it to `%` before SQL sees it),
  // and `,` `(` `)` would split an .or() filter, letting the 8-row limit
  // return other contacts and miss the flagged row. Fail closed instead of
  // querying: the send is suppressed rather than risk matching the wrong
  // rows. Real addresses never fail this gate, so refusing costs nothing.
  // matchedBy is null: no flag or tag signal was read, the block is the
  // fail-closed verdict itself.
  if (!key) return { blocked: true, matchedBy: null };
  const orFilter = `email.ilike.${emailIlikePattern(address)},customer_e164.eq.${key}`;
  const { data, error } = (await client
    .from("contacts")
    .select("do_not_contact, tags")
    .eq("business_id", businessId)
    .or(orFilter)
    .limit(CONTACT_MATCH_LIMIT)) as DbResult;
  if (error) throw new Error(`do_not_contact email lookup: ${error.message}`);
  return contactDoNotContactMatch(asRows(data));
}

export type DoNotContactFlagView = {
  at: string | null;
  reason: string | null;
  quote: string | null;
  source: string | null;
  sourceId: string | null;
};

/** The flag as the contact page shows it, or null when it is off or unreadable. */
export async function readDoNotContactFlag(
  client: DoNotContactClient,
  businessId: string,
  phoneE164: string
): Promise<DoNotContactFlagView | null> {
  const phone = phoneE164.trim();
  if (!isDialableE164(phone)) return null;
  try {
    const { data, error } = (await client
      .from("contacts")
      .select(
        "do_not_contact, do_not_contact_at, do_not_contact_reason, do_not_contact_quote, do_not_contact_source, do_not_contact_source_id"
      )
      .eq("business_id", businessId)
      .or(contactMatchOr(phone))
      .limit(CONTACT_MATCH_LIMIT)) as DbResult;
    if (error) return null;
    const row = preferFlagged(asRows(data));
    if (!row || row.do_not_contact !== true) return null;
    const text = (value: unknown): string | null =>
      typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
    return {
      at: text(row.do_not_contact_at),
      reason: text(row.do_not_contact_reason),
      quote: text(row.do_not_contact_quote),
      source: text(row.do_not_contact_source),
      sourceId: text(row.do_not_contact_source_id)
    };
  } catch {
    return null;
  }
}

export type ApplyDoNotContactInput = {
  businessId: string;
  phoneE164: string;
  source: DoNotContactSource;
  sourceId: string;
  quote: string;
  reason: string;
  nowIso?: string;
};

export type ApplyDoNotContactResult =
  | {
      ok: true;
      already: boolean;
      phoneE164: string;
      displayName: string | null;
      contactId: string;
      canceledRuns: number;
      stoppedFlowNames: string[];
      runsSweepComplete: boolean;
      canceledScheduled: number;
      scheduledSweepComplete: boolean;
      unsubscribedProspects: number;
      prospectsSweepComplete: boolean;
      /** Follow-up tags stripped from the contact (original casing). */
      strippedTags: string[];
      /** False when the tag write failed; the flag itself still stands. */
      tagsSweepComplete: boolean;
    }
  | { ok: false; reason: "bad_phone" | "flag_write_failed" };

type ContactHit = {
  id: string;
  customer_e164: string;
  alias_e164s: string[];
  display_name: string | null;
  do_not_contact: boolean;
  tags: string[];
};

function identityNumbers(phone: string, contact: ContactHit | null): string[] {
  const raw = [
    phone,
    contact?.customer_e164 ?? "",
    ...(contact?.alias_e164s ?? [])
  ];
  return [...new Set(raw.map((n) => n.trim()).filter((n) => isDialableE164(n)))];
}

async function findContact(
  client: DoNotContactClient,
  businessId: string,
  phone: string
): Promise<ContactHit | null> {
  const { data, error } = (await client
    .from("contacts")
    .select("id, customer_e164, alias_e164s, display_name, do_not_contact, tags")
    .eq("business_id", businessId)
    .or(contactMatchOr(phone))
    .limit(CONTACT_MATCH_LIMIT)) as DbResult;
  if (error) throw new Error(`do_not_contact contact lookup: ${error.message}`);
  const row = preferFlagged(asRows(data));
  if (!row || typeof row.id !== "string") return null;
  return {
    id: row.id,
    customer_e164: typeof row.customer_e164 === "string" ? row.customer_e164 : phone,
    alias_e164s: Array.isArray(row.alias_e164s)
      ? row.alias_e164s.filter((n): n is string => typeof n === "string")
      : [],
    display_name: typeof row.display_name === "string" ? row.display_name : null,
    do_not_contact: row.do_not_contact === true,
    tags: Array.isArray(row.tags)
      ? row.tags.filter((t): t is string => typeof t === "string")
      : []
  };
}

function flagPatch(input: ApplyDoNotContactInput, nowIso: string): Record<string, unknown> {
  return {
    do_not_contact: true,
    do_not_contact_at: nowIso,
    do_not_contact_reason: input.reason.slice(0, 200),
    do_not_contact_quote: clipQuote(input.quote),
    do_not_contact_source: input.source,
    do_not_contact_source_id: input.sourceId.slice(0, 80),
    updated_at: nowIso
  };
}

async function writeFlag(
  client: DoNotContactClient,
  input: ApplyDoNotContactInput,
  contact: ContactHit | null,
  nowIso: string
): Promise<{ id: string; displayName: string | null } | null> {
  const patch = flagPatch(input, nowIso);
  if (contact) {
    const { data, error } = (await client
      .from("contacts")
      .update(patch)
      .eq("id", contact.id)
      .select("id")) as DbResult;
    if (error) return null;
    const row = asRows(data)[0];
    if (!row || typeof row.id !== "string") return null;
    return { id: row.id, displayName: contact.display_name };
  }
  const { data, error } = (await client
    .from("contacts")
    .insert({
      business_id: input.businessId,
      customer_e164: input.phoneE164,
      ...patch
    })
    .select("id")) as DbResult;
  if (error?.code === "23505") {
    const raced = await findContact(client, input.businessId, input.phoneE164);
    if (!raced) return null;
    return writeFlag(client, input, raced, nowIso);
  }
  if (error) return null;
  const row = asRows(data)[0];
  if (!row || typeof row.id !== "string") return null;
  return { id: row.id, displayName: null };
}

type PendingRun = {
  id: string;
  status: string;
  context: Record<string, unknown> | null;
  revision: number;
  flow_id: string | null;
};

async function cancelRuns(
  client: DoNotContactClient,
  businessId: string,
  numbers: string[],
  nowIso: string,
  quote: string
): Promise<{ canceled: number; names: string[]; complete: boolean }> {
  const match = numbers
    .flatMap((n) => [
      `context->trigger->>from.eq.${n}`,
      `context->vars->>lead_phone.eq.${n}`,
      `context->waiting_reply->>from.eq.${n}`,
      `context->waiting_call->>to.eq.${n}`
    ])
    .join(",");
  const { data, error } = (await client
    .from("ai_flow_runs")
    .select("id, status, context, revision, flow_id")
    .eq("business_id", businessId)
    .in("status", [...DO_NOT_CONTACT_STOPPABLE_STATUSES])
    .or(match)
    .limit(MAX_RUNS)) as DbResult;
  if (error) {
    console.error("do_not_contact run lookup", error.message);
    return { canceled: 0, names: [], complete: false };
  }
  const runs = asRows(data).flatMap((row): PendingRun[] => {
    if (typeof row.id !== "string" || typeof row.revision !== "number") return [];
    return [
      {
        id: row.id,
        status: typeof row.status === "string" ? row.status : "queued",
        context:
          row.context && typeof row.context === "object"
            ? (row.context as Record<string, unknown>)
            : null,
        revision: row.revision,
        flow_id: typeof row.flow_id === "string" ? row.flow_id : null
      }
    ];
  });
  const flowIds = [...new Set(runs.flatMap((run) => (run.flow_id ? [run.flow_id] : [])))];
  const names = new Map<string, string>();
  if (flowIds.length > 0) {
    const { data: flowRows, error: flowErr } = (await client
      .from("ai_flows")
      .select("id, name")
      .in("id", flowIds)
      .limit(MAX_RUNS)) as DbResult;
    if (flowErr) {
      console.error("do_not_contact flow names", flowErr.message);
    } else {
      for (const row of asRows(flowRows)) {
        if (typeof row.id === "string" && typeof row.name === "string" && row.name.trim()) {
          names.set(row.id, row.name.trim());
        }
      }
    }
  }
  let canceled = 0;
  let complete = true;
  const stopped: string[] = [];
  for (const run of runs) {
    const { data: updated, error: updErr } = (await client
      .from("ai_flow_runs")
      .update({
        status: "canceled",
        context: {
          ...(run.context ?? {}),
          canceled: {
            by: DO_NOT_CONTACT_SKIP_REASON,
            at: nowIso,
            from_status: run.status,
            quote
          }
        },
        claimed_at: null,
        respond_by_at: null,
        updated_at: nowIso
      })
      .eq("id", run.id)
      .eq("revision", run.revision)
      .in("status", [...DO_NOT_CONTACT_STOPPABLE_STATUSES])
      .select("id")) as DbResult;
    if (updErr) {
      console.error("do_not_contact run cancel", updErr.message);
      complete = false;
      continue;
    }
    if (asRows(updated).length > 0) {
      canceled += 1;
      const name = run.flow_id ? names.get(run.flow_id) : undefined;
      if (name && !stopped.includes(name)) stopped.push(name);
    }
  }
  return { canceled, names: stopped, complete };
}

async function cancelScheduled(
  client: DoNotContactClient,
  businessId: string,
  numbers: string[]
): Promise<{ canceled: number; complete: boolean }> {
  const { data, error } = (await client
    .from("scheduled_sms")
    .update({ status: "canceled", error: DO_NOT_CONTACT_SKIP_REASON })
    .eq("business_id", businessId)
    .in("to_e164", numbers)
    .eq("status", "pending")
    .select("id")) as DbResult;
  if (error) {
    console.error("do_not_contact scheduled sms", error.message);
    return { canceled: 0, complete: false };
  }
  return { canceled: asRows(data).length, complete: true };
}

async function unsubscribeProspects(
  client: DoNotContactClient,
  businessId: string,
  contactId: string,
  numbers: string[],
  nowIso: string
): Promise<{ count: number; complete: boolean }> {
  const patch = {
    status: "unsubscribed",
    status_detail: DO_NOT_CONTACT_SKIP_REASON,
    updated_at: nowIso
  };
  const statuses = [...DO_NOT_CONTACT_PROSPECT_STATUSES];
  let count = 0;
  let complete = true;
  const byContact = (await client
    .from("outreach_prospects")
    .update(patch)
    .eq("business_id", businessId)
    .eq("contact_id", contactId)
    .in("status", statuses)
    .select("id")) as DbResult;
  if (byContact.error) {
    console.error("do_not_contact prospects", byContact.error.message);
    complete = false;
  } else {
    count += asRows(byContact.data).length;
  }
  const byPhone = (await client
    .from("outreach_prospects")
    .update(patch)
    .eq("business_id", businessId)
    .in("phone", numbers)
    .in("status", statuses)
    .select("id")) as DbResult;
  if (byPhone.error) {
    console.error("do_not_contact prospect phones", byPhone.error.message);
    complete = false;
  } else {
    count += asRows(byPhone.data).length;
  }
  return { count, complete };
}

/**
 * Strip active-follow-up tags (Needs Follow Up, Engaged) from the contact,
 * preserving every unrelated tag. Case-insensitive on purpose: the board
 * writes "Needs Follow Up" and flows write "needs follow up" alike, and a
 * strip that misses a casing variant leaves the lead looking active. The
 * stripped names are returned in their stored casing so the owner alert
 * can name them: that return value is the provenance record, the row keeps
 * only the surviving tags. Idempotent: a contact with nothing to strip
 * costs no write. A failed write is reported, never thrown: the flag
 * already stands, and the lifecycle guard below refuses to re-add them.
 */
async function stripFollowUpTags(
  client: DoNotContactClient,
  contactId: string,
  currentTags: string[],
  nowIso: string
): Promise<{ stripped: string[]; complete: boolean }> {
  const strip = new Set(
    DO_NOT_CONTACT_STRIP_TAGS.map((tag) => tag.trim().toLowerCase())
  );
  const stripped: string[] = [];
  const next: string[] = [];
  for (const tag of currentTags) {
    if (strip.has(tag.trim().toLowerCase())) {
      if (!stripped.includes(tag)) stripped.push(tag);
    } else {
      next.push(tag);
    }
  }
  if (stripped.length === 0) return { stripped: [], complete: true };
  const { error } = (await client
    .from("contacts")
    .update({ tags: next, updated_at: nowIso })
    .eq("id", contactId)
    .select("id")) as DbResult;
  if (error) {
    console.error("do_not_contact tag strip", error.message);
    return { stripped: [], complete: false };
  }
  return { stripped, complete: true };
}

/**
 * Set the flag and stop follow-up work for this contact. Never throws for a
 * bad phone. A failed flag write returns ok: false and cancels nothing,
 * because the step skip would not see the flag. Cancel failures after a
 * successful flag are reported and do not roll the flag back.
 */
export async function applyDoNotContact(
  client: DoNotContactClient,
  input: ApplyDoNotContactInput
): Promise<ApplyDoNotContactResult> {
  const phone = input.phoneE164.trim();
  if (!isDialableE164(phone)) return { ok: false, reason: "bad_phone" };
  const nowIso = input.nowIso ?? new Date().toISOString();
  const normalized: ApplyDoNotContactInput = { ...input, phoneE164: phone };
  const contact = await findContact(client, input.businessId, phone);
  const written = await writeFlag(client, normalized, contact, nowIso);
  if (!written) return { ok: false, reason: "flag_write_failed" };
  const numbers = identityNumbers(phone, contact);
  const quote = clipQuote(input.quote);
  const tags = await stripFollowUpTags(client, written.id, contact?.tags ?? [], nowIso);
  const runs = await cancelRuns(client, input.businessId, numbers, nowIso, quote);
  const scheduled = await cancelScheduled(client, input.businessId, numbers);
  const prospects = await unsubscribeProspects(
    client,
    input.businessId,
    written.id,
    numbers,
    nowIso
  );
  return {
    ok: true,
    already: contact?.do_not_contact === true,
    phoneE164: phone,
    displayName: written.displayName,
    contactId: written.id,
    canceledRuns: runs.canceled,
    stoppedFlowNames: runs.names,
    runsSweepComplete: runs.complete,
    canceledScheduled: scheduled.canceled,
    scheduledSweepComplete: scheduled.complete,
    unsubscribedProspects: prospects.count,
    prospectsSweepComplete: prospects.complete,
    strippedTags: tags.stripped,
    tagsSweepComplete: tags.complete
  };
}

/**
 * Clear the flag. Does not touch ai_flow_runs, scheduled texts, or
 * prospects: cancelled follow-ups stay cancelled.
 */
export async function clearDoNotContact(
  client: DoNotContactClient,
  businessId: string,
  phoneE164: string,
  nowIso: string = new Date().toISOString()
): Promise<{ ok: true; cleared: boolean } | { ok: false; reason: "bad_phone" | "clear_failed" }> {
  const phone = phoneE164.trim();
  if (!isDialableE164(phone)) return { ok: false, reason: "bad_phone" };
  const { data, error } = (await client
    .from("contacts")
    .update({
      do_not_contact: false,
      do_not_contact_at: null,
      do_not_contact_reason: null,
      do_not_contact_quote: null,
      do_not_contact_source: null,
      do_not_contact_source_id: null,
      updated_at: nowIso
    })
    .eq("business_id", businessId)
    .eq("do_not_contact", true)
    .or(contactMatchOr(phone))
    .select("id")) as DbResult;
  if (error) return { ok: false, reason: "clear_failed" };
  return { ok: true, cleared: asRows(data).length > 0 };
}

export type DoNotContactPostResult =
  | "flagged"
  | "clear"
  | "failed"
  | "skipped"
  /** The review route settled it as wants-human, not-now, or no-reply: a decision, not a failure. */
  | "wants_human"
  | "not_now"
  | "no_reply"
  /** The review route could not settle it and a person must check: never opt out on this. */
  | "needs_review";

/**
 * The review route's maxDuration is 15s and the classifier aborts Gemini at
 * 8s. Wait a little past that so a real decision finishes, and so a hung
 * socket cannot hold the SMS worker or the STOP webhook open.
 */
const DO_NOT_CONTACT_REVIEW_TIMEOUT_MS = 20_000;

/** Ask the Next.js route to classify (or apply a known STOP) and notify. */
export async function postDoNotContactReview(args: {
  platformBaseUrl: string;
  bearer: string;
  body: Record<string, unknown>;
  fetchFn?: typeof fetch;
}): Promise<DoNotContactPostResult> {
  const base = args.platformBaseUrl.replace(/\/$/, "");
  if (!base || !args.bearer) return "skipped";
  const doFetch = args.fetchFn ?? fetch;
  try {
    const res = await doFetch(`${base}/api/internal/do-not-contact`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${args.bearer}`
      },
      body: JSON.stringify(args.body),
      signal: AbortSignal.timeout(DO_NOT_CONTACT_REVIEW_TIMEOUT_MS)
    });
    if (!res.ok) return "failed";
    const json = (await res.json()) as {
      ok?: unknown;
      data?: { flagged?: unknown; terminal?: unknown; reason?: unknown };
    };
    if (json.ok !== true) return "failed";
    if (json.data?.flagged === true) return "flagged";
    // The route's intent verdicts are decisions, not failures: a
    // wants_human / not_now / no_reply text must never fall through to a
    // local opt-out apply, and a needs_review text must never be opted out
    // on a regex hit alone. Surface them so the caller can honor them.
    const reason = typeof json.data?.reason === "string" ? json.data.reason : "";
    if (json.data?.terminal === true) {
      if (reason === "wants_human" || reason === "not_now" || reason === "no_reply") {
        return reason;
      }
      return "clear";
    }
    if (reason === "needs_review") return "needs_review";
    // A 200 with flagged false is a real "not a stop" only when the route
    // settled it (terminal true, or an older body that omits terminal).
    // model_failed and flag_write_failed return flagged false AND terminal
    // false. Those must retry. Treating them as "clear" let the coworker
    // reply anyway.
    if (json.data?.terminal === false) return "failed";
    return "clear";
  } catch {
    return "failed";
  }
}

/**
 * The same post, retried on transport or route failures. "failed" is the
 * only retryable outcome: "flagged" and "clear" are decisions (a "clear"
 * after an explicit stop means the classifier disagreed, which the caller
 * resolves with the deterministic local apply, not with another identical
 * call), and "skipped" means the route is not configured, which a retry
 * cannot fix. A caller that needs to know whether the review ran at all
 * must inspect the returned status, never assume a post happened: the old
 * sms-inbound-worker call ignored it entirely, which is how a failed
 * review still produced a "removed you" reply.
 */
export async function postDoNotContactReviewWithRetry(args: {
  platformBaseUrl: string;
  bearer: string;
  body: Record<string, unknown>;
  fetchFn?: typeof fetch;
  /** Attempts including the first. Defaults to 3. */
  attempts?: number;
  /** Delay between attempts in milliseconds. Defaults to 250. */
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<DoNotContactPostResult> {
  const attempts = Math.max(1, args.attempts ?? 3);
  const delayMs = Math.max(0, args.delayMs ?? 250);
  const sleep =
    args.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let last: DoNotContactPostResult = "failed";
  for (let attempt = 0; attempt < attempts; attempt++) {
    last = await postDoNotContactReview(args);
    if (last !== "failed") return last;
    if (attempt < attempts - 1 && delayMs > 0) await sleep(delayMs);
  }
  return last;
}

/**
 * Dashboard owner notice for a stop the webhook or a flow applied locally
 * (the review route could not be reached, or the flow classified it
 * itself). Same kind and summary shape as the review route's owner alert,
 * so the owner sees the stop in the dashboard either way. The payload
 * source defaults to "sms_stop" for the webhook path; a flow opt-out
 * passes "sms", matching the source it applied the flag under.
 */
export async function insertDashboardNotice(
  client: DoNotContactClient,
  input: {
    businessId: string;
    phoneE164: string;
    contactName: string | null;
    quote: string;
    summary: string;
    stoppedFlowNames: string[];
    source?: string;
  }
): Promise<void> {
  const { error } = (await client.from("notifications").insert({
    business_id: input.businessId,
    delivery_channel: "dashboard",
    status: "sent",
    kind: DO_NOT_CONTACT_KIND,
    summary: input.summary,
    payload: {
      summary: input.summary,
      quote: input.quote,
      contact_name: input.contactName,
      contact_e164: input.phoneE164,
      about_e164: input.phoneE164,
      stopped_flows: input.stoppedFlowNames,
      source: input.source ?? "sms_stop"
    }
  })) as DbResult;
  if (error) console.error("do_not_contact dashboard notice", error.message);
}

/** Dashboard owner alert for an inbound intent that is not an opt out. */
export const INBOUND_INTENT_REVIEW_KIND = "inbound_intent_review";

/**
 * The dashboard row that marks a contact as needing review and alerts the
 * owner when the platform route could not be reached (or the caller never
 * posts to it). The wording never says the contact asked not to be
 * contacted: a wants_human text is the opposite. Best-effort: a failed
 * insert only loses the dashboard row, the telemetry call beside it still
 * records the decision.
 */
export async function insertInboundIntentNotice(args: {
  client: DoNotContactClient;
  businessId: string;
  phoneE164: string;
  contactName: string | null;
  quote: string;
  summary: string;
  intent: InboundIntentAction;
  sourceId: string;
}): Promise<void> {
  const { error } = (await args.client.from("notifications").insert({
    business_id: args.businessId,
    delivery_channel: "dashboard",
    status: "sent",
    kind: INBOUND_INTENT_REVIEW_KIND,
    summary: args.summary,
    payload: {
      summary: args.summary,
      quote: args.quote,
      contact_name: args.contactName,
      contact_e164: args.phoneE164,
      about_e164: args.phoneE164,
      intent: args.intent,
      source: "inbound_intent",
      source_id: args.sourceId
    }
  })) as DbResult;
  if (error) console.error("inbound intent dashboard notice", error.message);
}

export type InboundIntentRouteResult = {
  intent: InboundIntentAction;
  confidence: number;
  quote: string | null;
  source: string;
};

/**
 * Read-only intent verdict from the platform route, for edge callers that
 * cannot run the classifier themselves (the flow classify step). Returns
 * null when the route cannot be reached or answers nonsense: the caller
 * falls back to the deterministic fast path and never writes an opt out
 * on a missing verdict.
 */
export async function resolveInboundIntent(args: {
  platformBaseUrl: string;
  bearer: string;
  businessId: string;
  text: string;
  sourceId?: string;
  fetchFn?: typeof fetch;
}): Promise<InboundIntentRouteResult | null> {
  const base = args.platformBaseUrl.replace(/\/$/, "");
  if (!base || !args.bearer) return null;
  const doFetch = args.fetchFn ?? fetch;
  try {
    const res = await doFetch(`${base}/api/internal/inbound-intent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${args.bearer}`
      },
      body: JSON.stringify({
        businessId: args.businessId,
        text: args.text,
        ...(args.sourceId ? { sourceId: args.sourceId } : {})
      }),
      signal: AbortSignal.timeout(12_000)
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { ok?: unknown; data?: unknown };
    if (json.ok !== true || !json.data || typeof json.data !== "object") return null;
    const data = json.data as Record<string, unknown>;
    // The route carries the decided action (including needs_review) in
    // `action`; `intent` maps needs_review to "other" for flow branching,
    // so read the action first and fall back to the intent.
    const action = data.action;
    const intent = typeof action === "string" ? action : data.intent;
    if (typeof intent !== "string") return null;
    if (
      intent !== "needs_review" &&
      !(INBOUND_INTENT_LABELS as string[]).includes(intent)
    ) {
      return null;
    }
    return {
      intent: intent as InboundIntentAction,
      confidence: typeof data.confidence === "number" ? data.confidence : 0,
      quote: typeof data.quote === "string" ? data.quote : null,
      source: typeof data.source === "string" ? data.source : "route"
    };
  } catch {
    return null;
  }
}

/**
 * STOP keyword path. Prefer the Next route so the owner is alerted on every
 * channel they have on. If that route cannot be reached, still set the flag
 * and cancel follow-ups here, and leave a dashboard row so the undo is visible.
 *
 * The route settles the intent first: a wants_human, not_now, no_reply, or
 * needs_review verdict returns "not_a_stop" and nothing is written here,
 * neither the carrier opt-out (written by the caller) nor the flag. The
 * caller must check for that outcome BEFORE writing sms_opt_out. A failed
 * or skipped post behaves as today (local apply), unless the text mentions
 * a person, human, real agent, or "call anytime": then the model verdict
 * is the only thing that could clear the regex hit, and without it the
 * text is never opted out on a regex hit alone.
 */
export async function ensureStopIsDoNotContact(args: {
  client: DoNotContactClient;
  platformBaseUrl: string;
  bearer: string;
  businessId: string;
  fromE164: string;
  sourceId: string;
  keyword: string;
  fetchFn?: typeof fetch;
}): Promise<"remote" | "local" | "local_failed" | "not_a_stop"> {
  const posted = await postDoNotContactReviewWithRetry({
    platformBaseUrl: args.platformBaseUrl,
    bearer: args.bearer,
    fetchFn: args.fetchFn,
    body: {
      source: "sms_stop",
      businessId: args.businessId,
      fromE164: args.fromE164,
      message: args.keyword,
      sourceId: args.sourceId
    }
  });
  if (
    posted === "wants_human" ||
    posted === "not_now" ||
    posted === "no_reply" ||
    posted === "needs_review"
  ) {
    return "not_a_stop";
  }
  // "clear" on a STOP is a failed apply (the route only returns flagged:false
  // when the flag was not written). Fall through and set it here.
  if (posted === "flagged") return "remote";
  if ((posted === "failed" || posted === "skipped") && mentionsHumanPreference(args.keyword)) {
    return "not_a_stop";
  }
  try {
    const applied = await applyDoNotContact(args.client, {
      businessId: args.businessId,
      phoneE164: args.fromE164,
      source: "sms_stop",
      sourceId: args.sourceId,
      quote: args.keyword,
      reason: "texted STOP"
    });
    if (!applied.ok) return "local_failed";
    if (!applied.already) {
      const who = applied.displayName?.trim() || applied.phoneE164;
      await insertDashboardNotice(args.client, {
        businessId: args.businessId,
        phoneE164: applied.phoneE164,
        contactName: applied.displayName,
        quote: clipQuote(args.keyword),
        stoppedFlowNames: applied.stoppedFlowNames,
        summary: `${who} asked not to be contacted (${clipQuote(args.keyword)})`
      });
    }
    return "local";
  } catch (err) {
    console.error(
      "do_not_contact local stop",
      err instanceof Error ? err.message : String(err)
    );
    return "local_failed";
  }
}
