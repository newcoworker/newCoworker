/**
 * Send-time gate: a reply may not say a specific time works unless that
 * instant was read from a real calendar or booking source.
 *
 * Business hours are not evidence. A booking link is not evidence. If the
 * time cannot be checked (no calendar, lookup error, unclear timezone), the
 * reply is rewritten to a confirmation handoff. KYP Ads, Oct 26 2026: the
 * texting coworker told a lead "That time works for James" for 5pm Pacific
 * and sent two Calendly links without an availability read. 5pm Pacific that
 * day was not an open slot.
 *
 * Pure: Intl and Date only. The voice bridge keeps a copy
 * (vps/voice-bridge/src/availability-confirmation.ts) because that package
 * cannot import this module. The copies match except the timezone import
 * specifier: Deno uses .ts, the bridge's NodeNext compiler uses .js.
 */

import { isValidIanaTimezone } from "./timezone.js";

export const UNVERIFIED_TIME_REPLY =
  "I can't confirm that time from the calendar right now. The booking page only shows times that are actually open, so please pick a time there that works for you.";

/** Owner already named this time. Do not deny it or offer a different book. */
export const OWNER_TIME_HANDOFF_REPLY =
  "That time was already offered, so I will not deny it. Please confirm it on the booking page, which only shows times that are actually open.";

export const AVAILABILITY_SUPPRESSED_CUE =
  "[Coordinator, speak aloud] You just confirmed a time that was not verified on the calendar. Do not say that time works. Say you cannot confirm that time from the calendar, or offer only a slot calendar_find_slots already returned on this call.";

/** Two minutes: quarter-hour alignment and timezone rounding. */
export const AVAILABILITY_MATCH_MS = 2 * 60 * 1000;

const PAST_ROLL_MS = 30 * 60 * 1000;

export type SlotInstant = { startIso: string };

export type AvailabilityEvidence =
  | { status: "open"; provider: string; timezone: string; slots: SlotInstant[] }
  | {
      status: "closed";
      provider: string;
      timezone: string;
      slots: SlotInstant[];
      pageUrl?: string;
    }
  | { status: "unverified"; detail: string; pageUrl?: string };

export type ParsedRequest = {
  ambiguous: boolean;
  /** UTC milliseconds. */
  instants: number[];
  /** Zone used to display alternatives. */
  zone: string | null;
};

type Ymd = { y: number; m: number; d: number };

const ZONE_PATTERNS: Array<{ re: RegExp; tz: string }> = [
  { re: /\b(?:pst|pdt|pt|pacific(?:\s+time)?|america\/los_angeles)\b/gi, tz: "America/Los_Angeles" },
  { re: /\b(?:est|edt|et|eastern(?:\s+time)?|america\/new_york)\b/gi, tz: "America/New_York" },
  { re: /\b(?:cst|cdt|ct|central(?:\s+time)?|america\/chicago)\b/gi, tz: "America/Chicago" },
  { re: /\b(?:mst|mdt|mt|mountain(?:\s+time)?|america\/denver)\b/gi, tz: "America/Denver" },
  { re: /\b(?:hkt|hong\s*kong|asia\/hong_kong)\b/gi, tz: "Asia/Hong_Kong" },
  { re: /\b(?:utc|gmt)\b/gi, tz: "UTC" }
];

const CLOCK_RE = /\b(\d{1,2})(?::([0-5]\d))?\s*(a\.m\.|p\.m\.|am|pm)?\b/gi;
/**
 * A following quantity or unit makes a bare number a count, not a
 * clock: "after 3 people", "after 3 minutes", "after 3%". Anything
 * else after a bare hour is treated as temporal, never guessed at.
 */
const QUANTITY_AFTER_BARE_HOUR_RE =
  /^\s*(?:%|\.\d|\/\d|(?:people|persons?|guests?|kids?|children|child|adults?|dollars?|bucks?|cents?|percent|minutes?|mins?|seconds?|secs?|hours?|hrs?|days?|weeks?|months?|years?|times?|items?|units?|seats?|spots?|tables?|cars?|rooms?|beds?|baths?|miles?|pounds?|lbs|pages?|questions?|messages?|texts?|calls?|appointments?|sessions?|visits?|classes|lessons?|tickets?|members?|clients?|customers?|leads?|employees?|students?|patients?|dogs?|cats?|pets?|more|other|of)\b)/;

/**
 * A clock range ("3-5pm", "9am-5pm", "15:00-16:00", "3 to 5pm", a
 * dash range written with an en or em dash, or a bare range after a
 * relation word: "after 3-5"). A range is not one of the clock forms
 * this parser reads completely, so an availability question naming
 * one stays unverified rather than dropping one end and narrowing or
 * widening the window (Bugbot, PR #2590). A bare quantity range
 * ("after 3-5 people") is a count, not a clock range, so a quantity
 * suffix after the bare range end excludes that match. Dash variants
 * are unicode escapes
 * so the source carries no literal dash glyph.
 */
const CLOCK_RANGE_RE = new RegExp(
  "\\b\\d{1,2}(?::[0-5]\\d|\\s?(?:a\\.m\\.|p\\.m\\.|am|pm))" +
    "\\s?(?:-|\\u2013|\\u2014|\\s+to\\s+)\\s?\\d{1,2}(?::[0-5]\\d)?" +
    "(?:\\s?(?:a\\.m\\.|p\\.m\\.|am|pm))?\\b" +
    "|\\b\\d{1,2}(?::[0-5]\\d)?\\s?(?:-|\\u2013|\\u2014|\\s+to\\s+)" +
    "\\s?\\d{1,2}(?::[0-5]\\d|\\s?(?:a\\.m\\.|p\\.m\\.|am|pm))\\b" +
    "|\\b(?:after|before|at|by)\\s+\\d{1,2}\\s?(?:-|\\u2013|\\u2014)" +
    "\\s?\\d{1,2}\\b" +
    "(?!" +
    QUANTITY_AFTER_BARE_HOUR_RE.source.slice(1) +
    ")"
);

/**
 * A bare dash range with no clock marker counts as an unread clock
 * range when a time relation word sits right before it ("at 3-5",
 * "from 3-5", "between 3-5", "until 3-5", "during 3-5", "through
 * 3-5", "from 3 to 5", "between 3 and 5"); CLOCK_RANGE_RE above
 * covers the am/pm and HH:MM forms. Any relation word counts, not
 * just at/from/between: a range after until/during/through was
 * dropped and the whole day judged instead of the asked range
 * (Bugbot, PR #2590). Any other bare dash range is not read as a
 * clock at all: a party size or other count in the same turn
 * ("tomorrow, party of 4-6", "tomorrow for 2-3 kids", a bare
 * "tomorrow 3-5") must not turn a clear day window unverified and
 * skip the calendar read. A quantity suffix ("between 2-3 kids",
 * "until 2-3 kids") is a count even after a relation word and does
 * not count.
 */
const BARE_RANGE_RE = new RegExp(
  "\\b(?:at|from|between|until|till|during|through|before|after|by|around)" +
    "\\s+\\d{1,2}(?:\\s?(?:-|\\u2013|\\u2014)\\s?|\\s+(?:to|and)\\s+)" +
    "\\d{1,2}\\b(?!" +
    QUANTITY_AFTER_BARE_HOUR_RE.source.slice(1) +
    ")"
);

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const BOOKING_URL_RE =
  /https?:\/\/[^\s)]*(?:calendly\.com|cal\.com|setmore\.com|acuityscheduling\.com|vagaro\.com|newcoworker\.com\/s\/|\/book\/)/i; // pragma: allowlist secret
const DENIAL_RE =
  /\b(?:can(?:not|'t)|could(?:n't| not)|is(?:n't| not)|are(?:n't| not)|not available|not an open|not open|not bookable|won'?t work|will not work|does(?:n't| not) work|can(?:not|'t) confirm|unable to confirm|i(?:'ll| will) confirm|we(?:'ll| will) confirm|let me check|i(?:'ll| will) (?:check|ask))\b/i;
const HEDGE_RE = /\b(?:around|about|roughly|approximately|sometime)\b|\bish\b/i;
/**
 * A time the sentence itself identifies: "the/that/this/your time". A bare
 * "a time" ("pick a time that works for you") names no specific time, so an
 * invitation to choose one is not a confirmation of one.
 */
const DEFINITE_TIME_RE = /\b(?:the|that|this|your) time\b/i;
/**
 * Invitation wording: asking the lead to pick a time names no specific
 * time, even when the definite article makes DEFINITE_TIME_RE match
 * ("pick the time that works for you"). The verbs cover the handover
 * phrasings, and the bare phrase covers an ask with no invitation verb
 * ("let me know the time that works for you").
 * (cursor/bugbot invitation-copy-still-counts-as-confirmation)
 */
const INVITATION_RE =
  /\b(?:pick|choose|select|grab)\b[^.?!]{0,40}\btime\b|\bthe time that works for you\b/i;

export function isValidTimeZone(tz: string): boolean {
  return isValidIanaTimezone(tz);
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function wallClock(instant: Date, timeZone: string): string {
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
  /* c8 ignore next -- Intl always emits every requested part */
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
}

/** UTC instant of a wall-clock time in an IANA zone. Null when the zone is unusable. */
export function zonedWallToUtc(
  y: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): Date | null {
  if (!isValidTimeZone(timeZone)) return null;
  const iso = `${pad(y)}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00`;
  const utcGuess = Date.parse(`${iso}Z`);
  let ms = utcGuess;
  for (let pass = 0; pass < 2; pass += 1) {
    const wallMs = Date.parse(`${wallClock(new Date(ms), timeZone)}Z`);
    if (wallMs === utcGuess) break;
    ms -= wallMs - utcGuess;
  }
  return new Date(ms);
}

function zonedYmd(instant: Date, timeZone: string): Ymd & { weekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(instant);
  /* c8 ignore next -- Intl always emits every requested part */
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  /* c8 ignore next -- en-US short weekday is always Sun through Sat */
  const weekday = wd < 0 ? 0 : wd;
  return {
    y: Number(get("year")),
    m: Number(get("month")),
    d: Number(get("day")),
    weekday
  };
}

function addDays(ymd: Ymd, days: number): Ymd {
  const utc = new Date(Date.UTC(ymd.y, ymd.m - 1, ymd.d + days));
  return { y: utc.getUTCFullYear(), m: utc.getUTCMonth() + 1, d: utc.getUTCDate() };
}

function to24(hour: number, ampm: string | undefined): number | null {
  if (ampm) {
    if (hour < 1 || hour > 12) return null;
    const pm = /^p/i.test(ampm);
    if (hour === 12) return pm ? 12 : 0;
    return pm ? hour + 12 : hour;
  }
  if (hour > 23) return null;
  return hour;
}

type ZoneHit = { index: number; tz: string };

function zoneHits(text: string): ZoneHit[] {
  const hits: ZoneHit[] = [];
  for (const { re, tz } of ZONE_PATTERNS) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      hits.push({ index: match.index as number, tz });
    }
  }
  return hits.sort((a, b) => a.index - b.index);
}

function nearestZone(index: number, hits: ZoneHit[]): string | null {
  let best: ZoneHit | null = null;
  let bestDist = 48;
  for (const hit of hits) {
    const dist = Math.abs(hit.index - index);
    if (dist <= bestDist) {
      best = hit;
      bestDist = dist;
    }
  }
  return best?.tz ?? null;
}

function looksLikeIsoFragment(text: string, index: number): boolean {
  const prev = text[index - 1] ?? "";
  return prev === "T" || prev === "t" || prev === "-" || /[A-Za-z]/.test(prev);
}

function bareHourIsTime(text: string, index: number, raw: string): boolean {
  const before = text.slice(Math.max(0, index - 4), index);
  if (/\b(?:at|by)\s*$/i.test(before)) return true;
  const after = text.slice(index + raw.length, index + raw.length + 16);
  return /^\s*(?:pst|pdt|pt|est|edt|et|cst|cdt|ct|mst|mdt|mt|hkt|utc|gmt|pacific|eastern|central|mountain)\b/i.test(
    after
  );
}

type DayCue =
  | { kind: "weekday"; weekday: number }
  | { kind: "today" }
  | { kind: "tomorrow" };

