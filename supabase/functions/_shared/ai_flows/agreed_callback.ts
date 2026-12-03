/**
 * Agreed callbacks: when the AI tells a lead it will call them back at a
 * stated time, that promise is a dated to-do, not a hope. This module is
 * the shared, pure parser both the Node recorder and the Deno SMS worker
 * use, so the two surfaces can never disagree about what counts as an
 * agreement.
 *
 * Conservative on purpose: a callback needs BOTH a callback-agreement
 * phrase AND a time anchor in the same AI turn. A bare agreement ("I will
 * call you") has no due date to write, and a bare "tomorrow" is not a
 * time. The "tomorrow morning/afternoon/evening works" line is an
 * agreement only when the call is the topic: the same turn, or the lead's
 * previous message, mentions a call. "Tomorrow morning works for a
 * showing" is a showing, not a callback. Conditional wording ("if you",
 * "only if", "unless", "would you like") in the anchor's sentence, or in
 * a sentence carrying an agreement phrase, is not a commitment.
 *
 * The due instant is computed in a zone named in the AI text, else the
 * contact's zone, else the business zone, else UTC. A zone word counts
 * only when it is attached to the time: within a few characters after the
 * clock ("3pm Eastern", "3 PM ET", "at 3pm (PT)", "3pm Mountain time")
 * or after the day-part anchor ("tomorrow morning Eastern"). A zone word
 * anywhere else ("Central Ave", "Mountain View", "PT options") is a
 * street, a listing, or physical therapy, not a zone, and falls through.
 * The parse reports which zone it used so the to-do can state it.
 *
 * Anchors are tomorrow ("tomorrow morning/afternoon/evening", "tomorrow
 * at H[:MM] am/pm", "tomorrow at 3 p.m.", "tomorrow at noon", "tomorrow
 * at 15:00") and today ("today at H[:MM] am/pm", "today at 3 p.m.",
 * "today at noon", "today at 15:00", "tonight" at 18:00). A bare
 * 12-hour clock with no am/pm ("tomorrow at 9:00") is ambiguous and
 * returns null. A today anchor that is already past returns null rather
 * than a due date in the past. Weekday agreements ("I'll call you
 * Monday"), "in N hours", and a vague "call me later" are not handled in
 * v1, so they return null rather than a guessed date.
 *
 * Deno-compatible, no imports: Intl and Date only, so the Node side can
 * import it the same way it imports the other shared ai_flows modules.
 */

export type AgreedCallbackParse = {
  /** UTC instant the callback is due, as an ISO string. */
  dueAt: string;
  /** The sentence the agreement was found in, trailing punctuation off. */
  agreedText: string;
  /** IANA zone the due instant was computed in ("UTC" when none applied). */
  zoneUsed: string;
};

export type AgreedCallbackOptions = {
  /** The contact's own zone when known; the business zone is the fallback. */
  contactZone?: string | null;
  /** What the lead said just before the AI reply; gates "tomorrow ... works". */
  leadTexts?: string[];
  /**
   * Per-AI-turn lead texts; when given, it replaces leadTexts for that
   * turn. The call hook passes only the caller turn immediately before
   * each AI turn (the same one-message shape the SMS path uses), so a
   * "call" mentioned earlier in the call cannot turn a showing
   * agreement into a callback.
   */
  leadTextsForTurn?: (turnIndex: number) => string[];
};

/** "Tomorrow morning" is 09:00 business time, afternoon 14:00, evening 18:00. */
const DAY_PART_HOURS: Array<{ re: RegExp; hour: number }> = [
  { re: /tomorrow\s+morning/i, hour: 9 },
  { re: /tomorrow\s+afternoon/i, hour: 14 },
  { re: /tomorrow\s+evening/i, hour: 18 }
];

const TOMORROW_AT_RE = /tomorrow\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)/i;
const TODAY_AT_RE = /today\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)/i;
/** 24-hour clock, no am/pm: only 13-23 is unambiguous, a bare 9:00 is not. */
const TOMORROW_24_RE = /tomorrow\s+at\s+(1[3-9]|2[0-3]):([0-5]\d)\b/i;
const TODAY_24_RE = /today\s+at\s+(1[3-9]|2[0-3]):([0-5]\d)\b/i;
const TOMORROW_NOON_RE = /tomorrow\s+at\s+noon\b/i;
const TODAY_NOON_RE = /today\s+at\s+noon\b/i;
/** "Tonight" is 18:00 today, the same evening hour as "tomorrow evening". */
const TONIGHT_RE = /\btonight\b/i;

