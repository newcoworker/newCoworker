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
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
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
  const utcGuess = Date.parse(`${isoDate}T${hh}:${mm}:00Z`);
  if (!Number.isFinite(utcGuess)) return new Date(Number.NaN);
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
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "01";
  const dayMs =
    Date.UTC(Number(get("year")), Number(get("month")) - 1, Number(get("day"))) +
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

/** The sentence a match sits in, trailing sentence punctuation stripped. */
function sentenceAround(text: string, index: number): string {
  const sentences = text.split(/(?<=[.!?])\s+/);
  let offset = 0;
  for (const sentence of sentences) {
    const start = text.indexOf(sentence, offset);
    const end = start + sentence.length;
    if (index >= start && index < end) {
      return stripTrailingPunctuation(sentence.trim()).trim();
    }
    offset = end;
  }
  return stripTrailingPunctuation(text.trim()).trim();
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
    if (Number.isNaN(due.getTime())) return null;
    return { dueAt: due.toISOString(), agreedText: sentenceAround(text, anchor.index) };
  }
  return null;
}
