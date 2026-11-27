/**
 * Deterministic extraction of comparable business facts from free text.
 *
 * The contradiction detector runs on tenant knowledge (identity, soul,
 * memory, flow step text, recent outbound messages) and compares VALUES,
 * so extraction has to be exact and explainable: a price is a number with
 * a unit, hours are a start and end minute, a phone is ten digits, an
 * address is a street line. Free-text policies and offers ("we include
 * setup", "20% off first month") have no stable comparable form here;
 * they are a model-extraction extension point, not silently guessed at.
 *
 * Money normalization: a weekly, monthly, or yearly rate converts to
 * its monthly equivalent, so "$200/week" and "$800/month" compare as
 * the same price (the x4 conversion lands exactly on $800) while
 * "$100/week" conflicts with both. Agreement is exact within one unit
 * (a cent of float slack) and within 1% across the week/month/year
 * conversions, never a tolerance band on same-unit prices: "$100/week"
 * and "$109/week" are different prices. Daily rates keep their own
 * fact key: a daily figure is a different fact from a weekly fee (KYP's
 * live identity has a $100/week management fee and $25-$30/day ad
 * spend), so the two are never compared and confirming one never
 * rewrites the other. Hourly and per-session rates keep their own fact
 * keys because no monthly equivalent is meaningful.
 */

/** Where one extracted fact was found. */
export type FactSourceKind =
  | "identity"
  | "soul"
  | "memory"
  | "memory_fact"
  | "flow"
  | "sms_outbound"
  | "email_outbound";

export type FactKind = "price" | "hours" | "phone" | "address" | "policy";

/**
 * Structured write-back address for one location. The detector records
 * it so the owner-confirmation path can rewrite exactly this spot through
 * the normal save paths, instead of re-searching for the value later.
 */
export type ConflictLocationRef =
  | { kind: "identity" }
  | { kind: "soul" }
  | { kind: "memory" }
  | {
      kind: "memory_fact";
      factId: string;
      predicate: string;
      subjectEntityId: string;
    }
  | {
      kind: "flow";
      flowId: string;
      flowName: string;
      stepId: string;
      field: "body" | "subject";
    }
  | {
      kind: "outbound";
      table: "sms_outbound_log" | "email_log";
      rowId: string;
    };

export type ConflictLocation = {
  source: FactSourceKind;
  /** Human label, e.g. "identity.md, Pricing section" or "flow KYP Leads, step send_sms". */
  location: string;
  /** The exact matched text, e.g. "$100/week". */
  excerpt: string;
  /** Content hash of the excerpt, when the excerpt is a stored verbatim span. */
  spanHash?: string;
  ref: ConflictLocationRef;
};

export type ExtractedFact = {
  kind: FactKind;
  /** Stable identity for comparison, e.g. "price", "hours", "phone". */
  factKey: string;
  /** Human label for the owner question, e.g. "price". */
  factLabel: string;
  /** Value as written, e.g. "$100/week". */
  displayValue: string;
  /** Comparable form: monthly-equivalent dollars for rates, minutes for hours. */
  normalized: number | string;
  /** High end of a range ("$25-$30/day" normalizes to 750 with rangeHigh 900). */
  rangeHigh?: number;
  /** The unit the amount was written in, for price facts; undefined otherwise. */
  unit?: MoneyUnit;
  source: FactSourceKind;
  location: string;
  excerpt: string;
  ref: ConflictLocationRef;
};

/**
 * One comparable money value: the low end and, for a range, the high end.
 * The unit travels with the value because the normalized number alone
 * cannot tell $866.67/month from $200/week: only the unit says which
 * conversions may apply. A missing unit means the caller never recorded
 * one, so the comparable numbers are compared directly.
 */
export type MoneyValue = { normalized: number; rangeHigh?: number; unit?: MoneyUnit };

/** The amount as written, recovered from the monthly equivalent. */
function rawAmount(normalized: number, unit: MoneyUnit): number {
  return normalized / (monthlyEquivalent(1, unit) ?? 1);
}

/** Two numbers agree when within 1% of each other. */
function withinOnePercent(a: number, b: number): boolean {
  if (a === b) return true;
  const larger = Math.max(Math.abs(a), Math.abs(b));
  return Math.abs(a - b) / larger <= 0.01;
}

/** Per-occurrence units are one family: a session, a visit, and "each" are the same price. */
const PER_OCCURRENCE_UNITS: ReadonlySet<string> = new Set(["session", "visit", "each"]);

function unitsEquivalent(a: MoneyUnit, b: MoneyUnit): boolean {
  if (a === b) return true;
  return (
    a !== null && b !== null && PER_OCCURRENCE_UNITS.has(a) && PER_OCCURRENCE_UNITS.has(b)
  );
}

function isRecurringUnit(unit: MoneyUnit | undefined): unit is "week" | "month" | "year" {
  return unit === "week" || unit === "month" || unit === "year";
}

/**
 * Cross-unit agreement inside the week/month/year family. Every exact
 * conversion preserves the monthly equivalent, so a 1% match there
 * covers week x52/12, week x52, month x12, and the inverses. The
 * 4-weeks-per-month convention is the extra rule: $200/week is
 * $800/month.
 */