/** Phrases that commit the AI to calling back. */
const CALL_AGREEMENT_RES: RegExp[] = [
  /\bwill call you\b/i,
  /\bi'?ll call you\b/i,
  /\bgive you a call\b/i,
  /\bcall you then\b/i,
  /\bcall you back\b/i,
  /\bwe'?ll call\b/i
];

/** "Tomorrow morning works" counts only when the call is the topic (see
 * hasAgreement): the anchor itself is the agreement, but a showing, an
 * appointment, or a store visit is not a callback. */
const WORKS_RE = /\btomorrow\s+(morning|afternoon|evening)\s+works\b/i;

/** Wording that makes the agreement conditional, not a commitment. */
const CONDITIONAL_RES: RegExp[] = [
  /\bif you\b/i,
  /\bonly if\b/i,
  /\bunless\b/i,
  /\bwould you like\b/i
];

/**
 * IANA zone per zone name or abbreviation in the AI text. Full names and
 * three-letter abbreviations match case-insensitively; the two-letter
 * abbreviations match all-caps only, so "Mt." (Mount) and "et cetera"
 * never read as a zone.
 */
const NAMED_ZONES: Array<{ re: RegExp; zone: string }> = [
  { re: /\bEastern\b/i, zone: "America/New_York" },
  { re: /\bEST\b/i, zone: "America/New_York" },
  { re: /\bEDT\b/i, zone: "America/New_York" },
  { re: /\bET\b/, zone: "America/New_York" },
  { re: /\bCentral\b/i, zone: "America/Chicago" },
  { re: /\bCST\b/i, zone: "America/Chicago" },
  { re: /\bCDT\b/i, zone: "America/Chicago" },
  { re: /\bCT\b/, zone: "America/Chicago" },
  { re: /\bMountain\b/i, zone: "America/Denver" },
  { re: /\bMST\b/i, zone: "America/Denver" },
  { re: /\bMDT\b/i, zone: "America/Denver" },
  { re: /\bMT\b/, zone: "America/Denver" },
  { re: /\bPacific\b/i, zone: "America/Los_Angeles" },
  { re: /\bPST\b/i, zone: "America/Los_Angeles" },
  { re: /\bPDT\b/i, zone: "America/Los_Angeles" },
  { re: /\bPT\b/, zone: "America/Los_Angeles" }
];

/**
 * The zone word, attached to the clock: at most 3 separator chars
 * (space, "(", "," or "-") after the anchor, then the zone word. A zone
 * word further out ("about the Central Ave property") is not attached.
 * The separator is 1-3 chars, so a zone word glued to the clock with no
 * gap at all ("3pmEastern") does not count either.
 */
const ATTACHED_ZONES: Array<{ re: RegExp; zone: string }> = NAMED_ZONES.map(
  (named) => ({
    re: new RegExp(`^[\\s(),-]{1,3}${named.re.source}`, named.re.flags),
    zone: named.zone
  })
);

/** The zone named right after `afterIndex` (the anchor's end), or null. */
function detectNamedZone(text: string, afterIndex: number): string | null {
  const tail = text.slice(afterIndex);
  for (const attached of ATTACHED_ZONES) {
    if (attached.re.test(tail)) return attached.zone;
  }
  return null;
}

function wallClockInZone(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).formatToParts(instant);
  // The requested options guarantee every part below is present, so the
  // lookup is a plain record read (no `??` fallback to cover).
  const byType: Record<string, string> = {};
  for (const part of parts) byType[part.type] = part.value;
  return `${byType.year}-${byType.month}-${byType.day}T${byType.hour}:${byType.minute}:${byType.second}`;
}

/**
 * UTC instant of a wall-clock time on `isoDate` (YYYY-MM-DD) in
 * `timeZone`. Same two-pass offset correction as zonedMidnightUtc in
 * src/lib/calendar-tools/wall-clock.ts (that file is Node-only, so the
 * parser cannot import it): guess UTC, read the wall clock at the guess,
 * shift by the offset, and re-check once so a DST jump mid-day settles.
 */