type InstantCues = { zone?: string | null; day?: DayCue | null };

/** The last day word in the text. "Not Friday, how about today" is today. */
function latestDay(text: string): DayCue | null {
  const found: Array<{ at: number; day: DayCue }> = [];
  for (let i = 0; i < WEEKDAYS.length; i += 1) {
    for (const match of text.matchAll(new RegExp(`\\b${WEEKDAYS[i]}\\b`, "gi"))) {
      found.push({ at: match.index as number, day: { kind: "weekday", weekday: i } });
    }
  }
  for (const match of text.matchAll(/\btoday\b/gi)) {
    found.push({ at: match.index as number, day: { kind: "today" } });
  }
  for (const match of text.matchAll(/\btomorrow\b/gi)) {
    found.push({ at: match.index as number, day: { kind: "tomorrow" } });
  }
  found.sort((a, b) => a.at - b.at);
  return found.length === 0 ? null : found[found.length - 1].day;
}

/**
 * Instants the person asked about. Ambiguous when a hedge, a bare 1-12
 * hour, or a missing zone means we must not treat any instant as confirmed.
 * A day or zone from an earlier line is passed in `cues` and applies only
 * when this text does not already name one. A zone named on this text still
 * wins when it sits near the clock.
 */
export function parseRequestedInstants(
  text: string,
  businessTimezone: string | null,
  now: Date,
  cues?: InstantCues
): ParsedRequest {
  const businessZone =
    businessTimezone && isValidTimeZone(businessTimezone) ? businessTimezone : null;
  const carriedZone = cues?.zone && isValidTimeZone(cues.zone) ? cues.zone : null;
  const hits = zoneHits(text);
  const day = latestDay(text) ?? cues?.day ?? null;
  const todayWord = day?.kind === "today";
  const tomorrow = day?.kind === "tomorrow";
  const weekday = day?.kind === "weekday" ? day.weekday : null;
  const instants: number[] = [];
  let ambiguous = false;
  let zone: string | null = hits[0]?.tz ?? carriedZone ?? businessZone;

  CLOCK_RE.lastIndex = 0;
  for (const match of text.matchAll(CLOCK_RE)) {
    const index = match.index as number;
    if (looksLikeIsoFragment(text, index)) continue;
    const rawHour = Number(match[1]);
    const minutes = match[2] !== undefined ? Number(match[2]) : 0;
    const ampm = match[3];
    const raw = match[0];
    // A bare hour before a quantity or unit is a count, not a
    // clock, even after at/by: "by 3 minutes" names no time. An
    // explicit HH:MM is a clock even before a count noun: "the 3:30
    // appointment" must not be dropped (lupe review, PR #2590).
    if (
      !ampm &&
      match[2] === undefined &&
      QUANTITY_AFTER_BARE_HOUR_RE.test(text.slice(index + raw.length))
    ) {
      continue;
    }
    if (!ampm && match[2] === undefined && !bareHourIsTime(text, index, raw)) continue;
    const hour = to24(rawHour, ampm);
    if (hour === null) continue;
    const explicit = nearestZone(index, hits);
    const tz = explicit ?? carriedZone ?? businessZone;
    // "how about Friday" proposes a day. The hedge is "about 5", not that idiom.
    const beforeClock = text.slice(Math.max(0, index - 24), index).replace(/\bhow about\b/gi, " ");
    const hedge = HEDGE_RE.test(beforeClock);
    const bareAmbiguous = !ampm && rawHour >= 1 && rawHour <= 12;
    if (!tz || hedge || bareAmbiguous) {
      ambiguous = true;
      continue;
    }
    zone = tz;
    const base = zonedYmd(now, tz);
    let ymd: Ymd = { y: base.y, m: base.m, d: base.d };
    if (weekday !== null) {
      const delta = (weekday - base.weekday + 7) % 7;
      ymd = addDays(ymd, delta);
    } else if (tomorrow) {
      ymd = addDays(ymd, 1);
    }
    let instant = zonedWallToUtc(ymd.y, ymd.m, ymd.d, hour, minutes, tz) as Date;
    if (weekday === null && !tomorrow && !todayWord && instant.getTime() < now.getTime() - PAST_ROLL_MS) {
      ymd = addDays(ymd, 1);
      instant = zonedWallToUtc(ymd.y, ymd.m, ymd.d, hour, minutes, tz) as Date;
    }
    instants.push(instant.getTime());
  }

  return {
    ambiguous,
    instants: [...new Set(instants)],
    zone
  };
}

function sentences(text: string): string[] {
  const parts = text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parts.length > 0 ? parts : [text.trim()].filter((s) => s.length > 0);
}

function hasClock(text: string): boolean {
  return parseRequestedInstants(text, "UTC", new Date()).instants.length > 0 ||
    /\b\d{1,2}(?::[0-5]\d)?\s*(?:a\.m\.|p\.m\.|am|pm)\b/i.test(text) ||
    /\b(?:at|by)\s+\d{1,2}\b/i.test(text);
}