function crossUnitAgree(
  a: { normalized: number; unit: MoneyUnit },
  b: { normalized: number; unit: MoneyUnit }
): boolean {
  if (withinOnePercent(a.normalized, b.normalized)) return true;
  const aRaw = rawAmount(a.normalized, a.unit);
  const bRaw = rawAmount(b.normalized, b.unit);
  if (a.unit === "week" && b.unit === "month") return withinOnePercent(aRaw * 4, bRaw);
  if (a.unit === "month" && b.unit === "week") return withinOnePercent(aRaw / 4, bRaw);
  return false;
}

/**
 * One endpoint pair agrees: the same unit (or a missing unit) needs an
 * exact match within a cent; week, month, and year convert within 1%;
 * other unit pairs never agree.
 */
function moneyEndpointsAgree(
  a: { normalized: number; unit: MoneyUnit | undefined },
  b: { normalized: number; unit: MoneyUnit | undefined }
): boolean {
  // A missing unit carries no conversion, so compare the comparable
  // numbers directly: an exact match within a cent.
  if (a.unit === undefined || b.unit === undefined) {
    return Math.abs(a.normalized - b.normalized) <= 0.01;
  }
  if (unitsEquivalent(a.unit, b.unit)) {
    return Math.abs(rawAmount(a.normalized, a.unit) - rawAmount(b.normalized, b.unit)) <= 0.01;
  }
  if (!isRecurringUnit(a.unit) || !isRecurringUnit(b.unit)) return false;
  return crossUnitAgree(
    { normalized: a.normalized, unit: a.unit },
    { normalized: b.normalized, unit: b.unit }
  );
}

/**
 * A range agrees with any amount inside it (inclusive); two ranges agree
 * when they overlap; otherwise each endpoint pair must agree under the
 * unit-aware rule. Points fall through to the endpoint check.
 */
export function moneyValuesAgree(a: MoneyValue, b: MoneyValue): boolean {
  const aHigh = a.rangeHigh ?? a.normalized;
  const bHigh = b.rangeHigh ?? b.normalized;
  if (a.normalized <= bHigh && b.normalized <= aHigh) return true;
  const aEnds = [
    { normalized: a.normalized, unit: a.unit },
    { normalized: aHigh, unit: a.unit }
  ];
  const bEnds = [
    { normalized: b.normalized, unit: b.unit },
    { normalized: bHigh, unit: b.unit }
  ];
  return aEnds.some((x) => bEnds.some((y) => moneyEndpointsAgree(x, y)));
}

