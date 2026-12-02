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
 * time. Weekday agreements ("I'll call you Monday") are not handled in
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
};

/** "Tomorrow morning" is 09:00 business time, afternoon 14:00, evening 18:00. */
const DAY_PART_HOURS: Array<{ re: RegExp; hour: number }> = [
  { re: /tomorrow\s+morning/i, hour: 9 },
  { re: /tomorrow\s+afternoon/i, hour: 14 },
  { re: /tomorrow\s+evening/i, hour: 18 }
];

const TOMORROW_AT_RE = /tomorrow\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i;

/** Phrases that commit the AI to calling back. "Tomorrow morning works"
 * counts: the anchor itself is the agreement. */
const AGREEMENT_RES: RegExp[] = [
  /\bwill call you\b/i,
  /\bi'?ll call you\b/i,
  /\bgive you a call\b/i,
  /\bcall you then\b/i,
  /\bcall you back\b/i,
  /\bwe'?ll call\b/i,
  /\btomorrow\s+(morning|afternoon|evening)\s+works\b/i
];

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

/** Tomorrow's date (YYYY-MM-DD) as seen from `timeZone` at `now`. */
function tomorrowIsoDate(now: Date, timeZone: string): string {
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
    24 * 60 * 60 * 1000;
  return new Date(dayMs).toISOString().slice(0, 10);
}

function to24Hour(hour12: number, ampm: string): number | null {
  if (hour12 < 1 || hour12 > 12) return null;
  if (ampm.toLowerCase() === "pm") return hour12 === 12 ? 12 : hour12 + 12;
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
 * The sentence a match sits in, trailing sentence punctuation stripped.
 * Walks the terminator-plus-whitespace boundaries: the sentence holding
 * `index` starts just after the previous boundary and ends at the first
 * terminator at or after `index` (or the end of the text). No fallback
 * branch: `index` is always inside the text, so a containing sentence
 * always exists, which keeps the 100% coverage gate green.
 */
function sentenceAround(text: string, index: number): string {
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
  return stripTrailingPunctuation(text.slice(start, end)).trim();
}

type Anchor = { hour: number; minute: number; index: number };

function findAnchor(text: string): Anchor | null {
  const at = TOMORROW_AT_RE.exec(text);
  if (at) {
    const hour = to24Hour(Number(at[1]), at[3]);
    const minute = at[2] === undefined ? 0 : Number(at[2]);
    if (hour !== null && minute >= 0 && minute <= 59) {
      return { hour, minute, index: at.index };
    }
  }
  for (const part of DAY_PART_HOURS) {
    const match = part.re.exec(text);
    if (match) return { hour: part.hour, minute: 0, index: match.index };
  }
  return null;
}

function hasAgreement(text: string): boolean {
  return AGREEMENT_RES.some((re) => re.test(text));
}

/**
 * Zone-independent shape check: does any AI turn both agree to a callback
 * and anchor it to a time tomorrow? Lets the recorder bail before any
 * database read when there is nothing to record, so the common
 * no-agreement path costs no query at all.
 */
export function hasAgreedCallback(aiTexts: string[]): boolean {
  for (const text of aiTexts) {
    if (typeof text !== "string" || text.trim().length === 0) continue;
    if (findAnchor(text) && hasAgreement(text)) return true;
  }
  return false;
}

/**
 * The first AI turn that both agrees to a callback and anchors it to a
 * time tomorrow, or null. `timeZone` null (or one the runtime cannot
 * format) falls back to UTC rather than dropping the agreement.
 */
export function parseAgreedCallback(
  aiTexts: string[],
  now: Date,
  timeZone: string | null
): AgreedCallbackParse | null {
  const zone = timeZone ?? "UTC";
  for (const text of aiTexts) {
    if (typeof text !== "string" || text.trim().length === 0) continue;
    const anchor = findAnchor(text);
    if (!anchor || !hasAgreement(text)) continue;
    let due: Date;
    try {
      const date = tomorrowIsoDate(now, zone);
      due = zonedTimeUtc(date, anchor.hour, anchor.minute, zone);
    } catch {
      const date = tomorrowIsoDate(now, "UTC");
      due = zonedTimeUtc(date, anchor.hour, anchor.minute, "UTC");
    }
    return { dueAt: due.toISOString(), agreedText: sentenceAround(text, anchor.index) };
  }
  return null;
}
