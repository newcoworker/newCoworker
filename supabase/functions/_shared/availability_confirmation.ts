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
 * Pure: Intl and Date only. The voice bridge keeps a byte-identical copy
 * (vps/voice-bridge/src/availability-confirmation.ts) because that package
 * cannot import this module.
 */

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
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const BOOKING_URL_RE =
  /https?:\/\/[^\s)]*(?:calendly\.com|cal\.com|setmore\.com|acuityscheduling\.com|vagaro\.com|newcoworker\.com\/s\/|\/book\/)/i; // pragma: allowlist secret
const DENIAL_RE =
  /\b(?:can(?:not|'t)|could(?:n't| not)|is(?:n't| not)|are(?:n't| not)|not available|not an open|not open|not bookable|won'?t work|will not work|does(?:n't| not) work|can(?:not|'t) confirm|unable to confirm|i(?:'ll| will) confirm|we(?:'ll| will) confirm|let me check|i(?:'ll| will) (?:check|ask))\b/i;
const HEDGE_RE = /\b(?:around|about|roughly|approximately|sometime)\b|\bish\b/i;

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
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
  if (/\b(?:that|this) time works\b/i.test(trimmed)) return true;
  if (/\bthat works\b/i.test(trimmed) && namedClock) return true;
  if (/\bworks for\b/i.test(trimmed) && (namedClock || /\btime\b/i.test(trimmed))) return true;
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
    (namedClock || /\btime\b/i.test(trimmed))
  ) {
    return true;
  }
  if (
    BOOKING_URL_RE.test(trimmed) &&
    namedClock
  ) {
    return true;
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
const EXISTING_BOOKING_CLAIM_RE =
  /\bi already (booked|scheduled)\b|\bi already (made|have|got)\b[^.?!]{0,40}\b(?:appointment|booking|reservation|slot|session|meeting|visit|spot)\b|\bi already (made|have|got)\s+(?:a|an|the|my|this|that)\s+(?:[a-z0-9]+(?:-[a-z0-9]+)*\s+)?call\b|\balready (made|booked|have) (an? )?appointment\b|\bi (already )?have an appointment\b/i;
const SOFT_BOOKING_ACK_RE = /\bbeen busy\b|\bi['\u2019\u02BC]?ll book\b|\bi will book\b/i;

/** True when this turn asks for the calendar by email, not for a slot. */
export function customerTurnRequestsCalendarEmail(text: string): boolean {
  return CALENDAR_EMAIL_REQUEST_RE.test(text);
}

/** True when this turn says the customer already holds a booking. A bare
 * "have" / "got" / "made" with no booking object ("I already have your
 * number", "I already got the link") is not a claim: without the object
 * the no-instant pass would let any upcoming booking through
 * (cursor/bugbot broad-claim-passes-any-booking). "call" counts as the
 * object only as the noun phrase right after the claim verb ("I already
 * have a call", "a follow-up call"): a later callback ask ("can your
 * team call me") is not a booking (cursor/bugbot
 * call-claim-pattern-still-misfires). */
export function customerTurnClaimsExistingBooking(text: string): boolean {
  return EXISTING_BOOKING_CLAIM_RE.test(text);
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
 */
const ALREADY_HAS_LINK_RE = /\balready (have|got|received|seen)\b[^.?!]{0,20}\blink\b/i;
const LINK_FAILURE_RE =
  /\bwill not (?:book|work|load|open)\b|\bwon['\u2019\u02BC]?t (?:book|work|load|open)\b|\bcannot (?:book|work|load|open)\b|\bcan not (?:book|work|load|open)\b|\bcould not (?:book|work|load|open)\b|\bcan['\u2019\u02BC]?t (?:book|work|load|open)\b|\bcouldn['\u2019\u02BC]?t (?:book|work|load|open)\b|\bdoesn['\u2019\u02BC]?t (?:book|work|load|open)\b|\bdoes not (?:book|work|load|open)\b|\bdidn['\u2019\u02BC]?t (?:book|work|load|open)\b|\bdid not (?:book|work|load|open)\b|\bhasn['\u2019\u02BC]?t (?:loaded|worked|opened)\b|\bhaven['\u2019\u02BC]?t (?:loaded|worked|opened)\b|\bhas not (?:loaded|worked|opened)\b|\bhave not (?:loaded|worked|opened)\b|\bnever (?:loaded|worked|opened)\b|\bisn['\u2019\u02BC]?t (?:working|loading|opening|loaded)\b|\bnot (?:working|loaded|loading|opening)\b|\bfailed\b|\bbroken\b/i;
export function customerTurnAlreadyHasLink(text: string): boolean {
  return ALREADY_HAS_LINK_RE.test(text) && !LINK_FAILURE_RE.test(text);
}

/**
 * True when this turn is still pursuing an earlier booking ask (the link
 * will not book, the booking failed). Only then may a clock from an
 * earlier line name the slot: the follow-up is about that same ask, not a
 * new topic that merely happens to follow it.
 */
const BOOKING_FOLLOW_UP_RE = /\blink\b|\bbook\b/i;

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
  // cursor/bugbot link-ack-retriggers-history-clock-guard).
  const followUp =
    BOOKING_FOLLOW_UP_RE.test(current) &&
    !customerTurnRequestsCalendarEmail(current) &&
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
  // calendar-email request, an existing-booking claim, or a soft "I will
  // book later" ack: historyNamed is false for those turns, so the
  // !affirms(historyNamed) check above already returned false.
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
const OFFER_LINE_RE = /^(?:owner|staff)\s*:\s*(.*)$/i;
const UNAVAILABLE_RE =
  /\b(?:not available|not an open|not open|not bookable|won'?t work|will not work|does(?:n't| not) work|is(?:n't| not) (?:open|free|available))\b/i;

function offerBody(line: string): string | null {
  const match = line.trim().match(OFFER_LINE_RE);
  return match ? match[1].trim() : null;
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

/** True when the reply includes a booking page, including a short link. */
export function replyMentionsBookingPage(reply: string): boolean {
  BOOKING_URL_RE.lastIndex = 0;
  return BOOKING_URL_RE.test(reply);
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
  if (!replyNeedsAvailabilityCheck(args.reply, args.customerText)) {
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

/** Latest find-slots menu. A re-offer replaces it. A Setmore link is not a menu. */
export function rememberOfferedSlots(name: string, result: unknown, offered: string[]): void {
  const row = asRow(result);
  if (!row) return;
  const base = name.startsWith("webchat_")
    ? name.slice("webchat_".length)
    : name.startsWith("dashboard_")
      ? name.slice("dashboard_".length)
      : name;
  const found = base === "calendar_find_slots" && row.ok === true && row.detail !== "setmore_link_only";
  const unavailable = row.ok !== true && row.detail === "slot_unavailable";
  if (!found && !unavailable) return;
  offered.length = 0;
  for (const slot of slotsFromUnknown(row.data)) pushUnique(offered, slot.startIso);
}

const BOOKING_CLOCK_RE = /\b(\d{1,2})(?::([0-5]\d))?\s*(a\.m\.|p\.m\.|am|pm)?\b/gi;

type BookingClock = { hour: number; minute: number; zone: string | null; ambiguousHour: boolean };

export type BookingSlotRefusal = {
  ok: false;
  detail: "unconfirmed_slot";
  message: string;
  data: {
    confirmedStartIso: string | null;
    confirmedLabel: string | null;
    offeredStarts: string[];
    requestedStartIso: string;
  };
};

function bookingClocks(text: string): BookingClock[] {
  const hits = zoneHits(text);
  const out: BookingClock[] = [];
  BOOKING_CLOCK_RE.lastIndex = 0;
  for (const match of text.matchAll(BOOKING_CLOCK_RE)) {
    const index = match.index as number;
    // "T13:00" and the ":00" seconds of an ISO are not spoken clocks.
    if (looksLikeIsoFragment(text, index) || text[index - 1] === ":") continue;
    const rawHour = Number(match[1]);
    const minute = match[2] !== undefined ? Number(match[2]) : 0;
    const ampm = match[3];
    // A bare hour ("room 4") is not a time. "10:00" and "10am" are.
    if (!ampm && match[2] === undefined) continue;
    const hour24 = to24(rawHour, ampm);
    if (hour24 === null) continue;
    const ambiguousHour = !ampm && rawHour >= 1 && rawHour <= 12;
    out.push({
      hour: ambiguousHour ? rawHour : hour24,
      minute,
      zone: nearestZone(index, hits),
      ambiguousHour
    });
  }
  return out;
}

function bookingZone(clock: BookingClock, businessTimezone: string | null): string {
  if (clock.zone) return clock.zone;
  if (businessTimezone && isValidTimeZone(businessTimezone)) return businessTimezone;
  return "UTC";
}

function wallHourMinute(iso: string, timeZone: string): { hour: number; minute: number } | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || !isValidTimeZone(timeZone)) return null;
  const wall = wallClock(new Date(ms), timeZone);
  return { hour: Number(wall.slice(11, 13)), minute: Number(wall.slice(14, 16)) };
}

function clockMatchesIso(clock: BookingClock, iso: string, businessTimezone: string | null): boolean {
  const wall = wallHourMinute(iso, bookingZone(clock, businessTimezone));
  if (!wall || wall.minute !== clock.minute) return false;
  if (!clock.ambiguousHour) return wall.hour === clock.hour;
  if (clock.hour === 12) return wall.hour === 0 || wall.hour === 12;
  return wall.hour === clock.hour || wall.hour === clock.hour + 12;
}

function sameExactInstant(a: string, b: string): boolean {
  const left = Date.parse(a);
  const right = Date.parse(b);
  return Number.isFinite(left) && left === right;
}

function clockLabel(clock: BookingClock): string {
  const minute = String(clock.minute).padStart(2, "0");
  const zone = clock.zone ? ` ${clock.zone}` : "";
  if (clock.ambiguousHour) return `${clock.hour}:${minute}${zone}`;
  const hour = clock.hour % 12 === 0 ? 12 : clock.hour % 12;
  return `${hour}:${minute} ${clock.hour < 12 ? "AM" : "PM"}${zone}`;
}

/** The latest line that names exactly one clock. A question is not a pick. */
function latestBookingClock(callerText: string): BookingClock | null {
  const lines = callerText.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].endsWith("?")) return null;
    const found = bookingClocks(lines[i]);
    if (found.length === 1) return found[0];
    if (found.length > 1) return null;
  }
  return null;
}

function slotRefusal(
  requested: string,
  offered: string[],
  label: string | null,
  confirmedStartIso: string | null,
  message: string
): BookingSlotRefusal {
  return {
    ok: false,
    detail: "unconfirmed_slot",
    message,
    data: { confirmedStartIso, confirmedLabel: label, offeredStarts: offered, requestedStartIso: requested }
  };
}

/** Null when the book may proceed. Otherwise a refusal naming the confirmed slot. */
export function bookingSlotDecision(args: {
  requestedStartIso: string;
  offeredStarts: readonly string[];
  callerText: string;
  businessTimezone: string | null;
}): BookingSlotRefusal | null {
  const offered = [...args.offeredStarts];
  const requested = args.requestedStartIso;
  const clock = latestBookingClock(args.callerText);
  if (clock) {
    const label = clockLabel(clock);
    const matched = offered.filter((start) => clockMatchesIso(clock, start, args.businessTimezone));
    const named = (iso: string | null) => (iso ? `${iso} (${label})` : label);
    const message = (iso: string | null) =>
      `The caller confirmed ${named(iso)}. Book that slot only. Call calendar_book_appointment again for that time, not ${requested}. Do not book a different slot.`;
    if (offered.length > 0) {
      const sameHour =
        matched.length > 1 &&
        new Set(matched.map((start) => wallHourMinute(start, bookingZone(clock, args.businessTimezone))!.hour)).size === 1;
      // One clock on several days is still that clock. Accept the requested
      // start when it is one of those days. 10:00 and 22:00 are different
      // hours, so an am/pm ambiguity still refuses every one of them.
      if (matched.length === 1 && sameExactInstant(matched[0], requested)) return null;
      if (sameHour && matched.some((start) => sameExactInstant(start, requested))) return null;
      const confirmed = matched.length === 1 ? matched[0] : null;
      const text = sameHour
        ? `The caller confirmed ${label}. That clock is open at ${matched.join(", ")}. Book one of those starts, not ${requested}.`
        : message(confirmed);
      return slotRefusal(requested, offered, label, confirmed, text);
    }
    if (clockMatchesIso(clock, requested, args.businessTimezone)) return null;
    return slotRefusal(requested, offered, label, null, message(null));
  }
  if (offered.length === 0 || (offered.length === 1 && sameExactInstant(offered[0], requested))) return null;
  if (offered.length === 1) {
    return slotRefusal(
      requested,
      offered,
      null,
      offered[0],
      `The only slot offered on this call is ${offered[0]}. Book that slot, not ${requested}.`
    );
  }
  return slotRefusal(
    requested,
    offered,
    null,
    null,
    `The caller has not confirmed one slot. Offered starts are ${offered.join(", ")}. Book only the slot they confirmed. Do not pick a different one.`
  );
}
