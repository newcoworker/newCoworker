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
  | {
      kind: "identity";
      /**
       * Section the rewrite touched, recorded at rewrite time (round 32).
       * The undo writes the before text back to this section instead of
       * searching by body: two sections can end up with the same body,
       * and a body search writes each edit's before into the first
       * match, swapping distinct prior text. Records written before
       * round 32 carry no index and the undo falls back to a body
       * search that only trusts a single match.
       */
      sectionIndex?: number;
      /**
       * Heading of the touched section, recorded at rewrite time
       * (round 33, Bugbot c7A-feV). The index alone is a position in
       * document order, so inserting or deleting a section before it
       * shifts every later position and the undo can write into the
       * wrong section. The heading survives an insert or delete, so
       * the undo finds the section by heading identity instead. Null
       * for a pre-heading intro section. Records written before round
       * 33 carry no heading and keep the round-32 behavior.
       */
      sectionHeading?: string | null;
      /**
       * Which occurrence of that heading the touched section was,
       * 0-based in document order (round 33). Headings repeat, so the
       * heading alone can match more than one section; the occurrence
       * picks which one. Records written before round 33 carry none.
       */
      sectionHeadingOccurrence?: number;
    }
  | {
      kind: "soul";
      sectionIndex?: number;
      sectionHeading?: string | null;
      sectionHeadingOccurrence?: number;
    }
  | {
      kind: "memory";
      sectionIndex?: number;
      sectionHeading?: string | null;
      sectionHeadingOccurrence?: number;
    }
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
    }
  | {
      /**
       * The businesses.phone column. Confirming writes that column.
       * It is not a span inside identity.md, so the resolver must not
       * search the document for the digits.
       */
      kind: "business_phone";
    };

export type ConflictLocation = {
  source: FactSourceKind;
  /** Human label, e.g. "identity.md, Pricing section" or "flow KYP Leads, step send_sms". */
  location: string;
  /** The exact matched text, e.g. "$100/week". */
  excerpt: string;
  /** Content hash of the excerpt, when the excerpt is a stored verbatim span. */
  spanHash?: string;
  /**
   * "self" for the business's own records (identity, soul, memory.md,
   * flows, and facts about the business entity). Any other value is an
   * entity id. Only "self" groups may alert.
   */
  subject?: string;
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
  /**
   * Product or plan label nearest the amount ("management fee"), when
   * one is present. Prices with no label never form a conflict.
   */
  label?: string;
  /**
   * The line says this phone is no longer the live number: "(replacing
   * Y)" or "Y will not work". A stale number can disagree with the
   * current business line.
   */
  stale?: boolean;
  /** "self" or an entity id. See ConflictLocation.subject. */
  subject?: string;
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
const TIME_UNIT_PATTERN = String.raw`months?|weeks?|years?|hours?|days?|mo|wk|yr|hr`;
const UNIT_PATTERN = String.raw`${TIME_UNIT_PATTERN}|sessions?|visits?|each`;
/**
 * A unit a money mention may carry, with "each" able to take a
 * following time unit: "$50 each week" is a weekly rate, not a
 * per-session price (round 36, Bugbot c7BDhFa).
 */
const UNIT_WITH_TIME_PATTERN = String.raw`${TIME_UNIT_PATTERN}|sessions?|visits?|each(?:\s+(?:${TIME_UNIT_PATTERN}))?`;

/**
 * A money mention. Amounts accept thousands separators ("$1,200/month"
 * is 1200, not $1), and the "a / per / an" connector only matches when
 * a real unit follows it, so "$500 and up" extracts as "$500" with no
 * unit and "$100 person" never becomes "$100 per". Round 35 (Bugbot
 * c7BCH6o): the range branch made the second $ optional, so "$200 -
 * 20% off", "$99 - 3 months included" and "$100 - 30 days" read as
 * money ranges. The high end now carries a lookahead: it must be a
 * plain amount, not followed by %, a duration unit (months, days, or
 * similar), or a digit, decimal, or thousands continuation. The
 * continuation guards stop the amount from backtracking to a prefix
 * ("30" to "3" leaves "0", "150.50" to "150" leaves ".50",
 * "1,200" to "1" leaves ",200"), so a rejected range falls back to
 * the bare low amount instead of a shorter false range. A shared unit
 * after the high end still makes a range ("$100-$150/week",
 * "$100 - 150/month", "$100 - 150 per month"), as does a second $.
 * Round 36 (c7BCH6o follow-up): two defects in that lookahead. The
 * \b bound only to the last UNIT_PATTERN alternative (each), so a
 * trailing word starting with a unit ("monthly", "daylight",
 * "weekend") killed real ranges; the units are now wrapped in a
 * group so the \b covers every alternative. And a shared unit after
 * a second $ ("$50 - $100 each", "$100 - $150 sessions") was
 * rejected by the same guard even though the second $ already marks
 * the high end as a price, so the range branch now splits in two:
 * with a second $ there is no following-text guard, without one the
 * guard applies. The digit, decimal, and thousands guards still
 * apply to the bare high end. Round 37 (Bugbot c7BEyeV): the bare
 * lookahead still treated a following "each" as a blocking unit even
 * when a time unit followed, so a range with no second $ followed by
 * "each week" lost its high end. "Each" plus a time unit now passes
 * the lookahead the same way the unit pattern reads it: the unit
 * alternative carries a negative lookahead for "each" plus a time
 * unit, so only a bare "each" still blocks. Round 37 (lupe
 * c7BCH6o, still open): the round-36 split dropped the percent guard
 * on the second-$ branch, so "$100 - $20% off" parsed as the range
 * $100 to $20. The second-$ branch now carries its own percent
 * guard, with the same digit, decimal, and thousands guards as the
 * bare branch so the amount cannot backtrack to a prefix ("20" to
 * "2" leaves "0", which the bare guard would have caught); the bare
 * branch keeps its full guard, and no unit guard is added to the
 * second-$ branch, so "$50 - $100 each" still parses.
 * Groups: 1 is the low amount, 2 the high amount with a second $,
 * 3 the high amount without one, 4 the unit (which may be "each"
 * plus a following time unit).
 */
const MONEY_RE = new RegExp(
  `\\$\\s*(${AMOUNT_PATTERN})(?:\\s*-\\s*(?:\\$\\s*(${AMOUNT_PATTERN})(?![\\d]|\\.\\d|,\\d|\\s*%)|(${AMOUNT_PATTERN})(?![\\d]|\\.\\d|,\\d|\\s*(?:%|(?:(?!each\\s+(?:${TIME_UNIT_PATTERN})\\b)(?:${UNIT_PATTERN})\\b)))))?` +
    `(?:\\s*(?:an?|per|\\/)(?=\\s*(?:${UNIT_PATTERN})\\b))?\\s*(?:((${UNIT_WITH_TIME_PATTERN}))\\b)?`,
  "gi"
);

const HOURS_RE =
  /(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:-|to)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)/gi;

// North American 3-3-4 numbers. A leading + with a country code other
// than 1 is read by internationalPhones, so +852, +44, and +61 stay
// whole instead of being chopped into a national fragment.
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
    case "monday":
    case "mon":
      return "monday";
    case "tuesday":
    case "tue":
    case "tues":
      return "tuesday";
    case "wednesday":
    case "wed":
      return "wednesday";
    case "thursday":
    case "thu":
    case "thur":
    case "thurs":
      return "thursday";
    case "friday":
    case "fri":
      return "friday";
    default:
      // A plural day word already lost its trailing s in `singular`,
      // so return that: "Fridays" canonicalizes to friday, not to a
      // literal "fridays" that would leak into a key as a sixth day
      // and stop a full Mon-Fri set canonicalizing to weekday.
      return singular;
  }
}

/** The days in week order, for sorting a multi-day set into its key. */
const DAY_ORDER = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday"
] as const;

const WEEKDAY_DAYS = new Set<string>(DAY_ORDER.slice(0, 5));
const WEEKEND_DAYS = new Set<string>(["saturday", "sunday"]);

/** Every individual day a qualifier names: weekday is Mon to Fri, weekend is Sat plus Sun. */
function daySetForQualifier(qualifier: string): Set<string> {
  if (qualifier === "weekday") return new Set(WEEKDAY_DAYS);
  if (qualifier === "weekend") return new Set(WEEKEND_DAYS);
  return new Set(qualifier.split("+"));
}

/**
 * The canonical hours key for a set of individual days: empty is
 * plain "hours", one day is "hours:<day>", Mon to Fri is
 * "hours:weekday", Sat plus Sun is "hours:weekend", and any other
 * multi-day set is "hours:" plus the days joined by "+" in week
 * order. A multi-day set never falls to bare "hours".
 */
function canonicalHoursKey(days: Set<string>): string {
  if (days.size === 0) return "hours";
  if (days.size === 1) return `hours:${[...days][0]}`;
  if (days.size === WEEKDAY_DAYS.size && [...days].every((day) => WEEKDAY_DAYS.has(day))) {
    return "hours:weekday";
  }
  if (days.size === WEEKEND_DAYS.size && [...days].every((day) => WEEKEND_DAYS.has(day))) {
    return "hours:weekend";
  }
  return `hours:${DAY_ORDER.filter((day) => days.has(day)).join("+")}`;
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((item) => b.has(item));
}

/** The individual days a string of day words names, with "weekday" and "weekend" expanded. */
function daySetIn(text: string): Set<string> {
  const days = new Set<string>();
  for (const match of text.matchAll(DAY_WORD_RE)) {
    for (const day of daySetForQualifier(canonicalDayQualifier(match[1] as string))) {
      days.add(day);
    }
  }
  // A day range names every day in it, not just its two endpoints:
  // "Tuesday through Thursday" is Tuesday, Wednesday, and Thursday,
  // and "Fri-Sun" wraps past Sunday to Friday, Saturday, and Sunday.
  // A range equal to Mon-Fri or Sat+Sun agrees with the weekday or
  // weekend its whole phrase already canonicalizes to.
  for (const match of text.matchAll(DAY_RANGE_RE)) {
    const first = canonicalDayQualifier(match[1] as string);
    const last = canonicalDayQualifier(match[2] as string);
    for (const day of expandDayRange(first, last)) {
      days.add(day);
    }
  }
  return days;
}

/**
 * A day range: two day words joined by through, thru, to, a hyphen,
 * or an en dash ("Monday through Saturday", "Tue-Sun", "Fri to Sun").
 * Both words must be day words; anything else ("9am to 5pm") expands
 * to nothing, so a non-day pair is harmless.
 */
const DAY_RANGE_RE =
  /\b([A-Za-z]+)\s*(?:through|thru|to|[-\u2013\u2014])\s*([A-Za-z]+)\b/gi;

/** Every day from `first` to `last` in week order, wrapping past Sunday. */
function expandDayRange(first: string, last: string): Set<string> {
  const start = (DAY_ORDER as ReadonlyArray<string>).indexOf(first);
  const end = (DAY_ORDER as ReadonlyArray<string>).indexOf(last);
  const days = new Set<string>();
  if (start === -1 || end === -1) return days;
  for (let i = start; ; i = (i + 1) % DAY_ORDER.length) {
    days.add(DAY_ORDER[i] as string);
    if (i === end) break;
  }
  return days;
}

/**
 * Words naming something other than a day: a segment naming one of
 * these states no day's hours ("holidays 9am-5pm" is holiday hours,
 * "lunch 12pm-1pm" is lunch hours, not any day's). A range in such
 * a segment is skipped in detection, and never inherits a
 * neighbouring day. Round 21 (blocker 4): the skip applies even
 * when the segment also names a day ("Saturdays lunch 11am-2pm"
 * is lunch hours, not Saturday hours), and it never becomes plain
 * hours. Round 22 (part 2): amenity ranges are skipped the same
 * way ("pool 8am-8pm" is pool hours, not business hours).
 */
const NON_DAY_LABEL_RE =
  /\b(?:holidays?|lunch|dinner|brunch|happy\s+hour|phones?|kitchen|by\s+appointment|pool|gym|spa|front\s+desk|delivery)\b/i;

/** The amenity labels among the non-day labels: gym, spa, pool, delivery. */
const AMENITY_LABEL_RE = /\b(?:pool|gym|spa|delivery)\b/i;

/** Words that do not name a thing whose hours a segment states. */
const MAIN_HOURS_FILLER = new Set([
  "hours",
  "open",
  "are",
  "is",
  "the",
  "our",
  "a",
  "an",
  "and",
  "from",
  "to"
]);

/**
 * Whether a segment states hours for a named thing other than an
 * amenity: strip the ranges, the day words, the connectors between
 * days ("through", "thru"; "to" is filler below), the amenity words,
 * and filler, and see if a word is left ("office" in "office
 * 9am-5pm"; nothing is left in "Sat-Sun 7am-7pm" or "spa
 * 9am-5pm"). Round 36 (Bugbot c7BDhFe): "through" and "thru" were
 * left in place, so a later day range using those connectors looked
 * like it named something else and was not a bare continuation of
 * an amenity's hours.
 */
function segmentNamesMainHours(segText: string): boolean {
  const remainder = segText
    .replace(new RegExp(HOURS_RE.source, "gi"), " ")
    .replace(new RegExp(DAY_WORD_RE.source, "gi"), " ")
    .replace(new RegExp(AMENITY_LABEL_RE.source, "gi"), " ")
    .replace(/\b(?:through|thru)\b/gi, " ")
    .replace(/[^a-z]+/gi, " ")
    .split(" ")
    .filter((word) => word.length > 0 && !MAIN_HOURS_FILLER.has(word.toLowerCase()));
  return remainder.length > 0;
}

/**
 * Whether two segments sit in one comma run: no semicolon or pipe
 * separates them. The separator after a segment is the character
 * at its end; a comma, "and", or "&" does not end the run.
 */
function sameCommaRun(
  segments: Array<{ start: number; end: number }>,
  sentence: string,
  a: number,
  b: number
): boolean {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  for (let k = lo; k < hi; k++) {
    const segment = segments[k] as { start: number; end: number };
    if (endsCommaRun(sentence[segment.end])) return false;
  }
  return true;
}

/**
 * Whether the range in segment `otherIndex` is a bare continuation
 * of the amenity range in segment `ownIndex`: it names nothing
 * itself, and the amenity's segment leads it in the same comma
 * run, so it states the same amenity's hours for more days ("Our
 * gym hours are Mon-Fri 5am-10pm, Sat-Sun 7am-7pm"). A range
 * before the amenity's segment, or past a semicolon or pipe, is
 * not a continuation: it states hours of its own. Round 25 (item
 * 2): a segment led by "open", "hours", or "we're open" states main
 * hours, and a day-less amenity range followed by a range that
 * names days is not a continuation either.
 */