function zonedTimeUtc(
  isoDate: string,
  hour: number,
  minute: number,
  timeZone: string
): Date {
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  // isoDate is a valid YYYY-MM-DD and hour/minute are validated by
  // findAnchor, so the guess always parses to a finite instant.
  const utcGuess = Date.parse(`${isoDate}T${hh}:${mm}:00Z`);
  let ms = utcGuess;
  for (let pass = 0; pass < 2; pass += 1) {
    const wallMs = Date.parse(`${wallClockInZone(new Date(ms), timeZone)}Z`);
    if (wallMs === utcGuess) break;
    ms -= wallMs - utcGuess;
  }
  return new Date(ms);
}

/** The date (YYYY-MM-DD) `daysAhead` days from now, as seen from `timeZone`. */
function relativeIsoDate(now: Date, timeZone: string, daysAhead: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(now);
  // The requested options guarantee year, month and day are present.
  const byType: Record<string, string> = {};
  for (const part of parts) byType[part.type] = part.value;
  const dayMs =
    Date.UTC(Number(byType.year), Number(byType.month) - 1, Number(byType.day)) +
    daysAhead * 24 * 60 * 60 * 1000;
  return new Date(dayMs).toISOString().slice(0, 10);
}

function to24Hour(hour12: number, ampm: string): number | null {
  if (hour12 < 1 || hour12 > 12) return null;
  // "p.m." reads as "pm": the periods are punctuation, not a different word.
  const norm = ampm.replaceAll(".", "").toLowerCase();
  if (norm === "pm") return hour12 === 12 ? 12 : hour12 + 12;
  return hour12 === 12 ? 0 : hour12;
}

/** Trailing sentence punctuation stripped, by a plain loop: the regex form
 * `[.!?]+$` is a polynomial-time match on uncontrolled text (CodeQL
 * js/polynomial-redos), so the punctuation strip must not be a regex. */
function stripTrailingPunctuation(s: string): string {
  let end = s.length;
  while (end > 0 && ".!?".includes(s[end - 1])) end--;
  return s.slice(0, end);
}

/**
 * The span [start, end) of the sentence holding `index` in `text`. The
 * sentence starts just after the previous terminator-plus-whitespace
 * boundary and ends at the first terminator at or after `index` (or the
 * end of the text). No fallback branch: `index` is always inside the
 * text, so a containing sentence always exists, which keeps the 100%
 * coverage gate green.
 */
function sentenceSpan(text: string, index: number): { start: number; end: number } {
  let start = 0;
  let end = text.length;
  const boundary = /[.!?]\s+/g;
  let m: RegExpExecArray | null;
  while ((m = boundary.exec(text)) !== null) {
    if (m.index + 1 > index) {
      end = m.index + 1;
      break;
    }
    start = m.index + m[0].length;
  }
  return { start, end };
}

/**
 * The sentence a match sits in, trailing sentence punctuation stripped.
 */
function sentenceAround(text: string, index: number): string {
  const { start, end } = sentenceSpan(text, index);
  return stripTrailingPunctuation(text.slice(start, end)).trim();
}

/** Every index where an agreement phrase starts, in text order. */
function agreementMatchIndices(text: string): number[] {
  const indices: number[] = [];
  for (const re of [...CALL_AGREEMENT_RES, WORKS_RE]) {
    const global = new RegExp(re.source, "gi");
    let m: RegExpExecArray | null;
    while ((m = global.exec(text)) !== null) {
      indices.push(m.index);
    }
  }
  return indices.sort((a, b) => a - b);
}

/**
 * The anchor in an agreement sentence, if any, with indices offset back
 * to the whole turn. A "tonight" in a sign-off ("Stay warm tonight!")
 * must not steal the anchor from the "Tomorrow morning works" sentence
 * that carries the agreement, so the agreement sentence is tried first,
 * in text order, and only a turn whose agreement sentences hold no
 * anchor falls back to the whole-turn scan. Inside the sentence, an
 * anchor after the agreement phrase wins over one before it ("It's late
 * today at 3 PM already, but I'll call you tomorrow morning" is a
 * tomorrow-morning callback, not a 3 PM one); when no anchor follows
 * the phrase, the whole sentence is scanned.
 */
