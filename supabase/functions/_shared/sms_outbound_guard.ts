/**
 * One rule for the STOP / ALTO line, and a refusal for a cut-off text.
 *
 * The opt-out footer goes on the first lead-facing outbound in a thread and
 * is not repeated on later texts. AiFlow sends, assistant replies, warm-call
 * follow-ups, and model-written scheduled texts all call `guardLeadOutboundSms`.
 * STOP / HELP / START keyword replies do not: those catalog bodies already
 * say how to opt out, and rewriting them would break the carrier contract.
 *
 * A text that is clearly unfinished (the Nov 2026 HQ follow-ups ended
 * "my call went" and "I am", then the footer was glued on) is refused.
 * Callers regenerate or fall back, and they log a warn. A control token
 * such as "Y" is left exactly as written: appending a sentence there is
 * what broke partner replies that expect the literal body.
 */

import {
  bodyHasOptOutInstruction,
  ensureStopLanguage,
  splitTrailingOptOut,
  stopSuffixForLocale
} from "./ai_flows/compliance.ts";

export { bodyHasOptOutInstruction };
import { edgeIsVpsReadMode, edgeReadMovedRowsOrNull } from "./residency.ts";
import { rewriteUnbackedEmailClaim } from "./conversation_guards.ts";
import { e164LookupValues } from "./normalize_e164.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

/**
 * Words that cannot finish a sentence. The two HQ follow-ups ended on
 * "went" and "am" with no object, then "Reply STOP to opt out." was appended.
 */
/**
 * Copulas and the verb from the HQ clip. Prepositions and pronouns are
 * absent on purpose: "Count me in", "thank you", and "see you then" are
 * finished texts, and refusing them would fail the AiFlow step.
 * The two real failures ended on "went" and "am", with no closing punctuation.
 */
const DANGLING_LAST_WORD = new Set([
  "am",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "im",
  "i'm",
  "went",
  "gonna"
]);

/**
 * A partner control token ("Y", "1", "OK"). Not a sentence, so no footer.
 * A short greeting is not one of these: "Hi", "Yes", and "Sure" are real
 * first texts and still need the opt-out line.
 */
export function isSmsControlToken(body: string): boolean {
  const text = body.trim();
  if (!text || /\s/.test(text)) return false;
  if (/^\d{1,6}$/.test(text)) return true;
  if (/^[A-Za-z]$/.test(text)) return true;
  return /^ok$/i.test(text);
}

/**
 * Phrases that already told the recipient how to opt out. The lead footer is
 * "Reply STOP" or "Responde ALTO". Spanish HELP and START catalog replies say
 * "Responda STOP para cancelar." instead, and that still counts: the next
 * text in the thread must not add a second line.
 */
const OPT_OUT_HISTORY_PHRASES = ["Reply STOP", "Responde ALTO", "Responda STOP", "Responde STOP"] as const;

/** Drop one trailing opt-out sentence, English or Spanish. The words in the middle stay. */
export function stripTrailingOptOutFooter(body: string): string {
  let text = body.trim();
  let previous = "";
  while (text && text !== previous) {
    previous = text;
    text = splitTrailingOptOut(text)?.content.trim() ?? text;
  }
  return text;
}

/**
 * Why a body must not be sent, or null when it is safe.
 *
 * A trailing opt-out sentence is removed first. The HQ bugs ended with a
 * period only because the footer is itself a sentence, so judging the
 * glued string would have called them complete.
 * A trailing ellipsis is a deliberate cut marker from `truncateAtWord`, not
 * a mid-word crash, so it is allowed.
 */