function isBareContinuation(
  segments: Array<{ start: number; end: number }>,
  sentence: string,
  ownIndex: number,
  otherIndex: number,
  otherSegText: string
): boolean {
  if (ownIndex >= otherIndex) return false;
  // Round 25 (item 2): a segment led by "open", "hours", or "we're
  // open" states main hours and is never a bare continuation of an
  // amenity's hours.
  if (/^(?:we['\u2019]re\s+open|open|hours)\b/i.test(otherSegText.trimStart())) return false;
  if (segmentNamesMainHours(otherSegText)) return false;
  // Round 26 (item 2): a segment naming an amenity states that
  // amenity's hours, not this amenity's restated hours, so "Gym
  // 5am-11pm, Spa 10am-6pm" states two amenities' hours and the spa
  // range is not the gym range's bare continuation.
  if (AMENITY_LABEL_RE.test(otherSegText)) return false;
  // Round 25 (item 2): a day-less amenity range followed by a range
  // that names days is not a continuation either: the later range
  // states its own hours for those days, so the amenity range fails
  // closed. A range whose own segment names a day keeps the
  // continuation ("Our gym hours are Mon-Fri 5am-10pm, Sat-Sun
  // 7am-7pm"). The rule only fires when the later range names a
  // day: a bare range after a day-less amenity range is still its
  // continuation.
  const own = segments[ownIndex] as { start: number; end: number };
  const ownSegText = sentence.slice(own.start, own.end);
  if (daySetIn(ownSegText).size === 0 && daySetIn(otherSegText).size > 0) return false;
  return sameCommaRun(segments, sentence, ownIndex, otherIndex);
}

/**
 * Whether the sentence states hours for something other than this
 * range's amenity: another hours range in a different segment that
 * neither names an amenity itself nor is a bare continuation of
 * this amenity's hours, or another segment stating all-day hours
 * ("Front desk 24 hours"). The most common way to state main hours
 * is unlabeled ("Open 9am-5pm", "Mon-Fri 9am-5pm"), so a bare
 * range in another segment counts as main hours unless it is that
 * continuation: a bare range before the amenity's segment, or past
 * a semicolon or pipe, states hours of its own.
 */
function hasOtherMainHours(
  sentence: string,
  segments: Array<{ start: number; end: number }>,
  ownIndex: number,
  rangeStart: number,
  rangeEnd: number
): boolean {
  for (const match of sentence.matchAll(HOURS_RE)) {
    /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
    const matchStart = match.index ?? 0;
    const matchEnd = matchStart + match[0].length;
    if (matchStart === rangeStart && matchEnd === rangeEnd) continue;
    const segIndex = segments.findIndex(
      (candidate) => matchStart >= candidate.start && matchStart < candidate.end
    );
    // The segments partition the sentence and every hours match
    // starts with a digit, so it always lands inside a segment:
    // no separator token can hold a match start.
    const segment = segments[segIndex] as { start: number; end: number };
    const segText = sentence.slice(segment.start, segment.end);
    // Another amenity's hours are not the main business hours.
    if (AMENITY_LABEL_RE.test(segText)) continue;
    // A bare continuation of this amenity's hours is not main
    // hours either.
    if (isBareContinuation(segments, sentence, ownIndex, segIndex, segText)) continue;
    return true;
  }
  for (let i = 0; i < segments.length; i++) {
    if (i === ownIndex) continue;
    const segment = segments[i] as { start: number; end: number };
    if (/\b24\s*hours?\b/i.test(sentence.slice(segment.start, segment.end))) return true;
  }
  return false;
}

/**
 * Day abbreviations that may end with a period without ending the
 * sentence ("Mon. 9am-5pm" is one sentence, not two).
 */
const DAY_ABBREVIATIONS: ReadonlySet<string> = new Set([
  "mon",
  "tue",
  "tues",
  "wed",
  "thu",
  "thur",
  "thurs",
  "fri",
  "sat",
  "sun"
]);

/**
 * Whether the period at `index` ends a known abbreviation and does
 * not end the sentence. Round 35 (Bugbot c7BCNbp): sentenceSpan and
 * sentenceSpans treated every period as a sentence boundary, so
 * "Mon. 9am-5pm" cut the day off the hours, bindRangeDays stored
 * bare hours, and different days collided as one fact. The period
 * inside "a.m." / "p.m." sits between the abbreviation's letters,
 * so it never ends the sentence. The period ending "a.m." / "p.m."
 * or a day abbreviation ends the sentence only when a capital letter
 * or another terminator follows it ("Closed Mon. Open Tue.", "Sat.."),
 * so only a continuation (a digit, a lowercase letter, or other
 * punctuation) keeps the span open.
 */
function isAbbreviationPeriod(text: string, index: number): boolean {
  // charAt returns "" past either end, so a period at the edge of the
  // text reads as no letter on that side instead of throwing.
  const before = text.charAt(index - 1).toLowerCase();
  const after = text.charAt(index + 1).toLowerCase();
  if ((before === "a" || before === "p") && after === "m") return true;
  const endsAmPm =
    before === "m" &&
    text[index - 2] === "." &&
    (text.charAt(index - 3).toLowerCase() === "a" ||
      text.charAt(index - 3).toLowerCase() === "p");
  if (!endsAmPm) {
    const word = text.slice(0, index).match(/[A-Za-z]+$/)?.[0];
    if (word === undefined || !DAY_ABBREVIATIONS.has(word.toLowerCase())) return false;
  }
  let next = index + 1;
  while (next < text.length && (text[next] === " " || text[next] === "\t")) next += 1;
  if (next >= text.length) return false;
  const nextChar = text[next] as string;
  // Another terminator right after the abbreviation (a second period,
  // as in "Sat.." when a test appends one) still ends the sentence:
  // only real sentence content keeps the span open.
  if (nextChar === "." || nextChar === "!" || nextChar === "?" || nextChar === "\n") {
    return false;
  }
  // Round 39 (Bugbot c7BH-wI): rounds 37 and 38 patched the
  // day-list check one way and then the other, swapping a split bug
  // for a merge bug in the same function. The patching is replaced
  // with one explicit walk (dayAbbreviationPeriodKeepsSpanOpen),
  // taken only when the next word is another day abbreviation: the
  // walk passes at least one more day abbreviation and then must
  // reach an hours range or digit, the words open or from, or the
  // end of the text. Any other continuation keeps the round-35
  // rule below, so a period before the hours ("Mon. Tue. Wed.
  // 9am-5pm.") still keeps the span open, and a period closing
  // a.m. or p.m. falls through the same way, so "5 p.m. Sat. open
  // 10am-2pm." still splits after p.m. (the walk's "open" reach
  // word would otherwise merge it).
  const nextWord = text.slice(next).match(/^[A-Za-z]+/)?.[0];
  if (!endsAmPm && nextWord !== undefined && DAY_ABBREVIATIONS.has(nextWord.toLowerCase())) {
    return dayAbbreviationPeriodKeepsSpanOpen(text, next);
  }
  return !/[A-Z]/.test(nextChar);
}

/**
 * Whether the period closing a day abbreviation, with the text after
 * it starting at `next`, keeps the span open. Called only when the
 * word at `next` is another day abbreviation, so the walk always
 * passes at least one more day abbreviation first. Walk forward over
 * day abbreviations and list connectors (comma, &, and, or): the
 * span stays open only when the walk then reaches an hours range or
 * digit, the words open or from, or the end of the text. A run of
 * connectors must be followed by a day abbreviation: a connector
 * followed by anything else ends the sentence, so "Mon. Tue. and
 * then we open" and "Mon. Tue, 9am-5pm." split, while "Mon. Tue,
 * and Wed. 9am-5pm." stays one span. Round 39 (Bugbot c7BH-wI):
 * this single explicit walk replaces the round-37/38 patching of
 * nextDayAbbreviationIsListItem.
 */
function dayAbbreviationPeriodKeepsSpanOpen(text: string, next: number): boolean {
  let pos = next;
  for (;;) {
    while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos += 1;
    if (pos >= text.length) break;
    const word = text.slice(pos).match(/^[A-Za-z]+/)?.[0];
    if (word !== undefined && DAY_ABBREVIATIONS.has(word.toLowerCase())) {
      pos += word.length;
      if (text[pos] === ".") pos += 1;
      continue;
    }
    // A list connector: consume the whole run of connectors, then
    // the run must be followed by a day abbreviation.
    if (text[pos] === "," || text[pos] === "&" || /^(and|or)\b/i.test(text.slice(pos))) {
      for (;;) {
        if (text[pos] === "," || text[pos] === "&") {
          pos += 1;
        } else {
          const join = /^(and|or)\b/i.exec(text.slice(pos))?.[0];
          if (join === undefined) break;
          pos += join.length;
        }
        while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos += 1;
      }
      const following = text.slice(pos).match(/^[A-Za-z]+/)?.[0];
      if (following === undefined || !DAY_ABBREVIATIONS.has(following.toLowerCase())) {
        return false;
      }
      continue;
    }
    break;
  }
  if (pos >= text.length) return true;
  const rest = text.slice(pos);
  return /^\d/.test(rest) || /^(open|from)\b/i.test(rest);
}

/**
 * Whether the character at `index` ends a sentence: a newline,
 * exclamation, or question mark always does, and a period does
 * unless it ends a known abbreviation (see isAbbreviationPeriod).
 */
function isSentenceBoundary(text: string, index: number): boolean {
  const char = text[index];
  if (char === "\n" || char === "!" || char === "?") return true;
  if (char !== ".") return false;
  return !isAbbreviationPeriod(text, index);
}

/**
 * The sentence spans of `text`, split on the same terminators
 * sentenceSpan uses: a period, newline, exclamation, or question
 * mark. A span excludes its terminator, and a trailing span without
 * one runs to the end of the text.
 */
function sentenceSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (isSentenceBoundary(text, i)) {
      spans.push({ start, end: i });
      start = i + 1;
    }
  }
  if (start < text.length) spans.push({ start, end: text.length });
  return spans;
}

/**
 * Whether the source states main hours in a sentence other than
 * the range's own: an hours range in another sentence whose segment
 * names no non-day label ("Open 9am-5pm", "Mon-Fri 9am-5pm"), or
 * another sentence with an all-day segment ("Front desk 24
 * hours"). A range in another sentence naming an amenity is that
 * amenity's hours, not the main business hours, so two amenity-only
 * sentences do not make each other main hours. The sentence-level
 * check owns ranges in the range's own sentence, so this skips it.
 */
function hasMainHoursInOtherSentence(
  text: string,
  ownSpan: { start: number; end: number }
): boolean {
  for (const span of sentenceSpans(text)) {
    if (span.start === ownSpan.start && span.end === ownSpan.end) continue;
    const sentence = text.slice(span.start, span.end);
    const segments = sentenceSegments(sentence);
    for (const match of sentence.matchAll(HOURS_RE)) {
      /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
      const matchStart = match.index ?? 0;
      const segIndex = segments.findIndex(
        (candidate) => matchStart >= candidate.start && matchStart < candidate.end
      );
      const segment = segments[segIndex] as { start: number; end: number };
      const segText = sentence.slice(segment.start, segment.end);
      if (NON_DAY_LABEL_RE.test(segText)) continue;
      return true;
    }
    for (const segment of segments) {
      if (/\b24\s*hours?\b/i.test(sentence.slice(segment.start, segment.end))) return true;
    }
  }
  return false;
}

/**
 * What may follow an open/hours lead for the lead to state main
 * hours: an optional colon, then a short run of connector words
 * ("are", "is", "from", "our", "the", "all", or "N days" with an
 * optional "a week", each followed by whitespace), then a time
 * range, a day word or day range, "daily", or "every day". A lead
 * followed by anything else ("open late Fri", "hours vary Sat") is
 * a continuation fragment, not a fresh statement of main hours.
 * Round 29 (item 1, Bugbot 69CI73): the round 28 follow test
 * required the range or day directly after the lead, which dropped
 * ordinary phrasings ("hours are Mon-Fri", "open from 9am-5pm",
 * "we are open 7 days 9am-5pm"). Do not fall through to
 * segmentNamesMainHours when the lead fails: it returns false for
 * a segment holding only filler words, and true for "open late
 * Fri", which would bring back Bugbot 69BtYH.
 */
const MAIN_HOURS_LEAD_FOLLOW_RE = new RegExp(
  `^\\s*:?\\s*(?:(?:are|is|from|our|the|all|\\d+\\s+days(?:\\s+a\\s+week)?)\\s+)*(?:${HOURS_RE.source}|${DAY_WORD_RE.source}|daily|every\\s+day)`,
  "i"
);

/**
 * Whether a segment states main hours: it is led by "open",
 * "hours", "we're open", or "we are open" followed, after an
 * optional colon and a short run of connector words, by a time
 * range, a day word or day range, "daily", or "every day", or
 * it names something other than an amenity after stripping the
 * ranges, day words, amenity words, and filler ("office" in
 * "office 9am-5pm"). Round 28 (item 1, Bugbot 69BtYH): a segment
 * naming an amenity never states main hours, even when another
 * word in it would look like one ("Gym opens 5am-11pm" is the
 * gym's hours, not the business's), so the amenity label is
 * checked first; and a loose lead ("open late Fri", "hours vary
 * Sat") does not state main hours either, so a lead-led segment
 * whose lead fails the follow test is not main hours at all.
 * Round 27 (item 2, Bugbot 69AKVa): such a segment is never an
 * amenity continuation, so the amenity-led comma-run walk stops
 * there instead of reaching an earlier amenity segment.
 */
function segmentStatesMainHours(segText: string): boolean {
  const trimmed = segText.trimStart();
  if (AMENITY_LABEL_RE.test(trimmed)) return false;
  const leadMatch = /^(?:we\s+are\s+open|we['\u2019]re\s+open|open|hours)\b/i.exec(trimmed);
  if (leadMatch !== null) {
    return MAIN_HOURS_LEAD_FOLLOW_RE.test(trimmed.slice(leadMatch[0].length));
  }
  return segmentNamesMainHours(segText);
}

/**
 * Whether an earlier segment in this range's comma run names an
 * amenity: the run is amenity-led, so every range in it states the
 * amenity's hours ("Gym 5am-11pm, Sat-Sun 7am-7pm" is the gym's
 * schedule, not the business's). A semicolon or pipe ends the run,
 * so a range past one states hours of its own, and a range before
 * the amenity's segment does too. Round 27 (item 2, Bugbot 69AKVa):
 * a range in a segment stating main hours is the business's own
 * hours, not an amenity's continuation, and the backward walk stops
 * at any earlier segment stating main hours, so "Delivery 11am-9pm,
 * open Mon-Fri 9am-5pm. Sat 10am-2pm." keeps its weekday hours
 * instead of collapsing to Saturday only.
 */
function amenityLedCommaRun(
  segments: Array<{ start: number; end: number }>,
  sentence: string,
  ownIndex: number
): boolean {
  const own = segments[ownIndex] as { start: number; end: number };
  if (segmentStatesMainHours(sentence.slice(own.start, own.end))) return false;
  for (let i = ownIndex - 1; i >= 0; i--) {
    const segment = segments[i] as { start: number; end: number };
    const next = segments[i + 1] as { start: number; end: number };
    if (endsCommaRun(sentence[next.start - 1])) return false;
    const segText = sentence.slice(segment.start, segment.end);
    if (segmentStatesMainHours(segText)) return false;
    if (AMENITY_LABEL_RE.test(segText)) return true;
  }
  return false;
}

/**
 * Whether the source states an hours range other than this one,
 * outside this range's own bare continuations: a range in another
 * sentence, a range before this one in the same sentence, or a range
 * after it that is not its bare continuation ("Our gym hours are
 * Mon-Fri 5am-10pm, Sat-Sun 7am-7pm" keeps the second range as the
 * first's continuation, while "Gym 5am-11pm, Mon-Fri 9am-5pm"
 * does not: the later range names days after a day-less amenity
 * range, so it states hours of its own).
 */
function hasOtherRangeOutsideContinuations(
  text: string,
  rangeStart: number,
  rangeEnd: number
): boolean {
  const ownSpan = sentenceSpan(text, rangeStart, rangeEnd);
  const sentence = text.slice(ownSpan.start, ownSpan.end);
  const segments = sentenceSegments(sentence);
  const ownIndex = segments.findIndex(
    (segment) =>
      rangeStart - ownSpan.start >= segment.start && rangeStart - ownSpan.start < segment.end
  );
  for (const match of text.matchAll(HOURS_RE)) {
    /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
    const matchStart = match.index ?? 0;
    const matchEnd = matchStart + match[0].length;
    if (matchStart === rangeStart && matchEnd === rangeEnd) continue;
    const span = sentenceSpan(text, matchStart, matchEnd);
    if (span.start !== ownSpan.start || span.end !== ownSpan.end) return true;
    const segIndex = segments.findIndex(
      (segment) =>
        matchStart - ownSpan.start >= segment.start && matchStart - ownSpan.start < segment.end
    );
    const segment = segments[segIndex] as { start: number; end: number };
    if (
      isBareContinuation(
        segments,
        sentence,
        ownIndex,
        segIndex,
        sentence.slice(segment.start, segment.end)
      )
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Whether a non-day label in `segText` qualifies the range at
 * [segRangeStart, segRangeEnd): a label before the range names
 * what the range states ("holidays 9am-5pm" is holiday hours),
 * and a label after the range names it too, up to the next range.
 * A label after an exclusion marker that follows the range
 * ("Mon-Fri 9am-5pm except holidays") does not: the marker says
 * the range holds except on holidays, so the range keeps its own
 * day binding. A label after the marker but before the range
 * ("except holidays 9am-5pm") still qualifies: that range is the
 * exception's own hours.
 */
function nonDayLabelQualifiesRange(
  segText: string,
  segRangeStart: number,
  segRangeEnd: number,
  nextRangeStart: number,
  otherMainHours: boolean
): boolean {
  const labelRe = new RegExp(NON_DAY_LABEL_RE.source, "gi");
  const exclusionRe = /\b(?:except|excluding|closed|not\s+on)\b/gi;
  for (const match of segText.matchAll(labelRe)) {
    /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
    const matchStart = match.index ?? 0;
    const matchEnd = matchStart + match[0].length;
    // Round 23 (item 2): an amenity label (gym, spa, pool,
    // delivery) qualifies only when the sentence also states the
    // main business hours: a sentence whose only hours are the
    // amenity's still states them.
    if (AMENITY_LABEL_RE.test(match[0]) && !otherMainHours) continue;
    // Round 23 (item 3): a leading label applies only to the next
    // range. A label before this range with another range between
    // them labels that earlier range, not this one: "lunch
    // 12pm-1pm Mon-Fri 9am-5pm" skips the lunch range and keeps
    // the weekday range.
    if (matchEnd <= segRangeStart) {
      const between = [...segText.matchAll(new RegExp(HOURS_RE.source, "gi"))].some((range) => {
        // matchAll always sets index; the cast replaces the
        // unreachable ?? 0 fallback so no branch is left uncovered.
        const start = range.index as number;
        return start >= matchEnd && start + range[0].length <= segRangeStart;
      });
      if (!between) return true;
      continue;
    }
    if (matchStart >= segRangeEnd && matchStart < nextRangeStart) {
      const markerBetween = [...segText.slice(segRangeEnd, matchStart).matchAll(exclusionRe)];
      if (markerBetween.length === 0) return true;
    }
  }
  return false;
}

/** Whether a separator ends a comma run: a semicolon, or a pipe, which separates schedule entries the same way. */
function endsCommaRun(char: string): boolean {
  return char === ";" || char === "|";
}

/**
 * The segments of one sentence, as spans relative to the sentence:
 * split on comma, semicolon, "&", "|", and "and", except an "and"
 * or "&" joining two day words, which stays inside one segment.
 * Detection, rewrite, and redaction all split sentences this way,
 * so a range's day in detection is the same day its segment states
 * in rewrite. A schedule like "9am-5pm weekdays and 10am-2pm
 * Saturdays" is one sentence with two segments, each naming its
 * own day, while "Monday and Tuesday 9am-5pm" and "Mon-Fri and
 * Sat 9am-5pm" stay one segment naming both days. Round 21: a "|"
 * always splits, even between two day words, so "Mon-Fri | Sat
 * 10am-2pm" never merges into a single Mon-Sat segment.
 */
function sentenceSegments(sentence: string): Array<{ start: number; end: number }> {
  const segments: Array<{ start: number; end: number }> = [];
  let start = 0;
  const separator = /[,;&|]|\band\b/gi;
  for (const match of sentence.matchAll(separator)) {
    /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
    const index = match.index ?? 0;
    const token = match[0];
    if (token !== "," && token !== ";" && token !== "|") {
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
 * The days one hours range binds to, from the day words around it
 * in its sentence, and whether that binding is ambiguous: the one
 * binding detection, rewrite, and redaction all use, so the two
 * cannot disagree. The range's own segment decides first: the day
 * words before it, unless an earlier range in the same segment sits
 * between them, else the day words after it up to the next range, so
 * a day word right after a range belongs to that range, not the next
 * one. When the words beside the range name two days for it
 * ("Monday and Tuesday 9am-5pm"), the range binds to both, never to
 * one day alone. Only when the segment names no day beside the range
 * does it fall back to the days of the nearest earlier segment
 * naming a day, and the bare-day-list segments after it in the same
 * comma run: a later segment stating its own hours ("Saturdays
 * 10am-2pm") names a day without binding the day-less range before
 * it, and a day after a semicolon belongs to a different part of the
 * sentence. When both sides name days and they differ, the range is
 * bound to neither and the binding is ambiguous: the part could be
 * either day, so the rewrite fails at that spot instead of pinning
 * it to one day. When the sentence names a day later in the same
 * comma run but no side binds, the binding is ambiguous with no
 * days: the range sits in a run naming a day without belonging to
 * it. Empty and not ambiguous when the sentence names no day at all,
 * so unqualified hours keep the bare "hours" key. Weekday hours and
 * Saturday hours are different facts, never a conflict with each
 * other. A range in a segment naming something other than a day is
 * skipped: it states no day's hours, so detection emits no fact
 * for it and the rewrite lands it in no bucket. boundInOwnSegment
 * says whether the binding came from day words in the range's own
 * segment: a borrowed binding (from an earlier or later segment,
 * or no binding at all) leaves the occurrence appearing with no
 * day of its own, so the same excerpt tied to a day elsewhere in
 * the sentence is still a stuck shape even when the borrowed
 * binding names a day.
 */
function bindRangeDays(
  text: string,
  start: number,
  end: number
): { days: Set<string>; ambiguous: boolean; skipped: boolean; boundInOwnSegment: boolean } {
  const span = sentenceSpan(text, start, end);
  const sentence = text.slice(span.start, span.end);
  const rangeStart = start - span.start;
  const rangeEnd = end - span.start;
  const segments = sentenceSegments(sentence);
  // The segments partition the sentence and the range starts inside
  // it, so the find always lands on one.
  const ownIndex = segments.findIndex(
    (segment) => rangeStart >= segment.start && rangeStart < segment.end
  );
  const own = segments[ownIndex] as { start: number; end: number };
  const segText = sentence.slice(own.start, own.end);
  const segRangeStart = rangeStart - own.start;
  const segRangeEnd = rangeEnd - own.start;
  // The day words beside this range in its own segment: before it,
  // but only when no earlier range in the segment sits between them,
  // and after it up to the next range. A day word right after an
  // earlier range belongs to that range, not this one, so in
  // "9am-5pm weekdays 10am-2pm Saturdays" the second range takes
  // Saturdays, not the weekdays after the first range. The next
  // range start is needed by the non-day skip below, so it is
  // computed before it.
  let hasEarlierRange = false;
  let nextRangeStart = segText.length;
  for (const range of segText.matchAll(HOURS_RE)) {
    /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
    const rangeIndex = range.index ?? 0;
    const rangeEndIndex = rangeIndex + range[0].length;
    if (rangeEndIndex <= segRangeStart) hasEarlierRange = true;
    else if (rangeIndex >= segRangeEnd) {
      nextRangeStart = rangeIndex;
      break;
    }
  }
  // Round 20 (item 2): a segment naming something other than a
  // day ("holidays", "lunch", "dinner", "by appointment") states
  // no day's hours, so the range is skipped and never inherits a
  // neighbouring day. Round 21 (blocker 4): the skip applies even
  // when the segment also names a day, and it covers brunch, happy
  // hour, phones, and kitchen too: a qualified range never becomes
  // plain hours. Round 22 (part 2): the skip only fires when the
  // label qualifies this range: "except holidays" after the range
  // is an exclusion, so the range keeps its own day binding, while
  // "holidays 9am-5pm" is still skipped as holidays' own hours.
  // Round 23 (item 2): an amenity label qualifies only when the
  // sentence also states the main business hours. Round 23
  // (item 3): a leading label applies only to the next range.
  // Round 25 (item 1, lupe 688N3h): the amenity main-hours check is
  // source level, not sentence level, so main hours stated in
  // another sentence still make this range secondary.
  const otherMainHours =
    hasOtherMainHours(sentence, segments, ownIndex, rangeStart, rangeEnd) ||
    hasMainHoursInOtherSentence(text, span);
  if (
    nonDayLabelQualifiesRange(
      segText,
      segRangeStart,
      segRangeEnd,
      nextRangeStart,
      otherMainHours
    )
  ) {
    return {
      days: new Set<string>(),
      ambiguous: false,
      skipped: true,
      boundInOwnSegment: false
    };
  }
  // Round 26 (item 3): when the source states main hours elsewhere,
  // every range in an amenity-led comma run is secondary, including
  // a continuation whose own segment names no amenity ("Open
  // 9am-5pm. Gym 5am-11pm, Sat-Sun 7am-7pm."): the run states the
  // amenity's hours, not the main business hours.
  if (otherMainHours && amenityLedCommaRun(segments, sentence, ownIndex)) {
    return {
      days: new Set<string>(),
      ambiguous: false,
      skipped: true,
      boundInOwnSegment: false
    };
  }
  // Round 26 (item 2): an amenity-labeled range counts as business
  // hours only when the source states no other hours range outside
  // its own bare continuations. Two amenity sentences with no main
  // hours never state the business hours ("Gym 5am-11pm. Spa
  // 10am-6pm."), so neither emits a fact. A lone amenity sentence
  // still states them ("Gym open 5am-11pm daily."). The label check
  // runs with main hours assumed, so a non-amenity label never
  // reaches this branch: the earlier check already skipped it.
  if (
    nonDayLabelQualifiesRange(segText, segRangeStart, segRangeEnd, nextRangeStart, true) &&
    hasOtherRangeOutsideContinuations(text, start, end)
  ) {
    return {
      days: new Set<string>(),
      ambiguous: false,
      skipped: true,
      boundInOwnSegment: false
    };
  }
  const beforeDays = hasEarlierRange
    ? new Set<string>()
    : daySetIn(segText.slice(0, segRangeStart));
  if (beforeDays.size > 0) {
    // A day list continues across the segment boundaries before the
    // range: "Mon, Wed & Fri 9am-5pm" names all three days, not just
    // the Friday beside the range.
    for (const day of adjacentListDays(segments, sentence, ownIndex, -1)) {
      beforeDays.add(day);
    }
    return { days: beforeDays, ambiguous: false, skipped: false, boundInOwnSegment: true };
  }
  // A day word after an exclusion marker never binds the range
  // before it: "Open 9am-5pm except Sundays" states plain hours
  // with Sunday closed, like the comma form "Open 9am-5pm,
  // except Sundays". The marker search starts at the range end,
  // so a day after the marker still binds a range that follows it
  // ("except Sundays 10am-2pm" is Sunday hours).
  const exclusionMatch = /\b(?:except|excluding|closed|not\s+on)\b/i.exec(
    segText.slice(segRangeEnd)
  );
  const exclusionIndex =
    exclusionMatch === null ? undefined : segRangeEnd + exclusionMatch.index;
  const afterEnd =
    exclusionIndex === undefined ? nextRangeStart : Math.min(nextRangeStart, exclusionIndex);
  const afterDays = daySetIn(segText.slice(segRangeEnd, afterEnd));
  if (afterDays.size > 0) {
    // The same list continues after the range: "Open 9am-5pm
    // Monday, Wednesday, and Friday" names all three days, not just
    // the Monday beside the range. Round 26 (item 4): the day after
    // the range heads the list, so the list is this range's own and
    // the next range never owns it: the walk takes the list whole.
    for (const day of adjacentListDays(segments, sentence, ownIndex, 1, true)) {
      afterDays.add(day);
    }
    return { days: afterDays, ambiguous: false, skipped: false, boundInOwnSegment: true };
  }
  // A range after an exclusion marker in its own segment belongs to
  // the exception, not to the days before the marker: "Weekdays
  // 8am-6pm except Fridays 8am-2pm" binds the second range to
  // Friday only, not to the weekday the first range states. The
  // fallback reads only the text after the last marker before the
  // range (and before any marker after the range). A range before
  // any marker reads from the segment start, as before.
  const markerBefore = [
    ...segText.slice(0, segRangeStart).matchAll(/\b(?:except|excluding|closed|not\s+on)\b/gi)
  ].pop();
  let ownStart = 0;
  if (markerBefore !== undefined) {
    /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
    ownStart = (markerBefore.index ?? 0) + markerBefore[0].length;
  }
  const ownDays = daySetIn(
    segText.slice(ownStart, exclusionIndex === undefined ? segText.length : exclusionIndex)
  );
  if (ownDays.size > 0)
    return { days: ownDays, ambiguous: false, skipped: false, boundInOwnSegment: true };
  const earlier = segmentEarlierDays(
    segments,
    sentence,
    ownIndex,
    normalizeHoursRange(sentence.slice(rangeStart, rangeEnd))
  );
  // Round 26 (item 4): the bare list this range would borrow is
  // headed by an earlier range in the same comma run ("Open 9am-5pm
  // Monday, Wednesday, Friday, 10am-2pm"): the earlier range keys
  // the whole list, so this range binds to no day and is ambiguous
  // instead of taking the list's tail.
  if (earlier.headed) {
    return {
      days: new Set<string>(),
      ambiguous: true,
      skipped: false,
      boundInOwnSegment: false
    };
  }
  const earlierDays = earlier.days;
  const laterDays = segmentLaterDays(segments, sentence, ownIndex, earlierDays.size > 0);
  if (earlierDays.size > 0 && laterDays.size > 0) {
    return setsEqual(earlierDays, laterDays)
      ? {
          days: earlierDays,
          ambiguous: false,
          skipped: false,
          boundInOwnSegment: false
        }
      : {
          days: new Set([...earlierDays, ...laterDays]),
          ambiguous: true,
          skipped: false,
          boundInOwnSegment: false
        };
  }
  if (earlierDays.size > 0)
    return { days: earlierDays, ambiguous: false, skipped: false, boundInOwnSegment: false };
  if (laterDays.size > 0)
    return { days: laterDays, ambiguous: false, skipped: false, boundInOwnSegment: false };
  // No side binds, but a day named later in the same comma run
  // still leaves the range ambiguous: it sits in a run naming a
  // day without belonging to it. The same holds for a day after an
  // exclusion marker in this segment: "Open 9am-5pm except
  // Sundays" is ambiguous like the comma form, not plain hours
  // with no day in sight.
  const runDays = new Set<string>();
  if (exclusionIndex !== undefined) {
    for (const day of daySetIn(segText.slice(exclusionIndex))) {
      runDays.add(day);
    }
  }
  for (let i = ownIndex + 1; i < segments.length; i++) {
    const segment = segments[i] as { start: number; end: number };
    if (endsCommaRun(sentence[segment.start - 1])) break;
    for (const day of daySetIn(sentence.slice(segment.start, segment.end))) {
      runDays.add(day);
    }
  }
  if (runDays.size > 0)
    return {
      days: new Set<string>(),
      ambiguous: true,
      skipped: false,
      boundInOwnSegment: false
    };
  return {
    days: new Set<string>(),
    ambiguous: false,
    skipped: false,
    boundInOwnSegment: false
  };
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
  // A location suffix ("hours:weekday@downtown") is not part of the day.
  const qualifier = factKey.slice("hours:".length).split("@")[0] as string;
  return qualifier === "" ? null : qualifier;
}

/**
 * The span of the sentence carrying the occurrence that starts at
 * `start` and ends at `end`: the same boundaries bindRangeDays
 * uses, a period, newline, exclamation, or question mark. The span
 * excludes the terminator itself.
 */
function sentenceSpan(text: string, start: number, end: number): { start: number; end: number } {
  let sentenceStart = 0;
  for (let i = start; i >= 0; i--) {
    if (isSentenceBoundary(text, i)) {
      sentenceStart = i + 1;
      break;
    }
  }
  let sentenceEnd = text.length;
  for (let i = end; i < text.length; i++) {
    if (isSentenceBoundary(text, i)) {
      sentenceEnd = i;
      break;
    }
  }
  return { start: sentenceStart, end: sentenceEnd };
}

const NAMED_PLACE_RE =
  /\b(?:at|for)\s+(?:the\s+|our\s+)?([a-z0-9]+(?:\s+[a-z0-9]+){0,2})\s+(?:location|studio|branch|office|shop|gym)\b/gi;
const SHORT_PLACE_RE =
  /\b(downtown|uptown|north|south|east|west|second|satellite)\s+(?:location|studio|branch|office)\b/gi;

function placeTokenFrom(raw: string): string | null {
  const skip = new Set(["business", "main", "our", "the", "front", "same", "this", "open", "new"]);
  const token = raw
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter((word) => word !== "" && !skip.has(word))
    .join("-");
  if (token === "" || token.length > 40) return null;
  if (/^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekday|weekend)\b/.test(token)) {
    return null;
  }
  return token;
}

/**
 * Places in one clause. A longer phrase wins when it overlaps a shorter
 * one ("at the east downtown location" is one place, not also downtown).
 */
function placesIn(
  sentence: string,
  patterns: RegExp[] = [NAMED_PLACE_RE, SHORT_PLACE_RE]
): Array<{ index: number; end: number; token: string }> {
  const found: Array<{ index: number; end: number; token: string }> = [];
  for (const pattern of patterns) {
    const re = new RegExp(pattern.source, "gi");
    let match: RegExpExecArray | null;
    while ((match = re.exec(sentence)) !== null) {
      const token = placeTokenFrom(match[1] as string);
      if (!token) continue;
      const index = match.index;
      found.push({ index, end: index + match[0].length, token });
    }
  }
  found.sort((a, b) => b.end - b.index - (a.end - a.index));
  const kept: Array<{ index: number; end: number; token: string }> = [];
  for (const place of found) {
    if (kept.some((prior) => place.index < prior.end && prior.index < place.end)) continue;
    kept.push(place);
  }
  kept.sort((a, b) => a.index - b.index);
  return kept;
}

type HourClause = { start: number; end: number; text: string };

function clauseHasHours(text: string): boolean {
  return new RegExp(HOURS_RE.source, "i").test(text);
}

/**
 * Comma and semicolon always split. "and" splits only when both sides
 * state hours ("downtown 9am-5pm and uptown 10am-6pm"). "downtown and
 * uptown, open 9am-5pm" stays one place list, so it is not one location.
 */
function hourClauses(sentence: string): HourClause[] {
  const clauses: HourClause[] = [];
  const breaks = /[,;]/g;
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = breaks.exec(sentence)) !== null) {
    clauses.push(...splitAndRanges({ start, end: match.index, text: sentence.slice(start, match.index) }));
    start = match.index + match[0].length;
  }
  clauses.push(...splitAndRanges({ start, end: sentence.length, text: sentence.slice(start) }));
  return clauses;
}

function splitAndRanges(clause: HourClause): HourClause[] {
  const parts = clause.text.split(/\band\b/i);
  if (parts.length < 2 || !parts.every((part) => clauseHasHours(part))) return [clause];
  const pieces: HourClause[] = [];
  let cursor = 0;
  for (const part of parts) {
    const local = clause.text.indexOf(part, cursor);
    pieces.push({ start: clause.start + local, end: clause.start + local + part.length, text: part });
    cursor = local + part.length;
  }
  return pieces;
}

/**
 * Place for the hours range at `at`. The place in the same clause wins,
 * whether it is written before the range ("Downtown open 9am-5pm") or
 * after it ("9am-5pm at the north studio"). A place in the previous
 * clause is used only when that clause has no hours of its own
 * ("Downtown, open 9am-5pm"). A place after an earlier range stays with
 * that range. Two places for one range name nothing.
 */
function hoursPlaceToken(text: string, at: number): string | null {
  const span = sentenceSpan(text, at, at);
  const sentence = text.slice(span.start, span.end);
  const local = Math.max(0, at - span.start);
  const clauses = hourClauses(sentence);
  let clauseIndex = clauses.findIndex((clause) => local >= clause.start && local <= clause.end);
  // The last clause runs through the end of the sentence, so local is inside one.
  /* c8 ignore next */
  if (clauseIndex < 0) clauseIndex = clauses.length - 1;
  const clause = clauses[clauseIndex] as HourClause;
  const own = placesIn(clause.text);
  if (own.length === 1) return (own[0] as { token: string }).token;
  if (own.length > 1) return null;
  const next = clauses[clauseIndex + 1];
  // "9am-5pm, at the downtown location" is an explicit attachment, so it
  // wins over a place merely mentioned earlier. A bare later mention
  // ("the north studio is nearby") does not.
  if (next && !clauseHasHours(next.text)) {
    const trailing = explicitPlace(next.text);
    if (trailing) return trailing;
  }
  return placeNamedBefore(clauses, clauseIndex);
}

/**
 * One "at" or "for" place that the clause is about. Words before the
 * place ("parking is at the north studio") are a separate note. A
 * parenthetical or one modifier after it ("at the north studio (main)",
 * "at the north studio only") stays with this place. Another place or
 * a longer note after it is not a clean attachment.
 */
function explicitPlace(text: string): string | null {
  const places = placesIn(text, [NAMED_PLACE_RE]);
  if (places.length !== 1) return null;
  const place = places[0] as { index: number; end: number; token: string };
  const before = text.slice(0, place.index).replace(/[^a-z0-9]+/gi, " ").trim();
  if (before !== "" && !/^(?:and|or)$/i.test(before)) return null;
  const after = text.slice(place.end);
  if (placesIn(after).length > 0) return null;
  const afterWords = after.replace(/\([^)]*\)/g, " ").replace(/[^a-z0-9]+/gi, " ").trim();
  if (afterWords !== "" && !/^(?:only|today|now|too|main|primary)$/i.test(afterWords)) return null;
  return place.token;
}

/** One place in `text`, or null when it names none or more than one. */
function onePlace(text: string): string | null {
  const places = placesIn(text);
  if (places.length !== 1) return null;
  return (places[0] as { token: string }).token;
}

/** A single place written before the hours in `text`. A place after the hours belongs only to that range. */
function leadingPlace(text: string): string | null {
  const places = placesIn(text);
  if (places.length !== 1) return null;
  const hours = new RegExp(HOURS_RE.source, "i").exec(text);
  // Caller only passes a clause that already contains hours.
  /* c8 ignore next */
  if (!hours) return null;
  if ((places[0] as { index: number }).index < (hours.index as number)) {
    return (places[0] as { token: string }).token;
  }
  return null;
}

/**
 * The place that leads this hours clause: the previous place-only
 * clause, or the place on an earlier "and" partner ("at the north
 * studio, 9am-5pm and 10am-6pm"). A place that only follows an earlier
 * range stays with that range.
 */
function placeNamedBefore(clauses: HourClause[], clauseIndex: number): string | null {
  if (clauseIndex === 0) return null;
  const previous = clauses[clauseIndex - 1] as HourClause;
  if (!clauseHasHours(previous.text)) {
    const beforePrevious = clauseIndex >= 2 ? (clauses[clauseIndex - 2] as HourClause) : undefined;
    if (beforePrevious && clauseHasHours(beforePrevious.text) && placesIn(beforePrevious.text).length === 0) {
      return null;
    }
    return onePlace(previous.text);
  }
  // Share only a place written before the earlier range. A place after
  // that range ("9am-5pm at the north studio, 10am-6pm") stays with it.
  const shared = leadingPlace(previous.text);
  if (shared) return shared;
  if (clauseIndex < 2) return null;
  const lead = clauses[clauseIndex - 2] as HourClause;
  if (clauseHasHours(lead.text)) return null;
  // A place-only clause that trails an earlier range ("9am-5pm, at the
  // north studio, 10am-6pm, Saturday 11am-3pm") is not a lead-in for
  // the range after that.
  const beforeLead = clauseIndex >= 3 ? (clauses[clauseIndex - 3] as HourClause) : undefined;
  if (beforeLead && clauseHasHours(beforeLead.text) && placesIn(beforeLead.text).length === 0) return null;
  return onePlace(lead.text);
}

/**
 * The distinct sentences in `text` that state `excerpt` for
 * `dayQualifier`: each span is one sentence carrying the excerpt in
 * an occurrence whose bound set equals the target set, sits in a
 * segment naming the day and another, or cannot be pinned down for
 * the day. An excerpt stated twice in one sentence is one sentence,
 * not two. A sentence states a day set's hours only when its bound
 * set equals the target set: a weekend or weekday sentence does not
 * state Saturday or Monday hours, and a day-less occurrence in a
 * sentence naming no day binds to nothing, so neither pins the
 * sentence to the day.
 */
export function daySentenceSpans(
  text: string,
  excerpt: string,
  dayQualifier: string,
  context?: { fullText: string; offset: number }
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  // Round 37: find occurrences through the raw spans, not an exact
  // indexOf: the stored excerpt is collapsed, so a raw spelling can
  // hold extra whitespace ("9  AM to 5 PM") and an exact lookup
  // misses it. The raw end binds the range, so a longer spelling
  // still classifies on its full hours range.
  for (const raw of collapsedExcerptSpans(text, excerpt)) {
    const index = raw.start;
    const span = sentenceSpan(text, index, raw.end);
    const sentence = text.slice(span.start, span.end);
    const offset = index - span.start;
    // Round 27 (item 1, Bugbot 6897gN): `context` carries the full
    // source document and this text's offset in it, so an occurrence
    // is classified against the whole document, like the plain-hours
    // path since round 26: main hours in another section still make
    // an amenity occurrence secondary, even though the rewrite only
    // splices one section. Without it, a gym range in a later
    // section reads as the day's hours and gets rewritten with them.
    const { bucket, days } = classifyDayOccurrence(
      sentence,
      offset,
      excerpt,
      dayQualifier,
      context === undefined
        ? undefined
        : { fullText: context.fullText, offset: context.offset + span.start },
      raw.end - span.start
    );
    if ((bucket === "counts" && days.size > 0) || bucket === "bothDays" || bucket === "ambiguous") {
      if (!spans.some((seen) => seen.start === span.start && seen.end === span.end)) {
        spans.push(span);
      }
    }
  }
  return spans;
}

/**
 * Whether a segment is only filler between list items: whitespace,
 * joins, and punctuation, with no day and no other word. The "and"
 * split leaves a one-space segment between the comma and the day
 * ("Wednesday, and Friday" splits into " Wednesday", " ", "Friday"),
 * which names nothing and states nothing, so a day list continues
 * past it.
 */
function isListFiller(segment: string): boolean {
  if (dayQualifiersIn(segment).size > 0) return false;
  const stripped = segment
    .replace(/\b(and|or)\b/gi, "")
    .replace(/&/g, "")
    .replace(/[,;\s]+/g, "");
  return stripped.length === 0;
}

/**
 * Whether a segment is a bare list of days: it names days and nothing
 * else. The day words, their abbreviation periods, and the joins
 * between them ("and", "or", "to", "through", "thru", "&", and
 * hyphens) are the whole segment, so "Mon-Fri", "Mon-Fri and Sat",
 * "Tue through Thu", or "Mon. Tue" can bind a day-less part before
 * it, while "Saturdays 10-2", "closed Sundays", and "except Sundays"
 * cannot: each states something of its own. Round 36 (Bugbot
 * c7BDhFQ): the joins were left in place, so a trailing day range
 * written with a hyphen, "to", "through", or "thru" was not a bare
 * day list and its range stayed plain hours. Round 38 (Bugbot
 * c7BGdFz): the periods after abbreviated days were left in place
 * too, so "Mon. Tue" before a comma was not a bare day list and
 * the range after the comma bound to Wednesday alone.
 */
function isBareDayList(segment: string): boolean {
  if (dayQualifiersIn(segment).size === 0) return false;
  const stripped = segment
    .replace(DAY_WORD_RE, "")
    .replace(/\./g, "")
    .replace(/\b(and|or|to|through|thru)\b/gi, "")
    .replace(/&/g, "")
    .replace(/[-\u2013\u2014]/g, "")
    .replace(/[,\s;]+/g, "");
  return stripped.length === 0;
}

/**
 * The days named by the segments after `segmentIndex` in the same
 * comma run: a semicolon or pipe ends the run, so a day after one
 * belongs to a different part of the sentence and does not bind a
 * day-less part before it. Day-less segments name nothing and do not
 * end the run. Only a bare list of days binds: a later segment
 * stating its own hours, or closing or excepting a day, names a day
 * without binding the day-less part before it. Round 25 (item 3):
 * a segment stating its own hours ends the walk, so a bare list
 * after it belongs to that segment, not to the range before it. When
 * the range already has days from the earlier side, a bare list the
 * next range owns is that range's, not this one's; without earlier
 * days the range takes the list whole.
 */
function segmentLaterDays(
  segments: Array<{ start: number; end: number }>,
  sentence: string,
  segmentIndex: number,
  hasEarlierDays: boolean
): Set<string> {
  const days = new Set<string>();
  for (let j = segmentIndex + 1; j < segments.length; j++) {
    const segment = segments[j] as { start: number; end: number };
    if (endsCommaRun(sentence[segment.start - 1])) break;
    const text = sentence.slice(segment.start, segment.end);
    if (!isBareDayList(text)) {
      if (dayQualifiersIn(text).size > 0 || [...text.matchAll(HOURS_RE)].length > 0) break;
      continue;
    }
    if (hasEarlierDays && runOwnedByNextRange(segments, sentence, j, 1)) break;
    for (const day of daySetIn(text)) {
      days.add(day);
    }
  }
  return days;
}

/**
 * The days of the nearest segment before `segmentIndex` that names
 * any day, in the same sentence: the whole segment's days, so a
 * segment naming two days keeps both. A segment stating hours with
 * a value different from this range's value does not bind it, and
 * the search stops there: a bare "open <hours>" after a day range
 * states general hours, not the range's days, and jumping past the
 * mismatching segment to an earlier one would be guessing. A
 * segment stating no hours, or only this range's value, binds as
 * before. Round 25 (item 3): when the nearest day-naming segment is
 * a bare day list, the list continues across its comma run, so the
 * whole list binds: "Mon, Tue 9am-5pm, Wed, Thu, 10am-2pm" gives
 * Wednesday plus Thursday to the second range, not Thursday alone.
 * Empty when no earlier segment binds.
 */
function segmentEarlierDays(
  segments: Array<{ start: number; end: number }>,
  sentence: string,
  segmentIndex: number,
  rangeValue: string | null
): { days: Set<string>; headed: boolean } {
  for (let i = segmentIndex - 1; i >= 0; i--) {
    const prior = segments[i] as { start: number; end: number };
    const text = sentence.slice(prior.start, prior.end);
    const days = daySetIn(text);
    if (days.size === 0) continue;
    /* c8 ignore next -- the range is always an hours range, so its
       value always normalizes; the null case is a seatbelt for a
       non-hours excerpt, which inherits as before. */
    if (rangeValue === null) return { days, headed: false };
    let statesOtherValue = false;
    for (const range of text.matchAll(HOURS_RE)) {
      if (normalizeHoursRange(range[0]) !== rangeValue) {
        statesOtherValue = true;
        break;
      }
    }
    if (statesOtherValue) return { days: new Set<string>(), headed: false };
    if (!isBareDayList(text)) return { days, headed: false };
    // Round 25 (item 3): the nearest day-naming segment is a bare
    // list, so collect the whole list: walk back through bare lists
    // and fillers in the same comma run, stopping at any segment
    // stating hours, or at a comma-run boundary.
    const collected = new Set<string>(days);
    let headed = false;
    for (let k = i - 1; k >= 0; k--) {
      const earlier = segments[k] as { start: number; end: number };
      const next = segments[k + 1] as { start: number; end: number };
      if (endsCommaRun(sentence[next.start - 1])) break;
      const earlierText = sentence.slice(earlier.start, earlier.end);
      if (isListFiller(earlierText)) continue;
      if (!isBareDayList(earlierText)) {
        // Round 26 (item 4): the list runs back into a segment
        // stating its own hours. When that segment's last range is
        // followed by a day in its own segment, the list is headed
        // by that range ("Open 9am-5pm Monday, Wednesday, Friday,
        // 10am-2pm"): the earlier range keys the whole list, so
        // this range takes none of it and is ambiguous instead of
        // taking the list's tail.
        headed = listHeadedByRange(earlierText);
        break;
      }
      for (const day of daySetIn(earlierText)) collected.add(day);
    }
    return { days: collected, headed };
  }
  return { days: new Set<string>(), headed: false };
}

/**
 * Whether the day list running after this segment is headed by a
 * range in it: the segment's last hours range is followed by a day
 * in its own segment ("Open 9am-5pm Monday" heads the Monday,
 * Wednesday, Friday list), so the list belongs to that range and a
 * day-less range after the list takes none of it. A range with no
 * day after its hours ("Tue 9am-5pm") heads nothing: the list after
 * it is free for the range on the other side.
 */
function listHeadedByRange(segmentText: string): boolean {
  const ranges = [...segmentText.matchAll(HOURS_RE)];
  if (ranges.length === 0) return false;
  const last = ranges[ranges.length - 1] as RegExpMatchArray;
  /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
  const rangeEnd = (last.index ?? 0) + last[0].length;
  return daySetIn(segmentText.slice(rangeEnd)).size > 0;
}

/**
 * Whether the comma run past `fromIndex` in `direction` belongs to
 * the hours range in the next segment that states something else:
 * scan past the run's bare day lists and fillers to that segment,
 * and the run is owned when the range nearest the run has no day
 * before it in its segment. A range with no day before its hours
 * takes its days from the list after it ("Open 9am-5pm Monday,
 * Wednesday, Friday" is one list headed by Monday), while a range
 * that already names a day before its hours ("Mon 9am-5pm") is
 * settled and the list after it is free. Round 25 (item 3): on the
 * forward walk a range with a day after its hours is settled too
 * ("9am-5pm Mon, Tue, 10am-2pm Sat" leaves Tuesday with the first
 * range), so the run is owned only when the range has no day on
 * either side of its hours. A separator between the
 * run and that segment does not bound the run: a day-less range in
 * the next part can still own the list ("9am-5pm | Mon-Fri, Sat
 * 10am-2pm" leaves Saturday alone), so the scan reads past it and
 * the range's own day decides.
 * The scan reads the whole run, so a walk takes a list whole or
 * not at all and never stops halfway through one.
 */
function runOwnedByNextRange(
  segments: Array<{ start: number; end: number }>,
  sentence: string,
  fromIndex: number,
  direction: -1 | 1
): boolean {
  let k = fromIndex;
  while (true) {
    const next = k + direction;
    if (next < 0 || next >= segments.length) return false;
    const nextSegment = segments[next] as { start: number; end: number };
    const text = sentence.slice(nextSegment.start, nextSegment.end);
    if (isListFiller(text) || isBareDayList(text)) {
      k = next;
      continue;
    }
    const ranges = [...text.matchAll(HOURS_RE)];
    if (ranges.length === 0) return false;
    const nearest = direction === -1 ? ranges[ranges.length - 1] : ranges[0];
    /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
    const rangeIndex = (nearest as RegExpMatchArray).index ?? 0;
    if (daySetIn(text.slice(0, rangeIndex)).size > 0) return false;
    // Round 25 (item 3): a range with a day after its hours in its
    // segment already has its own day, so it does not need the list
    // before it ("9am-5pm Mon, Tue, 10am-2pm Sat" gives Monday plus
    // Tuesday to the first range). Only the forward walk can tell:
    // the list sits before the range, and a day after the range
    // cannot be part of that list. The backward walk keeps the old
    // rule: a day after the range there can head the list itself.
    if (direction === 1) {
      const rangeEnd = rangeIndex + (nearest as RegExpMatchArray)[0].length;
      const nextRange = ranges[1];
      const afterEnd = nextRange === undefined ? text.length : (nextRange.index as number);
      if (daySetIn(text.slice(rangeEnd, afterEnd)).size > 0) return false;
    }
    return true;
  }
}

/**
 * The days of the bare-day-list segments next to `segmentIndex` in
 * the same comma run, in `direction`: a day list continues across
 * comma, "&", and "and" boundaries, so "Mon, Wed & Fri" is one list
 * naming all three days. A semicolon or pipe ends the run, and a
 * segment stating its own hours ends the list. Round 23 (item 1):
 * a list past a range belongs to that range only when the range
 * still needs a day (no day before its hours in its segment); a
 * range that already names its own day leaves the list free for
 * the range on the other side. Round 26 (item 4): when the range
 * headed the list itself, with a day after its hours in its own
 * segment ("Open 9am-5pm Monday, Wednesday, Friday"), the list is
 * its own and the next range never owns it, so the walk takes the
 * list whole instead of stopping at the day-less range after it.
 */
function adjacentListDays(
  segments: Array<{ start: number; end: number }>,
  sentence: string,
  segmentIndex: number,
  direction: -1 | 1,
  headedByOwnRange = false
): Set<string> {
  const days = new Set<string>();
  for (let j = segmentIndex + direction; j >= 0 && j < segments.length; j += direction) {
    const segment = segments[j] as { start: number; end: number };
    // The separator between this segment and the one toward the
    // range: a semicolon or pipe ends the run, so a day after one belongs to
    // a different part of the sentence. The segment toward the range
    // always exists: forward it is the one before this segment, and
    // backward it is the one after it, both inside the loop bounds.
    const towardOwn = segments[j - direction] as { start: number; end: number };
    const separatorIndex = direction === 1 ? segment.start - 1 : towardOwn.start - 1;
    if (endsCommaRun(sentence[separatorIndex])) break;
    const text = sentence.slice(segment.start, segment.end);
    // The "and" split leaves a filler segment (a space, or "and"
    // alone) between the comma and the day: it names nothing and
    // states nothing, so the list continues past it.
    if (isListFiller(text)) continue;
    if (!isBareDayList(text)) break;
    // Round 23 (item 1): a bare day list belongs to the range past
    // it only when that range still needs a day. The scan looks
    // past the whole run, so the walk takes the run whole or not
    // at all: "Mon 9am-5pm, Tue, Wed 10am-2pm" gives Tue and Wed
    // to the second range, while "Open 9am-5pm, Mon-Fri, Sat
    // 10am-2pm" keeps Mon-Fri with the first range and Saturday
    // alone.
    if (!headedByOwnRange && runOwnedByNextRange(segments, sentence, j, direction)) break;
    for (const day of daySetIn(text)) {
      days.add(day);
    }
  }
  return days;
}

/**
 * One occurrence's bucket for a day qualifier, with the day set it
 * binds to: the same binding detection keys from, so the two cannot
 * disagree. `counts` states the hours for that day (the bound set
 * equals the target set); `bothDays` sits in a segment stating the
 * hours for that day and another, so it is stale but cannot be
 * rewritten for one day alone; `ambiguous` sits in a part bound to
 * no day in a run naming a day, whose day cannot be pinned down. A
 * day-less occurrence states plain hours and lands in no bucket for
 * any day: a day-keyed confirm never rewrites it. An ambiguous part
 * bound to a day set is skipped by detection, so it lands in no
 * bucket here either, and so is a range in a segment naming
 * something other than a day: the rewrite classifier skips exactly
 * the occurrences detection skips. A sentence states a day set's hours
 * only when its bound set equals the target set: a group word
 * covering the day does not name it, so a weekend sentence is not
 * a Saturday sentence and does not land in bothDays, and a bound
 * set that is only part of the target states that part's hours, not
 * the target's, so it lands nowhere.
 */
function classifyDayOccurrence(
  sentence: string,
  index: number,
  excerpt: string,
  dayQualifier: string,
  context: { fullText: string; offset: number } | undefined,
  // Round 37: the end of the raw occurrence in `sentence`, required:
  // the stored excerpt is collapsed, so a raw spelling can be longer
  // than it ("9  AM to 5 PM"); binding to the excerpt length would
  // cut the range short. Both callers supply the raw end.
  occurrenceEnd: number
): { bucket: "counts" | "bothDays" | "ambiguous" | "none"; days: Set<string> } {
  const target = daySetForQualifier(dayQualifier);
  // Round 27 (item 1, Bugbot 6897gN): when `context` is given, the
  // range is bound against the full document at its absolute offset,
  // so main hours in another section still make an amenity
  // occurrence secondary. Without it, the sentence alone is the
  // source, exactly as before.
  const { days, ambiguous, skipped } =
    context === undefined
      ? bindRangeDays(sentence, index, occurrenceEnd)
      : bindRangeDays(
          context.fullText,
          context.offset + index,
          context.offset + occurrenceEnd
        );
  if (skipped) {
    // Detection skips a range in a segment naming something other
    // than a day, so the rewrite skips it too: both use the same
    // bindRangeDays flag, never parallel logic.
    return { bucket: "none", days };
  }
  if (ambiguous) {
    // Detection skips an ambiguous range bound to a day set, so
    // the rewrite skips it too: both use the same bindRangeDays
    // ambiguous flag, never parallel logic. Only a part bound to
    // no day in a run naming a day stays ambiguous for the
    // rewrite: detection still emits bare hours for it, so the
    // rewrite fails at that spot instead of guessing.
    if (days.size > 0) return { bucket: "none", days };
    return { bucket: "ambiguous", days };
  }
  // A day-less occurrence states plain hours, not any day's hours:
  // it counts for no day at all, so a day-keyed confirm never
  // rewrites it. Only a bound set equal to the target counts for
  // that day. A day-less occurrence used to count for every day,
  // so a Saturday confirm rewrote the general hours across a
  // semicolon too.
  if (setsEqual(days, target)) return { bucket: "counts", days };
  // A bound set that is only part of the target states that part's
  // hours, not the target's: Saturday inside weekend is Saturday
  // hours, not weekend hours.
  if ([...days].every((day) => target.has(day))) return { bucket: "none", days };
  // The bound set states the target's hours plus another day's, but
  // only when the sentence names the target qualifier itself: a
  // group word covering the target does not name it, so a weekend
  // sentence is not a Saturday sentence.
  if (
    [...target].some((day) => days.has(day)) &&
    dayQualifiersIn(sentence).has(dayQualifier)
  ) {
    return { bucket: "bothDays", days };
  }
  return { bucket: "none", days };
}

/**
 * The occurrences of `excerpt` in `sentence` split by how the day
 * rule treats them for `dayQualifier`: `counts` states the hours for
 * that day (the bound set equals the target set); `bothDays` sits in
 * a segment stating the hours for that day and another, so it is
 * stale but cannot be rewritten for one day alone; `ambiguous` sits
 * in a part bound to no day in a run naming a day, so it cannot be
 * rewritten for one day alone either. A day-less occurrence states
 * plain hours and lands in no bucket for any day. An ambiguous part
 * bound to a day set lands in no bucket, and so does a range in a
 * segment naming something other than a day: detection skips both,
 * so the rewrite does too.
 */
export function daySegmentOccurrenceKinds(
  sentence: string,
  excerpt: string,
  dayQualifier: string,
  context?: { fullText: string; offset: number }
): { counts: number[]; bothDays: number[]; ambiguous: number[] } {
  const counts: number[] = [];
  const bothDays: number[] = [];
  const ambiguous: number[] = [];
  // Round 37: find occurrences through the raw spans, not an exact
  // indexOf, so a whitespace-split spelling still classifies. The
  // returned offsets are the raw starts, unchanged for exact
  // matches; callers splice to the raw span end, not the excerpt
  // length.
  for (const raw of collapsedExcerptSpans(sentence, excerpt)) {
    const { bucket } = classifyDayOccurrence(
      sentence,
      raw.start,
      excerpt,
      dayQualifier,
      context,
      raw.end
    );
    if (bucket === "counts") counts.push(raw.start);
    else if (bucket === "bothDays") bothDays.push(raw.start);
    else if (bucket === "ambiguous") ambiguous.push(raw.start);
  }
  return { counts, bothDays, ambiguous };
}

/**
 * Each occurrence of `excerpt` in `text` with the days it binds to
 * (round 10, n80x): the same binding detection keys from, so an
 * empty set means the range binds to no day. A sentence is found per
 * occurrence, so occurrences in different sentences classify
 * independently. Round 22 (part 1): each occurrence also carries
 * whether detection skipped it (a holidays, lunch, or similar label
 * range), so the plain-hours rewrite can leave it exactly as
 * written instead of replacing it along with the plain hours.
 * Round 26 (item 1, Bugbot 6897gN): `context` carries the full
 * source document and this text's offset in it, so the amenity
 * skip is computed on the same text detection used: main hours in
 * another section still make the range secondary, even though the
 * rewrite only splices one section. Without it, a gym range in a
 * later section reads as plain hours and gets rewritten with them.
 */
export function plainHoursOccurrences(
  text: string,
  excerpt: string,
  context?: { fullText: string; offset: number }
): Array<{ index: number; end: number; days: Set<string>; skipped: boolean }> {
  const found: Array<{ index: number; end: number; days: Set<string>; skipped: boolean }> = [];
  // Round 38: find occurrences through the raw spans, not an exact
  // indexOf, so a whitespace-split spelling still classifies. The
  // returned offsets are the raw starts and ends, unchanged for
  // exact matches; callers splice to the raw span end, not the
  // excerpt length. Each range binds to the raw span end, so the
  // day and skip classification sees the spelling as written.
  for (const span of collapsedExcerptSpans(text, excerpt)) {
    const { days, skipped } =
      context === undefined
        ? bindRangeDays(text, span.start, span.end)
        : bindRangeDays(
            context.fullText,
            context.offset + span.start,
            context.offset + span.end
          );
    found.push({ index: span.start, end: span.end, days, skipped });
  }
  return found;
}

/** Escape a literal for a RegExp: excerpts carry $, /, ., and other regex syntax. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The raw spans in `text` that state the collapsed `excerpt`: the
 * excerpt's tokens in order, with any whitespace run (spaces, tabs,
 * line breaks) where the stored excerpt has a single space.
 * extractFacts stores excerpts after trim and collapsing every
 * whitespace run to a single space, so the raw source can hold the
 * same value with extra spaces or a line break inside it ("9  AM",
 * "480\n555-0199") and an exact indexOf still misses it. A span
 * runs from the first token's start to the last token's end, so the
 * caller replaces the raw spelling, not the stored one. A span must
 * sit on a token boundary: a shorter excerpt must not match as a
 * prefix of a longer token ("100 Main St" is not "100 Main
 * Street") or as a suffix of one ("100 Main St" is not "2100 Main
 * St"), or a rewrite would splice the confirmed value into the
 * longer token and garble it.
 */
export function collapsedExcerptSpans(
  text: string,
  excerpt: string
): Array<{ start: number; end: number }> {
  const tokens = excerpt.split(" ").filter((token) => token.length > 0);
  if (tokens.length === 0) return [];
  const pattern = new RegExp(tokens.map(escapeRegExp).join("\\s+"), "g");
  const spans: Array<{ start: number; end: number }> = [];
  for (const match of text.matchAll(pattern)) {
    /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
    const start = match.index ?? 0;
    const end = start + match[0].length;
    // Token boundary: when the match edge is a word character, the
    // neighbour must not be one. A punctuation edge ("." or ",") is
    // a boundary either way, so an exact spelling still matches.
    const first = match[0][0] as string;
    const last = match[0][match[0].length - 1] as string;
    if (/\w/.test(first) && start > 0 && /\w/.test(text[start - 1] as string)) continue;
    if (/\w/.test(last) && end < text.length && /\w/.test(text[end] as string)) continue;
    spans.push({ start, end });
  }
  return spans;
}

/**
 * The raw spans, in `text`, of the occurrences of `excerpt` that are
 * disputed for `dayQualifier`: the bound days overlap the target
 * set, or the occurrence binds to no day at all (fail safe: the
 * hours could be that day's). Redaction hides on overlap, so a
 * disputed weekday value in a Mon-Sat sentence is redacted even
 * though the rewrite keeps the equal-set rule and cannot rewrite
 * it for one day alone. An occurrence in a segment stating the
 * hours for a different day only is not disputed for this day, so
 * it stays quotable. The spans are the raw spellings: the stored
 * excerpt is collapsed, so a raw occurrence can be longer than it
 * (extra spaces, line breaks) and the caller must splice to the
 * span end, not the excerpt length.
 */
export function dayQualifiedExcerptSpans(
  text: string,
  excerpt: string,
  dayQualifier: string
): Array<{ start: number; end: number }> {
  const target = daySetForQualifier(dayQualifier);
  const spans: Array<{ start: number; end: number }> = [];
  for (const span of collapsedExcerptSpans(text, excerpt)) {
    const { days } = bindRangeDays(text, span.start, span.end);
    if (days.size === 0 || [...days].some((day) => target.has(day))) {
      spans.push(span);
    }
  }
  return spans;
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
  const unit = moneyUnit(match[4]);
  const monthly = monthlyEquivalent(low, unit);
  const normalized = monthly ?? low;
  const highText = match[2] ?? match[3];
  const highRaw =
    highText === undefined ? undefined : Number(highText.replace(/,/g, ""));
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

/** mo, wk, yr, and hr are the same units as the full words. Longer forms win. */
function namedTimeUnit(token: string): MoneyUnit | null {
  if (token === "wk" || token.startsWith("week")) return "week";
  if (token === "mo" || token.startsWith("month")) return "month";
  if (token === "yr" || token.startsWith("year")) return "year";
  if (token === "hr" || token.startsWith("hour")) return "hour";
  if (token.startsWith("day")) return "day";
  return null;
}

function moneyUnit(raw: string | undefined): MoneyUnit {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  // Round 36 (Bugbot c7BDhFa): "each" takes a following time unit:
  // "$50 each week" is a weekly rate, not a per-session price. The
  // regex only lets a time unit follow "each". A bare "each" falls
  // through to the plain chain below, which ends in "each".
  if (lower.startsWith("each")) {
    const named = namedTimeUnit(lower.slice("each".length).trim());
    if (named) return named;
  }
  const named = namedTimeUnit(lower);
  if (named) return named;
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

/**
 * The normalized "start-end" minutes value of an hours range text
 * ("9am-5pm" is "540-1020"), or null when the text is not an hours
 * range. The same value detection keys from, so two ranges stating
 * the same hours compare equal whatever their spelling.
 */
function normalizeHoursRange(text: string): string | null {
  const match = new RegExp(HOURS_RE.source, "i").exec(text.trim());
  /* c8 ignore next -- callers pass an hours range, so the match
     always lands; the null case is a seatbelt for other text. */
  if (match === null) return null;
  const start = toMinutes(match[1] as string, match[2], match[3] as string);
  const end = toMinutes(match[4] as string, match[5], match[6] as string);
  return `${start}-${end}`;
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

/**
 * Words that sit next to a price but are not the product name:
 * "our weekly rate is $100" labels as "weekly rate", not "our" or "is".
 */
const PRICE_LABEL_STOP = new Set([
  "a", "an", "the", "our", "your", "their", "its", "my",
  "is", "are", "was", "were", "be", "been",
  "just", "only", "also", "about", "around", "approximately",
  "at", "of", "for", "to", "in", "on", "per",
  "runs", "run", "costs", "cost", "priced", "confirmed", "billed", "equals",
  "and", "or", "but", "plus", "total", "upfront", "mo", "paid", "full"
]);

/** Up to four content words, the product or plan a price is attached to. */
/** A duration token ("24-month", "wk") is a unit, not a product name. */
function isDurationWord(word: string): boolean {
  return /^(?:\d{1,3}-)?(?:months?|weeks?|years?|hours?|days?|mo|wk|yr|hr)$/.test(word);
}

function normalizePriceLabel(raw: string): string | null {
  const words = raw
    .toLowerCase()
    .replace(/'s\b/g, "")
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter((word) => word !== "" && !PRICE_LABEL_STOP.has(word) && !isDurationWord(word));
  if (words.length === 0) return null;
  return words.slice(-4).join(" ");
}

/** Noun phrase immediately after the amount: "$100/week management fee". */
function followingPriceLabel(text: string, end: number): string | null {
  const after = text.slice(end, end + 40);
  // A comma, a sentence end, a line break, or a conjunction starts a
  // new clause ("$100/week, and we can start", "$100/week\nCall us"),
  // not a product name. "$100/week management fee" has the name
  // immediately after the amount, on the same line. Cut the phrase
  // at a later "and".
  if (/^\s*[,.;!?]/.test(after)) return null;
  if (/^\s*(?:and|or|but)\b/i.test(after)) return null;
  // \s* because the money match eats the space before a word that is not a unit
  // ("$100 upfront fee" leaves "upfront fee" with no leading space).
  const match = /^(\s*)([A-Za-z][A-Za-z0-9'/-]*(?:[ \t]+[A-Za-z][A-Za-z0-9'/-]*){0,3})/.exec(after);
  if (!match) return null;
  if ((match[1] as string).includes("\n")) return null;
  const phrase = (match[2] as string).split(/\s+(?:and|or|but)\b/i)[0] as string;
  return normalizePriceLabel(phrase);
}

/**
 * End of a price plus a unit written right after it ("$99 for 24-month").
 * The next price's backward label search starts here, so it cannot
 * inherit that unit.
 */
function endAfterTrailingUnit(text: string, end: number): number {
  const rest = text.slice(end, end + 48);
  const match =
    /^\s*(?:for\s+)?(?:\d{1,3}[-\s])?(?:months?|weeks?|years?|hours?|days?|mo|wk|yr|hr)\b/i.exec(rest);
  if (!match) return end;
  return end + match[0].length;
}

/**
 * Noun phrase in the same clause before the amount. `floor` is the end
 * of the previous amount, so this phrase does not reach back into that
 * amount and steal its label. The list then inherits the previous label.
 */
function precedingPriceLabel(text: string, start: number, floor = 0): string | null {
  let chunk = text.slice(Math.max(floor, start - 80), start);
  const cut = Math.max(
    chunk.lastIndexOf("."),
    chunk.lastIndexOf("\n"),
    chunk.lastIndexOf(";"),
    chunk.lastIndexOf("!"),
    chunk.lastIndexOf("?")
  );
  if (cut >= 0) chunk = chunk.slice(cut + 1);
  return normalizePriceLabel(chunk);
}

/** Markdown heading above the amount, when the clause itself has no label. */
function headingPriceLabel(text: string, start: number): string | null {
  const before = text.slice(0, start);
  const matches = [...before.matchAll(/(?:^|\n)#{1,6}\s+([^\n]+)/g)];
  const last = matches[matches.length - 1];
  if (!last) return null;
  // matchAll always sets index, and the heading group is the words after #.
  const headingEnd = (last.index as number) + last[0].length;
  if (start - headingEnd > 200) return null;
  return normalizePriceLabel(last[1] as string);
}

/**
 * The product or plan this amount belongs to. A following noun phrase
 * wins ("$100/week management fee"), then the clause before the amount.
 * A list of amounts shares the label of the first one when the gap is
 * only punctuation or "and"/"or", and that inheritance wins over a
 * markdown heading so the heading cannot split the list. A heading is
 * the label only when the amount has no product name of its own.
 */
function priceLabelAt(
  text: string,
  start: number,
  end: number,
  previous: { end: number; label: string | null } | null
): string | null {
  const following = followingPriceLabel(text, end);
  if (following) return following;
  const preceding = precedingPriceLabel(text, start, previous?.end ?? 0);
  if (preceding) return preceding;
  if (previous?.label && start - previous.end <= 40) {
    const gap = text.slice(previous.end, start);
    if (/^[\s,;:/&-]*(?:and|or)?[\s,;:/&-]*$/i.test(gap)) return previous.label;
  }
  return headingPriceLabel(text, start);
}

export type ExtractInput = {
  source: FactSourceKind;
  location: string;
  ref: ConflictLocationRef;
  text: string;
  /**
   * "self" for identity, soul, memory.md, flows, and business-entity
   * facts. Anything else is an entity id and cannot alert in v1.
   * Omitted means "self", so a caller that has not been taught subjects
   * keeps the previous grouping.
   */
  subject?: string;
};

function lineAround(
  text: string,
  start: number,
  end: number
): { line: string; localStart: number; localEnd: number } {
  const lineStart = text.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const newline = text.indexOf("\n", end);
  const lineEnd = newline === -1 ? text.length : newline;
  return {
    line: text.slice(lineStart, lineEnd),
    localStart: start - lineStart,
    localEnd: end - lineStart
  };
}

const PHONE_ROLE_RE =
  /([A-Za-z][A-Za-z'’-]*)'s\s+(?:(personal|business|contact|cell|mobile|direct)\s+)?(?:number|line|phone|cell|mobile)\b|(personal|business|cell|mobile|owner)\s+(?:number|line|phone|cell)\b|(?:secondary|second|other)\s+location(?:\s+(?:phone|line|number))?|(?:branch|location)\s+(?:phone|line|number)\b|(?:staff|team)\s+(?:phone|line|number|cell)\b|(?:lead|caller)\s+(?:phone|line|number)\b/gi;

/** Words that look like a name but name the line, not a person. */
const PHONE_NAME_BLOCK = new Set([
  "Call",
  "Text",
  "Phone",
  "Business",
  "Office",
  "Main",
  "Our",
  "The",
  "Use",
  "Ring",
  "Dial",
  "Number",
  "Line",
  "Contact",
  "Owner",
  "Staff",
  "Team",
  "Cell",
  "Mobile",
  "Primary",
  "New",
  "Old",
  "This",
  "Your"
]);

function labelFromRole(match: RegExpExecArray): string {
  const text = match[0].toLowerCase();
  if (/'s\b/.test(text)) {
    const name = (match[1] as string).trim();
    if (/^business$/i.test(name) && !/\b(?:personal|contact|cell|mobile|direct)\b/.test(text)) {
      return "business line";
    }
    if (/\bpersonal\b/.test(text)) return "personal line";
    return `${name.toLowerCase()}'s number`;
  }
  if (/\b(?:personal|cell|mobile|owner)\b/.test(text) && !/\bbusiness\b/.test(text)) return "personal line";
  if (/\b(?:staff|team)\b/.test(text)) return "staff line";
  if (/\b(?:lead|caller)\b/.test(text)) return "lead phone";
  if (/\b(?:location|branch)\b/.test(text)) return "location phone";
  return "business line";
}

/**
 * A titled person immediately before the business-line phrase in this
 * window ("Coach Brett business line"). One modifier ("Current business
 * line") or a business name ("Acme Plumbing business line") is still
 * the main line. The window is only the text for this number, so an
 * earlier staff line does not relabel the main line later on the same line.
 */
function personBeforeBusinessPhrase(window: string): boolean {
  const roleRe = /\bbusiness\s+(?:number|line|phone)\b/i;
  const match = roleRe.exec(window);
  if (!match) return false;
  const before = window.slice(0, match.index).replace(/[\s:;|/-]+$/g, "");
  // "Dr. Smith" and "Head Coach Brett". The title may carry a period
  // and need not be the first word.
  // The title and the name after it. A word before the title ("New Coach Brett")
  // is not part of the match, so a blocked prefix does not hide the person.
  const name = /((?:Coach|Dr|Mr|Mrs|Ms|Miss|Prof)\.?\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)$/.exec(before);
  if (!name) return false;
  const parts = (name[1] as string).replace(/\./g, "").split(/\s+/);
  return !parts.some((part) => PHONE_NAME_BLOCK.has(part));
}

/** A team, staff, handoff, or roster heading above `start`. */
function teamHeadingBefore(text: string, start: number): boolean {
  const headings = [...text.slice(0, start).matchAll(/(?:^|\n)#{1,6}\s+([^\n]+)/g)];
  const last = headings[headings.length - 1];
  if (!last) return false;
  return /\b(?:team|staff|handoffs?|roster)\b/i.test(last[1] as string);
}

/**
 * "Kingsley Moyo 7808003760" under a team heading: a person, not the
 * main line. One capitalized word is not enough ("Reach 555-0100" is
 * a verb). Two title-case words outside a team heading are a business
 * name, not a person, so they do not clear the stored business line.
 */
function nameBesidePhone(text: string, start: number): string | null {
  if (!teamHeadingBefore(text, start)) return null;
  const { line, localStart } = lineAround(text, start, start);
  const before = textSincePreviousPhone(line, localStart).replace(/[\s:;|/-]+$/g, "");
  const match = /(?:^|[\s,;(])([A-Z][a-z]+\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)$/.exec(before);
  if (!match) return null;
  const parts = (match[1] as string).split(/\s+/);
  if (parts.some((part) => PHONE_NAME_BLOCK.has(part))) return null;
  return `${(match[1] as string).toLowerCase()}'s number`;
}

/** Text after the previous phone on this line, so a role phrase does not stick to the next number. */
function textSincePreviousPhone(line: string, localStart: number): string {
  const before = line.slice(0, localStart);
  const re = /\d{3}[-.\s)]*\d{3}[-.\s]*\d{4}|\+\d[\d\s().-]{6,}\d/g;
  let end = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(before)) !== null) end = match.index + match[0].length;
  return before.slice(end);
}

/** Last role phrase in `window`, the one nearest a phone that follows it. */
function lastRolePhrase(window: string): string | null {
  const roleRe = new RegExp(PHONE_ROLE_RE.source, "gi");
  let last: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = roleRe.exec(window)) !== null) last = match;
  return last ? labelFromRole(last) : null;
}

/** First role phrase in `window`, the one nearest a phone that precedes it. */
function firstRolePhrase(window: string): string | null {
  const roleRe = new RegExp(PHONE_ROLE_RE.source, "gi");
  const match = roleRe.exec(window);
  return match ? labelFromRole(match) : null;
}

/**
 * Role of the phone at `start`, from the same line: the phrase before
 * the number, or the phrase after it when nothing precedes it.
 */
function phoneLabelAt(text: string, start: number, end: number): string | null {
  const { line, localStart, localEnd } = lineAround(text, start, end);
  const sincePrev = textSincePreviousPhone(line, localStart);
  const before = lastRolePhrase(sincePrev);
  let label = before;
  let roleWindow = sincePrev;
  if (!label) {
    const after = line.slice(localEnd);
    const nextPhone = /\d{3}[-.\s)]*\d{3}[-.\s]*\d{4}/.exec(after);
    const window = nextPhone ? after.slice(0, nextPhone.index) : after.slice(0, 48);
    label = firstRolePhrase(window);
    roleWindow = window;
  }
  // "Coach Brett business line" is Brett's line. "The business line" is the main line.
  if (label === "business line" && personBeforeBusinessPhrase(roleWindow)) return "staff line";
  if (label) return label;
  return nameBesidePhone(text, start);
}

/** Only punctuation and space, so the words attach to this number and not a later clause. */
function tightGap(gap: string): boolean {
  return /^[\s,.:;()-]*$/.test(gap);
}

/**
 * The same gap, plus a leading +1 or 1- country prefix. The phone span
 * starts at the area code, so that prefix sits between "replacing" and
 * the span ("replacing +1 (480) 555-8192", "replacing 1-800-555-0199").
 */
function replacingGap(gap: string): boolean {
  return /^[\s,.:;()-]*(?:\+?1[\s,.:;()-]*)?$/.test(gap);
}

/**
 * "(replacing Y)" and "Y will not work" mark Y stale. The number has to
 * sit against those words. "Call 555-0100 to replace the filter" and
 * "the part will not work, call 555-0100" do not.
 */
function phoneMarkedStale(text: string, start: number, end: number): boolean {
  const { line, localStart, localEnd } = lineAround(text, start, end);
  const wont = /will\s+not\s+work|won'?t\s+work/i.exec(line);
  if (wont && localEnd <= wont.index && tightGap(line.slice(localEnd, wont.index))) {
    return true; // pragma: allowlist secret
  }
  const replacing = /replac(?:e|es|ing)\b/gi;
  let match: RegExpExecArray | null;
  while ((match = replacing.exec(line)) !== null) {
    const after = line.slice(match.index + match[0].length, localStart);
    if (localStart >= match.index + match[0].length && replacingGap(after)) {
      return true; // pragma: allowlist secret
    }
  }
  return false;
}

/** The number written immediately before "replacing Y" is the live replacement. */
function phoneIsReplacement(text: string, start: number, end: number, stale: boolean): boolean {
  if (stale) return false;
  const { line, localEnd } = lineAround(text, start, end);
  const replacing = /replac(?:e|es|ing)\b/gi;
  let match: RegExpExecArray | null;
  while ((match = replacing.exec(line)) !== null) {
    if (localEnd <= match.index && tightGap(line.slice(localEnd, match.index))) {
      return true; // pragma: allowlist secret
    }
  }
  return false;
}

type IntlPhoneHit = { start: number; end: number; digits: string; display: string };

type IntlPhoneScan = { phones: IntlPhoneHit[]; blocked: Array<{ start: number; end: number }> };

/**
 * E.164 written with a leading +: country code, then groups separated
 * by spaces, hyphens, dots, slashes, or parentheses. 7 to 15 digits.
 * A parenthesis after eight digits starts a different number
 * ("+852 9123 0607 (480) 555-0100"), so it is not swallowed.
 */
function readInternationalPhone(text: string, plusAt: number): IntlPhoneHit | null {
  let i = plusAt + 1;
  let digits = "";
  let end = i;
  while (i < text.length && digits.length < 15) {
    const ch = text[i] as string;
    if (ch >= "0" && ch <= "9") {
      digits += ch;
      i += 1;
      end = i;
      continue;
    }
    const nextDigit = intlSeparatorEnd(text, i, digits.length);
    if (nextDigit === null) break;
    i = nextDigit;
  }
  if (digits.length < 7) return null;
  const display = text.slice(plusAt, end).trim().replace(/\s+/g, " ");
  return { start: plusAt, end, digits, display };
}

/**
 * Index after the last extra digit of a run that is already 15 digits
 * long, when another digit follows through a space, hyphen, dot, or
 * slash. A cents suffix (".99") is not more of the number. Returns
 * `end` when nothing continues the run.
 */
function endOfOverlongRun(text: string, i: number, end: number): number {
  if (/^\.\d{2}(?!\d)/.test(text.slice(i))) return end;
  let last = end;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch >= "0" && ch <= "9") {
      i += 1;
      last = i;
      continue;
    }
    const next = intlSeparatorEnd(text, i, 15);
    if (next === null) break;
    i = next;
  }
  return last;
}

/** Index of the digit after a short separator run, or null. */
function intlSeparatorEnd(text: string, start: number, digitsSoFar: number): number | null {
  let i = start;
  while (i < text.length && i - start < 3 && /[\s()./-]/.test(text[i] as string)) {
    if ((text[i] as string) === "(" && digitsSoFar >= 8) return null;
    i += 1;
  }
  if (i === start) return null;
  if (i >= text.length || !/\d/.test(text[i] as string)) return null;
  return i;
}

function looksLikeCalendarDate(display: string): boolean {
  const body = display.replace(/\s+/g, "");
  if (/^\+(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])$/.test(body)) {
    return true; // pragma: allowlist secret
  }
  return /^\+(?:0?[1-9]|1[0-2])[-/.](?:0?[1-9]|[12]\d|3[01])[-/.](?:19|20)\d{2}$/.test(body);
}

/** A trailing cents suffix, or a dot-and-two-digits sitting right after the span. */
function looksLikePrice(text: string, end: number, display: string): boolean {
  if (/\.\d{2}$/.test(display)) return true; // pragma: allowlist secret
  return /^\.\d{2}(?!\d)/.test(text.slice(end));
}

/** Order ids, invoice numbers, and prices sit next to these words. */
function nonPhoneContext(text: string, plusAt: number): boolean {
  const before = text.slice(Math.max(0, plusAt - 24), plusAt);
  return /(?:\b(?:order|invoice|po|sku|id|price|cost|usd)|[$€£])\s*$/i.test(before);
}

/**
 * International phones the NANP pattern cannot see. Country code 1
 * stays with PHONE_RE, including when an extension is glued on
 * ("+1 (480) 555-8192-123"): the longer hit must not cover the
 * 10-digit line. A run past 15 digits, even with a space or hyphen
 * before the extra digit, blocks the whole span so a 15-digit prefix
 * and a North American fragment of an id are both dropped. Dates,
 * prices, order ids, and runs shorter than 7 digits are not phones.
 */
function internationalPhones(text: string): IntlPhoneScan {
  const phones: IntlPhoneHit[] = [];
  const blocked: Array<{ start: number; end: number }> = [];
  for (const mark of text.matchAll(/(?:^|[^\d])\+/g)) {
    const plusAt = (mark.index as number) + mark[0].length - 1;
    const hit = readInternationalPhone(text, plusAt);
    if (!hit) continue;
    // Country code 1 is NANP. PHONE_RE owns it, including an extension
    // glued on with a hyphen or dot ("+1 (480) 555-8192-123"). Blocking
    // that span would drop the 10-digit line.
    if (hit.digits.startsWith("1")) continue;
    const overlongEnd = hit.digits.length === 15 ? endOfOverlongRun(text, hit.end, hit.end) : hit.end;
    if (overlongEnd > hit.end) {
      blocked.push({ start: hit.start, end: overlongEnd });
      continue;
    }
    if (looksLikeCalendarDate(hit.display) || looksLikePrice(text, hit.end, hit.display)) continue;
    if (nonPhoneContext(text, plusAt)) continue;
    phones.push(hit);
  }
  return { phones, blocked };
}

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
    // Round 34 (c7A_DEi): the key carries rangeHigh. A point and a range
    // with the same low end are two facts: a point seen before a range
    // used to drop the range, and a later amount inside the range was
    // then stored as a conflict. Two identical ranges still dedupe.
    // Round 35 (c7BCNb1): a price fact's key also carries the raw unit
    // and amount. $100/month and $1200/year share a normalized monthly
    // equivalent, so they used to collapse to the first spelling, and
    // isExactSpelling later replaced only that spelling, so the other
    // stayed live and the next sweep reopened the conflict. Both
    // spellings are now facts; detection still clusters them as one
    // price (moneyValuesAgree), and the confirm rewrites each spelling
    // through its own location. A repeated identical spelling still
    // dedupes: same unit, same raw amount.
    const raw =
      fact.kind === "price" && typeof fact.normalized === "number"
        ? `|${fact.unit ?? ""}|${String(rawAmount(fact.normalized, fact.unit ?? null))}`
        : "";
    const key = `${fact.factKey}|${String(fact.normalized)}|${
      fact.rangeHigh === undefined ? "" : String(fact.rangeHigh)
    }${raw}${fact.kind === "phone" && fact.stale ? "|stale" : ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push(fact);
  };
  const base = {
    source: input.source,
    location: input.location,
    ref: input.ref,
    subject: input.subject ?? "self"
  };

  let previousPrice: { end: number; label: string | null } | null = null;
  for (const match of text.matchAll(MONEY_RE)) {
    const low = Number((match[1] as string).replace(/,/g, ""));
    if (!Number.isFinite(low)) continue;
    const unit = moneyUnit(match[4]);
    const monthly = monthlyEquivalent(low, unit);
    const normalized = monthly ?? low;
    const highText = match[2] ?? match[3];
    const highRaw =
      highText === undefined ? undefined : Number(highText.replace(/,/g, ""));
    const highMonthly =
      highRaw === undefined || !Number.isFinite(highRaw)
        ? undefined
        : monthlyEquivalent(highRaw, unit);
    // A session or hourly range has no monthly equivalent (null), so the
    // high end stays in its own unit. No high end, or a high end that is
    // not a number, leaves rangeHigh unset.
    const rangeHigh =
      typeof highMonthly === "number" ? highMonthly : highMonthly === null ? highRaw : undefined;
    const display = match[0].trim().replace(/\s+/g, " ");
    // matchAll always sets index. The money pattern does not keep a trailing space.
    const matchStart = match.index as number;
    const matchEnd = matchStart + match[0].length;
    const label = priceLabelAt(text, matchStart, matchEnd, previousPrice);
    previousPrice = { end: endAfterTrailingUnit(text, matchEnd), label };
    push({
      kind: "price",
      factKey: priceFactKey(unit),
      factLabel: priceFactLabel(unit),
      displayValue: display,
      normalized,
      ...(rangeHigh === undefined ? {} : { rangeHigh }),
      ...(label ? { label } : {}),
      unit,
      excerpt: display,
      ...base
    });
  }

  // Round 19: the conservative rule, narrowed in round 20,
  // computed before any fact is pushed. Group the emitted hours
  // ranges by sentence span: a sentence that would bind one key to
  // two values, or the same excerpt with no day (or an unclear day)
  // and tied to a day, emits no hours fact at all. Two days
  // sharing the same hours is an ordinary sentence: each occurrence
  // sits inside its own day segment and keeps its fact, so the
  // sentence is dropped only when the excerpt also appears with no
  // day or an unclear day. A missed conflict is acceptable; a stuck
  // conflict, a self-conflict, or a wrong edit is not. Only emitted
  // ranges count: a skipped range (ambiguous with a day set, or in
  // a segment naming something other than a day) states no fact, so
  // it cannot suppress its sentence. Round 21 adds two more drops:
  // the same excerpt tied to two containing day sets, and a
  // day-less range followed by a bare day list after a pipe.
  const suppressedSpans = new Set<string>();
  {
    const bySentence = new Map<
      string,
      Array<{
        key: string;
        normalized: string;
        excerpt: string;
        days: Set<string>;
        boundInOwnSegment: boolean;
        start: number;
      }>
    >();
    for (const match of text.matchAll(HOURS_RE)) {
      /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
      const matchStart = match.index ?? 0;
      const { days, ambiguous, skipped, boundInOwnSegment } = bindRangeDays(
        text,
        matchStart,
        matchStart + match[0].length
      );
      if (skipped) continue;
      if (ambiguous && days.size > 0) continue;
      const span = sentenceSpan(text, matchStart, matchStart + match[0].length);
      const spanKey = `${span.start}-${span.end}`;
      const start = toMinutes(match[1] as string, match[2], match[3] as string);
      const end = toMinutes(match[4] as string, match[5], match[6] as string);
      const place = hoursPlaceToken(text, matchStart);
      const dayKey = canonicalHoursKey(days);
      const list = bySentence.get(spanKey) ?? [];
      list.push({
        key: place ? `${dayKey}@${place}` : dayKey,
        normalized: `${start}-${end}`,
        excerpt: match[0].trim().replace(/\s+/g, " "),
        days,
        boundInOwnSegment,
        start: matchStart
      });
      bySentence.set(spanKey, list);
    }
    for (const [spanKey, ranges] of bySentence) {
      const valuesByKey = new Map<string, Set<string>>();
      const bindingsByExcerpt = new Map<
        string,
        { clear: Set<string>; unclear: Set<string> }
      >();
      for (const range of ranges) {
        const values = valuesByKey.get(range.key) ?? new Set<string>();
        values.add(range.normalized);
        valuesByKey.set(range.key, values);
        const bindings = bindingsByExcerpt.get(range.excerpt) ?? {
          clear: new Set<string>(),
          unclear: new Set<string>()
        };
        const binding = [...range.days].sort().join("+");
        if (range.boundInOwnSegment) bindings.clear.add(binding);
        else bindings.unclear.add(binding);
        bindingsByExcerpt.set(range.excerpt, bindings);
      }
      // A sentence is dropped only when an excerpt appears with no
      // day of its own (borrowed from another segment, or day-less)
      // and tied to a different day set in its own segment: those
      // are the real stuck shapes. A borrowed binding that agrees
      // with the day set the excerpt is tied to is not a stuck
      // shape, and occurrences that each sit inside their own day
      // segment keep their facts, even when they share an excerpt.
      // Round 21 (blocker 1): the same excerpt tied to two
      // overlapping day sets where one contains the other is a
      // stuck shape too: a confirm for the inner day fails at the
      // wider occurrence ("Some locations could not be updated..."),
      // so the sentence emits no hours fact. Equal sets are fine:
      // the rewrite targets every occurrence whose bound set equals
      // the key. Disjoint sets keep emitting.
      const setsByExcerpt = new Map<string, Array<Set<string>>>();
      for (const range of ranges) {
        if (range.days.size === 0) continue;
        const sets = setsByExcerpt.get(range.excerpt) ?? [];
        sets.push(range.days);
        setsByExcerpt.set(range.excerpt, sets);
      }
      let contained = false;
      for (const sets of setsByExcerpt.values()) {
        for (const a of sets) {
          for (const b of sets) {
            if (a.size < b.size && [...a].every((day) => b.has(day))) contained = true;
          }
        }
      }
      // Round 21 (blocker 2): a bare day list right after a pipe and
      // after a day-less range leaves the binding unclear (round 19
      // gave the weekday, round 20 gave plain hours), so the
      // sentence is dropped instead of emitting either reading. A
      // semicolon keeps the plain-hours reading: only a pipe
      // triggers this.
      const spanParts = spanKey.split("-").map(Number);
      const spanStart = spanParts[0] as number;
      const spanEnd = spanParts[1] as number;
      const sentence = text.slice(spanStart, spanEnd);
      const segments = sentenceSegments(sentence);
      const hasPipeBareList = ranges.some((range) => {
        if (range.days.size !== 0) return false;
        const rangeStart = range.start - spanStart;
        return segments.some(
          (segment, j) =>
            j > 0 &&
            segment.start > rangeStart &&
            sentence[segment.start - 1] === "|" &&
            isBareDayList(sentence.slice(segment.start, segment.end))
        );
      });
      if (
        [...valuesByKey.values()].some((values) => values.size > 1) ||
        [...bindingsByExcerpt.values()].some(({ clear, unclear }) =>
          [...unclear].some((u) => [...clear].some((c) => c !== u))
        ) ||
        contained ||
        hasPipeBareList
      ) {
        suppressedSpans.add(spanKey);
      }
    }
  }

  for (const match of text.matchAll(HOURS_RE)) {
    const start = toMinutes(match[1] as string, match[2], match[3] as string);
    const end = toMinutes(match[4] as string, match[5], match[6] as string);
    const display = match[0].trim().replace(/\s+/g, " ");
    /* c8 ignore next -- matchAll always sets index; the fallback is a seatbelt. */
    const matchStart = match.index ?? 0;
    // A suppressed sentence emits no hours fact at all: it would
    // bind one key to two values, or one excerpt with no day and
    // tied to a day.
    const span = sentenceSpan(text, matchStart, matchStart + match[0].length);
    if (suppressedSpans.has(`${span.start}-${span.end}`)) continue;
    // The same binding rewrite and redaction classify by, so a
    // multi-day range keys to its days, never to one day alone or
    // to bare hours. An ambiguous range bound to a day set gets a
    // key no confirm can resolve (every confirm fails at that
    // spot), so detection skips it: no conflict we cannot resolve.
    // A range in a segment naming something other than a day is
    // skipped the same way: it states no day's hours. An ambiguous
    // range bound to no day still emits bare "hours": the
    // plain-hours path can rewrite it.
    const { days, ambiguous, skipped } = bindRangeDays(
      text,
      matchStart,
      matchStart + match[0].length
    );
    if (skipped) continue;
    if (ambiguous && days.size > 0) continue;
    const baseKey = canonicalHoursKey(days);
    const qualifier = baseKey === "hours" ? null : baseKey.slice("hours:".length);
    // Round 21 (blocker 1, general guard): a day key is emitted
    // only when the rewrite can pin it to exactly one sentence span
    // for this excerpt. Several sentences stating the same day's
    // hours would leave a confirm with no single span to rewrite,
    // so the fact is dropped rather than stuck.
    if (qualifier !== null && daySentenceSpans(text, display, qualifier).length !== 1) {
      continue;
    }
    const place = hoursPlaceToken(text, matchStart);
    const factKey = place ? `${baseKey}@${place}` : baseKey;
    const placeLabel = place ? ` at ${place.replace(/-/g, " ")}` : "";
    push({
      kind: "hours",
      factKey,
      // The label names the qualifier: every hours fact was labeled
      // "business hours", so the UNCONFIRMED FACTS note showed the
      // same label twice and the chat tool's fact match refused as
      // ambiguous. Unqualified hours keep the bare label. A
      // multi-day qualifier capitalizes each day in turn. A place
      // suffix keeps that location's hours off every other location.
      factLabel:
        qualifier === null
          ? `business hours${placeLabel}`
          : `business hours (${qualifier
              .split("+")
              .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
              .join("+")})${placeLabel}`,
      displayValue: display,
      normalized: `${start}-${end}`,
      excerpt: display,
      ...base
    });
  }

  const phoneHits: IntlPhoneHit[] = []
  for (const match of text.matchAll(PHONE_RE)) {
    // Groups are the country/prefix part, then area, exchange, subscriber.
    // The match also swallows one leading non-digit character (the
    // (?:^|[^\d(]) guard). The verbatim excerpt starts at the area code,
    // except the "(" the prefix group consumed just before it: that paren
    // is part of the number as written ("(480) 555-1234"), so include it,
    // or the excerpt comes out as the unbalanced "480) 555-1234" and a
    // confirm splices over that span only and leaves the "(" behind.
    const digits = `${match[2]}${match[3]}${match[4]}`;
    const areaAt = match[0].indexOf(match[2] as string);
    const start = match[0][areaAt - 1] === "(" ? areaAt - 1 : areaAt;
    const display = match[0].slice(start).trim().replace(/\s+/g, " ");
    const matchAt = match.index as number;
    phoneHits.push({
      start: matchAt + start,
      end: matchAt + match[0].length,
      digits,
      display
    });
  }
  const intl = internationalPhones(text);
  for (const hit of intl.phones) phoneHits.push(hit);
  phoneHits.sort((a, b) => a.start - b.start);
  const keptPhones: IntlPhoneHit[] = [];
  const overlaps = (start: number, end: number, spans: Array<{ start: number; end: number }>): boolean =>
    spans.some((prior) => start < prior.end && prior.start < end);
  for (const phone of phoneHits) {
    // A fragment inside an international number, or inside an id longer
    // than 15 digits, is the same span and is not a second phone.
    if (overlaps(phone.start, phone.end, keptPhones) || overlaps(phone.start, phone.end, intl.blocked)) {
      continue;
    }
    keptPhones.push(phone);
  }
  for (const phone of keptPhones) {
    const stale = phoneMarkedStale(text, phone.start, phone.end);
    const role =
      phoneLabelAt(text, phone.start, phone.end) ??
      (phoneIsReplacement(text, phone.start, phone.end, stale) ? "business line" : null);
    push({
      kind: "phone",
      factKey: "phone",
      factLabel: "phone number",
      displayValue: phone.display,
      normalized: phone.digits,
      excerpt: phone.display,
      ...(role ? { label: role } : {}),
      ...(stale ? { stale: true } : {}), // pragma: allowlist secret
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