function sentenceAffirms(sentence: string, namedClock: boolean): boolean {
  const trimmed = sentence.trim();
  if (trimmed.endsWith("?")) return false;
  if (/\bif\b/i.test(trimmed) && /\bworks\b/i.test(trimmed)) return false;
  // Invitation wording is never a confirmation, even when it names
  // "the time": "pick the time that works for you" invites the lead to
  // choose, it confirms no specific time.
  if (INVITATION_RE.test(trimmed)) return false;
  if (/\b(?:that|this) time works\b/i.test(trimmed)) return true;
  if (/\bthat works\b/i.test(trimmed) && namedClock) return true;
  if (/\bworks for\b/i.test(trimmed) && (namedClock || DEFINITE_TIME_RE.test(trimmed))) return true;
  if (/\byou(?:'re| are) (?:all )?set\b/i.test(trimmed) && namedClock) return true;
  if (/\bsee you (?:then|at)\b/i.test(trimmed) && namedClock) return true;
  if (
    /\b(?:booked|confirmed|scheduled)\b/i.test(trimmed) &&
    /\b(?:appointment|time|slot|call|meeting|you|for|at)\b/i.test(trimmed) &&
    namedClock
  ) {
    return true;
  }
  if (/\b(?:locked in|you(?:'re| are) booked)\b/i.test(trimmed) && namedClock) return true;
  if (
    /\b(?:is|it's|it is) (?:open|free|available)\b/i.test(trimmed) &&
    (namedClock || DEFINITE_TIME_RE.test(trimmed))
  ) {
    return true;
  }
  if (
    BOOKING_URL_RE.test(trimmed) &&
    namedClock
  ) {
    return true;
  }
  // A promised callback at a clock ("the owner will call you at 3") is a
  // time confirmation: it needs a verified slot, the same as "that time works".
  if (
    /\b(?:will|going to|'ll)\b/i.test(trimmed) &&
    /\bcall\s+(?:you|them|him|her)\b/i.test(trimmed) &&
    hasClock(trimmed) &&
    !/\b(?:will not|won'?t|not going to)\b/i.test(trimmed) &&
    !DENIAL_RE.test(trimmed)
  ) {
    return true; // pragma: allowlist secret
  }
  if (DENIAL_RE.test(trimmed)) return false;
  return false;
}

/**
 * The customer's CURRENT turn: the last line that is not an Owner offer.
 * History clocks must never make a later reply look like a confirmation.
 * KYP Ads, Nov 6 2026: Janis ("I will. Been busy") and David ("Can you
 * email me your calendar") both had replies overwritten because a clock
 * from an earlier line in the thread counted as naming the slot.
 */
export function currentCustomerTurn(customerText: string): string {
  const lines = customerText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (offerBody(lines[i]) !== null) continue;
    return lines[i];
  }
  return lines[lines.length - 1] ?? "";
}

const CALENDAR_EMAIL_REQUEST_RE =
  /\bemail\b[^.?!]{0,80}\bcalendar\b|\bcalendar\b[^.?!]{0,80}\bemail\b|\bsend\b[^.?!]{0,80}\bcalendar\b/i;

/**
 * isn't / aren't and the sibling negations, written with a straight
 * apostrophe, a curly or modifier apostrophe, or no apostrophe at all.
 * "isnt", "isn’t", "isn‘t", and "isn't" all become "isn't" before the
 * claim lookbehinds and the link-failure pattern run, so neither pattern
 * lists every mark. Marks: straight, curly (U+2019 and U+2018),
 * reversed-9 (U+201B), modifier (U+02BC and U+02BB), acute, prime, and
 * fullwidth. won't is "wo" and can't is "ca". Longer stems are listed
 * before shorter ones ("does" before "do", "have" before "has").
 */
const BOOKING_NEGATION_CONTRACTION_RE =
  /\b(were|was|does|did|have|has|are|is|do|ca|wo)n['\u2018\u2019\u201B\u02BB\u02BC\u00B4\u2032\uFF07]?t\b/gi;

function normalizeBookingNegationSpellings(text: string): string {
  return text.replace(BOOKING_NEGATION_CONTRACTION_RE, "$1n't");
}

/** Prefixes that negate the word "booking" once spellings are folded.
 * "not " also covers the uncontracted forms ("is not", "are not",
 * "was not", "cannot"), because each of those ends in "not ". */
const BOOKING_CLAIM_NEGATION_LOOKBEHIND = [
  "isn't",
  "aren't",
  "wasn't",
  "weren't",
  "don't",
  "doesn't",
  "didn't",
  "can't",
  "won't",
  "haven't",
  "hasn't",
  "not",
]
  .map((prefix) => `(?<!${prefix} )`)
  .join("");

const EXISTING_BOOKING_CLAIM_RE = new RegExp(
  "\\bi already (booked|scheduled)\\b" +
    "|\\bi already (made|have|got)\\b[^.?!]{0,40}\\b(?:appointment|" +
    BOOKING_CLAIM_NEGATION_LOOKBEHIND +
    "booking|reservation|slot|session|meeting|visit|spot)\\b" +
    "|\\bi already (made|have|got)\\s+(?:a|an|the|my|this|that)\\s+(?:[a-z0-9]+(?:-[a-z0-9]+)*\\s+)?call\\b" +
    "|\\balready (made|booked|have) (an? )?appointment\\b" +
    "|\\bi (already )?have an appointment\\b",
  "i"
);
const SOFT_BOOKING_ACK_RE = /\bbeen busy\b|\bi['\u2019\u02BC]?ll book\b|\bi will book\b/i;

/** True when this turn asks for the calendar by email, not for a slot. */
export function customerTurnRequestsCalendarEmail(text: string): boolean {
  return CALENDAR_EMAIL_REQUEST_RE.test(text);
}

/**
 * True when this turn asks to move an existing booking to a new time
 * ("I will reschedule", "move my appointment", "change my booking").
 * Moving a booking is not naming a time: the lead still has to pick the
 * new one, so a history clock must not name the slot for this turn.
 */
const RESCHEDULE_RE =
  /\breschedule\b|\bre-?book\b|\bmove\s+(?:my|the|our)\s+(?:appointment|booking|meeting|call|session|visit)\b|\bchange\s+(?:my|the)\s+(?:appointment|booking|meeting|time)\b/i;
export function customerTurnRequestsReschedule(text: string): boolean {
  return RESCHEDULE_RE.test(text);
}

/** True when this turn says the customer already holds a booking. A bare
 * "have" / "got" / "made" with no booking object ("I already have your
 * number", "I already got the link") is not a claim: without the object
 * the no-instant pass would let any upcoming booking through
 * (cursor/bugbot broad-claim-passes-any-booking). "call" counts as the
 * object only as the noun phrase right after the claim verb ("I already
 * have a call", "a follow-up call"): a later callback ask ("can your
 * team call me") is not a booking (cursor/bugbot
 * call-claim-pattern-still-misfires). A negated "booking" verb is not
 * the object either: "I already got the link, it isn't booking" reports
 * a link failure, it does not claim a booking. The "booking" alternative
 * carries negative lookbehinds for isn't / aren't and the sibling
 * negations (wasn't, weren't, don't, doesn't, didn't, can't, won't,
 * haven't, hasn't, not). Spellings are folded first, so a missing
 * apostrophe ("isnt", "arent") and a curly or modifier apostrophe
 * hit the same lookbehind (cursor/bugbot
 * lookbehinds-omit-apostrophe-less-isnt). Without the lookbehinds the
 * claim regex swallowed the failure phrase and the reply-level guard
 * check never fired (product-owner isnt-booking-gap). */
export function customerTurnClaimsExistingBooking(text: string): boolean {
  return EXISTING_BOOKING_CLAIM_RE.test(normalizeBookingNegationSpellings(text));
}

/** True when this turn is a soft "I will book later" acknowledgement. */
export function customerTurnSoftBookingAck(text: string): boolean {
  return SOFT_BOOKING_ACK_RE.test(text);
}

/**
 * True when this turn says the customer already has the booking link and
 * reports no problem with it ("I already got the link"). A turn that also
 * says the link will not book ("I already have the link, it will not
 * book") is still a follow-up: the link failed, so the history clock
 * stays (cursor/bugbot claim-regex-skips-real-follow-ups). The link on
 * its own is not pursuit: "I already got the link" plus a link-only
 * reply must not look like a slot confirmation (cursor/bugbot
 * link-ack-retriggers-history-clock-guard). A failure only counts as
 * an explicit phrase in which the negation immediately governs a
 * link/book verb ("will not book", "cannot open", "hasn't loaded") or
 * a standalone failure word ("failed", "broken"): a bare contraction
 * is not a problem ("can't wait", cursor/bugbot
 * link-failure-regex-matches-casual-contractions), and neither is a
 * negation up to 30 characters away from a verb ("can't wait to book",
 * "can't do Tuesday but I can book Thursday", cursor/bugbot
 * link-failure-regex-over-matches-acknowledgements), so there is no
 * distance window at all. Contractions accept the iOS curly apostrophe
 * too (cursor/bugbot link-failure-regex-misses-ios-apostrophes), and
 * the list covers the uncontracted and past-tense forms ("cannot",
 * "did not load", "hasn't/haven't loaded", "never loaded",
 * cursor/bugbot link-failure-regex-misses-real-failures). "doesn't
 * book" and "isn't loading/opening/loaded" are failures too
 * (cursor/bugbot link-failure-regex-skips-real-reports): those
 * contractions take "it"/"the link" as subject, so unlike "I
 * haven't booked yet" (a status statement) they have no intent
 * reading. "didn't book" counts as well, erring fail-safe: "it
 * didn't book" is a failure report, and "I didn't book yet" keeping
 * the clock is an accepted over-check in the safe direction.
 * "isn't booking" / "is not booking" and the plural "aren't" /
 * "are not" forms are failures too (product-owner isnt-booking-gap):
 * "booking" joins the isn't/not verb lists and "aren't" joins the
 * contraction branches, since "they aren't booking" is the same
 * failure report with a plural subject. The sibling negations of
 * "booking" (wasn't, weren't, don't, doesn't, didn't, can't, won't,
 * haven't, hasn't, cannot) count after the same spelling fold, so
 * "it wasnt booking" is a failure report and not a link ack.
 */
const ALREADY_HAS_LINK_RE = /\balready (have|got|received|seen)\b[^.?!]{0,20}\blink\b/i;
const LINK_FAILURE_RE =
  /\bwill not (?:book|work|load|open)\b|\bwon['\u2019\u02BC]?t (?:book|work|load|open)\b|\bcannot (?:book|work|load|open)\b|\bcan not (?:book|work|load|open)\b|\bcould not (?:book|work|load|open)\b|\bcan['\u2019\u02BC]?t (?:book|work|load|open)\b|\bcouldn['\u2019\u02BC]?t (?:book|work|load|open)\b|\bdoesn['\u2019\u02BC]?t (?:book|work|load|open)\b|\bdoes not (?:book|work|load|open)\b|\bdidn['\u2019\u02BC]?t (?:book|work|load|open)\b|\bdid not (?:book|work|load|open)\b|\bhasn['\u2019\u02BC]?t (?:loaded|worked|opened)\b|\bhaven['\u2019\u02BC]?t (?:loaded|worked|opened)\b|\bhas not (?:loaded|worked|opened)\b|\bhave not (?:loaded|worked|opened)\b|\bnever (?:loaded|worked|opened)\b|\bisn['\u2019\u02BC]?t (?:booking|working|loading|opening|loaded)\b|\baren['\u2019\u02BC]?t (?:booking|working|loading|opening|loaded)\b|\b(?:was|were|do|does|did|ca|wo|have|has)n't booking\b|\bcannot booking\b|\bnot (?:booking|working|loaded|loading|opening)\b|\bfailed\b|\bbroken\b/i;
export function customerTurnAlreadyHasLink(text: string): boolean {
  const normalized = normalizeBookingNegationSpellings(text);
  return ALREADY_HAS_LINK_RE.test(normalized) && !LINK_FAILURE_RE.test(normalized);
}

/**
 * True when this turn is still pursuing an earlier booking ask (the link
 * will not book, the booking failed). Only then may a clock from an
 * earlier line name the slot: the follow-up is about that same ask, not a
 * new topic that merely happens to follow it.
 */
const BOOKING_FOLLOW_UP_RE = /\blink\b|\bbook\b/i;

/**
 * True when the reply asserts a call or meeting time as already existing
 * ("see you tomorrow at 11:30", "your call is at 11:30", "your appointment
 * is scheduled for tomorrow at 11:30"). These are not availability
 * affirmations ("that time works"), so replyNeedsAvailabilityCheck never
 * fires on them: the SMS path checks them against live bookings through
 * this separate predicate instead, and the voice path leaves them alone
 * (Connor, KYP Ads Nov 26; fix brief 1). A question, a denial ("your call
 * is not at 11:30"), an invitation to pick a time, or a proposal ("let's
 * talk tomorrow at 11:30") is not an assertion. A clock is required:
 * "see you then" names no time.
 */
const ASSERTED_BOOKING_RES = [
  /\bsee you\b[^.?!]{0,30}\bat\b/i,
  /\btalk to you\b[^.?!]{0,20}\bat\b/i,
  /\byour (?:call|appointment|meeting|session|visit)\b[^.?!]{0,40}\b(?:is|was)\b[^.?!]{0,30}\b(?:at|scheduled for)\b/i
];

/**
 * "Can't wait" / "cannot wait" is excitement about the booked time, not
 * a denial of it (fix brief 2): "I can't wait to see you tomorrow at
 * 11:30 AM!" must still run through the booking check, or an unbacked
 * time passes. The strip runs only for the denial test inside the
 * asserted-booking predicate; DENIAL_RE itself is untouched, so the
 * voice path (replyNeedsAvailabilityCheck) stays exactly as on main.
 * The curly and modifier apostrophes match the spelling fold used
 * elsewhere in this module.
 */
const CANT_WAIT_RE = /\bcan(?:not|['\u2019\u02BC]?t)\s+wait\b/gi;

function isAssertedBookingSentence(sentence: string): boolean {
  const trimmed = sentence.trim();
  if (trimmed.endsWith("?")) return false;
  if (DENIAL_RE.test(trimmed.replace(CANT_WAIT_RE, ""))) return false;
  if (INVITATION_RE.test(trimmed)) return false;
  if (!hasClock(trimmed)) return false;
  return ASSERTED_BOOKING_RES.some((re) => re.test(trimmed));
}

export function replyAssertsExistingBooking(reply: string): boolean {
  return sentences(reply).some(isAssertedBookingSentence);
}

/**
 * Clocks that belong to a business-hours phrase, not the booking: a
 * closing time ("we close at 5 PM", "the office closes at 5 PM"), an
 * opening time ("we open at 9 AM", "the office opens at 9 AM"), an
 * open-until time, an open-hours range ("open 9 AM to 5 PM"), an
 * arrive-by time, or an around time. These are blanked out of the
 * asserted sentence (same length, so day and zone positions do not
 * move) instead of counting as asserted times: without this, a match
 * on the hours clock alone could back a wrong asserted time ("We open
 * at 9 AM, see you tomorrow at 2 PM." passing on a 9 AM booking, fix
 * brief 4). The range alternative comes first: "open 9 AM to 5 PM"
 * starts with "open" plus a clock, so the plain "open at" arm would
 * otherwise blank only "open 9 AM" and leave the 5 PM clock behind.
 * The range arm covers an optional "at" or "from" and an optional
 * weekday or day range ("Mon", "Mon-Fri") between "open(s)" and the
 * first clock, and accepts "to", a hyphen, or a dash between the two
 * clocks (the dash forms are written as unicode escapes so the
 * source carries no literal dash glyph). It only matches an open
 * phrase: an appointment range with no "open" ("see you at 9 AM to
 * 10 AM") still counts as the booking.
 * The range arm keeps its separators to single optional whitespace
 * matches: a `\s*` before the optional meridiem followed by `\s+to`
 * lets the two runs split a long run of spaces many ways, which
 * CodeQL flags as a polynomial regular expression on uncontrolled
 * input (the sentence is model output). A single optional `\s?`
 * before each meridiem and around the separator cannot split a long
 * run, so the range match stays linear, and compact clocks ("9am to
 * 5pm") are blanked just like spaced ones ("9 AM to 5 PM").
 */
const HOURS_CLOCK_RE =
  /\bopens?\s+(?:(?:at|from)\s?)?(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:\s?-\s?(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Mon|Tue|Wed|Thu|Fri|Sat|Sun))?\s?)?\d{1,2}(?::[0-5]\d)?(?:\s?(?:a\.m\.|p\.m\.|am|pm))?\s?(?:to|-|\u2013|\u2014)\s?\d{1,2}(?::[0-5]\d)?(?:\s?(?:a\.m\.|p\.m\.|am|pm))?\b|\b(?:open\s+until|opens?\s+at|closes?\s+at|arrive\s+by|around)\s+\d{1,2}(?::[0-5]\d)?\s*(?:a\.m\.|p\.m\.|am|pm)?\b/gi;

/** One asserted sentence's clocks after the hours phrases are blanked out, in sentence order. */
export interface AssertedBookingGroups {
  ambiguous: boolean;
  groups: number[][];
  zone: string | null;
}

/**
 * Instants of the asserted sentence(s), grouped by sentence: the day
 * cue still comes from the whole reply, so "Tomorrow works. See you
 * at 11:30 AM." still resolves the day; only the clocks are scoped to
 * the asserted sentences. The zone is not carried: a zone named in
 * another sentence must not override the business zone for the
 * asserted clock, the way the whole-reply parse's proximity window
 * already keeps it from doing. Clocks named by a hours phrase in the
 * same sentence are blanked out before parsing, so they never count
 * as asserted times. A group can be empty when a sentence's only
 * clocks were hours clocks; the guard skips those, and the flat
 * instants are empty in that case. The guard decides per sentence
 * (fix brief 4): within one sentence, one clock matching a booking
 * is enough once the hours clocks are gone, but every asserted
 * sentence must pass, so an unbacked second sentence cannot ride
 * along on the first one's match.
 */
export function assertedBookingInstantsBySentence(
  reply: string,
  businessTimezone: string | null,
  now: Date
): AssertedBookingGroups {
  const asserted = sentences(reply).filter(isAssertedBookingSentence);
  const cues: InstantCues = { day: latestDay(reply) };
  let ambiguous = false;
  const groups: number[][] = [];
  let zone: string | null = null;
  for (const sentence of asserted) {
    const cleaned = sentence.replace(HOURS_CLOCK_RE, (match) => " ".repeat(match.length));
    const parsed = parseRequestedInstants(cleaned, businessTimezone, now, cues);
    if (parsed.ambiguous) ambiguous = true;
    groups.push(parsed.instants);
    zone = zone ?? parsed.zone;
  }
  return { ambiguous, groups, zone };
}

/**
 * Instants of the asserted sentence(s) only: a second clock in another
 * sentence ("We close at 5 PM.") must not block a real booking (fix
 * brief 2). The day cue still comes from the whole reply, so "Tomorrow
 * works. See you at 11:30 AM." still resolves the day; only the clocks
 * are scoped to the asserted sentences. The zone is not carried: a zone
 * named in another sentence must not override the business zone for the
 * asserted clock, the way the whole-reply parse's proximity window
 * already keeps it from doing. Clocks named by a hours phrase in the
 * same sentence (fix brief 3, extended in fix brief 4) are blanked out
 * before parsing, so they never count as asserted times.
 */
export function assertedBookingInstants(
  reply: string,
  businessTimezone: string | null,
  now: Date
): ParsedRequest {
  const { ambiguous, groups, zone } = assertedBookingInstantsBySentence(
    reply,
    businessTimezone,
    now
  );
  return { ambiguous, instants: [...new Set(groups.flat())], zone };
}

/**
 * True when this reply agrees that a specific time is fine.
 *
 * Scoped to the CURRENT customer turn: a clock from an earlier line counts
 * only when this turn is still pursuing that booking, and a reply that
 * only shares a booking link, answers a calendar-email request, confirms
 * an existing booking, or acknowledges a soft "I will book later" never
 * triggers on a history clock alone. An explicit affirmation grounded in
 * the current turn or the reply itself ("That time works", a clock in the
 * reply) still triggers: the exemption is about history clocks, not about
 * letting a real confirmation through unchecked. A booking link is not
 * evidence, and it is not an affirmation on its own either.
 *
 * An asserted booking time ("see you tomorrow at 11:30") does NOT
 * trigger this function: it is not an availability affirmation, and
 * the voice path (confirmationViolates) must stay exactly as on main,
 * since the voice path has no live booking lookup to pass it (fix
 * brief 1). The SMS path checks asserted times against live bookings
 * through the separate replyAssertsExistingBooking predicate instead.
 */
export function replyNeedsAvailabilityCheck(reply: string, customerText: string): boolean {
  const current = currentCustomerTurn(customerText);
  const scopedNamed = hasClock(current) || hasClock(reply);
  // A "link"/"book" turn is a follow-up only when it is still pursuing
  // the earlier booking ask. A soft "I'll book later" ack, a
  // calendar-email request, and an existing-booking claim all contain
  // "book" or "link" ("I'll book it later", "email me the calendar
  // link") but are not follow-ups, and neither is a turn that already
  // has the link with no problem reported ("I already got the link"):
  // a history clock must not name the slot for them
  // (lupe/correctness/follow-up-regex-defeats-ack-exemption,
  // cursor/bugbot link-ack-retriggers-history-clock-guard). A reschedule
  // intent is not a follow-up either: the lead is abandoning the earlier
  // ask for a new time, so the old clock must not name the slot (Duane,
  // "I will reschedule", Nov 2026).
  const followUp =
    BOOKING_FOLLOW_UP_RE.test(current) &&
    !customerTurnRequestsCalendarEmail(current) &&
    !customerTurnRequestsReschedule(current) &&
    !customerTurnSoftBookingAck(current) &&
    !customerTurnClaimsExistingBooking(current) &&
    !customerTurnAlreadyHasLink(current);
  const historyNamed = scopedNamed || (followUp && hasClock(customerText));
  const affirms = (named: boolean): boolean =>
    sentences(reply).some((sentence) => sentenceAffirms(sentence, named));
  if (!affirms(historyNamed)) return false;
  if (affirms(scopedNamed)) return true;
  // The reply affirms only because a history clock named the slot, and
  // this turn is still pursuing that booking (a link that will not book,
  // a booking that failed). A history clock never names the slot for a
  // calendar-email request, a reschedule intent, an existing-booking
  // claim, or a soft "I will book later" ack: historyNamed is false for
  // those turns, so the !affirms(historyNamed) check above already
  // returned false.
  return followUp;
}

/** Day or zone from earlier lines, never their clocks. */
function cuesFromEarlier(lines: string[], index: number): InstantCues {
  const chosen = lines[index];
  const needDay = latestDay(chosen) === null;
  const needZone = zoneHits(chosen).length === 0;
  if (!needDay && !needZone) return {};
  let day: DayCue | null = null;
  let zone: string | null = null;
  for (let i = index - 1; i >= 0; i--) {
    if (needDay && day === null) day = latestDay(lines[i]);
    if (needZone && zone === null) {
      const hits = zoneHits(lines[i]);
      if (hits.length > 0) zone = hits[hits.length - 1].tz;
    }
    if ((!needDay || day !== null) && (!needZone || zone !== null)) break;
  }
  return { day, zone };
}

/**
 * The latest customer line that names a time, plus a day or zone from an
 * earlier line when that latest line leaves it out.
 *
 * History stays in the transcript so a follow-up with no clock ("that link
 * will not book") can still see the ask. Earlier clocks are not extra slots
 * that all have to be open, and an old hedge must not make a later specific
 * time ambiguous. The carried zone is applied to the clock itself, so a long
 * follow-up does not fall back to the business timezone.
 */
const OFFER_LINE_PREFIX_RE = /^(?:owner|staff)\s*:/i;
const UNAVAILABLE_RE =
  /\b(?:not available|not an open|not open|not bookable|won'?t work|will not work|does(?:n't| not) work|is(?:n't| not) (?:open|free|available))\b/i;

export function offerBody(line: string): string | null {
  const trimmed = line.trim();
  const match = OFFER_LINE_PREFIX_RE.exec(trimmed);
  if (!match) return null;
  const rest = trimmed.slice(match[0].length).replace(/^\s+/, "");
  if (/[\n\r\u2028\u2029]/.test(rest)) return null;
  return rest.trim();
}

/**
 * True when an Owner or Staff line already proposed this instant. The
 * coworker must not tell the lead that time is unavailable.
 */
export function ownerOfferedInstants(
  customerText: string,
  instants: number[],
  businessTimezone: string | null,
  now: Date
): boolean {
  if (instants.length === 0) return false;
  for (const raw of customerText.split("\n")) {
    const body = offerBody(raw);
    if (!body) continue;
    const offered = parseRequestedInstants(body, businessTimezone, now);
    if (offered.ambiguous || offered.instants.length === 0) continue;
    for (const instant of offered.instants) {
      if (instants.some((wanted) => Math.abs(wanted - instant) <= AVAILABILITY_MATCH_MS)) return true;
    }
  }
  return false;
}

export function parseCustomerTurn(
  customerText: string,
  businessTimezone: string | null,
  now: Date
): ParsedRequest {
  const lines = customerText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length <= 1) return parseRequestedInstants(customerText.trim(), businessTimezone, now);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (offerBody(lines[i]) !== null) continue;
    const parsed = parseRequestedInstants(lines[i], businessTimezone, now);
    if (parsed.ambiguous || parsed.instants.length > 0) {
      return parseRequestedInstants(lines[i], businessTimezone, now, cuesFromEarlier(lines, i));
    }
  }
  const lastCustomer = [...lines].reverse().find((line) => offerBody(line) === null) ?? lines[lines.length - 1];
  return parseRequestedInstants(lastCustomer, businessTimezone, now);
}

function confirmedInstants(
  reply: string,
  customerText: string,
  businessTimezone: string | null,
  now: Date
): ParsedRequest {
  const fromReply = parseRequestedInstants(reply, businessTimezone, now);
  if (fromReply.ambiguous || fromReply.instants.length > 0) return fromReply;
  return parseCustomerTurn(customerText, businessTimezone, now);
}

function formatSlot(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short"
  }).format(date);
}

function formatList(slots: SlotInstant[], timeZone: string): string {
  const labels = slots
    .slice(0, 3)
    .map((slot) => formatSlot(slot.startIso, timeZone))
    .filter((label) => label.length > 0);
  if (labels.length === 0) return "";
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
}


export type AvailabilityQuestionWindow =
  | {
      status: "ok";
      earliestMs: number;
      latestMs: number;
      label: string;
      timezone: string;
      /**
       * A clock bound that applies on every day of a broader window
       * ("this week after 3pm", "tomorrow before 3pm"). The interval
       * alone cannot express it: a morning slot on a later day sits
       * inside [earliestMs, latestMs) yet outside the ask, so slot
       * filtering must also check the slot's local clock.
       */
      dailyClock?: { relation: "after" | "before"; minutes: number };
    }
  | {
      status: "unverified";
      detail: "timezone_unclear" | "window_unclear" | "window_past";
      label: string;
      timezone: string | null;
    };

// Real time context only. A bare relation word ("on", "by", "before",
// "after") is never temporal by itself: "available on Amazon" and
// "availability on the 2nd floor" name a place or object, not a
// booking window. The relation counts only through the real day,
// segment, holiday, date, or clock that follows it (lupe review,
// PR #2590).
const AVAILABILITY_TEMPORAL_RE =
  /\b(?:today|tonight|tomorrow|week|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday|christmas|new\s+year|thanksgiving|halloween|morning|afternoon|evening|noon|midnight)\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?\b/i;

// "Anything" alone is not an availability ask: "anything on the
// pricing?" and "anything by the pool?" carry only a bare relation
// word, no date or time. It counts only beside a real date/time token
// the window parser honors (a day, segment, holiday, or date form) or
// an explicit availability/booking term (lupe review, PR #2590).
const AVAILABILITY_ANYTHING_RE =
  /\b(?:today|tonight|tomorrow|week|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday|christmas|new\s+year|thanksgiving|halloween|independence\s+day|july\s+fourth|valentine|morning|afternoon|evening|noon|midnight|open|available|availability|openings?|slots?|book(?:ing|ed)?|appointments?|schedul(?:e|ed|ing)|times?)\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?\b/i;

function availabilityQuestionText(customerText: string): string {
  return currentCustomerTurn(customerText)
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .trim();
}

/**
 * "Good morning" is a greeting, not the asked segment: drop the
 * segment word from the greeting phrase so "Good morning! Anything
 * tomorrow?" asks about tomorrow, not tomorrow morning, and a
 * greeting alone never makes "anything" an availability ask. A real
 * segment later in the turn ("good morning, anything tomorrow
 * afternoon?") still counts (lupe review, PR #2590). The greeting
 * segment is never temporal context either: "Good morning, are you
 * available to talk?" is not an availability question, because the
 * only time word is the greeting (Bugbot, PR #2590). An explicit
 * ask beside a greeting ("Good morning, any openings?", "Good
 * morning, what times are open?") still counts through its own
 * booking words, never through the greeting.
 */
function stripGreetingSegment(lower: string): string {
  return lower.replace(/\bgood\s+(?:morning|afternoon|evening)\b/g, "good");
}

/**
 * True when the current lead turn asks whether a booking time is open.
 * Product stock and a bare "are you available to talk" with no booking
 * context are not calendar questions. A named person, a schedule word, or
 * a time window supplies that context.
 */
export function customerTurnAsksAvailability(customerText: string): boolean {
  const text = availabilityQuestionText(customerText);
  const lower = text.toLowerCase();
  if (!lower) return false;
  if (/\b(?:in stock|available to (?:buy|purchase|order)|availability of (?:the|this|that) (?:product|item))\b/.test(lower)) {
    return false;
  }
  // A clock bound is a real time token even when the hour is bare or
  // HH:MM with no am/pm: "anything after 3" and "anything after 3:30"
  // ask about open times (Bugbot, PR #2590). A clock range counts
  // through its explicit clock end.
  // A quantity phrase is not a clock: "anything after 3 people" and
  // "anything after 3 minutes" name a count, so a bound candidate
  // followed by a quantity suffix (or a quantity range) does not
  // count, and only an explicit clock form (HH:MM or an am/pm clock)
  // counts with no relation word (Bugbot, PR #2590).
  const clockContext =
    new RegExp(
      "\\b(?:before|after|by|at)\\s+\\d{1,2}(?::[0-5]\\d)?" +
        "(?:\\s?(?:a\\.m\\.|p\\.m\\.|am|pm))?\\b(?!" +
        QUANTITY_AFTER_BARE_HOUR_RE.source.slice(1) +
        ")(?!\\s?(?:-|\\u2013|\\u2014)\\s?\\d{1,2}" +
        QUANTITY_AFTER_BARE_HOUR_RE.source.slice(1) +
        ")"
    ).test(lower) ||
    /\b\d{1,2}(?::[0-5]\d|\s?(?:a\.m\.|p\.m\.|am|pm))\b/.test(lower);
  // Temporal context reads the greeting-stripped text: the segment
  // word inside "good morning/afternoon/evening" is a greeting, not
  // a time window, so it cannot supply booking context by itself.
  const temporal = AVAILABILITY_TEMPORAL_RE.test(stripGreetingSegment(lower)) || clockContext;
  // "Available/availability" followed by a relation word and a
  // non-time object names a place, color, or count, never a booking
  // window: "available on Amazon", "availability on the 2nd floor",
  // "available in blue", "availability after 3 people". A real day,
  // segment, holiday, date, clock, or booking noun after the
  // relation still counts through temporal or booking context.
  const nonTimeAvailabilityObject =
    /\b(?:available|availability)\s+(?:on|in|by|before|after)\s+(?!(?:the\s+)?(?:today|tonight|tomorrow|this|next|week|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday|morning|afternoon|evening|noon|midnight|christmas|new\s+year|thanksgiving|halloween|independence\s+day|july\s+fourth|valentine|appointments?|openings?|slots?|calendar|schedule|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d))/i.test(
      lower
    ) ||
    /\b(?:available|availability)\s+(?:on|in|by|before|after)\s+(?:the\s+)?\d{1,2}(?:st|nd|rd|th)\s+floor\b/.test(
      lower
    ) ||
    new RegExp(
      "\\b(?:available|availability)\\s+(?:on|in|by|before|after)\\s+(?:the\\s+)?\\d{1,2}" +
        QUANTITY_AFTER_BARE_HOUR_RE.source.slice(1)
    ).test(lower);
  // A standalone business-time ask needs no separate window: "any
  // availability?", "what is your availability?", "are you
  // available?", "any openings/slots/appointments?" (lupe review,
  // PR #2590). It counts only when nothing follows except
  // punctuation, or the tail is a real time or booking context.
  // A product, stock, size, color, or other object tail is not a
  // calendar ask, and "next available" counts only alone or beside
  // an appointment, slot, time, opening, day, or date. A greeting
  // before it adds nothing, and "are you available to talk?" stays
  // a non-ask because the bare form must end the clause.
  const standaloneAvailabilityAsk =
    /\b(?:any\s+availability|what(?:'s|\s+is)\s+(?:your|the)\s+availability|do\s+you\s+have\s+(?:any\s+)?availability|when\s+(?:are\s+you|is\s+(?!the\b|this\b|that\b|it\b|a\b|an\b)[a-z]+)\b[^.?!]{0,60}\bavailable)(?=\s*(?:[?.!,;:]|$)|\s+(?:(?:on|in|for|before|after|by|at)\s+)?(?:an?\s+|the\s+)?(?:today|tonight|tomorrow|this|next|week|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday|morning|afternoon|evening|noon|midnight|christmas|new\s+year|thanksgiving|halloween|independence\s+day|july\s+fourth|valentine|appointments?|openings?|slots?|calendar|schedule|times?|days?|dates?|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d{1,2}(?::[0-5]\d|\s?(?:a\.m\.|p\.m\.|am|pm))|\d{1,2}\/\d{1,2})\b)|\bare\s+you\s+available\s*(?=[?.!]|$)|\bnext\s+available(?:\s+(?:appointments?|slots?|times?|openings?|days?|dates?|today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d{1,2}(?::[0-5]\d|\s?(?:a\.m\.|p\.m\.|am|pm))|\d{1,2}\/\d{1,2}))?(?=\s*(?:[?.!,;:]|$))/.test(
      lower
    );
  const standaloneBookingAsk =
    /\bany\s+(?:openings?|slots?|appointments?|times?)\b|\bdo\s+you\s+have\s+(?:any\s+)?(?:openings?|slots?|appointments?)\b|\b(?:earliest|next)\s+(?:opening|slot|appointment)\b/.test(
      lower
    );
  if ((standaloneAvailabilityAsk && !nonTimeAvailabilityObject) || standaloneBookingAsk) {
    return true;
  }
  const bookingContext =
    temporal ||
    /\b(?:calendar|schedule|appointments?|booking|book|slots?|openings?|call|meeting|session|visit)\b/.test(
      lower
    ) ||
    /\b(?:open|free)\s+(?:times?|slots?|days?)\b/.test(lower) ||
    /\bwhat\s+(?:times?|days?)\b[^.?!]{0,60}\b(?:open|available|free)\b/.test(lower) ||
    /\bwhen\s+(?:are\s+you|is\s+(?!the\b|this\b|that\b|it\b|a\b|an\b)[a-z]+)\b[^.?!]{0,60}\b(?:open|available|free)\b/.test(lower);
  const explicitAvailability = /\b(?:availability|available)\b/.test(lower);
  const explicitBooking =
    /\b(?:openings?|open\s+(?:times?|slots?|days?)|free\s+(?:times?|slots?|days?))\b/.test(lower) ||
    /\banything\s+open\b/.test(lower) ||
    /\bany\s+(?:openings?|slots?|times?|appointments?)\b/.test(lower) ||
    /\bwhat\s+(?:times?|days?)\b[^.?!]{0,60}\b(?:open|available|free)\b/.test(lower) ||
    /\bwhen\s+(?:are\s+you|is\s+(?!the\b|this\b|that\b|it\b|a\b|an\b)[a-z]+)\b[^.?!]{0,60}\b(?:open|free)\b/.test(lower) ||
    /\b(?:earliest|next)\s+(?:opening|slot|appointment)\b/.test(lower);
  if (((explicitAvailability && !nonTimeAvailabilityObject) || explicitBooking) && bookingContext) {
    return true;
  }
  const anything = /\banything\b/.test(lower);
  // "Anything" still reads the greeting-stripped text: a greeting
  // segment alone ("Good morning! Anything?") is not the asked
  // window, so it never makes "anything" an ask by itself.
  if (
    anything &&
    !nonTimeAvailabilityObject &&
    (AVAILABILITY_ANYTHING_RE.test(stripGreetingSegment(lower)) || clockContext)
  ) {
    return true;
  }
  const bookAsk =
    /\b(?:can|could|may)\s+i\s+(?:book|schedule|get in|come in)\b/.test(lower) ||
    /\b(?:looking|hoping|need|want|trying)\b[^.?!]{0,60}\b(?:book|schedule|appointment|opening|slot)\b/.test(lower);
  return bookAsk && temporal;
}

/**
 * A tenant's blanket never-auto-reply instruction, in the small set of
 * unqualified forms tenants actually write ("Inbound texts get no AI
 * reply. James answers them himself."). Brian, Dec 30 2026: the
 * booking-link behavior must not start replying on a tenant whose
 * instructions say not to, exactly as the owner set it. This is not a
 * general free-text parser. The WHOLE clause must be the blanket ban,
 * anchored at both ends: any trailing condition ("do not auto-reply
 * to leads outside business hours", "inbound texts get no AI reply
 * for pricing questions", "do not reply to inbound texts from
 * existing clients") means the tenant limited the rule, so it never
 * suppresses and cannot silently drop a lead reply (Bugbot,
 * PR #2590). A booking-link or reply instruction elsewhere in the
 * instructions is a mixed instruction and also never suppresses; a
 * negated one ("never send a booking link") is not mixed. Platform
 * settings plus flow/contact suppression upstream still decide every
 * other case. Scoped by callers to availability questions only.
 */
const TENANT_NO_AUTO_REPLY_CLAUSE_RE =
  /^(?:inbound texts? (?:get|receive) no (?:ai )?repl(?:y|ies)|inbound texts? never get an? (?:ai )?reply|no (?:ai )?repl(?:y|ies) (?:to|for) inbound texts?|(?:do not|never|don't) (?:auto[- ]?)?reply to inbound texts?|(?:do not|never|don't) auto[- ]?reply to (?:leads|customers|inbound texts?)|ai (?:must not|should not|does not) reply to inbound texts?)(?: ever| at all)?$/;
const TENANT_BOOKING_LINK_INSTRUCTION_RE =
  /\b(?:send|share|include|provide|give|reply with|respond with)\b[^.;\n]{0,80}\b(?:booking|scheduling|calendar) link\b|\breply to availability\b/;
const TENANT_NEGATED_INSTRUCTION_RE =
  /\b(?:do not|don't|never|must not|should not)\b[^.;\n]*\b(?:send|share|include|provide|give|reply|respond)\b/;

export function tenantInstructionsForbidAutoReply(instructionText: string): boolean {
  const normalized = instructionText
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .toLowerCase();
  const clauses = normalized.split(/[.;\n]+/).map((rawClause) =>
    rawClause
      .replace(/^[\s#>*\-]+/, "")
      .replace(/^rule zero\s*[:\-]?\s*/, "")
      .replace(/[!,\s]+$/, "")
      .trim()
  );
  const mixedInstruction = clauses.some(
    (clause) =>
      TENANT_BOOKING_LINK_INSTRUCTION_RE.test(clause) &&
      !TENANT_NEGATED_INSTRUCTION_RE.test(clause)
  );
  if (mixedInstruction) return false;
  return clauses.some((clause) => TENANT_NO_AUTO_REPLY_CLAUSE_RE.test(clause));
}

const AVAILABILITY_HANDOFF_RE =
  /\b(?:will|we'll|i'll|he'll|she'll|they'll)\s+(?:follow up|get back|reach out|be in touch|let you know|check|ask|find out|contact you|call you back|text you back)\b|\b(?:follow up|reach out|get back to you|be in touch)\b|\blet me\s+(?:check|ask|find out|look)\b|\bsomeone\b[^.?!]{0,50}\b(?:will|can)\s+(?:follow up|reach out|contact|call|text|check)\b|\b(?:team|owner)\b[^.?!]{0,50}\b(?:will|can)\s+(?:follow up|reach out|contact|call|text|check)\b/i;

function replyHasBookingLink(reply: string): boolean {
  if (replyMentionsBookingPage(reply)) return true;
  const urls = [...reply.matchAll(/https?:\/\/[^\s)]+/gi)].map((match) => match[0]);
  return urls.some((url) => /(?:book|schedule|calendar|appointment|reschedul)/i.test(url));
}

/**
 * The deterministic send-time trigger for an availability question: the
 * lead asked for open times and the model would hand the question off or
 * promise a follow-up without sending a booking link. The calendar must
 * be read for the asked window before that reply can go out.
 */
export function replyNeedsAvailabilityQuestionCheck(
  reply: string,
  customerText: string
): boolean {
  return (
    customerTurnAsksAvailability(customerText) &&
    AVAILABILITY_HANDOFF_RE.test(reply) &&
    !replyHasBookingLink(reply)
  );
}


const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12
};

function dayStartMs(ymd: Ymd, timeZone: string): number {
  return (zonedWallToUtc(ymd.y, ymd.m, ymd.d, 0, 0, timeZone) as Date).getTime();
}

function dayAtMs(ymd: Ymd, hour: number, timeZone: string): number {
  return (zonedWallToUtc(ymd.y, ymd.m, ymd.d, hour, 0, timeZone) as Date).getTime();
}

function nextAnnualYmd(month: number, day: number, base: Ymd, relation: string): Ymd {
  let ymd = { y: base.y, m: month, d: day };
  const baseMs = Date.UTC(base.y, base.m - 1, base.d);
  const dateMs = Date.UTC(ymd.y, ymd.m - 1, ymd.d);
  if (relation === "before" ? dateMs <= baseMs : dateMs < baseMs) {
    ymd = { y: base.y + 1, m: month, d: day };
  }
  return ymd;
}

function holidayYmd(lower: string, base: Ymd, relation: string): { ymd: Ymd; name: string } | null {
  const named: Array<{ re: RegExp; month: number; day: number; name: string }> = [
    { re: /\bchristmas eve\b/, month: 12, day: 24, name: "Christmas Eve" },
    { re: /\bchristmas\b/, month: 12, day: 25, name: "Christmas" },
    { re: /\bnew year'?s eve\b/, month: 12, day: 31, name: "New Year's Eve" },
    { re: /\bnew year(?:'?s day)?\b/, month: 1, day: 1, name: "New Year's Day" },
    { re: /\bhalloween\b/, month: 10, day: 31, name: "Halloween" },
    { re: /\bindependence day\b|\bjuly fourth\b/, month: 7, day: 4, name: "Independence Day" },
    { re: /\bvalentine'?s day\b/, month: 2, day: 14, name: "Valentine's Day" }
  ];
  for (const holiday of named) {
    if (holiday.re.test(lower)) {
      return {
        ymd: nextAnnualYmd(holiday.month, holiday.day, base, relation),
        name: holiday.name
      };
    }
  }
  if (/\bthanksgiving\b/.test(lower)) {
    const thanksgiving = (year: number): Ymd => {
      const first = new Date(Date.UTC(year, 10, 1));
      const offset = (4 - first.getUTCDay() + 7) % 7;
      return { y: year, m: 11, d: 1 + offset + 21 };
    };
    let ymd = thanksgiving(base.y);
    const baseMs = Date.UTC(base.y, base.m - 1, base.d);
    const dateMs = Date.UTC(ymd.y, ymd.m - 1, ymd.d);
    if (relation === "before" ? dateMs <= baseMs : dateMs < baseMs) {
      ymd = thanksgiving(base.y + 1);
    }
    return { ymd, name: "Thanksgiving" };
  }
  return null;
}

function explicitDateYmd(
  lower: string,
  base: Ymd,
  relation: string
): { ymd: Ymd; name: string } | null {
  const monthDay = lower.match(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/
  );
  const slash = lower.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  const month = monthDay ? MONTHS[monthDay[1]] : slash ? Number(slash[1]) : 0;
  const day = monthDay ? Number(monthDay[2]) : slash ? Number(slash[2]) : 0;
  const rawYear = monthDay?.[3] ?? slash?.[3];
  if (!month || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(2024, month - 1, day));
  if (probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  let year = rawYear ? Number(rawYear) : base.y;
  if (year < 100) year += 2000;
  let ymd = { y: year, m: month, d: day };
  if (!rawYear) ymd = nextAnnualYmd(month, day, base, relation);
  const name = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "long",
    day: "numeric"
  }).format(new Date(Date.UTC(ymd.y, ymd.m - 1, ymd.d)));
  return { ymd, name };
}

function relationBefore(lower: string, index: number): string {
  const before = lower.slice(Math.max(0, index - 24), index);
  // Modifiers may sit between the relation and the date: "before next
  // Christmas", "before this Friday", "after the Thanksgiving" all name
  // the same relation as the bare "before Christmas" (Bugbot, PR #2590).
  const match = before.match(/\b(before|after|by)\s+(?:(?:next|this|the)\s+)*$/);
  return match ? match[1] : "on";
}

function dateWindow(
  ymd: Ymd,
  name: string,
  relation: string,
  now: Date,
  timeZone: string
): AvailabilityQuestionWindow {
  const start = dayStartMs(ymd, timeZone);
  const end = dayStartMs(addDays(ymd, 1), timeZone);
  const label =
    relation === "before"
      ? `before ${name}`
      : relation === "after"
        ? `after ${name}`
        : relation === "by"
          ? `by ${name}`
          : `on ${name}`;
  // "on" that date starts at that day's start, never at now: a slot
  // earlier than the asked date is not open ON that date (lupe review,
  // PR #2590). "before" and "by" run from now; "after" from day end.
  const earliestMs =
    relation === "after" ? end : relation === "on" ? start : now.getTime();
  const latestMs = relation === "before" ? start : relation === "after" ? end + 7 * 86400000 : end;
  if (latestMs <= now.getTime()) {
    return { status: "unverified", detail: "window_past", label, timezone: timeZone };
  }
  return {
    status: "ok",
    earliestMs: Math.max(earliestMs, now.getTime()),
    latestMs,
    label,
    timezone: timeZone
  };
}

function segmentWindow(
  ymd: Ymd,
  dayLabel: string,
  segment: string | null,
  now: Date,
  timeZone: string
): AvailabilityQuestionWindow {
  const bounds: Record<string, [number, number]> = {
    morning: [5, 12],
    afternoon: [12, 17],
    evening: [17, 24],
    tonight: [17, 24]
  };
  const [startHour, endHour] = segment ? bounds[segment] : [0, 24];
  const earliestMs = Math.max(dayAtMs(ymd, startHour, timeZone), now.getTime());
  const latestMs =
    endHour === 24 ? dayStartMs(addDays(ymd, 1), timeZone) : dayAtMs(ymd, endHour, timeZone);
  const label = segment ? `${dayLabel} ${segment}` : dayLabel;
  if (latestMs <= now.getTime()) {
    return { status: "unverified", detail: "window_past", label, timezone: timeZone };
  }
  return { status: "ok", earliestMs, latestMs, label, timezone: timeZone };
}

type ClockBound = { relation: "after" | "before"; minutes: number };

/**
 * An "after 3pm" / "before 12:30pm" clock bound in the ask, or null.
 * "by 3pm" is a before bound ("anything tomorrow by 3pm" includes a
 * 10am slot), never the exact 3pm slot. "around 3pm" is not a bound
 * this parser reads completely, so it stays unverified rather than
 * narrowing to one slot and claiming nothing is open (lupe review,
 * PR #2590). A bare 1-12 hour with no am/pm after before/after/by/at/around is an
 * ambiguous clock bound and is never silently dropped: whatever
 * temporal phrase follows ("the day after tomorrow", "before
 * Christmas", "later today", "noon"), dropping it would widen the
 * window past the ask, so the caller stays unverified. Only a clearly
 * non-temporal quantity or unit ("after 3 people", "after 3 minutes")
 * is not a clock. A 24-hour clock ("after 15:00") needs no am/pm.
 * Two different bounds, or a bound no slot can satisfy, are ambiguous
 * for the same reason: this parser reads one bound completely or
 * stays unverified.
 * Every candidate is scanned, so a quantity or an explicit bound
 * earlier in the ask cannot hide a later ambiguous one (Bugbot,
 * PR #2590).
 */
function clockBoundOf(lower: string): ClockBound | "ambiguous" | null {
  let bound: ClockBound | null = null;
  let multiple = false;
  for (const match of lower.matchAll(
    /\b(after|before|by|at|around)\s+(\d{1,2})(?::([0-5]\d))?\s*(a\.m\.|p\.m\.|am|pm)?\b/g
  )) {
    const rawHour = Number(match[2]);
    if (!match[4] && rawHour <= 12) {
      const suffix = lower.slice((match.index as number) + match[0].length);
      if (!QUANTITY_AFTER_BARE_HOUR_RE.test(suffix)) return "ambiguous";
      continue;
    }
    if (match[1] === "around") return "ambiguous";
    if (match[1] === "at") continue;
    if (!match[4] && !match[3]) continue;
    const hour = to24(rawHour, match[4]);
    if (hour === null) continue;
    const candidate: ClockBound = {
      relation: match[1] === "by" ? "before" : (match[1] as "after" | "before"),
      minutes: hour * 60 + (match[3] ? Number(match[3]) : 0)
    };
    // Two different bounds ("after 3pm before 5pm") are a range this
    // parser does not read completely: keeping only the first would
    // count slots outside the ask as open, so the window stays
    // unverified. Repeating the same bound is redundant, not a range.
    if (
      bound &&
      (bound.relation !== candidate.relation || bound.minutes !== candidate.minutes)
    ) {
      multiple = true;
    }
    bound ??= candidate;
  }
  if (multiple) return "ambiguous";
  // An impossible bound ("before 12am", "after 11:59pm") is one no
  // slot start can satisfy on any day. It stays unverified in every
  // context, never a proved-empty window (Bugbot, PR #2590).
  if (
    bound &&
    ((bound.relation === "before" && bound.minutes === 0) ||
      (bound.relation === "after" && bound.minutes >= 1439))
  ) {
    return "ambiguous";
  }
  return bound;
}

function clockBoundLabel(bound: ClockBound): string {
  const hour24 = Math.floor(bound.minutes / 60);
  const minute = bound.minutes % 60;
  const suffix = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${bound.relation} ${hour12}:${pad(minute)} ${suffix}`;
}

/**
 * Apply a clock bound inside a broader window ("this week after 3pm"
 * is the week, each day after 3pm, not one 30-minute slot; Bugbot,
 * PR #2590). The bound rides on the window as dailyClock for slot
 * filtering. A bound no instant in the window can satisfy ("tomorrow
 * morning after 5pm") is unverified, never "nothing is open".
 */
function applyClockBound(
  window: AvailabilityQuestionWindow,
  bound: ClockBound | null,
  timeZone: string
): AvailabilityQuestionWindow {
  if (!bound || window.status !== "ok") return window;
  const hour = Math.floor(bound.minutes / 60);
  const minute = bound.minutes % 60;
  const first = zonedYmd(new Date(window.earliestMs), timeZone);
  let ymd: Ymd = { y: first.y, m: first.m, d: first.d };
  while (dayStartMs(ymd, timeZone) < window.latestMs) {
    const dayStart = dayStartMs(ymd, timeZone);
    const dayEnd = dayStartMs(addDays(ymd, 1), timeZone);
    const boundMs = (
      zonedWallToUtc(ymd.y, ymd.m, ymd.d, hour, minute, timeZone) as Date
    ).getTime();
    const start = Math.max(window.earliestMs, dayStart);
    const end = Math.min(window.latestMs, dayEnd);
    const satisfiable =
      bound.relation === "after"
        ? Math.max(start, boundMs) < end
        : start < Math.min(end, boundMs);
    if (satisfiable) {
      return {
        ...window,
        label: `${window.label} ${clockBoundLabel(bound)}`,
        dailyClock: bound
      };
    }
    ymd = addDays(ymd, 1);
  }
  return {
    status: "unverified",
    detail: "window_unclear",
    label: "the window you asked about",
    timezone: timeZone
  };
}

/**
 * True when a slot start falls inside the asked window, including a
 * daily clock bound: "this week after 3pm" excludes a 10am slot on a
 * later day even though the instant sits inside the week's interval.
 */
export function availabilityWindowIncludesSlot(
  window: Extract<AvailabilityQuestionWindow, { status: "ok" }>,
  slotMs: number
): boolean {
  if (!Number.isFinite(slotMs) || slotMs < window.earliestMs || slotMs >= window.latestMs) {
    return false;
  }
  if (!window.dailyClock) return true;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: window.timezone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit"
  }).formatToParts(new Date(slotMs));
  /* c8 ignore next -- Intl always emits every requested part */
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  const minutes = get("hour") * 60 + get("minute");
  return window.dailyClock.relation === "after"
    ? minutes > window.dailyClock.minutes
    : minutes < window.dailyClock.minutes;
}

/**
 * True when the ask names more than one distinct day cue. The window
 * parser below resolves one cue completely; picking the first of
 * several ("Friday or Saturday", "today or tomorrow") would judge only
 * part of the asked window and could claim nothing is open while the
 * other day has slots. The caller answers unverified instead. Phrases
 * are masked as they are counted so "this weekend" is one cue, not a
 * weekend plus a week, and "the day after tomorrow" is one cue, not
 * that day plus tomorrow.
 */
function hasMultipleDistinctDayCues(lower: string): boolean {
  const cues = new Set<string>();
  lower
    .replace(/\bday after tomorrow\b/g, () => {
      cues.add("day-after-tomorrow");
      return " ";
    })
    .replace(/\b(this|next)\s+weekend\b/g, (_match, which: string) => {
      cues.add(`${which}-weekend`);
      return " ";
    })
    .replace(/\bweekend\b/g, () => {
      cues.add("weekend");
      return " ";
    })
    .replace(/\b(this|next)\s+week\b/g, (_match, which: string) => {
      cues.add(`${which}-week`);
      return " ";
    })
    .replace(
      /\b(next\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/g,
      (_match, next: string | undefined, day: string) => {
        cues.add(next ? `next-${day}` : day);
        return " ";
      }
    )
    .replace(/\b(today|tonight|tomorrow)\b/g, (_match, day: string) => {
      cues.add(day === "tonight" ? "today" : day);
      return " ";
    });
  return cues.size > 1;
}


const SEGMENT_REFERENCE_RE =
  "(?:day after tomorrow|today|tomorrow|tonight|(?:next\\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|christmas(?:\\s+eve)?|new\\s+year(?:'s\\s+(?:eve|day))?|thanksgiving|halloween|independence\\s+day|july\\s+fourth|valentine(?:'s\\s+day)?|(?:this|next)\\s+(?:week|weekend)|weekend|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?|\\d{1,2}/\\d{1,2}(?:/\\d{2,4})?)";

/**
 * The one segment word a window may use, or "unclear" when segment
 * words cannot be read completely. A segment applies only when it is
 * the sole segment word and sits beside its day or holiday reference
 * ("Friday morning", "morning of Christmas", "tomorrow in the
 * morning"), or names today by itself ("this evening", "in the
 * morning"). Two segment words ("Christmas morning or evening"), a
 * segment under a before/after/by relation ("after Friday
 * afternoon", "by Friday morning"), and an unattached greeting or
 * preference segment are not partly dropped or narrowed to the first
 * segment: the whole window stays unverified (Bugbot and lupe
 * review, PR #2590). A greeting beside an Eve holiday is another
 * segment cue beside that holiday's own evening, so it is unclear
 * too; an ordinary greeting beside a fully attached segment remains
 * a greeting.
 */
function segmentOf(originalLower: string, lower: string): string | null | "unclear" {
  const segments = [...lower.matchAll(/\b(morning|afternoon|evening|tonight)\b/g)];
  if (segments.length === 0) {
    return /\bgood\s+(?:morning|afternoon|evening)\b/.test(originalLower) &&
      /\b(?:christmas|new\s+year(?:'s)?)\s+eve\b/.test(lower)
      ? "unclear"
      : null;
  }
  if (segments.length > 1) return "unclear";
  const segment = segments[0][1];
  if (
    new RegExp(
      `\\b(?:before|after|by)\\s+(?:(?:next|this|the)\\s+)?(?:${SEGMENT_REFERENCE_RE}|${segment})\\b`
    ).test(lower.replace(/\bday after tomorrow\b/g, "day-after-tomorrow"))
  ) {
    return "unclear";
  }
  const attached =
    segment === "tonight" ||
    new RegExp(
      `\\b${SEGMENT_REFERENCE_RE}(?:\\s+(?:day|in\\s+the|on))?\\s+${segment}\\b|\\b${segment}(?:\\s+(?:of|on|in\\s+the))?\\s+${SEGMENT_REFERENCE_RE}\\b`
    ).test(lower) ||
    (!new RegExp(`\\b${SEGMENT_REFERENCE_RE}\\b`).test(lower) &&
      !/\b(?:prefer|preference|like|love|works best|person)\b/.test(lower));
  return attached ? segment : "unclear";
}

/**
 * The exact window an availability question asks about. A named zone in
 * the text wins, then the caller supplied business or contact zone. With
 * no usable zone the result is unverified, never "nothing is open": a
 * day boundary cannot be placed honestly without one.
 */
export function parseAvailabilityQuestionWindow(
  customerText: string,
  businessTimezone: string | null,
  now: Date
): AvailabilityQuestionWindow {
  const text = availabilityQuestionText(customerText);
  const originalLower = text.toLowerCase();
  const lower = stripGreetingSegment(originalLower);
  const explicitZone = zoneHits(text)[0]?.tz ?? null;
  const timeZone =
    explicitZone ??
    (businessTimezone && isValidTimeZone(businessTimezone) ? businessTimezone : null);
  if (!timeZone) {
    return {
      status: "unverified",
      detail: "timezone_unclear",
      label: "the window you asked about",
      timezone: null
    };
  }
  if (/\bbefore\s+(?:then|that)\b|\bearlier\s+than\s+that\b/.test(lower)) {
    return {
      status: "unverified",
      detail: "window_unclear",
      label: "the window you asked about",
      timezone: timeZone
    };
  }
  if (CLOCK_RANGE_RE.test(lower) || BARE_RANGE_RE.test(lower)) {
    return {
      status: "unverified",
      detail: "window_unclear",
      label: "the window you asked about",
      timezone: timeZone
    };
  }
  const base = zonedYmd(now, timeZone);
  const today = { y: base.y, m: base.m, d: base.d };
  const segmentResult = segmentOf(originalLower, lower);
  if (segmentResult === "unclear") {
    return {
      status: "unverified",
      detail: "window_unclear",
      label: "the window you asked about",
      timezone: timeZone
    };
  }
  const segment = segmentResult;
  const boundResult = clockBoundOf(lower);
  if (boundResult === "ambiguous") {
    return {
      status: "unverified",
      detail: "window_unclear",
      label: "the window you asked about",
      timezone: timeZone
    };
  }
  const bound = boundResult;
  if (hasMultipleDistinctDayCues(lower)) {
    return {
      status: "unverified",
      detail: "window_unclear",
      label: "the window you asked about",
      timezone: timeZone
    };
  }

  const holidayProbe = holidayYmd(lower, today, "on");
  const dateProbe = explicitDateYmd(lower, today, "on");
  const parsedClock = parseRequestedInstants(text, timeZone, now);
  // This parser reads a small set of clock forms completely: one
  // after/before bound, or one exact clock on a day cue it resolves
  // (today, tomorrow, a weekday). Anything else clock-shaped stays
  // unverified rather than being partly dropped: an ambiguous clock
  // beside a holiday or date, two exact clocks, or an exact clock
  // whose day is a holiday, a date, a week or weekend, or a relation
  // to a day ("before Christmas at 3pm", "this week at 3pm", "before
  // Friday at 3pm"), none of which the exact-instant parse resolves
  // to the asked day. The caller answers unverified with the booking
  // link, never a claim that nothing is open.
  const exactClockOutsideDayCue =
    parsedClock.instants.length === 1 &&
    !bound &&
    (holidayProbe !== null ||
      dateProbe !== null ||
      /\b(?:this|next)\s+(?:week|weekend)\b|\bweekend\b/.test(lower) ||
      /\b(?:before|after|by)\s+(?:(?:next|this|the)\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow)\b/.test(
        lower
      ));
  if (parsedClock.ambiguous || parsedClock.instants.length > 1 || exactClockOutsideDayCue) {
    return {
      status: "unverified",
      detail: "window_unclear",
      label: "the window you asked about",
      timezone: timeZone
    };
  }
  if (holidayProbe) {
    const index = lower.search(/\b(?:christmas|new year|thanksgiving|halloween|independence day|july fourth|valentine)/);
    const relation = relationBefore(lower, Math.max(0, index));
    const holiday = holidayYmd(lower, today, relation) as { ymd: Ymd; name: string };
    if (segment) {
      return applyClockBound(
        segmentWindow(holiday.ymd, holiday.name, segment, now, timeZone),
        bound,
        timeZone
      );
    }
    return applyClockBound(
      dateWindow(holiday.ymd, holiday.name, relation, now, timeZone),
      bound,
      timeZone
    );
  }
  if (dateProbe) {
    const match = lower.match(
      /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}|\b\d{1,2}\/\d{1,2}/
    );
    const relation = relationBefore(lower, (match as RegExpMatchArray).index as number);
    const date = explicitDateYmd(lower, today, relation) as { ymd: Ymd; name: string };
    if (segment && relation === "on") {
      return applyClockBound(
        segmentWindow(date.ymd, `on ${date.name}`, segment, now, timeZone),
        bound,
        timeZone
      );
    }
    return applyClockBound(
      dateWindow(date.ymd, date.name, relation, now, timeZone),
      bound,
      timeZone
    );
  }

  const exactClockWindow = (): AvailabilityQuestionWindow => {
    const earliestMs = Math.min(...parsedClock.instants);
    const latestMs = Math.max(...parsedClock.instants) + 30 * 60000;
    const label = formatSlot(new Date(earliestMs).toISOString(), timeZone);
    if (latestMs <= now.getTime()) {
      return { status: "unverified", detail: "window_past", label, timezone: timeZone };
    }
    return {
      status: "ok",
      earliestMs: Math.max(earliestMs, now.getTime()),
      latestMs,
      label,
      timezone: timeZone
    };
  };
  // A clock bound inside a broader window ("this week after 3pm",
  // "tomorrow before 3pm") must not collapse to the single 30-minute
  // slot at that clock: the broader branches below win and the bound
  // applies on each of their days. With no clock bound, or no broader
  // window at all ("after 3pm" alone), the exact instant stands.
  if (!bound && parsedClock.instants.length > 0) return exactClockWindow();

  if (/\bday after tomorrow\b/.test(lower)) {
    return applyClockBound(
      segmentWindow(addDays(today, 2), "the day after tomorrow", segment, now, timeZone),
      bound,
      timeZone
    );
  }
  if (/\btomorrow\b/.test(lower)) {
    return applyClockBound(
      segmentWindow(addDays(today, 1), "tomorrow", segment, now, timeZone),
      bound,
      timeZone
    );
  }
  if (/\btoday\b|\btonight\b/.test(lower)) {
    return applyClockBound(
      segmentWindow(today, "today", segment, now, timeZone),
      bound,
      timeZone
    );
  }
  const weekend = lower.match(/\b(this|next)\s+weekend\b|\bweekend\b/);
  if (weekend && segment) {
    return {
      status: "unverified",
      detail: "window_unclear",
      label: "the window you asked about",
      timezone: timeZone
    };
  }
  if (weekend) {
    let saturdayOffset = (6 - base.weekday + 7) % 7;
    if (base.weekday === 0) saturdayOffset = -1;
    if (weekend[1] === "next") saturdayOffset += 7;
    const saturday = addDays(today, saturdayOffset);
    const monday = addDays(saturday, 2);
    const latestMs = dayStartMs(monday, timeZone);
    const label = weekend[1] === "next" ? "next weekend" : "this weekend";
    return applyClockBound(
      {
        status: "ok",
        earliestMs: Math.max(dayStartMs(saturday, timeZone), now.getTime()),
        latestMs,
        label,
        timezone: timeZone
      },
      bound,
      timeZone
    );
  }
  const week = lower.match(/\b(this|next)\s+week\b/);
  if (week && segment) {
    return {
      status: "unverified",
      detail: "window_unclear",
      label: "the window you asked about",
      timezone: timeZone
    };
  }
  if (week) {
    const mondayOffset = (1 - base.weekday + 7) % 7;
    const thisMonday = addDays(today, base.weekday === 0 ? -6 : mondayOffset === 0 ? 0 : mondayOffset - 7);
    const startYmd = week[1] === "next" ? addDays(thisMonday, 7) : today;
    const endYmd = addDays(thisMonday, week[1] === "next" ? 14 : 7);
    return applyClockBound(
      {
        status: "ok",
        earliestMs: Math.max(dayStartMs(startYmd, timeZone), now.getTime()),
        latestMs: dayStartMs(endYmd, timeZone),
        label: week[1] === "next" ? "next week" : "this week",
        timezone: timeZone
      },
      bound,
      timeZone
    );
  }
  for (let i = 0; i < WEEKDAYS.length; i += 1) {
    const match = lower.match(new RegExp(`\\b(next\\s+)?${WEEKDAYS[i]}\\b`));
    if (!match) continue;
    let offset = (i - base.weekday + 7) % 7;
    if (match[1] && offset === 0) offset = 7;
    const name = WEEKDAYS[i][0].toUpperCase() + WEEKDAYS[i].slice(1);
    // "before this Friday" / "after next Friday" name a relation to
    // that weekday, not availability on it (Bugbot, PR #2590).
    const relation = relationBefore(lower, match.index as number);
    if (relation !== "on") {
      return applyClockBound(
        dateWindow(addDays(today, offset), name, relation, now, timeZone),
        bound,
        timeZone
      );
    }
    return applyClockBound(
      segmentWindow(addDays(today, offset), `on ${name}`, segment, now, timeZone),
      bound,
      timeZone
    );
  }
  if (segment) {
    return applyClockBound(
      segmentWindow(today, "today", segment, now, timeZone),
      bound,
      timeZone
    );
  }
  if (bound) {
    // An open-ended bound with no day ("anything after 3pm?") is not
    // the single 30-minute slot at that clock: later open slots count.
    // The bound applies on each of the next 7 days, the same daily
    // reading a broader window gets (lupe review, PR #2590).
    return {
      status: "ok",
      earliestMs: now.getTime(),
      latestMs: now.getTime() + 7 * 86400000,
      label: clockBoundLabel(bound),
      timezone: timeZone,
      dailyClock: bound
    };
  }
  return {
    status: "ok",
    earliestMs: now.getTime(),
    latestMs: now.getTime() + 7 * 86400000,
    label: "in the next 7 days",
    timezone: timeZone
  };
}

/** True when the reply includes a booking page, including a short link. */
export function replyMentionsBookingPage(reply: string): boolean {
  BOOKING_URL_RE.lastIndex = 0;
  return BOOKING_URL_RE.test(reply);
}

/**
 * The phone the booking-link guard may look bookings up against on an
 * SMS turn. Only a lead turn has a lead to look up: on a staff turn or
 * the owner-fallback turn, fromE164 is the staff member's or owner's
 * own number, and guarding against it would strip a link they asked
 * for whenever their own number matches a future booking (NCPO review,
 * Nov 20 2026, PR #2294).
 */
export function smsGuardCustomerPhone(args: {
  isStaff: boolean;
  ownerFallback: boolean;
  fromE164: string;
}): string | undefined {
  if (args.isStaff || args.ownerFallback) return undefined;
  return args.fromE164;
}

/**
 * Who an SMS guard turn is answering. A staff turn, the owner-fallback
 * turn, and the owner-operator turn are owner-facing: the availability
 * question guard must not rewrite their ask as a customer booking
 * answer or alert the owner about a lead who does not exist (Bugbot,
 * PR #2590). Only a lead turn is guarded as a lead.
 */
export function smsGuardAudience(args: {
  isStaff: boolean;
  ownerFallback: boolean;
}): "lead" | "owner" {
  return args.isStaff || args.ownerFallback ? "owner" : "lead";
}

/**
 * True when the lead's LATEST turn asks to move an existing booking.
 * Earlier transcript lines never decide this: a reschedule mentioned
 * days ago must not turn a later new-booking question into a
 * reschedule-link answer (Bugbot, PR #2590).
 */
const AVAILABILITY_MOVE_RE =
  /\breschedul|\bre-?book\b|\bmove\s+(?:it\b|back\s+(?:my|the|our|this|a|an)\s+(?:appointment|booking|call|meeting|session|visit)\b|(?:my|the|our|this|a|an)\s+(?:(?:booked|scheduled|existing|upcoming|current|confirmed)\s+)?(?:appointment|booking|meeting|call|session|visit)\b)|\bchange\s+(?:my|the|our|this|a|an)\s+(?:(?:booked|scheduled|existing|upcoming|current|confirmed)\s+)?(?:appointment|booking|meeting|time|call|session|visit)\b|\bpush\s+(?:it\b|(?:my|the|our|this|a|an)\s+(?:appointment|booking|call|meeting|session|visit)\b)|\bbump\s+(?:it\b|(?:my|the|our|this|a|an)\s+(?:appointment|booking|call|meeting|session|visit)\b)|\bdifferent\s+(?:time|day)(?!\s+zone)\b|\banother\s+(?:day|time)\b|\bcan(?:['\u2019]?t|not| not)\s+do\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today)\b|\bsomething\s+came\s+up\b|\b(?:can(?:['\u2019]?t|not| not)|won['\u2019]?t|not\s+going\s+to)\s+make\s+(?:it(?!\s+(?:work|happen|up|out|through|right|count|official|big)\b)|(?:(?:the|my|our|this|a|an)\s+)?(?:(?:booked|scheduled|existing|upcoming|current|confirmed)\s+)?(?:appointment|booking|call|meeting|session|visit))\b|\bcancel\w*\s+(?:(?:my|the|our|this|a|an|tomorrow['\u2019]?s)\s+)?(?:(?:booked|scheduled|existing|upcoming|current|confirmed)\s+)?(?:appointment|booking|call|meeting|session|visit)\b|\b(?:need\s+to|want\s+to|have\s+to|please|can\s+you|could\s+you|i['\u2019]?d\s+like\s+to)\s+cancel\b(?!\s+(?:the\s+|my\s+|our\s+)?(?:service|account|subscription|plan|membership)\b)/i;

export function availabilityQuestionRequestsMove(customerText: string): boolean {
  const currentTurn = currentCustomerTurn(customerText);
  // One shared matcher for the platform guard and the SMS fallback:
  // "can't make my appointment" and "push my appointment" are move
  // asks in both places, never a new-booking link (Bugbot, PR #2590).
  return customerTurnRequestsReschedule(currentTurn) || AVAILABILITY_MOVE_RE.test(currentTurn);
}

function httpsUrl(url?: string): string | undefined {
  if (!url || !/^https:\/\/\S+$/i.test(url)) return undefined;
  return url;
}

function closedReply(slots: SlotInstant[], timeZone: string, pageUrl?: string): string {
  const list = formatList(slots, timeZone);
  const link = httpsUrl(pageUrl);
  if (!list) {
    return `I can't confirm that time. Nothing open showed up on the calendar. The booking page lists the next open times.${link ? ` You can see them here: ${link}` : ""}`;
  }
  return `I can't confirm that time. It is not an open slot. Open times are ${list}.${link ? ` You can book one of those here: ${link}` : ""}`;
}

function unverifiedReply(evidence: Extract<AvailabilityEvidence, { status: "unverified" }>): string {
  const page = httpsUrl(evidence.pageUrl);
  if (evidence.detail === "setmore_link_only" && page) {
    return `I can't confirm that time. The booking page lists the times that are actually open: ${page}`;
  }
  if (page) {
    return `I can't confirm that time from the calendar right now. The booking page only shows times that are actually open: ${page}`;
  }
  return UNVERIFIED_TIME_REPLY;
}

function sameInstant(startIso: string, instantMs: number): boolean {
  const ms = Date.parse(startIso);
  return Number.isFinite(ms) && Math.abs(ms - instantMs) <= AVAILABILITY_MATCH_MS;
}

export function applyAvailabilityEvidence(args: {
  reply: string;
  customerText: string;
  evidence: AvailabilityEvidence;
  businessTimezone: string | null;
  now: Date;
}): { reply: string; rewritten: boolean; reason: string } {
  // An asserted booking time is not an availability affirmation, so
  // replyNeedsAvailabilityCheck stays silent on it, but the SMS path
  // still checks it: this function is the sms-inbound-worker fallback
  // (unverified evidence) and the guard's slot path, both SMS-only.
  // The voice path never calls this function (it uses
  // confirmationViolates), so voice behavior is untouched. An asserted
  // reply never reaches the slot check below through the guard: the
  // guard's asserted branch returns first, and this fallback only ever
  // sees unverified evidence, so it rewrites.
  if (
    !replyNeedsAvailabilityCheck(args.reply, args.customerText) &&
    !replyAssertsExistingBooking(args.reply)
  ) {
    return { reply: args.reply, rewritten: false, reason: "not_a_confirmation" };
  }
  const parsed = confirmedInstants(args.reply, args.customerText, args.businessTimezone, args.now);
  const evidence = args.evidence;
  if (parsed.ambiguous || parsed.instants.length === 0) {
    const reply =
      evidence.status === "unverified" ? unverifiedReply(evidence) : UNVERIFIED_TIME_REPLY;
    return { reply, rewritten: true, reason: "ambiguous_or_unparsed" };
  }
  if (evidence.status === "unverified") {
    return { reply: unverifiedReply(evidence), rewritten: true, reason: evidence.detail };
  }
  const open = parsed.instants.every((instant) =>
    evidence.slots.some((slot) => sameInstant(slot.startIso, instant))
  );
  if (evidence.status === "open" && open) {
    return { reply: args.reply, rewritten: false, reason: "verified_open" };
  }
  if (ownerOfferedInstants(args.customerText, parsed.instants, args.businessTimezone, args.now)) {
    return { reply: OWNER_TIME_HANDOFF_REPLY, rewritten: true, reason: "owner_offered" };
  }
  // A parsed instant always carries the zone that produced it.
  const zone = parsed.zone as string;
  const pageUrl = evidence.status === "closed" ? evidence.pageUrl : undefined;
  return {
    reply: closedReply(evidence.slots, zone, pageUrl),
    rewritten: true,
    reason: open ? "not_verified_open" : "slot_closed"
  };
}

type ToolRow = { ok?: boolean; detail?: string; data?: unknown };

function asRow(result: unknown): ToolRow | null {
  if (!result || typeof result !== "object") return null;
  return result as ToolRow;
}

export function slotsFromUnknown(data: unknown): SlotInstant[] {
  if (!data || typeof data !== "object") return [];
  const slots = (data as { slots?: unknown }).slots;
  if (!Array.isArray(slots)) return [];
  const out: SlotInstant[] = [];
  for (const slot of slots) {
    if (!slot || typeof slot !== "object") continue;
    const startIso = (slot as { startIso?: unknown }).startIso;
    if (typeof startIso === "string" && startIso.length > 0) out.push({ startIso });
  }
  return out;
}

/**
 * Lead text the availability check reads. Owner-written texts are prefixed
 * so a time the owner already offered is not treated as the lead's request
 * and is not contradicted.
 */
export function availabilityCustomerText(args: {
  userText: string;
  texterTranscript?: string | null;
  ownerBodies?: readonly string[];
}): string {
  const owners = (args.ownerBodies ?? [])
    .map((body) => body.trim().replace(/\s+/g, " "))
    .filter((body) => body.length > 0)
    .slice(-8)
    .map((body) => `Owner: ${body.length <= 300 ? body : `${body.slice(0, 297)}...`}`);
  const texter = (args.texterTranscript ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const current = args.userText.trim();
  return [...owners, ...texter, ...(current ? [current] : [])].join("\n");
}

function pushUnique(slots: string[], startIso: string): void {
  if (!slots.includes(startIso)) slots.push(startIso);
}

/**
 * Remember starts a voice tool actually returned. A Setmore link with no
 * event id is not a verified time. `slot_unavailable` remembers the
 * alternatives only.
 */
export function recordVerifiedSlots(
  name: string,
  args: Record<string, unknown>,
  result: unknown,
  slots: string[]
): void {
  const row = asRow(result);
  if (!row) return;
  if (row.ok !== true) {
    if (row.detail === "slot_unavailable") {
      for (const slot of slotsFromUnknown(row.data)) pushUnique(slots, slot.startIso);
    }
    return;
  }
  if (row.detail === "setmore_link_only") return;
  if (name === "calendar_find_slots") {
    for (const slot of slotsFromUnknown(row.data)) pushUnique(slots, slot.startIso);
    return;
  }
  if (name !== "calendar_book_appointment") return;
  const data = row.data && typeof row.data === "object" ? (row.data as { provider?: unknown; eventId?: unknown }) : null;
  const provider = data?.provider;
  const eventId = data?.eventId;
  if (provider === "setmore" && (typeof eventId !== "string" || eventId.length === 0)) return;
  const booked =
    row.detail === "booking_link_created" ||
    row.detail === "already_booked" ||
    typeof eventId === "string";
  if (booked && typeof args.startIso === "string") pushUnique(slots, args.startIso);
}

/** True when spoken audio is confirming a time this call has not verified. */
function denialContradictsOwner(
  assistantText: string,
  callerText: string,
  businessTimezone: string | null,
  now: Date
): boolean {
  if (!UNAVAILABLE_RE.test(assistantText)) return false;
  const fromReply = parseRequestedInstants(assistantText, businessTimezone, now);
  const instants =
    fromReply.instants.length > 0
      ? fromReply.instants
      : parseCustomerTurn(callerText, businessTimezone, now).instants;
  return ownerOfferedInstants(callerText, instants, businessTimezone, now);
}

export function confirmationViolates(
  assistantText: string,
  callerText: string,
  verifiedStarts: string[],
  businessTimezone: string | null,
  now: Date
): boolean {
  if (denialContradictsOwner(assistantText, callerText, businessTimezone, now)) return true;
  if (!replyNeedsAvailabilityCheck(assistantText, callerText)) return false;
  const parsed = confirmedInstants(assistantText, callerText, businessTimezone, now);
  if (parsed.ambiguous || parsed.instants.length === 0) return true;
  return !parsed.instants.every((instant) =>
    verifiedStarts.some((start) => sameInstant(start, instant))
  );
}