function anchorInAgreementSentence(text: string): Anchor | null {
  for (const index of agreementMatchIndices(text)) {
    const { start, end } = sentenceSpan(text, index);
    const sentence = text.slice(start, end);
    const phraseOffset = index - start;
    const afterPhrase = findAnchor(sentence.slice(phraseOffset));
    if (afterPhrase) {
      return {
        ...afterPhrase,
        index: afterPhrase.index + phraseOffset + start,
        end: afterPhrase.end + phraseOffset + start
      };
    }
    const anchor = findAnchor(sentence);
    if (anchor) {
      return { ...anchor, index: anchor.index + start, end: anchor.end + start };
    }
  }
  return null;
}

type Anchor = {
  hour: number;
  minute: number;
  index: number;
  /** Index just past the anchor match: a zone word must attach here. */
  end: number;
  day: "today" | "tomorrow";
};

function findAnchor(text: string): Anchor | null {
  const at = TOMORROW_AT_RE.exec(text);
  if (at) {
    const hour = to24Hour(Number(at[1]), at[3]);
    const minute = at[2] === undefined ? 0 : Number(at[2]);
    if (hour !== null && minute >= 0 && minute <= 59) {
      return { hour, minute, index: at.index, end: at.index + at[0].length, day: "tomorrow" };
    }
  }
  const todayAt = TODAY_AT_RE.exec(text);
  if (todayAt) {
    const hour = to24Hour(Number(todayAt[1]), todayAt[3]);
    const minute = todayAt[2] === undefined ? 0 : Number(todayAt[2]);
    if (hour !== null && minute >= 0 && minute <= 59) {
      return { hour, minute, index: todayAt.index, end: todayAt.index + todayAt[0].length, day: "today" };
    }
  }
  const tomorrow24 = TOMORROW_24_RE.exec(text);
  if (tomorrow24) {
    return {
      hour: Number(tomorrow24[1]),
      minute: Number(tomorrow24[2]),
      index: tomorrow24.index,
      end: tomorrow24.index + tomorrow24[0].length,
      day: "tomorrow"
    };
  }
  const today24 = TODAY_24_RE.exec(text);
  if (today24) {
    return {
      hour: Number(today24[1]),
      minute: Number(today24[2]),
      index: today24.index,
      end: today24.index + today24[0].length,
      day: "today"
    };
  }
  const tomorrowNoon = TOMORROW_NOON_RE.exec(text);
  if (tomorrowNoon) {
    return {
      hour: 12,
      minute: 0,
      index: tomorrowNoon.index,
      end: tomorrowNoon.index + tomorrowNoon[0].length,
      day: "tomorrow"
    };
  }
  const todayNoon = TODAY_NOON_RE.exec(text);
  if (todayNoon) {
    return {
      hour: 12,
      minute: 0,
      index: todayNoon.index,
      end: todayNoon.index + todayNoon[0].length,
      day: "today"
    };
  }
  const tonight = TONIGHT_RE.exec(text);
  if (tonight) {
    return { hour: 18, minute: 0, index: tonight.index, end: tonight.index + tonight[0].length, day: "today" };
  }
  for (const part of DAY_PART_HOURS) {
    const match = part.re.exec(text);
    if (match) {
      return { hour: part.hour, minute: 0, index: match.index, end: match.index + match[0].length, day: "tomorrow" };
    }
  }
  return null;
}

/** Does this text mention a call at all ("call", "calls", "called", "calling")? */
function hasCallMention(text: string): boolean {
  return /\bcall(?:s|ed|ing)?\b/i.test(text);
}

function hasAgreement(text: string, leadTexts: string[]): boolean {
  if (CALL_AGREEMENT_RES.some((re) => re.test(text))) return true;
  if (!WORKS_RE.test(text)) return false;
  // "Tomorrow morning works" counts only when the call is the topic: the
  // same turn, or the lead's previous message, mentions a call. A showing,
  // an appointment, or a store visit is not a callback.
  if (hasCallMention(text)) return true;
  return leadTexts.some(
    (lead) => typeof lead === "string" && hasCallMention(lead)
  );
}