export function smsBodyIncompleteReason(body: string): string | null {
  const content = stripTrailingOptOutFooter(body);
  if (!content) return "empty";
  if (isSmsControlToken(content)) return null;
  if (/(?:\.{3}|…)\s*$/.test(content)) return null;
  if (/[,:;]\s*$/.test(content) || /(?:\s|^)[-]\s*$/.test(content)) return "dangling_punctuation";
  if (/[.!?]["')\]]*\s*$/.test(content)) return null;
  const last = content.trim().split(/\s+/).pop() as string;
  const word = last.replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, "").toLowerCase();
  if (word && DANGLING_LAST_WORD.has(word)) return "dangling_word";
  return null;
}

/**
 * Physical-presence claims (KYP Ads / Maryam, 2026-11-26): the assistant
 * told a lead "You bet, Maryam. He is heading over now." for a remote
 * agency with no booking and no visit. The prompt line
 * (SMS_NO_PHYSICAL_PRESENCE_LINE) is the primary fix; this is the
 * deterministic backstop at send time.
 *
 * A claim is a person subject (the owner, a teammate, the assistant
 * itself) plus a motion or arrival predicate. Subject-anchored patterns
 * keep the auxiliary tight, so a negation breaks the match by
 * construction ("is not heading over", "will not be there" never
 * match). The one bare motion phrase ("waiting outside") can only be a
 * person, so it checks the words just before the match for a negation.
 * "Will be there" and "arriving" are ambiguous with virtual presence
 * ("on the Zoom call"), so those also check the words around the match
 * for a call context. "Will be there", "will be over", and "going to be
 * there" also need a time or place cue ("at 3", "tomorrow", "in 20
 * minutes", "today", "there", "to your", "shortly", "soon"): "We'll be
 * there for you whenever you need us" is reassurance, not a visit.
 * "Outside" needs an allowed follower (your, the door, the house, the
 * building, the gate, the front, now, right now, or end of sentence):
 * "outside our hours" is a schedule, not a visit. "Over budget / the
 * quote / $" is a cost statement, not a visit. A thing as subject
 * ("your proposal is on the way", "the market is heading over $500k")
 * never matches: the subject must be a person.
 *
 * The subject group is built per call: generic person subjects plus the
 * owner and team first names the caller supplies. A bare first name only
 * counts when supplied, so the guard works for every tenant instead of
 * hardcoding one owner's name.
 */
type PresencePattern = {
  /** Regex source with {S} for the person-subject group. */
  src: string;
  /** Motion phrase with no subject: needs the negation lookbehind. */
  bare?: boolean;
  /** "Will be there" / "arriving" also describe a phone or video call. */
  virtualAmbiguous?: boolean;
  /** "Will be there" needs a time or place cue in the sentence. */
  needsTimePlaceCue?: boolean;
  /** "Outside" needs an allowed follower after it (brief 4, fix 3). */
  outsideFollower?: boolean;
};

/** Person subjects that need no name list: anyone, the team, a role. */
const GENERIC_PERSON_SUBJECTS = [
  "someone",
  "somebody",
  "our team",
  "the team",
  "a teammate",
  "our tech",
  "technician",
  "rep",
  "agent",
  "crew",
  "driver",
  "the owner"
] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The person-subject alternation: pronouns, generic subjects, supplied names. */
function presenceSubjectGroup(personNames: string[] = []): string {
  const names = personNames
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0 && /^[a-z][a-z'-]*$/.test(name))
    .map(escapeRegExp);
  const subjects = ["he", "she", "they", "i", "we", ...GENERIC_PERSON_SUBJECTS, ...names];
  return `(?:${subjects.join("|")})`;
}

const PHYSICAL_PRESENCE_PATTERNS: PresencePattern[] = [
  // Every pattern but one is subject-anchored on purpose: a bare motion
  // phrase also matches a thing ("the market is heading over $500k",
  // "your proposal is on the way to your inbox"), so the subject must be
  // a person. "Waiting outside" is the one bare phrase: nothing but a
  // person waits outside, so it keeps the negation lookbehind instead.
  { src: "\\b{S}\\b\\s*(is|'s|are|'re|am|'m|will|'ll)\\s+heading over\\b" },
  { src: "\\b{S}\\b\\s*(will|'ll|can|could)\\s+head over\\b(?! heels)" },
  { src: "\\bwaiting outside\\b", bare: true, outsideFollower: true },
  {
    src: "\\b{S}\\b\\s*(is|'s|are|'re|am|'m|will be|'ll be|was|were)\\s+on\\s+(the|his|her|their|my|our)\\s+way\\b"
  },
  {
    src: "\\b{S}\\b\\s*(is|'s|are|'re|am|'m|will|'ll)\\s+coming\\s+(over|by)\\b"
  },
  {
    src: "\\b{S}\\b\\s*(is|'s|are|'re|am|'m|will|'ll)\\s+coming\\s+to\\s+(your|the)\\s+(house|place|home|office)\\b"
  },
  { src: "\\b(i|we)\\b\\s*(will|'ll)\\s+come\\s+(by|over)\\b" },
  {
    src: "\\b{S}\\b\\s*(will|'ll)\\s+be\\s+there\\b",
    virtualAmbiguous: true,
    needsTimePlaceCue: true
  },
  {
    src: "\\b{S}\\b\\s*(am|'m|is|'s|are|'re)\\s+going to be there\\b",
    virtualAmbiguous: true,
    needsTimePlaceCue: true
  },
  {
    src: "\\b{S}\\b\\s*(will|'ll)\\s+be\\s+over\\b",
    needsTimePlaceCue: true
  },
  {
    src: "\\b{S}\\b\\s*(is|'s|are|'re|am|'m)\\s+(waiting\\s+)?outside\\b",
    outsideFollower: true
  },
  {
    src: "\\b{S}\\b\\s*(is|'s|are|'re|am|'m|will|'ll|has|have)\\s+(arriving|arrived)\\b",
    virtualAmbiguous: true
  },
  {
    src: "\\b{S}\\b\\s*(will|'ll|can|could)\\s+(drop|stop|swing|come)\\s+by\\b"
  },
  { src: "\\b{S}\\b\\s*(will|'ll)\\s+be\\s+right\\s+over\\b" },
  { src: "\\b{S}\\b\\s*(is|'s|are|'re|am|'m)\\s+right\\s+over\\b" },
  {
    src: "\\b{S}\\b\\s*(will|'ll)\\s+be\\s+at\\s+(your|the)\\s+(office|house|place|home)\\b"
  }
];

/**
 * A negation that governs a bare phrase ("I'm not stepping in",
 * "Don't expect a call", "I won't expect", "Amy is not waiting
 * outside"): the negation word is the last word before the phrase, with
 * the subject and auxiliary before it, or it is followed only by filler
 * words before the phrase: the subject "one" ("no one is waiting
 * outside"), a temporal ("no longer", "not currently", "not yet"), an
 * intensifier ("not really", "not actually"), a quantifier ("no more"),
 * or a copula/auxiliary ("no one is", "no one will be"). "Just" and
 * "only" are deliberately not fillers: "not just waiting outside" means
 * the person IS waiting outside. A courtesy "no" ("No worries", "No
 * problem", "No rush") never matches, because it is followed by a word
 * that is not a filler, so the filler run cannot reach the phrase; a
 * "no" set off by a comma ("No, Amy is waiting outside") never matches
 * either. Used by the call-claim bare patterns and by the presence
 * guard's bare "waiting outside" pattern.
 */
const GOVERNED_NEGATION_BEFORE =
  /(?:^|\s)(?:not|never|nobody|none|no|do not|will not|cannot|\w+n't)(?:\s+(?:one|longer|currently|really|actually|even|still|any|more|yet|ever|right|now|is|are|am|was|were|be|been|being|will|would|can|could|do|does|did|have|has|had))*\s*$/;
const VIRTUAL_CONTEXT = /\b(zoom|video call|on the (phone|call)|virtually)\b/;
/**
 * A time or place cue for "will be there" / "will be over" / "going to
 * be there": at a time or place, in N minutes, tomorrow, today, there, to
 * your, shortly, soon (brief 4, fix 4). Checked against the sentence with
 * the matched span removed, so the "there" in "be there" cannot count as
 * its own cue.
 */
const TIME_PLACE_CUE =
  /\b(?:at\s+(?:\d|your\s+(?:office|house|place|home)|the\s+(?:office|house|place|home))|in\s+\d+\s+minutes?|tomorrow\b|today\b|there\b|to\s+your\b|shortly\b|soon\b)/;
/**
 * What may follow "outside" (brief 4, fix 3; brief 6 adds "right now"):
 * your, the door, the house, the building, the gate, the front, now,
 * right now, or the end of the sentence (a comma is a clause boundary,
 * so "waiting outside, come to the door" still counts). "Outside of",
 * "outside our/the (hours, scope, area, budget)" never count.
 */
const OUTSIDE_FOLLOWER =
  /^\s*(?:[,;]|$|your\b|the\s+(?:door|house|building|gate|front)\b|(?:right\s+)?now\b)/;
/**
 * "Over budget / over the quote / over $" is a cost statement, not a
 * visit (brief 4, fix 4). Checked right after a match ending in "over".
 */
const OVER_COST_FOLLOWER = /^\s*(?:budget\b|the\s+quote\b|\$)/;
const LOOKAROUND_CHARS = 30;

/** Reason a body claims a physical visit, or null when it makes none. */
export function smsBodyPhysicalPresenceClaim(
  body: string,
  opts?: { personNames?: string[] }
): string | null {
  const text = body.replace(/['’]/g, "'").toLowerCase();
  const subject = presenceSubjectGroup(opts?.personNames);
  const compiled = PHYSICAL_PRESENCE_PATTERNS.map((pattern) => ({
    ...pattern,
    re: new RegExp(pattern.src.replaceAll("{S}", () => subject))
  }));
  const sentences = text.split(/[.!?\n]+/).filter((part) => part.trim().length > 0);
  for (const sentence of sentences) {
    for (const { re, bare, virtualAmbiguous, needsTimePlaceCue, outsideFollower } of compiled) {
      const match = re.exec(sentence);
      if (!match || match.index === undefined) continue;
      const after = sentence.slice(match.index + match[0].length);
      if (bare) {
        const before = sentence.slice(Math.max(0, match.index - LOOKAROUND_CHARS), match.index);
        if (GOVERNED_NEGATION_BEFORE.test(before)) continue;
      }
      if (virtualAmbiguous) {
        const around = sentence.slice(
          Math.max(0, match.index - LOOKAROUND_CHARS),
          match.index + match[0].length + LOOKAROUND_CHARS
        );
        if (VIRTUAL_CONTEXT.test(around)) continue;
      }
      // "Over budget / the quote / $" is a cost statement, not a visit.
      if (/over$/.test(match[0]) && OVER_COST_FOLLOWER.test(after)) continue;
      if (outsideFollower && !OUTSIDE_FOLLOWER.test(after)) continue;
      if (needsTimePlaceCue) {
        // The cue is read from the sentence with the matched span
        // removed, so the "there" in "be there" cannot count as its own
        // cue ("We'll be there" alone is reassurance, not a visit).
        const withoutMatch = `${sentence.slice(0, match.index)} ${after}`;
        if (!TIME_PLACE_CUE.test(withoutMatch)) continue;
      }
      return "physical_presence_claim";
    }
  }
  return null;
}

/**
 * Call claims (Joseph Fellenz, Amy Laidlaw, 2026-12-03): after Joseph
 * texted "No response?" the coworker told him Amy was "stepping in right
 * now to give you a call directly". No platform call to him was placed or
 * scheduled at that time. The prompt line (SMS_NO_CALL_CLAIM_LINE) is the
 * primary fix; this is the deterministic backstop at send time.
 *
 * A claim is a person subject (the owner, a teammate, the assistant
 * itself) plus a call verb, or one of two bare shapes that can only be a
 * call promise ("stepping in ... to give you a call", "expect a call
 * from"). The subject group is the same person-subject alternation as the
 * presence guard, plus the owner and team first names the caller
 * supplies. A short bridge (up to three words, "from the team") may sit
 * between the subject and the auxiliary, so "Someone from the team will
 * call you" still matches. A negation breaks the match by construction
 * ("will not call", "won't call" never match the auxiliary). A question
 * is never a promise ("Will Amy call you?" is skipped on its "?"), and a
 * request, invitation, or direction to call ("Please call me", "Call us
 * at ...", "Give me a call", "You can call Amy") never matches: the
 * recipient ("you") is not a person subject, and "give ME a call" is not
 * "give YOU a call". "Call is scheduled" is deliberately NOT matched:
 * a noun phrase about a scheduled call is ambiguous with a booking the
 * guard cannot see here.
 */
type CallClaimPattern = {
  /** Regex source with {S} for the person-subject group. */
  src: string;
  /** Bare phrase with no subject: needs the negation lookbehind. */
  bare?: boolean;
};

const CALL_CLAIM_PATTERNS: CallClaimPattern[] = [
  // "I will call you", "Amy will call you", "Someone from the team will
  // call you", "I'll call you back", "We can call you". The object must
  // be the lead (you/him/her/them, or call back): "I can call the
  // vendor" and "Amy will call the supplier" are not promises to the
  // lead (lupe c7AY61D).
  { src: "\\b{S}\\b(?:\\s+[a-z'-]+){0,3}?\\s*(will|'ll|can)\\s+call\\s+(you|him|her|them|back)\\b" },
  // "He is calling you right now." Same object rule.
  {
    src: "\\b{S}\\b(?:\\s+[a-z'-]+){0,3}?\\s*(is|'s|are|'re|am|'m)\\s+calling\\s+(you|him|her|them|back)\\b"
  },
  // "I am going to call you." Same object rule.
  {
    src: "\\b{S}\\b(?:\\s+[a-z'-]+){0,3}?\\s*(is|'s|are|'re|am|'m)\\s+going to call\\s+(you|him|her|them|back)\\b"
  },
  // "We will give you a call tomorrow.", "Amy will give you a call."
  {
    src: "\\b{S}\\b(?:\\s+[a-z'-]+){0,3}?\\s*(will|'ll|can)\\s+give\\s+(you|him|her|them)\\s+a call\\b"
  },
  // "She is going to give you a call.", "He is about to give you a call."
  {
    src: "\\b{S}\\b(?:\\s+[a-z'-]+){0,3}?\\s*(is|'s|are|'re|am|'m)\\s+(going to|about to)\\s+give\\s+(you|him|her|them)\\s+a call\\b"
  },
  // "She is giving you a call right now."
  {
    src: "\\b{S}\\b(?:\\s+[a-z'-]+){0,3}?\\s*(is|'s|are|'re|am|'m)\\s+giving\\s+(you|him|her|them)\\s+a call\\b"
  },
  // "I called you earlier today.", "We tried calling you this morning."
  // Same object rule: "I called the vendor" is not a call to the lead.
  { src: "\\b{S}\\b\\s+(called|tried calling|tried to call)\\s+(you|him|her|them|back)\\b" },
  // Bare: the Joseph line. "Amy is stepping in right now to give you a
  // call directly." No subject is needed: stepping in to give a call can
  // only be a person about to call. A negation just before the match
  // breaks it ("I'm not stepping in to give you a call").
  {
    src: "\\bstepping in\\b[^.!?\\n]{0,80}\\bgive\\s+(you|him|her|them)\\s+a call\\b",
    bare: true
  },
  // Bare: "Expect a call from Amy tomorrow." The "from" names the caller,
  // so no subject is needed. A negation just before the match breaks it
  // ("Don't expect a call from us").
  { src: "\\bexpect\\s+(a\\s+)?call\\s+from\\b", bare: true }
];

/**
 * A conditional offer ("We can call you if you'd like") is not a
 * promise: the lead has not agreed to be called. Checked per sentence,
 * so an unconditional promise in another sentence still matches.
 */
const CONDITIONAL_OFFER =
  /\bif\s+(you'?d?\s+like|you\s+would\s+like|you\s+(want|like)|that\s+works|you'?re\s+interested|it\s+works)\b/;

/** Reason a body claims a call happened, is happening, or will happen, or null. */
export function smsBodyCallClaim(
  body: string,
  opts?: { personNames?: string[] }
): string | null {
  const text = body.replace(/['’]/g, "'").toLowerCase();
  const subject = presenceSubjectGroup(opts?.personNames);
  const compiled = CALL_CLAIM_PATTERNS.map((pattern) => ({
    ...pattern,
    re: new RegExp(pattern.src.replaceAll("{S}", () => subject))
  }));
  // Keep the sentence terminator: a question ("Will Amy call you?") is a
  // question, not a promise, and is skipped on its "?".
  const sentences = text.match(/[^.!?\n]+[.!?]?/g) ?? [];
  for (const sentence of sentences) {
    if (sentence.trimEnd().endsWith("?")) continue;
    if (CONDITIONAL_OFFER.test(sentence)) continue;
    for (const { re, bare } of compiled) {
      const match = re.exec(sentence);
      if (!match || match.index === undefined) continue;
      if (bare) {
        // The bare patterns have no auxiliary to break on, so they need
        // a negation check. Only a negation that directly governs the
        // phrase counts ("Don't expect a call from us", "I'm not stepping
        // in..."): a courtesy "no" ("No worries, Amy is stepping in...")
        // must not suppress the claim.
        const before = sentence.slice(Math.max(0, match.index - LOOKAROUND_CHARS), match.index);
        if (GOVERNED_NEGATION_BEFORE.test(before)) continue;
      }
      return "call_claim";
    }
  }
  return null;
}

/** Minutes after a call record or dial during which it still backs a call claim. */
export const CALL_CLAIM_RECENT_MINUTES = 60;

/**
 * Whether the lead's own message this turn explicitly asks the business
 * to call them ("Can you call me at 3pm?", "Please call me", "I need a
 * call"). A request is backing for the promise that answers it (lupe
 * c7AYxbn, Dec 6 2026): a first-time "I'll call you at 3pm" has no
 * agreed-callback to-do yet, because reportAgreedCallback only runs
 * after delivery, so without this the reply is refused, retried, and
 * dead-lettered and the lead gets no reply at all.
 *
 * Sentence-level, like smsBodyCallClaim. A sentence is skipped when the
 * lead refuses calls ("Don't call me") or says they will call the
 * business ("I'll call you at 3pm", "I will call you again when I'm
 * ready", "I'll call back"): the lead calling us is not a request for
 * us to call them, and neither is refusing a callback ("no callback",
 * "don't callback", "I don't want a callback").
 * A question still counts ("Will you call me?"): it asks for a call.
 * "Call me later" counts: it asks for a future call.
 */
const LEAD_CALL_REQUEST_RES: RegExp[] = [
  /\bcall me\b/,
  /\bgive me a call\b/,
  /\bi (need|want) (a )?call\b/,
  /\bcall\s?back\b/,
  /\bcallback\b/
];

const LEAD_CALL_EXCLUSION_RES: RegExp[] = [
  /\b(don'?t|do not|never)\s+call\b/,
  /\bstop\s+calling\b/,
  /\b(i'?ll|i will|i can|i'?m going to)\s+call (you|them|him|her)\b/,
  // The lead calling us back is not asking us to call them ("I'll call
  // back", "I'll callback"), and neither is refusing a callback ("no
  // callback", "don't callback", "I don't want a callback") in either
  // spelling: the exclusions use call\s?back, like the request patterns.
  /\b(i'?ll|i will|i can|i'?m going to)\s+call\s+back\b/,
  /\b(i'?ll|i will|i can|i'?m going to)\s+callback\b/,
  /\bno\s+call\s?back\b/,
  /\b(don'?t|do not|never)\s+(want\s+(a\s+)?)?call\s?back\b/
];

export function leadAskedForCall(text: string): boolean {
  const normalized = text.replace(/['’]/g, "'").toLowerCase();
  const sentences = normalized.match(/[^.!?\n]+[.!?]?/g) ?? [];
  for (const sentence of sentences) {
    if (LEAD_CALL_EXCLUSION_RES.some((re) => re.test(sentence))) continue;
    if (LEAD_CALL_REQUEST_RES.some((re) => re.test(sentence))) return true;
  }
  return false;
}

/** Statuses on voice_outbound_dial_log that mean "we rang" (see call_guards.ts). */
const CALL_CLAIM_DIAL_STATUSES = ["placed", "failed"] as const;

type CallClaimRows = { data: unknown; error: { message: string } | null };

function callClaimRows(result: CallClaimRows): unknown[] {
  if (result.error || result.data == null) return [];
  return Array.isArray(result.data) ? result.data : [result.data];
}

/**
 * A real call record for this contact: a transcript row that is still in
 * progress, or one created inside the just-placed window. Both call tables
 * are residency-moved, so a vps tenant is read from the box (same shape as
 * contact_context.ts). Fail-closed: any read failure or a null box read
 * means "no backing found", and the caller falls through to the next arm.
 */
async function hasRecentCallRecord(
  db: Db,
  businessId: string,
  contactE164: string
): Promise<boolean> {
  const sinceIso = new Date(Date.now() - CALL_CLAIM_RECENT_MINUTES * 60_000).toISOString();
  const numbers = e164LookupValues(contactE164);
  try {
    if (await edgeIsVpsReadMode(db, businessId)) {
      const rows = await edgeReadMovedRowsOrNull<{ id?: string }>(db, businessId, {
        table: "voice_call_transcripts",
        columns: ["id"],
        filters: [
          { column: "business_id", op: "eq", value: businessId },
          { column: "caller_e164", op: "in", value: numbers },
          { column: "deleted_at", op: "is", value: null },
          {
            or: [
              [{ column: "status", op: "eq", value: "in_progress" }],
              [{ column: "created_at", op: "gte", value: sinceIso }]
            ]
          }
        ],
        limit: 1
      });
      return rows !== null && rows.length > 0;
    }
    const result = (await db
      .from("voice_call_transcripts")
      .select("id")
      .eq("business_id", businessId)
      .in("caller_e164", numbers)
      .is("deleted_at", null)
      // The ISO timestamp is double-quoted: it carries . and : which
      // break the PostgREST filter grammar unquoted (same as
      // missedCallbackDueOrFilter in src/lib/missed-callback/reminders.ts).
      .or(`status.eq.in_progress,created_at.gte."${sinceIso}"`)
      .limit(1)) as CallClaimRows;
    if (result.error) {
      // A failed query must be visible, not silently read as no rows.
      console.error(
        "call-claim backing: voice_call_transcripts query failed",
        result.error.message
      );
      return false;
    }
    return callClaimRows(result).length > 0;
  } catch (err) {
    console.error(
      "call-claim backing: voice_call_transcripts read failed",
      err instanceof Error ? err.message : String(err)
    );
    return false;
  }
}

/**
 * A just-placed outbound dial for this contact (placed or failed both mean
 * "we rang"). Same residency shape as the transcript arm.
 */
async function hasRecentDial(
  db: Db,
  businessId: string,
  contactE164: string
): Promise<boolean> {
  const sinceIso = new Date(Date.now() - CALL_CLAIM_RECENT_MINUTES * 60_000).toISOString();
  const numbers = e164LookupValues(contactE164);
  try {
    if (await edgeIsVpsReadMode(db, businessId)) {
      const rows = await edgeReadMovedRowsOrNull<{ id?: string }>(db, businessId, {
        table: "voice_outbound_dial_log",
        columns: ["id"],
        filters: [
          { column: "business_id", op: "eq", value: businessId },
          { column: "to_e164", op: "in", value: numbers },
          { column: "status", op: "in", value: [...CALL_CLAIM_DIAL_STATUSES] },
          { column: "created_at", op: "gte", value: sinceIso }
        ],
        limit: 1
      });
      return rows !== null && rows.length > 0;
    }
    const result = (await db
      .from("voice_outbound_dial_log")
      .select("id")
      .eq("business_id", businessId)
      .in("to_e164", numbers)
      .in("status", [...CALL_CLAIM_DIAL_STATUSES])
      .gte("created_at", sinceIso)
      .limit(1)) as CallClaimRows;
    return callClaimRows(result).length > 0;
  } catch (err) {
    console.error(
      "call-claim backing: voice_outbound_dial_log read failed",
      err instanceof Error ? err.message : String(err)
    );
    return false;
  }
}

/**
 * An open agreed-callback to-do for this contact: a to-do carrying the
 * `[agreed-callback]` marker in details. A to-do merely titled "Call ..."
 * does NOT count (lupe c7AY0dn): any open "Call the vendor" task would
 * otherwise back a claim about calling the lead. contacts is a KEPT
 * table, so the contact lookup is central; todos is read the same way.
 */
async function hasAgreedCallbackTodo(
  db: Db,
  businessId: string,
  contactE164: string
): Promise<boolean> {
  try {
    const contactResult = (await db
      .from("contacts")
      .select("id")
      .eq("business_id", businessId)
      .or(`customer_e164.eq.${contactE164},alias_e164s.cs.{${contactE164}}`)
      .maybeSingle()) as CallClaimRows;
    if (contactResult.error) return false;
    const contactRow = callClaimRows(contactResult)[0] as { id?: string } | undefined;
    if (!contactRow?.id) return false;
    const result = (await db
      .from("todos")
      .select("id")
      .eq("business_id", businessId)
      .eq("contact_id", contactRow.id)
      .is("completed_at", null)
      .ilike("details", "%[agreed-callback]%")
      .limit(1)) as CallClaimRows;
    return callClaimRows(result).length > 0;
  } catch (err) {
    console.error(
      "call-claim backing: agreed-callback to-do read failed",
      err instanceof Error ? err.message : String(err)
    );
    return false;
  }
}

/**
 * Whether a call claim about this contact is backed by something real:
 * an upcoming booking (supplied by the caller, no read needed), the
 * lead's own request for a call this turn, a recent or in-progress call
 * record, a just-placed outbound dial, or an open agreed-callback
 * to-do. True only on positive evidence; any failure or absence is
 * false, so the guard refuses the claim instead of passing it.
 */
export async function hasCallClaimBacking(
  db: Db,
  args: {
    businessId: string;
    contactE164: string;
    hasUpcomingBooking?: boolean;
    /**
     * The lead explicitly asked for a call in the message this reply
     * answers (lupe c7AYxbn). Their request backs the promise that
     * answers it, and reportAgreedCallback still records the to-do
     * after delivery, so the promise stays tracked. Only an explicit
     * true passes; false or absent falls through to the database arms,
     * so the Joseph case (no request) stays refused.
     */
    leadAskedForCallThisTurn?: boolean;
  }
): Promise<boolean> {
  if (args.hasUpcomingBooking === true) return true;
  if (args.leadAskedForCallThisTurn === true) return true;
  if (await hasRecentCallRecord(db, args.businessId, args.contactE164)) return true;
  if (await hasRecentDial(db, args.businessId, args.contactE164)) return true;
  return await hasAgreedCallbackTodo(db, args.businessId, args.contactE164);
}

/**
 * Append the locale footer, or strip one that is already trailing.
 * `alreadyOnThread` means an earlier outbound in this thread already carried
 * the instruction. A control token is never rewritten.
 */
export function applyLeadOptOutFooter(
  body: string,
  opts: { alreadyOnThread: boolean; locale?: string | null }
): string {
  const content = stripTrailingOptOutFooter(body);
  if (!content || isSmsControlToken(content)) return content;
  if (opts.alreadyOnThread) return content;
  // The strip above removed a trailing footer. Putting it back must look for
  // a real instruction, not the word "stop": "Come stop by tomorrow." is not
  // an opt-out line, and it still has to carry one on the first text.
  if (bodyHasOptOutInstruction(content)) return content;
  return ensureStopLanguage(content, stopSuffixForLocale(opts.locale));
}

type ReadResult = { data: unknown; error: { message: string } | null };

/**
 * Finish a query that already names its table literally. The table name
 * stays at the call site so the residency scan can see it. Clients differ:
 * some chain a second eq and limit, some only offer maybeSingle, and a test
 * double is itself thenable.
 */
async function readColumn(
  selected: {
    eq?: (column: string, value: string) => unknown;
    limit?: (n: number) => unknown;
    maybeSingle?: () => unknown;
    then?: (onFulfilled: (value: ReadResult) => unknown, onRejected?: (reason: unknown) => unknown) => unknown;
  },
  phoneColumn: string,
  phone: string,
  column: string,
  label: string
): Promise<string[] | null> {
  try {
    const filtered = typeof selected.eq === "function" ? selected.eq(phoneColumn, phone) : selected;
    const withDeleted =
      filtered && typeof (filtered as { is?: unknown }).is === "function"
        ? (filtered as { is: (column: string, value: null) => unknown }).is("deleted_at", null)
        : filtered;
    // Ask the database for a row that already contains the opt-out sentence.
    // A plain limit of recent rows misses the original STOP once a thread is
    // long, because later sends no longer repeat it.
    const phrase = OPT_OUT_HISTORY_PHRASES.map((item) => `${column}.ilike.%${item}%`).join(",");
    const matched =
      withDeleted && typeof (withDeleted as { or?: unknown }).or === "function"
        ? (withDeleted as { or: (filters: string) => unknown }).or(phrase)
        : withDeleted;
    const narrowed = matched as {
      limit?: (n: number) => unknown;
      maybeSingle?: () => unknown;
      then?: (onFulfilled: (value: ReadResult) => unknown, onRejected?: (reason: unknown) => unknown) => unknown;
    };
    const pending =
      typeof narrowed.limit === "function"
        ? narrowed.limit(1)
        : typeof narrowed.maybeSingle === "function"
          ? narrowed.maybeSingle()
          : narrowed;
    const result = (await pending) as ReadResult;
    if (!result || result.error) return null;
    if (result.data == null) return [];
    const rows = Array.isArray(result.data) ? result.data : [result.data];
    return rows.map((row) => {
      const value = (row as Record<string, unknown> | null)?.[column];
      return typeof value === "string" ? value : "";
    });
  } catch (err) {
    console.warn(
      `opt-out footer history: ${label} read failed`,
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}

async function readPreferredLanguage(db: Db, businessId: string, phone: string): Promise<string | null> {
  try {
    // contacts is a KEPT table: the purge leaves it central, and central is
    // the write ingress, so a box read would only be a staler copy.
    const selected = db.from("contacts").select("preferred_language").eq("business_id", businessId);
    const filtered = typeof selected.eq === "function" ? selected.eq("customer_e164", phone) : selected;
    const pending = typeof filtered.limit === "function" ? filtered.limit(1) : filtered;
    const result = (await pending) as ReadResult;
    if (!result || result.error || result.data == null) return null;
    const row = Array.isArray(result.data) ? result.data[0] : result.data;
    const language = (row as { preferred_language?: unknown } | null)?.preferred_language;
    return language === "es" || language === "en" ? language : null;
  } catch {
    return null;
  }
}

/**
 * Whether this contact has already been sent an opt-out instruction.
 *
 * Null means the history could not be read. Callers then leave the body
 * alone: stripping might remove the only footer, and appending might repeat
 * one we failed to see. `sms_outbound_log` is a moved table, so a vps tenant
 * is read from the box. `sms_inbound_jobs` stays central.
 */
export async function leadThreadHasOptOutFooter(
  db: Db,
  businessId: string,
  toE164: string
): Promise<boolean | null> {
  const phone = toE164.trim();
  if (!businessId.trim() || !phone) return null;
  // sms_inbound_jobs stays central. It is not one of the purged tables.
  const replies = await readColumn(
    db.from("sms_inbound_jobs").select("assistant_reply_text").eq("business_id", businessId),
    "customer_e164",
    phone,
    "assistant_reply_text",
    "sms_inbound_jobs"
  );
  let outbound: string[] | null = null;
  try {
    const vps = await edgeIsVpsReadMode(db, businessId);
    if (vps) {
      // Same narrowing as the central arm. A plain limit misses the original
      // STOP once later sends drop the footer, and a soft-deleted row must
      // not count as a footer the contact still has.
      const rows = await edgeReadMovedRowsOrNull<{ body?: string | null }>(db, businessId, {
        table: "sms_outbound_log",
        columns: ["body"],
        filters: [
          { column: "business_id", op: "eq", value: businessId },
          { column: "to_e164", op: "eq", value: phone },
          { column: "deleted_at", op: "is", value: null },
          {
            or: OPT_OUT_HISTORY_PHRASES.map((item) => [
              { column: "body", op: "ilike", value: `%${item}%` }
            ])
          }
        ],
        limit: 1
      });
      outbound = rows === null ? null : rows.map((row) => (typeof row.body === "string" ? row.body : ""));
    } else {
      // Non-vps tenants still hold sms_outbound_log centrally. The vps arm
      // above is the box read, so this branch is never the purged copy.
      outbound = await readColumn(
        db.from("sms_outbound_log").select("body").eq("business_id", businessId),
        "to_e164",
        phone,
        "body",
        "sms_outbound_log"
      );
    }
  } catch (err) {
    console.warn(
      "opt-out footer history: outbound read failed",
      err instanceof Error ? err.message : String(err)
    );
    outbound = null;
  }
  if (outbound === null || replies === null) return null;
  return [...outbound, ...replies].some(bodyHasOptOutInstruction);
}

/**
 * Whether this contact has ever sent a non-staff inbound SMS. That makes the
 * thread a two-way conversation, so a reply inside it is not cold outreach
 * and must not gain an opt-out footer merely because earlier sends used a
 * path that did not log one. Null means the thread state could not be read.
 */
async function leadThreadHasInboundSms(
  db: Db,
  businessId: string,
  toE164: string
): Promise<boolean | null> {
  const phone = toE164.trim();
  if (!businessId.trim() || !phone) return null;
  try {
    let query = db.from("sms_inbound_jobs").select("id").eq("business_id", businessId);
    if (typeof query.eq === "function") query = query.eq("customer_e164", phone);
    if (typeof query.is === "function") {
      query = query.is("staff_kind", null);
      if (typeof query.is === "function") query = query.is("deleted_at", null);
    }
    if (typeof query.limit === "function") query = query.limit(1);
    else if (typeof query.maybeSingle === "function") query = query.maybeSingle();
    const result = (await query) as ReadResult;
    if (!result || result.error) return null;
    if (result.data == null) return false;
    return Array.isArray(result.data) ? result.data.length > 0 : true;
  } catch (err) {
    console.warn(
      "opt-out footer conversation state: sms_inbound_jobs read failed",
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}

export type GuardedLeadSms = { ok: true; text: string } | { ok: false; reason: string };

/**
 * Refuse a cut-off body. Otherwise append or strip the footer from what the
 * thread has already been sent. A history read that fails leaves the body
 * unchanged. `skipFooter` sends an internal recipient's text as authored:
 * the cut-off refusal still applies, but no thread history is read and no
 * footer is appended. The caller decides the skip, and the rule is inverted
 * from the old "not the lead" check: skip ONLY for a recipient positively
 * known to be internal (the step's owner-facing flag, the owner tables, or
 * the roster). A non-lead consumer number is not internal, so it keeps the
 * footer on its first SMS.
 */
/**
 * Map a booking-line status to the guard's booking flag: booked or
 * rescheduled means a visit exists; a missing or canceled booking means
 * none; "unknown" (the booking lookup failed, brief 3 fix 4) and
 * "unsupported" (the tenant's calendar provider has no booking lookup,
 * Google / Microsoft / CalDAV, brief 4 fix 1) mean the caller does not
 * know, so the guard fails open instead of refusing a reply on a guess.
 * "None" is different: a supported provider ran and found nothing, which
 * is a known no-booking state, so the guard refuses.
 */
export function hasUpcomingBookingFromStatus(status: string | null): boolean | undefined {
  if (status === "booked" || status === "rescheduled") return true;
  if (status === "unknown" || status === "unsupported") return undefined;
  return false;
}

export async function guardLeadOutboundSms(
  db: Db,
  args: {
    businessId: string;
    toE164: string | string[];
    body: string;
    locale?: string | null;
    skipFooter?: boolean;
    /**
     * Whether this contact has an upcoming booking (booked or
     * rescheduled) right now. A presence claim with no upcoming booking
     * is definitionally false and is refused. Undefined means the caller
     * does not know the booking state, so the check is skipped, fail
     * open. A booking that exists leaves the claim to the prompt line,
     * which knows whether the booking is in person.
     */
    hasUpcomingBooking?: boolean;
    /**
     * Whether the lead explicitly asked for a call in the message this
     * reply answers. The request itself backs a call claim about them
     * (see hasCallClaimBacking); the caller computes it from the
     * inbound text with leadAskedForCall. Absent or false means no
     * signal, and the database backing arms decide.
     */
    leadAskedForCallThisTurn?: boolean;
    /** Owner and team first names, so a named visit claim is caught. */
    personNames?: string[];
    /**
     * Whether send_email (or the voice email tool) succeeded on this
     * turn. False rewrites "I just emailed" to an honest sentence.
     * Undefined leaves flow templates alone.
     */
    emailSentThisTurn?: boolean;
    /**
     * True when this send answers an inbound message from the recipient.
     * Active conversations omit the cold-outreach footer even when no
     * earlier outbound carried one. When absent, the guard reads thread
     * state itself.
     */
    conversationActive?: boolean;
  }
): Promise<GuardedLeadSms> {
  if (args.emailSentThisTurn === false) {
    const rewritten = rewriteUnbackedEmailClaim(args.body, false);
    if (rewritten.rewritten) args = { ...args, body: rewritten.text };
  }
  const reason = smsBodyIncompleteReason(args.body);
  if (reason) return { ok: false, reason };
  // A physical-presence claim with no upcoming booking is definitionally
  // false (KYP Ads / Maryam, 2026-11-26). Refused like a cut-off body:
  // the job retries with a fresh reply and the owner is escalated if it
  // dead-letters. Runs before the skipFooter early return, the same way
  // the cut-off refusal does.
  if (args.hasUpcomingBooking === false) {
    const presence = smsBodyPhysicalPresenceClaim(args.body, { personNames: args.personNames });
    if (presence) return { ok: false, reason: presence };
  }
  if (args.skipFooter === true) return { ok: true, text: args.body.trim() };
  const recipients = (Array.isArray(args.toE164) ? args.toE164 : [args.toE164])
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (recipients.length === 0) return { ok: true, text: args.body.trim() };
  // A call claim ("Amy will call you", "she is calling now", "I called
  // you earlier") is refused unless a real call record, dial, scheduled
  // task, booking, or agreed-callback to-do backs it for EVERY recipient
  // (Joseph Fellenz, Dec 3 2026). Runs after the skipFooter return: an
  // internal recipient's text is not a lead-facing promise. Runs before
  // the footer history reads: a refused body needs no thread history.
  const callClaim = smsBodyCallClaim(args.body, { personNames: args.personNames });
  if (callClaim) {
    const backed = await Promise.all(
      recipients.map((to) =>
        hasCallClaimBacking(db, {
          businessId: args.businessId,
          contactE164: to,
          hasUpcomingBooking: args.hasUpcomingBooking,
          leadAskedForCallThisTurn: args.leadAskedForCallThisTurn
        })
      )
    );
    if (backed.some((value) => value === false)) return { ok: false, reason: callClaim };
  }
  const [footerFlags, conversationFlags] = await Promise.all([
    Promise.all(recipients.map((to) => leadThreadHasOptOutFooter(db, args.businessId, to))),
    args.conversationActive === true
      ? Promise.resolve(recipients.map(() => true))
      : Promise.all(
          recipients.map((to) => leadThreadHasInboundSms(db, args.businessId, to))
        )
  ]);
  const flags = recipients.map((_, index) => {
    if (footerFlags[index] === true || conversationFlags[index] === true) return true;
    if (footerFlags[index] === null || conversationFlags[index] === null) return null;
    return false;
  });
  if (flags.some((flag) => flag === null)) return { ok: true, text: args.body.trim() };
  const passed = args.locale === "es" || args.locale === "en" ? args.locale : null;
  const locale =
    passed ??
    (recipients.length === 1 ? await readPreferredLanguage(db, args.businessId, recipients[0]) : null);
  return {
    ok: true,
    text: applyLeadOptOutFooter(args.body, {
      alreadyOnThread: flags.every((flag) => flag === true),
      locale
    })
  };
}
