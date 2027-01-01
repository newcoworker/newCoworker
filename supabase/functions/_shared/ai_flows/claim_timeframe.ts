/**
 * Pure parser for the comma'd "<digit>, <free text>" SMS reply shape used by
 * AiFlow team offers: claim with a timeframe ("1, 20 min"), pass with a reason
 * ("2, out of town"), and the unclaim "86, <note>" path.
 *
 * Lives in `_shared` (not the telnyx-sms-inbound entrypoint) so it can be unit
 * tested under vitest without booting the Deno HTTP server, and so the worker
 * and webhook share one definition of the cap.
 */
import { bareApprovalDigit } from "./owner_approval_reply.ts";
import {
  askBackLabels,
  collapseOfferCandidates,
  isCompoundNameMatch,
  isOfferAnswerText,
  isStrictNameMatch,
  matchNamedOfferReply,
  normalizeLeadName,
  type OfferCandidate,
  type OfferNameMatch
} from "./offer_identity.ts";

/** Cap the comma'd free text so a reply can't bloat the owner's notice. */
export const MAX_CLAIM_TIMEFRAME_LEN = 120;

/**
 * Strip the wrapping our own offer/reminder copy puts around the reply it
 * asks for, so the digit parser sees `1, Kimberly` when the teammate typed
 * `*1, Kimberly*` or `"1, Kimberly"`.
 *
 * Offer and reminder SMS star the instruction so it stands out (`Reply *1,
 * Kimberly* to claim this one`). Asterisks render as bold only on RCS; on
 * plain SMS they are literal characters, and teammates copy them back
 * (Jason Lane, Amy Laidlaw, 2026-08-29 Logan twice, 2026-08-31 Kimberly).
 * The ask-back that works already uses quotes (`Reply "1, <name>"`). Both
 * wrappers have to come off before the digit regex, or the reply falls
 * through to the staff coworker, which has no claim tool and agrees
 * conversationally without assigning anyone.
 *
 * Idempotent. Applied only to offer-reply parsing, never to the body that
 * is queued as a customer or staff chat turn.
 */
export function normalizeOfferReply(body: string): string {
  let t = body.trim();
  // Matched *emphasis* pairs on one line (same rule as stripEmphasis).
  t = t.replace(/\*([^*\n]+)\*/g, "$1").trim();
  const open = t.charAt(0);
  const close = t.charAt(t.length - 1);
  const quoted =
    t.length >= 2 &&
    ((open === '"' && close === '"') ||
      (open === "'" && close === "'") ||
      (open === "\u201c" && close === "\u201d") ||
      (open === "\u2018" && close === "\u2019"));
  if (quoted) t = t.slice(1, -1).trim();
  // Leftover unpaired stars: "*1, Kimberly" (no closing star) and "1*".
  t = t.replace(/^\*+(?=\d)/, "");
  t = t.replace(/\*+$/, "");
  t = t.trim();
  return bareApprovalDigit(t) ?? t;
}

/**
 * Parse the comma'd reply shape, "<n>, <text>" (e.g. "1, 20 min" claim+ETA,
 * "2, out of town" pass+reason, "86, a few days"). The comma + free text is
 * the affordance for "accept and say when you'll reach out" / "pass and say
 * why"; the exact leading digit's meaning is the caller's job, so we accept
 * ANY 1-2 digit lead, the comma is what distinguishes the annotated form from
 * a bare digit. Returns null when there's no comma'd text. The digit "86" is
 * routed to the unclaim path by the caller.
 */
export function parseClaimWithTimeframe(
  body: string
): { digit: string; timeframe: string } | null {
  // The ETA group requires a leading non-space (`\S`), so a bare "4," or "4,   "
  // (only whitespace after the comma) fails to match and returns null here, and
  // a match's trimmed ETA is always non-empty (its first char is that `\S`).
  const m = /^(\d{1,2})\s*,\s*(\S.*)$/.exec(normalizeOfferReply(body));
  if (!m) return null;
  return { digit: m[1], timeframe: m[2].trim().slice(0, MAX_CLAIM_TIMEFRAME_LEN) };
}