const AMOUNT_PATTERN = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?`;
const UNIT_PATTERN = String.raw`weeks?|days?|months?|years?|hours?|sessions?|visits?|each`;

/**
 * A money mention. Amounts accept thousands separators ("$1,200/month"
 * is 1200, not $1), and the "a / per / an" connector only matches when
 * a real unit follows it, so "$500 and up" extracts as "$500" with no
 * unit and "$100 person" never becomes "$100 per".
 */
const MONEY_RE = new RegExp(
  `\\$\\s*(${AMOUNT_PATTERN})(?:\\s*-\\s*\\$?\\s*(${AMOUNT_PATTERN}))?` +
    `(?:\\s*(?:an?|per|\\/)(?=\\s*(?:${UNIT_PATTERN})\\b))?\\s*(?:(${UNIT_PATTERN})\\b)?`,
  "gi"
);

const HOURS_RE =
  /(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:-|to)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)/gi;

const PHONE_RE = /(?:^|[^\d(])(\+?1?[-.\s(]*)(\d{3})[-.\s)]*(\d{3})[-.\s]*(\d{4})\b/g;

const STREET_SUFFIX =
  "(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|court|ct|way|place|pl)";
/**
 * A street address: the house number, then one to four street-name
 * words, then a street suffix. Three guards keep an earlier number
 * from swallowing the address and ordinary sentences from matching
 * as one: every street-name word must start with a letter, so a
 * later number ("100" in "Open 7 days at 100 Main St") can never sit
 * inside the body; a word may end with a period only when it is a
 * short abbreviation of one or two letters ("N.", "W.", "St."), so
 * "2 days. Visit Main St" cannot match on the period; and a
 * street-name word may not be a common lowercase function word (on,
 * of, at, in, for, the, and, to, with), so "3 dogs on Main St",
 * "5 stars on Google Place" and "4 kinds of court" cannot match on
 * the shared words. At least one word is required, so "St." as a name
 * ("10 St. Louis Ave") cannot match as the suffix, and four words
 * still cover long names ("Martin Luther King Jr Boulevard").
 */
const ADDRESS_RE = new RegExp(
  `\\b(\\d{1,6}\\s+(?:(?!(?:on|of|at|in|for|the|and|to|with)\\b)(?:[A-Za-z][A-Za-z'-]*\\s+|[A-Za-z]{1,2}\\.\\s+)){1,4}?\\b${STREET_SUFFIX})\\b`,
  "gi"
);

const DAY_WORD_RE =
  /\b(weekdays?|monday\s*[-\u2013\u2014]\s*friday|mon\s*[-\u2013\u2014]\s*fri|(?:monday|mon)\s+through\s+(?:friday|fri)|(?:monday|mon)\s+to\s+(?:friday|fri)|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|weekends?|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\b/gi;

function canonicalDayQualifier(raw: string): string {
  const compact = raw.toLowerCase().replace(/[\u2013\u2014]/g, "-").replace(/\s+/g, "");
  // A plural day word ("Saturdays") names the same day as the
  // singular, so drop the trailing s before canonicalizing.
  const singular = /^(monday|tuesday|wednesday|thursday|friday|saturday|sunday)s$/.test(compact)
    ? compact.slice(0, -1)
    : compact;
  switch (singular) {
    case "saturday":
    case "sat":
      return "saturday";
    case "sunday":
    case "sun":
      return "sunday";
    case "weekend":
    case "weekends":
      return "weekend";
    case "weekday":
    case "weekdays":
    case "monday-friday":
    case "mon-fri":
    case "mondaythroughfriday":
    case "mondaythroughfri":
    case "monthroughfriday":
    case "monthroughfri":
    case "mondaytofriday":
    case "mondaytofri":
    case "montofriday":
    case "montofri":
      return "weekday";
    case "mon":
      return "monday";
    case "tue":
    case "tues":
      return "tuesday";
    case "wed":
      return "wednesday";
    case "thu":
    case "thur":
    case "thurs":
      return "thursday";
    case "fri":
      return "friday";
    default:
      return compact;
  }
}

/**
 * The segments of one sentence, as spans relative to the sentence:
 * split on comma, semicolon, "&", and "and", except an "and" or "&"
 * joining two day words, which stays inside one segment. Detection,
 * rewrite, and redaction all split sentences this way, so a range's
 * day in detection is the same day its segment states in rewrite. A
 * schedule like "9am-5pm weekdays and 10am-2pm Saturdays" is one
 * sentence with two segments, each naming its own day, while "Monday
 * and Tuesday 9am-5pm" and "Mon-Fri and Sat 9am-5pm" stay one
 * segment naming both days.
 */
function sentenceSegments(sentence: string): Array<{ start: number; end: number }> {
  const segments: Array<{ start: number; end: number }> = [];
  let start = 0;
  const separator = /[,;&]|\band\b/gi;
  for (const match of sentence.matchAll(separator)) {
    /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
    const index = match.index ?? 0;
    const token = match[0];
    if (token !== "," && token !== ";") {
      // "and" / "&" joins two day words: keep the phrase in one
      // segment instead of splitting it into two one-day segments.
      const beforeWord = sentence
        .slice(0, index)
        .trimEnd()
        .match(/([A-Za-z]+(?:\s*[-\u2013\u2014]\s*[A-Za-z]+)?)$/)?.[1];
      const afterWord = sentence
        .slice(index + token.length)
        .trimStart()
        .match(/^([A-Za-z]+(?:\s*[-\u2013\u2014]\s*[A-Za-z]+)?)/)?.[1];
      if (
        beforeWord !== undefined &&
        afterWord !== undefined &&
        dayQualifiersIn(beforeWord).size > 0 &&
        dayQualifiersIn(afterWord).size > 0
      ) {
        continue;
      }
    }
    segments.push({ start, end: index });
    start = index + token.length;
  }
  segments.push({ start, end: sentence.length });
  return segments;
}

/**
 * The day qualifier for one hours range, from the nearest day word in
 * the range's own segment first: the last one before the range in
 * that segment, else the first one after it, so a day word right
 * after a range belongs to that range, not the next one. Only the day
 * words beside the range count: a day before an earlier range in the
 * same segment, or after a later one, belongs to that range, not
 * this one. When the words beside the range name two days for it
 * ("Monday and Tuesday 9am-5pm"), the day cannot be pinned down, so
 * the range stays unqualified instead of taking one day alone. A day
 * range ("Monday through Friday") is one span naming one day. Only
 * when the segment names no day does it fall back to the nearest day
 * word in the rest of the sentence, before first and then after, and
 * the later side binds only from a bare list of days, the round 12
 * rule: a later segment stating its own hours ("Saturdays 10am-2pm")
 * names a day without binding the day-less range before it, and a
 * day after a semicolon belongs to a different part of the sentence.
 * So "9am-5pm, Mon-Fri" still binds the range to weekdays, while
 * "Open 9am-5pm, Saturdays 10am-2pm" leaves it unqualified. Null
 * when the sentence names no day, so unqualified hours keep the bare
 * "hours" key. Weekday hours and Saturday hours are different facts,
 * never a conflict with each other.
 */
function hoursDayQualifier(text: string, start: number, end: number): string | null {
  const span = sentenceSpan(text, start, end);
  const sentence = text.slice(span.start, span.end);
  const rangeStart = start - span.start;
  const rangeEnd = end - span.start;
  const segments = sentenceSegments(sentence);
  // The segments partition the sentence and the range starts inside
  // it, so the find always lands on one.
  const own = segments.find(
    (segment) => rangeStart >= segment.start && rangeStart < segment.end
  ) as { start: number; end: number };
  const segText = sentence.slice(own.start, own.end);
  const segRangeStart = rangeStart - own.start;
  const segRangeEnd = rangeEnd - own.start;
  // The day words beside this range in its own segment: after the
  // previous range in the segment, if any, and before the next one.
  let prevRangeEnd = 0;
  let nextRangeStart = segText.length;
  for (const range of segText.matchAll(HOURS_RE)) {
    /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
    const rangeIndex = range.index ?? 0;
    const rangeEndIndex = rangeIndex + range[0].length;
    if (rangeEndIndex <= segRangeStart) prevRangeEnd = rangeEndIndex;
    else if (rangeIndex >= segRangeEnd) {
      nextRangeStart = rangeIndex;
      break;
    }
  }
  const ownBefore = [...segText.slice(prevRangeEnd, segRangeStart).matchAll(DAY_WORD_RE)];
  const beforeQualifiers = new Set(
    ownBefore.map((match) => canonicalDayQualifier(match[1] as string))
  );
  if (beforeQualifiers.size > 1) return null;
  const lastOwnBefore = ownBefore[ownBefore.length - 1]?.[1];
  if (lastOwnBefore) return canonicalDayQualifier(lastOwnBefore);
  const ownAfter = [...segText.slice(segRangeEnd, nextRangeStart).matchAll(DAY_WORD_RE)];
  const afterQualifiers = new Set(
    ownAfter.map((match) => canonicalDayQualifier(match[1] as string))
  );
  if (afterQualifiers.size > 1) return null;
  const firstOwnAfter = ownAfter[0]?.[1];
  if (firstOwnAfter) return canonicalDayQualifier(firstOwnAfter);
  const beforeMatches = [...sentence.slice(0, rangeStart).matchAll(DAY_WORD_RE)];
  const lastBefore = beforeMatches[beforeMatches.length - 1]?.[1];
  if (lastBefore) return canonicalDayQualifier(lastBefore);
  for (const match of sentence.slice(rangeEnd).matchAll(DAY_WORD_RE)) {
    /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
    const dayIndex = (match.index ?? 0) + rangeEnd;
    const daySegment = segments.find(
      (segment) => dayIndex >= segment.start && dayIndex < segment.end
    ) as { start: number; end: number };
    if (sentence[daySegment.start - 1] === ";") break;
    if (!isBareDayList(sentence.slice(daySegment.start, daySegment.end))) continue;
    return canonicalDayQualifier(match[1] as string);
  }
  return null;
}

/**
 * Whether `sentence` names `qualifier` as its day: any day word in the
 * sentence canonicalizes to the qualifier. "Weekdays 9am-5pm." carries
 * weekday; "Saturday 9am-5pm." does not. The resolve uses it to pin a
 * non-money rewrite to the one sentence for the day in question, so an
 * identical hours string for another day is left alone.
 */
function sentenceCarriesDayQualifier(sentence: string, qualifier: string): boolean {
  for (const match of sentence.matchAll(DAY_WORD_RE)) {
    if (canonicalDayQualifier(match[1] as string) === qualifier) return true;
  }
  return false;
}

/**
 * Every canonical day qualifier named by a day word in `text`, each
 * once: "Mon-Fri and Sat" names weekday and saturday; "open 9am-5pm"
 * names none. The resolve uses it to pin a segment to the day its
 * hours belong to, and to tell a day-less segment from one naming a
 * day.
 */
function dayQualifiersIn(text: string): Set<string> {
  const days = new Set<string>();
  for (const match of text.matchAll(DAY_WORD_RE)) {
    days.add(canonicalDayQualifier(match[1] as string));
  }
  return days;
}

/**
 * The day qualifier for an hours conflict, from its fact key
 * ("hours:weekday"), else null. Only an hours conflict names a day, so
 * only its rewrites and redactions are pinned to one day.
 */
export function dayQualifierForConflict(factKey: string): string | null {
  if (!factKey.startsWith("hours:")) return null;
  return factKey.slice("hours:".length);
}

/**
 * The span of the sentence carrying the occurrence that starts at
 * `start` and ends at `end`: the same boundaries hoursDayQualifier
 * uses, a period, newline, exclamation, or question mark. The span
 * excludes the terminator itself.
 */
function sentenceSpan(text: string, start: number, end: number): { start: number; end: number } {
  const sentenceStart =
    Math.max(
      text.lastIndexOf(".", start),
      text.lastIndexOf("\n", start),
      text.lastIndexOf("!", start),
      text.lastIndexOf("?", start)
    ) + 1;
  const afterCandidates = [
    text.indexOf(".", end),
    text.indexOf("\n", end),
    text.indexOf("!", end),
    text.indexOf("?", end)
  ].filter((i) => i !== -1);
  const sentenceEnd = afterCandidates.length === 0 ? text.length : Math.min(...afterCandidates);
  return { start: sentenceStart, end: sentenceEnd };
}

/**
 * The distinct sentences in `text` that state `excerpt` for
 * `dayQualifier`: each span is one sentence carrying both the excerpt
 * and a day word for the qualifier. An excerpt stated twice in one
 * sentence is one sentence, not two. A sentence also counts when the
 * excerpt sits in a part whose day cannot be pinned down: the part
 * could be any day the sentence names, so it is ambiguous for the
 * qualifier too, and the rewrite fails at that spot instead of the
 * location failing with the generic moved-sentence reason.
 */
export function daySentenceSpans(
  text: string,
  excerpt: string,
  dayQualifier: string
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let from = 0;
  while (true) {
    const index = text.indexOf(excerpt, from);
    if (index === -1) break;
    const span = sentenceSpan(text, index, index + excerpt.length);
    const sentence = text.slice(span.start, span.end);
    const offset = index - span.start;
    const isAmbiguous = daySegmentOccurrenceKinds(sentence, excerpt, dayQualifier).ambiguous.includes(offset);
    if (sentenceCarriesDayQualifier(sentence, dayQualifier) || isAmbiguous) {
      if (!spans.some((seen) => seen.start === span.start && seen.end === span.end)) {
        spans.push(span);
      }
    }
    from = index + excerpt.length;
  }
  return spans;
}

/**
 * Whether a segment is a bare list of days: it names days and nothing
 * else. The day words and the joins between them ("and", "or", "&")
 * are the whole segment, so "Mon-Fri" or "Mon-Fri and Sat" can bind a
 * day-less part before it, while "Saturdays 10-2", "closed Sundays",
 * and "except Sundays" cannot: each states something of its own.
 */
function isBareDayList(segment: string): boolean {
  if (dayQualifiersIn(segment).size === 0) return false;
  const stripped = segment
    .replace(DAY_WORD_RE, "")
    .replace(/\b(and|or)\b/gi, "")
    .replace(/&/g, "")
    .replace(/[,\s;]+/g, "");
  return stripped.length === 0;
}

/**
 * The days named by the segments after `segmentIndex` in the same
 * comma run: a semicolon ends the run, so a day after one belongs to
 * a different part of the sentence and does not bind a day-less part
 * before it. Day-less segments name nothing and do not end the run.
 * Only a bare list of days binds: a later segment stating its own
 * hours, or closing or excepting a day, names a day without binding
 * the day-less part before it.
 */
function segmentLaterDays(
  sentence: string,
  segments: Array<{ start: number; end: number }>,
  segmentIndex: number
): Set<string> {
  const days = new Set<string>();
  for (let j = segmentIndex + 1; j < segments.length; j++) {
    const segment = segments[j] as { start: number; end: number };
    if (sentence[segment.start - 1] === ";") break;
    if (!isBareDayList(sentence.slice(segment.start, segment.end))) continue;
    for (const day of dayQualifiersIn(sentence.slice(segment.start, segment.end))) {
      days.add(day);
    }
  }
  return days;
}

/**
 * The days one segment of a sentence states its
 * hours for (round 10, rule 1, extended in round 11, narrowed in
 * round 12): the days it names, or the days of the nearest segment in
 * the same sentence that names any, looking earlier first and then
 * later in the same comma run, or none when no segment names a day.
 * A later day binds only from a bare list of days: a later segment
 * stating its own hours, or closing or excepting a day, binds
 * nothing. A segment naming two days keeps both, so it cannot be
 * pinned to one day alone. `ambiguous` is true when the earlier and
 * later sides both name a day and disagree, or when the part is bound
 * to no day but its comma run names one: then the part could be any
 * of them, so a rewrite must fail the location instead of guessing.
 */
function segmentEffectiveDays(
  sentence: string,
  segments: Array<{ start: number; end: number }>,
  segmentIndex: number
): { days: Set<string>; ambiguous: boolean } {
  const segment = segments[segmentIndex] as { start: number; end: number };
  const own = dayQualifiersIn(sentence.slice(segment.start, segment.end));
  if (own.size > 0) return { days: own, ambiguous: false };
  const earlier = new Set<string>();
  for (let i = segmentIndex - 1; i >= 0; i--) {
    const prior = segments[i] as { start: number; end: number };
    for (const day of dayQualifiersIn(sentence.slice(prior.start, prior.end))) {
      earlier.add(day);
    }
    if (earlier.size > 0) break;
  }
  const later = segmentLaterDays(sentence, segments, segmentIndex);
  if (earlier.size > 0 && later.size > 0) {
    const union = new Set([...earlier, ...later]);
    if (union.size === 1) return { days: union, ambiguous: false };
    return { days: union, ambiguous: true };
  }
  if (earlier.size > 0) return { days: earlier, ambiguous: false };
  if (later.size > 0) return { days: later, ambiguous: false };
  // The part is bound to no day, but its comma run names a day
  // somewhere later: it could be any of them, so it is ambiguous for
  // every day, with no days of its own. A plain-hours confirm still
  // rewrites it, because that path keys on the days being empty. A
  // semicolon ends the run, so days across one do not count. There is
  // no left walk: reaching here means no earlier segment names a day
  // at all, so the run's days can only come from later segments.
  const runDays = new Set<string>();
  for (let j = segmentIndex + 1; j < segments.length; j++) {
    const segmentText = segments[j] as { start: number; end: number };
    if (sentence[segmentText.start - 1] === ";") break;
    for (const day of dayQualifiersIn(sentence.slice(segmentText.start, segmentText.end))) {
      runDays.add(day);
    }
  }
  if (runDays.size > 0) return { days: new Set<string>(), ambiguous: true };
  return { days: new Set<string>(), ambiguous: false };
}

/**
 * The occurrences of `excerpt` in `sentence` split by how the day
 * rule treats them for `dayQualifier`: `counts` states the hours for
 * that day (a segment naming the day, or a day-less segment inheriting
 * it, or a day-less segment with no segment naming a day);
 * `bothDays` sits in a segment naming both that day and another, so
 * it is stale but cannot be rewritten for one day alone; `ambiguous`
 * sits in a day-less part whose day cannot be pinned down because the
 * days before and after it disagree and the target day is among
 * them, or because the part is bound to no day in a run naming a
 * day, so it cannot be rewritten for one day alone either.
 */
export function daySegmentOccurrenceKinds(
  sentence: string,
  excerpt: string,
  dayQualifier: string
): { counts: number[]; bothDays: number[]; ambiguous: number[] } {
  const segments = sentenceSegments(sentence);
  const counts: number[] = [];
  const bothDays: number[] = [];
  const ambiguous: number[] = [];
  let from = 0;
  while (true) {
    const index = sentence.indexOf(excerpt, from);
    if (index === -1) break;
    const segmentIndex = segments.findIndex((seen) => index >= seen.start && index < seen.end);
    // sentenceSegments partitions the sentence, so the occurrence always
    // lands in a segment.
    const { days, ambiguous: isAmbiguous } = segmentEffectiveDays(sentence, segments, segmentIndex);
    if (isAmbiguous) {
      // The part's day is one of the disagreeing days, or it is bound
      // to no day in a run naming a day. Only when the target is
      // among the disagreeing days is the occurrence ambiguous for
      // it; a part bound to no day has no days of its own, so it is
      // ambiguous for every day instead. Otherwise the part is
      // provably another day's hours.
      if (days.size === 0 || days.has(dayQualifier)) ambiguous.push(index);
    } else if (days.has(dayQualifier) && days.size > 1) {
      bothDays.push(index);
    } else if (days.size === 0 || (days.size === 1 && days.has(dayQualifier))) {
      counts.push(index);
    }
    from = index + excerpt.length;
  }
  return { counts, bothDays, ambiguous };
}

/**
 * Each occurrence of `excerpt` in `text` with the days its segment
 * states it for (round 10, n80x): an empty set means the segment
 * names no day, after the rule 1 inheritance from the nearest
 * segment in the same sentence that names one. A sentence is found
 * per occurrence, so occurrences in different sentences classify
 * independently.
 */
export function plainHoursOccurrences(
  text: string,
  excerpt: string
): Array<{ index: number; days: Set<string> }> {
  const found: Array<{ index: number; days: Set<string> }> = [];
  let from = 0;
  while (true) {
    const index = text.indexOf(excerpt, from);
    if (index === -1) break;
    const span = sentenceSpan(text, index, index + excerpt.length);
    const sentence = text.slice(span.start, span.end);
    const segments = sentenceSegments(sentence);
    const offset = index - span.start;
    const segmentIndex = segments.findIndex((seen) => offset >= seen.start && offset < seen.end);
    // sentenceSegments partitions the sentence, so the occurrence always
    // lands in a segment.
    found.push({
      index,
      days: segmentEffectiveDays(sentence, segments, segmentIndex).days
    });
    from = index + excerpt.length;
  }
  return found;
}

/**
 * The offsets, in `text`, of the occurrences of `excerpt` that are
 * disputed for `dayQualifier`: they state the hours for that day, sit
 * in a segment naming that day and another, sit in a part whose day
 * cannot be pinned down, or sit in a sentence naming no day at all
 * (fail safe: the hours could be that day's). An occurrence in a
 * segment stating the hours for a different day only is not disputed
 * for this day, so it stays quotable.
 */
export function dayQualifiedExcerptOffsets(
  text: string,
  excerpt: string,
  dayQualifier: string
): number[] {
  const offsets: number[] = [];
  let from = 0;
  while (true) {
    const index = text.indexOf(excerpt, from);
    if (index === -1) break;
    const span = sentenceSpan(text, index, index + excerpt.length);
    const sentence = text.slice(span.start, span.end);
    const kinds = daySegmentOccurrenceKinds(sentence, excerpt, dayQualifier);
    const offset = index - span.start;
    if (
      kinds.counts.includes(offset) ||
      kinds.bothDays.includes(offset) ||
      kinds.ambiguous.includes(offset)
    ) {
      offsets.push(index);
    }
    from = index + excerpt.length;
  }
  return offsets;
}

/**
 * Every distinct spelling in `text` of the money value with this
 * exact form: "$100/week" and "$100 per week" are the same value
 * written twice, and a rewrite must catch both. Only exact alternate
 * writings count: the same unit and the same raw amount (within a
 * cent), and for a range the same low AND high. A point inside a range
 * is not a spelling of the range, a range containing a point is not a
 * spelling of the point, and a nearby price like $109/week is never a
 * spelling of $100/week.
 */
/**
 * One MONEY_RE match as a comparable value: the low end normalized to
 * its monthly equivalent (or the raw amount when the unit has none),
 * the high end for a range, and the fact key its unit belongs to.
 * Null when the amount does not parse to a finite number.
 */
function parseMoneyMention(match: RegExpMatchArray): {
  normalized: number;
  rangeHigh?: number;
  unit: MoneyUnit;
  factKey: string;
} | null {
  const low = Number((match[1] as string).replace(/,/g, ""));
  if (!Number.isFinite(low)) return null;
  const unit = moneyUnit(match[3]);
  const monthly = monthlyEquivalent(low, unit);
  const normalized = monthly ?? low;
  const highRaw =
    match[2] === undefined ? undefined : Number((match[2] as string).replace(/,/g, ""));
  const highMonthly =
    highRaw === undefined || !Number.isFinite(highRaw)
      ? undefined
      : monthlyEquivalent(highRaw, unit);
  const rangeHigh = highMonthly === undefined ? undefined : (highMonthly ?? highRaw);
  return { normalized, rangeHigh, unit, factKey: priceFactKey(unit) };
}

/**
 * Replace only complete money mentions that are exact spellings of the
 * target: walk MONEY_RE and swap each whole match that parses to the
 * target value, leaving a range, decimal, or thousands-separated
 * amount that merely contains the target's digits untouched
 * ("$50-$100/week", "$100.50", and "$100,000" are not spellings of
 * "$100/week" or "$100"). Non-money text is never touched here; the
 * caller handles it separately.
 */
export function replaceExactMoneySpellings(
  text: string,
  factKey: string,
  target: MoneyValue,
  replacement: string
): string {
  let next = "";
  let cursor = 0;
  for (const match of text.matchAll(MONEY_RE)) {
    const parsed = parseMoneyMention(match);
    /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
    const start = match.index ?? 0;
    if (!parsed || parsed.factKey !== factKey || !isExactSpelling(parsed, target)) continue;
    // The regex's trailing \s* (before the optional unit) can swallow
    // the space after a bare amount ("$500 and up" matches as "$500 "):
    // only the mention itself is replaced, the space stays.
    let end = start + match[0].length;
    while (end > start && /\s/.test(text[end - 1] as string)) end -= 1;
    next += text.slice(cursor, start) + replacement;
    cursor = end;
  }
  return next + text.slice(cursor);
}

export function moneySpellings(text: string, factKey: string, target: MoneyValue): string[] {
  const spellings: string[] = [];
  for (const match of stripTemplatePlaceholders(text).matchAll(MONEY_RE)) {
    const parsed = parseMoneyMention(match);
    if (!parsed || parsed.factKey !== factKey) continue;
    if (!isExactSpelling(parsed, target)) continue;
    const display = match[0].trim().replace(/\s+/g, " ");
    if (!spellings.includes(display)) spellings.push(display);
  }
  return spellings;
}

/** Both range ends present and equal within a cent, or both absent. */
function exactRangeHigh(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return Math.abs(a - b) <= 0.01;
}

/**
 * Whether one money mention is an exact alternate writing of the target:
 * the same unit and the same raw amount, with matching range ends. When
 * the target carries no unit, the comparable numbers must match exactly.
 */
function isExactSpelling(
  candidate: { normalized: number; rangeHigh?: number; unit: MoneyUnit },
  target: MoneyValue
): boolean {
  if (target.unit === undefined) {
    return (
      Math.abs(candidate.normalized - target.normalized) <= 0.01 &&
      exactRangeHigh(candidate.rangeHigh, target.rangeHigh)
    );
  }
  if (!unitsEquivalent(candidate.unit, target.unit)) return false;
  if (
    Math.abs(rawAmount(candidate.normalized, candidate.unit) - rawAmount(target.normalized, target.unit)) >
    0.01
  ) {
    return false;
  }
  const candidateHigh =
    candidate.rangeHigh === undefined
      ? undefined
      : rawAmount(candidate.rangeHigh, candidate.unit);
  const targetHigh =
    target.rangeHigh === undefined ? undefined : rawAmount(target.rangeHigh, target.unit);
  return exactRangeHigh(candidateHigh, targetHigh);
}

export type MoneyUnit = "week" | "day" | "month" | "year" | "hour" | "session" | "visit" | "each" | null;

function moneyUnit(raw: string | undefined): MoneyUnit {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower.startsWith("week")) return "week";
  if (lower.startsWith("day")) return "day";
  if (lower.startsWith("month")) return "month";
  if (lower.startsWith("year")) return "year";
  if (lower.startsWith("hour")) return "hour";
  if (lower.startsWith("session")) return "session";
  if (lower.startsWith("visit")) return "visit";
  return "each";
}

/** Monthly equivalent of a rate, or null when the unit has no monthly form. */
function monthlyEquivalent(amount: number, unit: MoneyUnit): number | null {
  switch (unit) {
    case "week":
      return (amount * 52) / 12;
    case "day":
      return amount * 30;
    case "month":
      return amount;
    case "year":
      return amount / 12;
    default:
      return null;
  }
}

/**
 * Rate families. Weekly, monthly, and yearly rates are one recurring
 * family, compared by monthly equivalent. A daily rate is its own
 * family: "$100/week" (a management fee) and "$30/day" (ad spend) are
 * different facts, not two spellings of one price, so they never
 * conflict and confirming one never rewrites the other. Hourly,
 * per-session, and bare amounts keep their own keys, as before.
 */
function priceFactKey(unit: MoneyUnit): string {
  if (unit === null) return "price:amount";
  if (unit === "day") return "price:daily";
  if (unit === "hour") return "price:hourly";
  if (unit === "session" || unit === "visit" || unit === "each") return "price:session";
  return "price";
}

function priceFactLabel(unit: MoneyUnit): string {
  if (unit === null) return "amount";
  if (unit === "day") return "daily price";
  if (unit === "hour") return "hourly price";
  if (unit === "session" || unit === "visit" || unit === "each") return "price per session";
  return "price";
}

function toMinutes(hourRaw: string, minuteRaw: string | undefined, meridiem: string): number {
  const hour12 = Number(hourRaw) % 12;
  const hour24 = meridiem.toLowerCase() === "pm" ? hour12 + 12 : hour12;
  return hour24 * 60 + Number(minuteRaw ?? "0");
}

function normalizeAddress(raw: string): string {
  return raw.toLowerCase().replace(/[.,]/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Template placeholders ({{vars.x}}) never carry a business fact, and a
 * digit run inside one must not read as a phone number. Strip them before
 * extracting; the literal template text around them still scans.
 */
function stripTemplatePlaceholders(text: string): string {
  return text.replace(/\{\{[^}]*\}\}/g, " ");
}

export type ExtractInput = {
  source: FactSourceKind;
  location: string;
  ref: ConflictLocationRef;
  text: string;
};

/**
 * Every comparable fact in one source text, in document order. The same
 * value twice in one source is one fact: a price repeated in a paragraph
 * is not a disagreement with itself.
 */
export function extractFacts(input: ExtractInput): ExtractedFact[] {
  const text = stripTemplatePlaceholders(input.text);
  const found: ExtractedFact[] = [];
  const seen = new Set<string>();

  const push = (fact: ExtractedFact): void => {
    const key = `${fact.factKey}|${String(fact.normalized)}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push(fact);
  };
  const base = {
    source: input.source,
    location: input.location,
    ref: input.ref
  };

  for (const match of text.matchAll(MONEY_RE)) {
    const low = Number((match[1] as string).replace(/,/g, ""));
    if (!Number.isFinite(low)) continue;
    const unit = moneyUnit(match[3]);
    const monthly = monthlyEquivalent(low, unit);
    const normalized = monthly ?? low;
    const highRaw =
      match[2] === undefined ? undefined : Number((match[2] as string).replace(/,/g, ""));
    const highMonthly =
      highRaw === undefined || !Number.isFinite(highRaw)
        ? undefined
        : monthlyEquivalent(highRaw, unit);
    const rangeHigh = highMonthly === undefined ? undefined : (highMonthly ?? highRaw);
    const display = match[0].trim().replace(/\s+/g, " ");
    push({
      kind: "price",
      factKey: priceFactKey(unit),
      factLabel: priceFactLabel(unit),
      displayValue: display,
      normalized,
      ...(rangeHigh === undefined ? {} : { rangeHigh }),
      unit,
      excerpt: display,
      ...base
    });
  }

  for (const match of text.matchAll(HOURS_RE)) {
    const start = toMinutes(match[1] as string, match[2], match[3] as string);
    const end = toMinutes(match[4] as string, match[5], match[6] as string);
    const display = match[0].trim().replace(/\s+/g, " ");
    /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
    const matchStart = match.index ?? 0;
    const qualifier = hoursDayQualifier(text, matchStart, matchStart + match[0].length);
    push({
      kind: "hours",
      factKey: qualifier === null ? "hours" : `hours:${qualifier}`,
      // The label names the qualifier: every hours fact was labeled
      // "business hours", so the UNCONFIRMED FACTS note showed the
      // same label twice and the chat tool's fact match refused as
      // ambiguous. Unqualified hours keep the bare label.
      factLabel:
        qualifier === null
          ? "business hours"
          : `business hours (${qualifier.charAt(0).toUpperCase()}${qualifier.slice(1)})`,
      displayValue: display,
      normalized: `${start}-${end}`,
      excerpt: display,
      ...base
    });
  }

  for (const match of text.matchAll(PHONE_RE)) {
    // Groups are the country/prefix part, then area, exchange, subscriber.
    // The match also swallows one leading non-digit character (the
    // (?:^|[^\d(]) guard), so the verbatim excerpt starts at the area code.
    const digits = `${match[2]}${match[3]}${match[4]}`;
    const areaAt = match[0].indexOf(match[2] as string);
    const display = match[0].slice(areaAt).trim().replace(/\s+/g, " ");
    push({
      kind: "phone",
      factKey: "phone",
      factLabel: "phone number",
      displayValue: display,
      normalized: digits,
      excerpt: display,
      ...base
    });
  }

  for (const match of text.matchAll(ADDRESS_RE)) {
    const display = (match[1] as string).trim().replace(/\s+/g, " ");
    push({
      kind: "address",
      factKey: "address",
      factLabel: "street address",
      displayValue: display,
      normalized: normalizeAddress(display),
      excerpt: display,
      ...base
    });
  }

  return found;
}