/** Every sentence in `text` that carries an agreement phrase. */
function agreementSentences(text: string): string[] {
  const sentences: string[] = [];
  for (const re of [...CALL_AGREEMENT_RES, WORKS_RE]) {
    const global = new RegExp(re.source, "gi");
    let m: RegExpExecArray | null;
    while ((m = global.exec(text)) !== null) {
      sentences.push(sentenceAround(text, m.index));
    }
  }
  return sentences;
}

function sentenceHasConditional(sentence: string): boolean {
  return CONDITIONAL_RES.some((re) => re.test(sentence));
}

/**
 * The anchor of a turn that both agrees to a callback and anchors it, or
 * null. A conditional in the anchor's sentence, or in a sentence carrying
 * an agreement phrase, vetoes the turn; a conditional in an unrelated
 * sentence ("Let me know if you need anything") does not.
 */
function agreeingAnchor(text: string, leadTexts: string[]): Anchor | null {
  // The anchor belongs to the agreement sentence first: a "tonight" in a
  // sign-off must not outrank the "tomorrow morning" the agreement
  // itself names. Only when no agreement sentence holds an anchor does
  // the whole turn get scanned.
  const anchor = anchorInAgreementSentence(text) ?? findAnchor(text);
  if (!anchor || !hasAgreement(text, leadTexts)) return null;
  if (sentenceHasConditional(sentenceAround(text, anchor.index))) return null;
  if (agreementSentences(text).some(sentenceHasConditional)) return null;
  return anchor;
}

/**
 * Zone-independent shape check: does any AI turn both agree to a callback
 * and anchor it to a time? Lets the recorder bail before any database
 * read when there is nothing to record, so the common no-agreement path
 * costs no query at all. A "today" anchor that is already past still
 * counts here; the full parse drops it once the due instant is known.
 */
export function hasAgreedCallback(
  aiTexts: string[],
  leadTexts: string[] = [],
  leadTextsForTurn?: (turnIndex: number) => string[]
): boolean {
  for (let i = 0; i < aiTexts.length; i++) {
    const text = aiTexts[i];
    if (typeof text !== "string" || text.trim().length === 0) continue;
    if (agreeingAnchor(text, leadTextsForTurn?.(i) ?? leadTexts)) return true;
  }
  return false;
}

/**
 * The first AI turn that both agrees to a callback and anchors it to a
 * time, or null. The due instant is computed in a zone attached to the
 * time, else the contact's zone, else the business zone (`timeZone`),
 * else UTC; a zone the runtime cannot format falls back to UTC rather
 * than dropping the agreement. A "today" anchor that is already past
 * returns null, and the next turn is tried.
 */
export function parseAgreedCallback(
  aiTexts: string[],
  now: Date,
  timeZone: string | null,
  options: AgreedCallbackOptions = {}
): AgreedCallbackParse | null {
  const contactZone = options.contactZone ?? null;
  const leadTexts = options.leadTexts ?? [];
  for (let i = 0; i < aiTexts.length; i++) {
    const text = aiTexts[i];
    if (typeof text !== "string" || text.trim().length === 0) continue;
    const anchor = agreeingAnchor(text, options.leadTextsForTurn?.(i) ?? leadTexts);
    if (!anchor) continue;
    const zone = detectNamedZone(text, anchor.end) ?? contactZone ?? timeZone ?? "UTC";
    const daysAhead = anchor.day === "today" ? 0 : 1;
    let due: Date;
    let zoneUsed = zone;
    try {
      const date = relativeIsoDate(now, zone, daysAhead);
      due = zonedTimeUtc(date, anchor.hour, anchor.minute, zone);
    } catch {
      zoneUsed = "UTC";
      const date = relativeIsoDate(now, "UTC", daysAhead);
      due = zonedTimeUtc(date, anchor.hour, anchor.minute, "UTC");
    }
    if (due.getTime() <= now.getTime()) continue;
    return {
      dueAt: due.toISOString(),
      agreedText: sentenceAround(text, anchor.index),
      zoneUsed
    };
  }
  return null;
}