/**
 * Parse the REVERSED named reply shape, "<name>, <digit>" (also "<name>,<digit>"
 * and "<name> <digit>"), e.g. "Carlos, 1" to claim Carlos and "Carlos, 2" to
 * pass on him. Teammates on Amy Laidlaw's account texted exactly this ("Carlos,
 * 1", "Orbie, 1", "Glenn, 1"); digit-first parsing missed it, the reply fell
 * through to the team-member gate, was stored silent, and the lead was
 * re-offered. The digit-first form ("1, Carlos") keeps working unchanged.
 *
 * Deliberately narrow, because this shape collides with ordinary text
 * ("Table 2"): only the claim digit "1" and the pass digit "2" parse, never
 * "86" or any other digit; the name must start with a letter and carry no
 * digits; a digit-first body returns null so the two parsers never both claim
 * one reply. Copy wrapping is stripped first, so "*Carlos, 1*" parses, and a
 * trailing "." or "!" is tolerated. Parsing alone never acts on anything: the
 * caller must still match the name against the sender's own live candidates
 * (see resolveNameFirstOfferReply) before treating it as an offer reply.
 */
export function parseNameThenDigitOfferReply(
  body: string
): { digit: string; name: string } | null {
  const text = normalizeOfferReply(body).replace(/[.!]+$/, "").trim();
  // Name words start with a letter and may carry combining marks (NFD text,
  // e.g. "Mun\u0303oz" typed as n + combining tilde), apostrophes, hyphens,
  // and periods ("Mary-Jane", "O'Brien", "J. Smith"); the separator is a
  // comma with optional surrounding space, or plain whitespace.
  const m =
    /^(\p{L}[\p{L}\p{M}'\u2019.-]*(?:\s+\p{L}[\p{L}\p{M}'\u2019.-]*)*)(?:\s*,\s*|\s+)([12])$/u.exec(
      text
    );
  if (!m) return null;
  const name = m[1].trim();
  if (name.length > MAX_CLAIM_TIMEFRAME_LEN) return null;
  return { digit: m[2], name };
}

/**
 * Decide whether a reversed "<name>, <digit>" reply may enter the digit-first
 * comma branch, by matching the name against THIS sender's live candidates
 * (offers, unowned alerts, booking claims, already collapsed by the caller or
 * collapsed here). Only a match ("one") or a genuine ambiguity ("ambiguous",
 * which the comma branch answers with the same "Which one?" ask-back as
 * "1, <name>") is fed through as { digit, timeframe: name }, so "Carlos, 1"
 * behaves exactly like "1, Carlos" and "Carlos, 2" exactly like "2, Carlos".
 * The matched candidate ids travel with it (matchedRunIds): the comma branch
 * must act on THESE candidates via resolvedNameFirstMatch and never rematch
 * the typed name with matchOfferByLeadName, whose punctuation flattening can
 * pick a different lead than the whole-word match identified ("Mary-Jane, 1"
 * whole-word matches "Mary-Jane Smith", but the flattened rematch exact-hits
 * a different live lead labeled "Mary Jane").
 *
 * No match, or no live candidates at all, returns null and changes nothing:
 * the reply keeps today's path with no new ask-back. That live-candidate
 * match is the false-positive guard; a customer texting "Table 2" or a
 * teammate naming a lead they do not hold ("Zelda, 1") claims nothing.
 *
 * The reversed form matches WHOLE WORDS only, deliberately stricter than the
 * digit-first matcher (matchOfferByLeadName, unchanged): the typed name
 * must equal the candidate's full label or one whole whitespace word of it
 * (first, middle, or surname), with accent and case folding. Words are
 * split on whitespace BEFORE any punctuation handling, so internal
 * punctuation stays part of its word: "Mary-Jane, 1" matches "Mary-Jane
 * Smith" and "O'Brien, 1" matches "Liam O'Brien". Flattening punctuation to
 * spaces first (normalizeLeadName) both broke those and invented
 * single-letter fragments ("o" from O'Brien, "j" from J. Smith, "s" from
 * Bob's) that passed as whole tokens. A lone single letter never matches,
 * even a label word that really is one ("J, 1" is not J. Smith). The
 * bare-space separator makes this shape collide with ordinary text, so a
 * substring or prefix fragment must never claim or pass either: "am 1" is
 * not Jamie, "on 1" / "so 1" / "And 2" are not Anderson, "or 1" is not
 * Ortiz, "Park 2" is not Parker. Two or more whole-word candidates still
 * feed the comma branch, which answers "Which one?" for exactly those ids.
 */
function wholeNameWords(value: string): string[] {
  return value
    .trim()
    .split(/\s+/)
    .map((piece) =>
      piece
        // Trim punctuation stuck to the edges ("Smith," / "(Carlos)" /
        // "J.") but keep internal hyphens, apostrophes, and dots, which
        // are part of the name word itself.
        .replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/\u2019/g, "'")
    )
    .filter((word) => word.length > 0);
}

