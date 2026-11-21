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
 * the same price (about 8% apart, inside the agreement tolerance) while
 * "$100/week" conflicts with both. Daily rates keep their own fact key:
 * a daily figure is a different fact from a weekly fee (KYP's live
 * identity has a $100/week management fee and $25-$30/day ad spend),
 * so the two are never compared and confirming one never rewrites the
 * other. Hourly and per-session rates keep their own fact keys because
 * no monthly equivalent is meaningful.
 */

/** Where one extracted fact was found. */
type FactSourceKind =
  | "identity"
  | "soul"
  | "memory"
  | "memory_fact"
  | "flow"
  | "sms_outbound"
  | "email_outbound";

export type FactKind = "price" | "hours" | "phone" | "address";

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
  source: FactSourceKind;
  location: string;
  excerpt: string;
  ref: ConflictLocationRef;
};

/** Two monthly-equivalent prices agree when within 10% of each other. */
const PRICE_AGREEMENT_TOLERANCE = 0.1;

/**
 * One comparable money value: the low end and, for a range, the high end.
 * A range agrees with any amount inside it, so the high end has to travel
 * with the fact instead of being dropped at extraction.
 */
export type MoneyValue = { normalized: number; rangeHigh?: number };

/**
 * A range agrees with any amount inside it (inclusive); two ranges agree
 * when they overlap; otherwise the 10% tolerance applies between the
 * nearest ends. Points fall through to the plain tolerance check.
 */
export function moneyValuesAgree(a: MoneyValue, b: MoneyValue): boolean {
  const aHigh = a.rangeHigh ?? a.normalized;
  const bHigh = b.rangeHigh ?? b.normalized;
  if (a.normalized <= bHigh && b.normalized <= aHigh) return true;
  return (
    priceValuesAgree(a.normalized, b.normalized) ||
    priceValuesAgree(a.normalized, bHigh) ||
    priceValuesAgree(aHigh, b.normalized) ||
    priceValuesAgree(aHigh, bHigh)
  );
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
const ADDRESS_RE = new RegExp(
  `\\b(\\d{1,6}\\s+[A-Za-z0-9][A-Za-z0-9 .'-]{2,60}?\\b${STREET_SUFFIX})\\b`,
  "gi"
);

const DAY_WORD_RE =
  /\b(weekdays?|monday\s*[-\u2013\u2014]\s*friday|mon\s*[-\u2013\u2014]\s*fri|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekends?|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\b/gi;

function canonicalDayQualifier(raw: string): string {
  const compact = raw.toLowerCase().replace(/[\u2013\u2014]/g, "-").replace(/\s+/g, "");
  switch (compact) {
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
 * The day qualifier for one hours range, from the nearest day word in
 * the same sentence: the last one before the range, else the first one
 * after it. Null when the sentence names no day, so unqualified hours
 * keep the bare "hours" key. Weekday hours and Saturday hours are
 * different facts, never a conflict with each other.
 */
function hoursDayQualifier(text: string, start: number, end: number): string | null {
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
  const beforeMatches = [...text.slice(sentenceStart, start).matchAll(DAY_WORD_RE)];
  const lastBefore = beforeMatches[beforeMatches.length - 1]?.[1];
  if (lastBefore) return canonicalDayQualifier(lastBefore);
  const firstAfter = [...text.slice(end, sentenceEnd).matchAll(DAY_WORD_RE)][0]?.[1];
  if (firstAfter) return canonicalDayQualifier(firstAfter);
  return null;
}

/**
 * Every distinct spelling in `text` of the money value with this
 * normalized form: "$100/week" and "$100 per week" are the same value
 * written twice, and a rewrite must catch both. A spelling that agrees
 * with the target only through the 10% tolerance is included too: it
 * sits in the same detection cluster, so confirming the value away
 * means rewriting it as well.
 */
export function moneySpellings(text: string, factKey: string, target: MoneyValue): string[] {
  const spellings: string[] = [];
  for (const match of stripTemplatePlaceholders(text).matchAll(MONEY_RE)) {
    const low = Number((match[1] as string).replace(/,/g, ""));
    if (!Number.isFinite(low)) continue;
    const unit = moneyUnit(match[3]);
    if (priceFactKey(unit) !== factKey) continue;
    const monthly = monthlyEquivalent(low, unit);
    const normalized = monthly ?? low;
    const highRaw =
      match[2] === undefined ? undefined : Number((match[2] as string).replace(/,/g, ""));
    const highMonthly =
      highRaw === undefined || !Number.isFinite(highRaw)
        ? undefined
        : monthlyEquivalent(highRaw, unit);
    const rangeHigh = highMonthly === undefined ? undefined : (highMonthly ?? highRaw);
    if (!moneyValuesAgree({ normalized, rangeHigh }, target)) continue;
    const display = match[0].trim().replace(/\s+/g, " ");
    if (!spellings.includes(display)) spellings.push(display);
  }
  return spellings;
}

type MoneyUnit = "week" | "day" | "month" | "year" | "hour" | "session" | "visit" | "each" | null;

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
export function monthlyEquivalent(amount: number, unit: MoneyUnit): number | null {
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
export function stripTemplatePlaceholders(text: string): string {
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
      factLabel: "business hours",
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

/** Do two normalized price values agree within the tolerance? */
function priceValuesAgree(a: number, b: number): boolean {
  /* c8 ignore next -- equal values short-circuit in moneyValuesAgree's overlap check before reaching here. */
  if (a === b) return true;
  const larger = Math.max(Math.abs(a), Math.abs(b));
  return Math.abs(a - b) / larger <= PRICE_AGREEMENT_TOLERANCE;
}
