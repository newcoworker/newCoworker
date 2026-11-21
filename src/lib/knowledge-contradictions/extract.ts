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
  source: FactSourceKind;
  location: string;
  excerpt: string;
  ref: ConflictLocationRef;
};

/** Two monthly-equivalent prices agree when within 10% of each other. */
const PRICE_AGREEMENT_TOLERANCE = 0.1;

const MONEY_RE =
  /\$\s*(\d+(?:\.\d{1,2})?)(?:\s*-\s*\$?\s*(\d+(?:\.\d{1,2})?))?\s*(?:a|per|\/)?\s*(weeks?|days?|months?|years?|hours?|sessions?|visits?|each)?/gi;

const HOURS_RE =
  /(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:-|to)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)/gi;

const PHONE_RE = /(?:^|[^\d(])(\+?1?[-.\s(]*)(\d{3})[-.\s)]*(\d{3})[-.\s]*(\d{4})\b/g;

const STREET_SUFFIX =
  "(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|court|ct|way|place|pl)";
const ADDRESS_RE = new RegExp(
  `\\b(\\d{1,6}\\s+[A-Za-z0-9][A-Za-z0-9 .'-]{2,60}?\\b${STREET_SUFFIX})\\b`,
  "gi"
);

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
    const low = Number(match[1]);
    if (!Number.isFinite(low)) continue;
    const unit = moneyUnit(match[3]);
    const monthly = monthlyEquivalent(low, unit);
    const normalized = monthly ?? low;
    const display = match[0].trim().replace(/\s+/g, " ");
    push({
      kind: "price",
      factKey: priceFactKey(unit),
      factLabel: priceFactLabel(unit),
      displayValue: display,
      normalized,
      excerpt: display,
      ...base
    });
  }

  for (const match of text.matchAll(HOURS_RE)) {
    const start = toMinutes(match[1] as string, match[2], match[3] as string);
    const end = toMinutes(match[4] as string, match[5], match[6] as string);
    const display = match[0].trim().replace(/\s+/g, " ");
    push({
      kind: "hours",
      factKey: "hours",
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
export function priceValuesAgree(a: number, b: number): boolean {
  if (a === b) return true;
  const larger = Math.max(Math.abs(a), Math.abs(b));
  return Math.abs(a - b) / larger <= PRICE_AGREEMENT_TOLERANCE;
}