export function resolveNameFirstOfferReply(
  parsed: { digit: string; name: string },
  candidates: readonly OfferCandidate[]
): { digit: string; timeframe: string; matchedRunIds: string[] } | null {
  // An answer word ("No, 2", "Yes, 1") names nobody, however the pending
  // leads are called.
  if (isOfferAnswerText(parsed.name)) return null;
  const query = wholeNameWords(parsed.name);
  if (query.length === 0) return null;
  if (query.length === 1 && query[0].length === 1) return null;
  const collapsed = collapseOfferCandidates(candidates);
  // Mixed pending set, single typed word (Bugbot, PR #2599 round 5):
  // a surname that whole-word matches a claim offer may name the
  // spoke-check lead instead, so ask which one was meant rather than
  // claiming on the loose match, exactly as the digit-first matcher.
  if (
    parsed.digit === "1" &&
    query.length === 1 &&
    collapsed.some((c) => c.spokeCheck === true) &&
    collapsed.some((c) => c.spokeCheck !== true)
  ) {
    const loose = collapsed.filter((c) => isCompoundNameMatch(parsed.name, c.leadLabel));
    if (loose.length > 1) {
      return {
        digit: parsed.digit,
        timeframe: parsed.name,
        matchedRunIds: loose.map((c) => c.runId)
      };
    }
  }
  const hits = collapsed.filter((c) => {
    const label = wholeNameWords(c.leadLabel);
    if (label.length === 0) return false;
    if (query.length === 1) {
      // A pass, and a spoke answer, resolve only on the full first name:
      // a surname alone ("Lee, 2") must never reject a lead. An ordinary
      // claim keeps whole-word matching on any name part.
      const strict = parsed.digit === "2" || c.spokeCheck === true;
      return strict ? label[0] === query[0] : label.includes(query[0]);
    }
    return label.length === query.length && label.every((word, i) => word === query[i]);
  });
  if (hits.length === 0) {
    // Spacing and punctuation forms of a compound name (Bugbot, PR
    // #2599 round 5): "Mary Jane, 2" is "Mary-Jane Smith", "O Brien, 2"
    // is "O'Brien Smith", and "Mary-Jane, 1" on a spoke check is
    // "Mary Jane Smith". This runs only when the as-typed whole-word
    // match found nobody, so a typed form that exactly distinguishes
    // two pending leads ("Mary-Jane" with both "Mary-Jane Smith" and
    // "Mary Jane" pending) keeps resolving to the lead it spells. A
    // pass or spoke answer still needs the strict first-name or
    // full-name form; an ordinary claim may also name a compound
    // surname ("O Brien, 1" for "Liam O'Brien").
    const folded = collapsed.filter((c) => {
      const strict = parsed.digit === "2" || c.spokeCheck === true;
      return strict
        ? isStrictNameMatch(parsed.name, c.leadLabel)
        : isCompoundNameMatch(parsed.name, c.leadLabel);
    });
    if (folded.length === 0) return null;
    return {
      digit: parsed.digit,
      timeframe: parsed.name,
      matchedRunIds: folded.map((c) => c.runId)
    };
  }
  return {
    digit: parsed.digit,
    timeframe: parsed.name,
    matchedRunIds: hits.map((c) => c.runId)
  };
}

/**
 * Turn a reversed reply's matched candidate ids back into the comma branch's
 * match shape, against the branch's freshly fetched candidates. This is the
 * only name resolution a reversed reply gets there: re-running
 * matchOfferByLeadName on the typed name would flatten punctuation and could
 * claim a different lead than resolveNameFirstOfferReply identified (see
 * above), or collapse a genuine whole-word ambiguity into that other lead.
 * Ids that vanished between the two fetches simply drop out; none left is
 * "none", never a guess at whoever else is live.
 */
export function resolvedNameFirstMatch(
  candidates: readonly OfferCandidate[],
  matchedRunIds: readonly string[]
): OfferNameMatch {
  const ids = new Set(matchedRunIds);
  const hits = candidates.filter((c) => ids.has(c.runId));
  if (hits.length === 0) return { kind: "none" };
  if (hits.length === 1) {
    return { kind: "one", runId: hits[0].runId, label: hits[0].leadLabel };
  }
  return { kind: "ambiguous", labels: askBackLabels(hits) };
}

/** parseEtaMinutes never returns more than 30 days (mirrors MAX_WAIT_MINUTES). */
export const MAX_ETA_MINUTES = 43200;

/** Duration tokens: "20 min", "1.5 hours", "2h", "1 hr 30 min", ... */
const ETA_TOKEN_RE = /(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m)\b/g;

/**
 * Parse a claim timeframe ("20 min", "1 hour", "45") into whole minutes for
 * the `claimed_agent_eta_minutes` engine var. Deliberately conservative: only
 * explicit durations parse (summed when combined, "1 hr 30 min" → 90); a bare
 * number is minutes; anything vague ("tonight", "after work") returns 0 so a
 * consuming wait just uses its base window.
 */
export function parseEtaMinutes(timeframe: string): number {
  const text = timeframe.trim().toLowerCase();
  if (!text) return 0;
  if (/^\d+(\.\d+)?$/.test(text)) {
    return Math.min(Math.round(Number(text)), MAX_ETA_MINUTES);
  }
  let total = 0;
  let matched = false;
  ETA_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ETA_TOKEN_RE.exec(text)) !== null) {
    matched = true;
    const value = Number(m[1]);
    total += m[2].startsWith("h") ? value * 60 : value;
  }
  if (!matched) return 0;
  return Math.min(Math.round(total), MAX_ETA_MINUTES);
}

/**
 * Words and phrases that read as "when I'll get to it" rather than as a lead's
 * name. `parseEtaMinutes` deliberately returns 0 for every one of them (it
 * parses explicit durations only), so on its own it cannot tell an ordinary
 * "1, tonight" from a "1, Sandy". Whole-word matched, so a lead named "Amanda"
 * is not caught by "am" and "Sunday" is not caught by "sun".
 */
const TIMEFRAME_WORDS = [
  "now",
  "asap",
  "immediately",
  "right away",
  "right now",
  "soon",
  "shortly",
  "later",
  "today",
  "tonight",
  "tomorrow",
  "morning",
  "afternoon",
  "evening",
  "noon",
  "midnight",
  "lunch",
  "eod",
  "cob",
  "end of day",
  "after work",
  "in a bit",
  "this week",
  "next week",
  "weekend",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "min",
  "mins",
  "minute",
  "minutes",
  "hour",
  "hours",
  "hr",
  "hrs",
  "day",
  "days",
  "week",
  "weeks",
  "am",
  "pm",
  "omw",
  "on my way",
  "on it",
  "just did",
  "just called",
  "already did",
  "already called",
  "done"
] as const;

/**
 * Does the comma'd text read as a TIMEFRAME rather than as a lead's name?
 *
 * The two share one slot ("1, 20 min" vs "1, Sandy"), and the name reading is
 * always tried first against the sender's own live leads. This answers the
 * question that is left when nothing matched: is this an ETA we should stamp,
 * or a lead name we simply could not find? Stamping the second as the first is
 * what texted an owner "ETA to contact lead: Sandy" while claiming a lead the
 * teammate never named (Amy Laidlaw, Aug 2026).
 *
 * Deliberately generous about what counts as a timeframe: a false "yes" only
 * restores the older behavior for that one reply, while a false "no" costs one
 * ask-back text and assigns nothing wrongly.
 */
export function looksLikeTimeframe(text: string): boolean {
  const t = normalizeLeadName(text);
  if (!t) return false;
  // Any digit at all: "20 min", "2h", "at 4", "830", "1.5 hours", "in 15".
  // No lead is named with a number, and every numeric ETA lands here.
  if (/\d/.test(t)) return true;
  const padded = ` ${t} `;
  return TIMEFRAME_WORDS.some((w) => padded.includes(` ${w} `));
}

/**
 * Words that make comma'd text read as a pass REASON, not a lead's name.
 * "2, out of town" and "2, busy" are reasons stamped on the newest
 * offer; "2, Jane" is a name. The distinction decides whether an
 * unmatched "2, <text>" asks again (a name nobody pending answers to)
 * or passes with a reason, so it errs toward reason: a false reason
 * only restores the older pass behavior for that one reply.
 */
const PASS_REASON_WORDS = new Set([
  "not",
  "interested",
  "available",
  "tied",
  "up",
  "swamped",
  "out",
  "town",
  "busy",
  "sick",
  "driving",
  "unavailable",
  "vacation",
  "holiday",
  "sorry",
  "cant",
  "cannot",
  "wont",
  "family",
  "emergency",
  "working",
  "meeting",
  "appointment",
  "traveling",
  "travelling",
  "away",
  "overloaded",
  "booked",
  "conflict",
  "schedule",
  "far",
  "distance",
  "already",
  "another",
  "someone",
  "else",
  "please",
  "thanks",
  "thank",
  "you",
  "im",
  "my",
  "the",
  "of",
  "on",
  "in",
  "at",
  "to",
  "for",
  "with",
  "this",
  "that",
  "it",
  "is",
  "have",
  "has",
  "had",
  "did",
  "get",
  "got",
  "call",
  "called",
  "calling",
  "answer",
  "answered",
  "respond",
  "responded",
  "reach",
  "reached",
  "contact",
  "contacted",
  "try",
  "tried",
  "trying",
  "again",
  "back",
  "later",
  "now",
  "today",
  "tomorrow",
  "tonight",
  "morning",
  "afternoon",
  "evening",
  "week",
  "weekend",
  "day",
  "days",
  "hour",
  "hours",
  "minute",
  "minutes",
  "min",
  "mins",
  "soon",
  "asap",
  "time",
  "wrong",
  "number",
  "i",
  "me",
  "am",
  "are",
  "was",
  "were",
  "will",
  "would",
  "could",
  "should",
  "dont",
  "doesnt",
  "isnt",
  "arent",
  "havent",
  "hasnt",
  "lets",
  "going",
  "maybe",
  "really",
  "just",
  "very",
  "too",
  "sounds"
]);

/**
 * Does the comma'd text on a "2" read as a lead's NAME, as opposed to an
 * answer word, a timeframe, or a pass reason? Only a name that matches
 * nothing earns the ask-again text instead of passing the newest offer
 * with the text as the reason.
 *
 * The test is inverted from the first version (Bugbot, PR #2599 round
 * 4): a blacklist of reason words treated every other short phrase as
 * a name, so "2, not interested", "2, not available", "2, tied up" and
 * "2, swamped" were swallowed as unmatched names and the pass was never
 * recorded. The text is a name when it matches a pending lead by full
 * first name or full name (the strict pass rule), or when it is
 * capitalized name-shaped text in the original reply with no reason
 * words: one word ("2, Zebra") or a full name ("2, Jane Smyth", a
 * typo, middle name, or stale lead, Bugbot round 5). An unmatched
 * full name must ask again in pass or spoke wording, never reject the
 * newest offer with the name stored as the reason. Lowercase text and
 * capitalized reasons ("2, Not Interested", "2, Out Of Town") still
 * pass the newest offer with that reason.
 *
 * One reason word is also an ordinary given name (Bugbot, PR #2599
 * round 6): "will" sits in PASS_REASON_WORDS for reason fragments, but
 * capitalized in the original reply it is the name Will, so "2, Will"
 * and "2, Will Smith" matching no pending lead ask again instead of
 * passing the newest with the name as the reason. Lowercase "will"
 * stays a reason, and a capitalized reason phrase that merely contains
 * it ("2, Will Call Later") still passes, because the other words are
 * reason words that are not names. Title-cased reasons that start with
 * Will ("2, Will Check", "2, Will Be There", Bugbot round 7) pass too:
 * Will reads as a name only alone or followed by capitalized words
 * that are not common verb or reason words, so "2, Will Smith" still
 * asks again while a verb after Will keeps the pass behavior.
 */
/** Reason words that are also given names when capitalized (see above). */
const NAME_CAPABLE_REASON_WORDS = new Set(["will"]);

/** Verb or reason words that turn a leading Will into a pass reason. */
const WILL_REASON_FOLLOWER_WORDS = new Set([
  "check",
  "see",
  "do",
  "pass",
  "be",
  "there",
  "call",
  "get",
  "let",
  "try",
  "handle",
  "confirm",
  "reply",
  "respond",
  "follow",
  "look"
]);

const PASS_REASON_PHRASES = new Set([
  "no way",
  "sounds good",
  "good luck",
  "bad timing",
  "hard pass",
  "call me",
  "text me",
  "see you"
]);

export function isPlausibleNamedOfferReply(
  text: string,
  candidates: readonly OfferCandidate[] = []
): boolean {
  if (isOfferAnswerText(text) || looksLikeTimeframe(text)) return false;
  if (PASS_REASON_PHRASES.has(normalizeLeadName(text))) return false;
  if (matchNamedOfferReply(candidates, text, "2").kind !== "none") return true;
  const words = text.trim().replace(/[!?]+$/, "").split(/\s+/);
  if (words.length > 4) return false;
  if (!words.every((word) => /^\p{Lu}[\p{L}\p{M}'\u2019.-]*$/u.test(word))) {
    return false;
  }
  const tokens = normalizeLeadName(text).split(" ").filter(Boolean);
  if (
    tokens[0] === "will" &&
    tokens.slice(1).some((token) => WILL_REASON_FOLLOWER_WORDS.has(token))
  ) {
    return false;
  }
  return (
    tokens.join("").length >= 2 &&
    tokens.every(
      (token) => !PASS_REASON_WORDS.has(token) || NAME_CAPABLE_REASON_WORDS.has(token)
    )
  );
}
