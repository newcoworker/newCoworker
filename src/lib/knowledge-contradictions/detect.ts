/**
 * Conflict detection over extracted facts.
 *
 * Facts group by fact key; within a group, values cluster by agreement
 * (prices by exact match within a unit, or within 1% across week/month/
 * year conversions; everything else by exact normalized equality). More
 * than one cluster means the tenant's own records disagree about one
 * fact, which is the conflict the owner is asked to settle. One cluster,
 * however many spellings it holds ("$200/week" and "$800/month" are one
 * price, not two), is agreement, not a conflict.
 *
 * Pure: no database, no model. The KYP fixture pins the behavior in
 * tests/knowledge-contradiction-detect.test.ts.
 */

import { logger } from "@/lib/logger";
import {
  extractFacts,
  moneyValuesAgree,
  type ConflictLocation,
  type ExtractedFact,
  type ExtractInput,
  type FactKind,
  type MoneyUnit
} from "./extract";

/**
 * A group with more disagreeing values than this is a list (a price
 * menu, a contact dump), not a contradiction. It is dropped: never
 * stored, never alerted, never held off.
 */
export const MAX_CONFLICT_VALUES = 3;

/** Known contact phones and addresses the detector must ignore. */
export type DetectContacts = {
  phones?: string[];
  addresses?: string[];
  /** businesses.phone, the canonical business line. */
  businessPhone?: string | null;
  /** businesses.address. Passed through so callers can share one object. */
  businessAddress?: string | null;
};

const OUTBOUND_FACT_SOURCES = new Set(["sms_outbound", "email_outbound"]);

/** Owner-authored records. A hold-off requires both sides to come from these. */
export const OWNER_AUTHORED_SOURCES = new Set(["identity", "soul", "memory", "flow"]);

/** One disagreeing value cluster inside a conflict. */
export type ConflictValue = {
  /** Representative spelling, the first seen in document order. */
  displayValue: string;
  /** Every distinct spelling in this cluster, e.g. ["$200/week", "$800/month"]. */
  displayValues: string[];
  /** Comparable form of the representative value. */
  normalized: number | string;
  /** High end of the anchor's range, when the anchor is a range. */
  rangeHigh?: number;
  /** The unit the anchor's amount was written in, for price values. */
  unit?: MoneyUnit;
  locations: ConflictLocation[];
};

/**
 * Do two extracted values agree: prices by the range-aware money
 * comparison (a range agrees with any amount inside it), policy
 * claims by substring agreement (a vague claim agrees with a more
 * specific spelling of it, unless polarity flips), everything else by
 * exact normalized equality. This is the ONE agreement function:
 * detection clustering, stored-row matching, and the resolved-row
 * rehash guard all call it, so a spelling that counts as the same
 * claim in one place counts as the same claim everywhere.
 */
export function factValuesAgree(
  a: Pick<ExtractedFact, "kind" | "normalized" | "rangeHigh" | "unit">,
  b: Pick<ExtractedFact, "kind" | "normalized" | "rangeHigh" | "unit">
): boolean {
  if (a.kind === "price" && typeof a.normalized === "number" && typeof b.normalized === "number") {
    return moneyValuesAgree(
      { normalized: a.normalized, rangeHigh: a.rangeHigh, unit: a.unit },
      { normalized: b.normalized, rangeHigh: b.rangeHigh, unit: b.unit }
    );
  }
  if (a.kind === "policy" && typeof a.normalized === "string" && typeof b.normalized === "string") {
    return policyClaimsAgree(a.normalized, b.normalized);
  }
  if (a.kind === "phone" && b.kind === "phone") {
    return samePhoneLine(String(a.normalized), String(b.normalized));
  }
  return a.normalized === b.normalized;
}

/**
 * Two phone spellings of one line. NANP +1 and the 10-digit national
 * number are the same line. A longer international number stays whole,
 * so +852 does not collapse onto a national number that shares its tail.
 * Shorter fragments compare as written.
 */
function samePhoneLine(a: string, b: string): boolean {
  const left = phoneDigits(a);
  const right = phoneDigits(b);
  if (left.length >= 7 && right.length >= 7) return left === right;
  return a === b;
}

/**
 * Whether two canonical policy claims in the same policy kind clearly
 * agree. Equal claims agree, and a vague claim that is a substring
 * of a specific one agrees too: "full refund" beside "full refund
 * within 30 days" is vagueness, not a contradiction. The one
 * exception is polarity: a claim that adds or removes a negation
 * ("refunds" beside "no refunds") disagrees, even though one is a
 * substring of the other. Anything else that differs is a clear
 * disagreement, because the model was told to canonicalize spellings
 * of the same claim to one form. The substring must sit on a word
 * boundary at both ends, so a numeric prefix is a different amount,
 * not a vaguer spelling: "save $10" beside "save $100" and "within 1"
 * beside "within 14 days" disagree, because the shorter claim ends
 * mid-number in the longer one.
 */
function policyClaimsAgree(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length === 0 || b.length === 0) return false;
  if (polarityFlipped(a, b)) return false;
  if (bareNegationMismatch(a, b)) return false;
  // A token subset is the same claim said more specifically, even when
  // the shared words are not a contiguous substring: "free appraisal"
  // beside "free certified appraisal to all sellers".
  if (tokenSubset(a, b)) return true; // pragma: allowlist secret
  if (substringAtWordBoundary(a, b) || substringAtWordBoundary(b, a)) return true; // pragma: allowlist secret
  // Different numbers for the same term ("20% off" beside "10% off")
  // are mutually exclusive. Distinct offers are not.
  if (differentNumbersSameTerm(a, b)) return false;
  // Anything else still disagrees. Promo offers that are merely different
  // never reach this comparison: they are grouped apart in policy.ts.
  return false;
}

/** Content-word set, negation token included, numbers kept as tokens. */
function contentTokenSet(text: string): Set<string> {
  return new Set(contentWords(text));
}

/**
 * Whether one claim's content words are a subset of the other's.
 * Equal token sets agree too ("appraisal free" beside "free appraisal").
 * An empty claim is not a subset: that is the empty-statement case.
 */
function tokenSubset(a: string, b: string): boolean {
  const left = contentTokenSet(a);
  const right = contentTokenSet(b);
  if (left.size === 0 || right.size === 0) return false;
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  for (const token of smaller) if (!larger.has(token)) return false;
  return true; // pragma: allowlist secret
}

function numberTokens(text: string): string[] {
  return contentWords(text).filter((word) => /^\d+$/.test(word));
}

function nonNumberTokens(text: string): Set<string> {
  return new Set(contentWords(text).filter((word) => !/^\d+$/.test(word)));
}

/**
 * Whether the two claims name the same term with different numbers.
 * The non-number words of one side have to sit inside the other, so
 * "10-day trial" beside "$50 back holiday head start" is two offers,
 * not two amounts of one offer. A claim that is only a number still
 * counts ("within 1" beside "within 14 days").
 */
function differentNumbersSameTerm(a: string, b: string): boolean {
  const leftNumbers = numberTokens(a);
  const rightNumbers = numberTokens(b);
  if (leftNumbers.length === 0 || rightNumbers.length === 0) return false;
  if (leftNumbers.join(",") === rightNumbers.join(",")) return false;
  const leftWords = nonNumberTokens(a);
  const rightWords = nonNumberTokens(b);
  const [smaller, larger] = leftWords.size <= rightWords.size ? [leftWords, rightWords] : [rightWords, leftWords];
  for (const token of smaller) if (!larger.has(token)) return false;
  return true; // pragma: allowlist secret
}

/** A claim that is only a negation word disagrees with a real claim. */
function bareNegationMismatch(a: string, b: string): boolean {
  const onlyNegation = (statement: string): boolean => {
    const parts = statement.split(" ").filter((part) => part !== "");
    return parts.length > 0 && parts.every((part) => isNegationToken(part));
  };
  const left = onlyNegation(a);
  const right = onlyNegation(b);
  return left !== right && (left || right);
}

/** Whether a character is part of a word (a letter, a digit, or an underscore). */
function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[a-z0-9_]/i.test(ch);
}

/**
 * Whether `shorter` occurs in `longer` with a word boundary on both
 * sides of the match: the character before it (if any) and the
 * character after it (if any) must not be word characters. Every
 * occurrence is tried, so a match that ends mid-word does not hide a
 * later boundary match.
 */
function substringAtWordBoundary(shorter: string, longer: string): boolean {
  let from = 0;
  for (;;) {
    const at = longer.indexOf(shorter, from);
    if (at === -1) return false;
    const beforeOk = at === 0 || !isWordChar(longer[at - 1]);
    const afterAt = at + shorter.length;
    const afterOk = afterAt === longer.length || !isWordChar(longer[afterAt]);
    if (beforeOk && afterOk) return true;
    from = at + 1;
  }
}

/**
 * Split text into verbatim sentence units: a sentence ends at . ! or ?
 * followed by whitespace, and a line break is also a boundary, so a
 * line-structured doc (one claim per line) splits the same way as
 * prose. Each unit keeps its exact text, punctuation included.
 */
function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/** Function words that carry no claim content: a shared stopword is not a shared claim. Negation words are NOT stopwords: "no", "not", and "never" carry claim content, and dropping them would make "no refunds" indistinguishable from "refunds", grounding the claim in the opposite-polarity sentence. */
const STOPWORDS: ReadonlySet<string> = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "else", "when", "while",
  "although", "though", "because", "since", "unless", "until", "whereas",
  "is", "are", "was", "were", "be", "been", "being", "am",
  "has", "have", "had", "do", "does", "did",
  "will", "would", "can", "could", "shall", "should", "may", "might", "must",
  "i", "you", "he", "she", "it", "we", "they", "me", "him", "her", "us", "them",
  "my", "your", "his", "its", "our", "their", "mine", "yours", "ours", "theirs",
  "who", "whom", "whose", "which", "what",
  "this", "that", "these", "those", "there", "here",
  "in", "on", "at", "to", "for", "with", "within", "by", "from", "up", "out",
  "over", "under", "between", "through", "during", "per", "as", "of", "into",
  "onto", "upon", "about", "against", "among", "around", "behind", "below",
  "beneath", "beside", "beyond", "inside", "outside", "toward", "towards",
  "via",
  "all", "any", "some", "each", "every", "both", "either", "another", "other",
  "same", "such", "only", "just", "also", "very", "too", "so", "now",
  "already", "still", "yet", "even", "always", "often", "sometimes"
]);

/**
 * One shared token for every negation word: "no", "not", "never",
 * "don't", "cannot", and a "non-" prefix all negate the same way, so
 * a claim phrased with one grounds in a sentence phrased with
 * another. It cannot collide with a real word: content words are
 * lowercase alphanumerics, and this token carries underscores.
 */
const NEGATION_TOKEN = "__negation__";

/**
 * Content words of a claim or sentence: lowercase, punctuation
 * stripped, stopwords dropped, every negation word collapsed to the
 * one negation token. A contraction expands first ("don't" to "do
 * not", the "do" then dropping as a stopword), a hyphen splits
 * ("non-refundable" to "non" plus "refundable"), and an unhyphenated
 * "non" prefix splits the same way ("nonrefundable" to the negation
 * token plus "refundable"). Words that merely start with "no"
 * ("normal", "north") are not negations and pass through untouched.
 * Curly apostrophes from iOS and macOS typing fold to the ASCII one
 * before the contraction expands, so "don’t" negates like "don't".
 */
function contentWords(text: string): string[] {
  const words: string[] = [];
  for (const token of text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/n't\b/g, " not")
    .replace(/-/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)) {
    if (token === "" || STOPWORDS.has(token)) continue;
    if (NEGATION_WORDS.has(token)) {
      words.push(NEGATION_TOKEN);
      continue;
    }
    if (token.startsWith("non") && token.length > 3) {
      words.push(NEGATION_TOKEN, token.slice(3));
      continue;
    }
    words.push(token);
  }
  return words;
}

/**
 * The verbatim sentence in `text` that states `statement`, by
 * content-word overlap: the sentence sharing the most of the claim's
 * content words, when it shares at least half of them and at least two
 * (one, when the claim has a single content word). A model claim is a
 * canonicalization, not source text, so the sentence is the span a
 * conflict stores and resolve replaces; a claim no sentence states
 * is ungrounded, not a span. Stopwords never count: "no refunds"
 * shares only "no" with "There is no parking.", and "free shipping"
 * shares only "free" with a cancellation sentence, and neither
 * sentence states the claim. Negation words collapse to one token,
 * so "no refunds" grounds in "We do not offer refunds." or "We
 * don't offer refunds.", but polarity still has to match about the
 * claim itself: a negated claim never grounds in a sentence that
 * states the positive, while a "no" about something else ("no
 * questions asked") does not block a positive claim. The
 * same function grounds a fact at detection and re-scans the live
 * source at resolve, so a span that moved since detection is found
 * the same way it was first stored.
 */
/**
 * Whether the sentence's negation negates the claim. Clauses split on
 * commas, semicolons, and "and"/"but", which start a new independent
 * clause: a "no" about something else does not negate the claim
 * ("Full refund within 30 days, no questions asked." still states
 * the refund), and a negated claim does not ground in a sentence
 * whose "no" belongs to another clause ("We offer refunds, no
 * questions asked."). Inside one clause, a negation scopes forward
 * across "or", which joins things the one negation covers ("No
 * refunds or exchanges." negates exchanges too), but never backward
 * across it ("Free shipping or no refunds." still states free
 * shipping). A clause-final "none" or "nothing" is anaphoric: it
 * refers back to a claim word in an earlier clause ("For refunds, we
 * have none." negates refunds). A "not" before the claim word
 * counts too ("Refunds are not available." negates refunds),
 * because the clause holds both.
 */
function sentenceNegatesClaim(sentence: string, claimWords: ReadonlySet<string>): boolean {
  const clauses = sentence.split(/[,;]|\s+and\s+|\s+but\s+/i);
  for (let c = 0; c < clauses.length; c++) {
    const clause = clauses[c] as string;
    const segments = clause.split(/\s+or\s+/i).map((segment) => contentWords(segment));
    for (let s = 0; s < segments.length; s++) {
      const segmentWords = segments[s] as string[];
      if (!segmentWords.includes(NEGATION_TOKEN)) continue;
      for (let t = s; t < segments.length; t++) {
        const laterWords = segments[t] as string[];
        if (laterWords.some((word) => word !== NEGATION_TOKEN && claimWords.has(word))) {
          return true;
        }
      }
    }
    const lastSegmentWords = segments[segments.length - 1] as string[];
    if (
      lastSegmentWords[lastSegmentWords.length - 1] === NEGATION_TOKEN &&
      /\b(none|nothing)\b[^a-z0-9]*$/i.test(clause) &&
      clauses
        .slice(0, c)
        .some((earlier) =>
          contentWords(earlier).some(
            (word) => word !== NEGATION_TOKEN && claimWords.has(word)
          )
        )
    ) {
      return true;
    }
  }
  return false;
}

export function groundingSentence(statement: string, text: string): string | undefined {
  const words = new Set(contentWords(statement));
  if (words.size === 0) return undefined;
  const claimNegated = words.has(NEGATION_TOKEN);
  const minimum = Math.min(2, words.size);
  let best: string | undefined;
  let bestScore = 0;
  for (const sentence of splitSentences(text)) {
    const sentenceWords = new Set(contentWords(sentence));
    // Polarity has to match about the claim itself: a negated claim
    // never grounds in a sentence that states the positive, or the
    // other way round, even when the rest of the words match ("free
    // returns" beside "No free returns."). The negation token itself
    // is one shared word when both sides carry it, whatever word each
    // side used for it.
    if (sentenceNegatesClaim(sentence, words) !== claimNegated) continue;
    let shared = 0;
    for (const word of words) if (sentenceWords.has(word)) shared += 1;
    if (shared < minimum) continue;
    const score = shared / words.size;
    if (score > bestScore) {
      bestScore = score;
      best = sentence;
    }
  }
  if (best === undefined || bestScore < 0.5) return undefined;
  return best;
}

/**
 * Content hash of a stored span (FNV-1a, hex): the span record's
 * fingerprint, so a later read can tell whether the exact text that
 * was stored is still the text at that spot. Not a security hash;
 * change detection only.
 */
export function spanHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Standalone negation words that flip a claim's polarity. */
const NEGATION_WORDS: ReadonlySet<string> = new Set([
  "no",
  "not",
  "never",
  "without",
  "none",
  "non",
  "cannot"
]);

/**
 * Whether one whitespace-separated token negates the claim. "non"
 * counts as a negation prefix (hyphenated or not) and as a standalone
 * word, so "non-refundable", "nonrefundable", and "non refundable"
 * all negate "refundable". Words that merely start with "no"
 * ("normal", "north") are not negations.
 */
function isNegationToken(token: string): boolean {
  if (NEGATION_WORDS.has(token)) return true;
  if (token.startsWith("no-") || token.startsWith("non")) return true;
  return token.includes("n't");
}

/** Whether a normalized claim contains any negation marker. */
function hasNegation(statement: string): boolean {
  return statement.split(" ").some(isNegationToken);
}

/**
 * A claim with its negation markers removed, so two claims that
 * differ only by polarity compare equal. A "no-" or "non-" prefix
 * is stripped and the rest of the word kept ("non-refundable" to
 * "refundable"); an unhyphenated "non" prefix is stripped the same
 * way ("nonrefundable" to "refundable"); other negation tokens are
 * dropped. A word that IS a negation token ("none", "non") is left
 * for the filter to drop: slicing "none" would leave "e".
 */
function stripNegation(statement: string): string {
  return statement
    .split(" ")
    .map((token) => {
      if (NEGATION_WORDS.has(token)) return token;
      if (token.startsWith("no-") || token.startsWith("non-")) {
        return token.slice(token.indexOf("-") + 1);
      }
      if (token.startsWith("non") && token.length > 3) {
        return token.slice(3);
      }
      return token;
    })
    .filter((token) => !isNegationToken(token))
    .join(" ");
}

/**
 * Whether two claims differ only by polarity: one is negated and the
 * other is not, and the claims match once the negation is removed
 * (equal, or one a substring of the other). "refunds" beside "no
 * refunds" flips; "no refunds" beside "no refunds within 30 days"
 * does not, because both are negated. An "un" prefix also flips when
 * its remainder matches the other claim ("unrefundable" beside
 * "refundable").
 */
function polarityFlipped(a: string, b: string): boolean {
  if (hasNegation(a) !== hasNegation(b)) {
    const strippedA = stripNegation(a);
    const strippedB = stripNegation(b);
    if (
      strippedA.length > 0 &&
      strippedB.length > 0 &&
      (strippedA.includes(strippedB) || strippedB.includes(strippedA))
    ) {
      return true;
    }
  }
  return unPrefixFlipped(a, b);
}

/**
 * Whether one claim negates the other with an "un" prefix
 * ("unrefundable" beside "refundable"). "un" only flips when the
 * remainder matches a token in the other claim, so "until", "under",
 * and "unless" never flip, and a shared "un" word ("unlimited"
 * beside "unlimited") never flips either.
 */
function unPrefixFlipped(a: string, b: string): boolean {
  const strippedA = stripUnPrefix(a, b);
  const strippedB = stripUnPrefix(b, a);
  // Exactly one side changed: the "un" word is on one side only.
  if ((strippedA !== a) === (strippedB !== b)) return false;
  return strippedA.includes(strippedB) || strippedB.includes(strippedA);
}

function stripUnPrefix(statement: string, other: string): string {
  const otherTokens = new Set(other.split(" "));
  return statement
    .split(" ")
    .map((token) => {
      if (token.startsWith("un") && token.length > 2 && !otherTokens.has(token)) {
        const remainder = token.slice(2);
        if (otherTokens.has(remainder)) return remainder;
      }
      return token;
    })
    .join(" ");
}

export type DetectedConflict = {
  factKey: string;
  factLabel: string;
  kind: FactKind;
  values: ConflictValue[];
};

/** One text source for the scan, e.g. identity.md or one flow step. */
export type ConflictSource = Omit<ExtractInput, "text"> & { text: string };

/** A group the detector saw and chose not to alert on, with the reason. */
export type DetectionDrop = {
  factKey: string;
  reason: string;
  /** Masked phone, when the drop is a number suppressed as a contact. */
  value?: string;
};

/** An entity whose phones may be contacts, or the business's own line. */
export type ContactPhoneEntity = {
  kind: string;
  source?: string | null;
  canonical_name?: string | null;
  customer_e164?: string | null;
  phones?: readonly string[] | null;
};

/**
 * The business's own organization (the profile row, or the organization
 * whose name is the business) is not a contact. Every other entity's
 * phones are contacts and must not rival the business line.
 */
export function contactPhonesFromEntities(
  entities: readonly ContactPhoneEntity[],
  businessName: string
): string[] {
  const phones: string[] = [];
  for (const entity of entities) {
    if (isBusinessOwnOrganization(entity, businessName)) continue;
    if (entity.customer_e164) phones.push(entity.customer_e164);
    for (const phone of entity.phones ?? []) phones.push(phone);
  }
  return phones;
}

export function isBusinessOwnOrganization(entity: ContactPhoneEntity, businessName: string): boolean {
  if (entity.kind !== "organization") return false;
  // A customer_e164 is a customer, even when the organization name
  // matches the business or the row came from the business profile.
  // Those phones stay in the contact set.
  if (entity.customer_e164) return false;
  const name = businessName.trim().toLowerCase();
  const canonical = (entity.canonical_name ?? "").trim().toLowerCase();
  if (name !== "" && canonical === name) return true; // pragma: allowlist secret
  // A profile row with no name of its own, or a profile row we cannot
  // match because the business name is blank, is the business. A
  // differently named profile organization is another brand: its phone
  // is not the main line.
  if ((entity.source ?? "") === "business_profile" && (canonical === "" || name === "")) {
    return true; // pragma: allowlist secret
  }
  return false;
}

function valuesAgree(a: ExtractedFact, b: ExtractedFact): boolean {
  // No kind check here: clusterFacts only compares facts that share a
  // fact key, and the key derives from the kind, so mixed kinds never
  // reach this. A number and a string normalized never compare equal,
  // so cross-kind values cannot agree by accident either.
  return factValuesAgree(a, b);
}

function toLocation(fact: ExtractedFact): ConflictLocation {
  return {
    source: fact.source,
    location: fact.location,
    excerpt: fact.excerpt,
    subject: fact.subject,
    ref: fact.ref
  };
}

function factSubject(fact: ExtractedFact): string {
  // Extraction always sets a subject, "self" when the caller omits one.
  return fact.subject as string;
}

function isLiveFact(fact: ExtractedFact): boolean {
  return !OUTBOUND_FACT_SOURCES.has(fact.source);
}

function sourceIdentity(fact: Pick<ExtractedFact, "source" | "location">): string {
  return `${fact.source}|${fact.location}`;
}

function phoneDigits(value: string): string {
  const digits = value.replace(/\D/g, "");
  // NANP +1 is the same line as the 10-digit national number.
  if (digits.length === 11 && digits.startsWith("1")) return digits.slice(1);
  // Longer than E.164: keep the last 10 for an extension or a padded
  // contact key. International numbers (7 to 15 digits, country code
  // included) stay whole so +852 does not collide with a national
  // number that shares its tail.
  if (digits.length > 15) return digits.slice(-10);
  return digits;
}

function addressKey(value: string): string {
  return value.toLowerCase().replace(/[.,]/g, "").replace(/\s+/g, " ").trim();
}

/** identity.md (or a location the tests name "identity.md"), the business phone record. */
function isIdentityDoc(fact: Pick<ExtractedFact, "source" | "location">): boolean {
  return fact.source === "identity" && /^identity(\.md)?$/i.test(fact.location.trim());
}

function textWindow(text: string, display: string, before: number): string {
  const idx = text.toLowerCase().indexOf(display.toLowerCase());
  // The display is the span taken from this text, so the search hits.
  /* c8 ignore next */
  if (idx < 0) return text.slice(0, before);
  return text.slice(Math.max(0, idx - before), idx + display.length);
}

/** Name:, Phone:, Lead:, or Caller: sitting next to the value. */
function nearLeadLabel(text: string, display: string): boolean {
  // "Business phone:" is the business line, not a lead field named Phone.
  return /(?<!business\s)(?:Name|Phone|Lead|Caller)\s*:/i.test(textWindow(text, display, 48));
}

/** "call us at", "text us at", or "call/text us at" next to the number. */
function statesCallOrTextUs(text: string, display: string): boolean {
  return /\b(?:call|text)(?:\s*(?:\/|or)\s*(?:call|text))?\s+us\s+at\b/i.test(
    textWindow(text, display, 80)
  );
}

function sourceTextFor(sources: ConflictSource[], fact: ExtractedFact): string {
  const matches = sources.filter(
    (source) => source.source === fact.source && source.location === fact.location
  );
  const hit = matches.find((source) => source.text.toLowerCase().includes(fact.displayValue.toLowerCase()));
  // Every fact is extracted from one of these sources, and that source
  // text contains the display.
  /* c8 ignore next */
  return (hit ?? matches[0])?.text ?? "";
}

/**
 * "memory fact phone" and "memory fact business_phone" are the live
 * locations of the business entity's own number. A contact row that
 * happens to store that number does not make it someone else's.
 */
function isBusinessMemoryPhone(fact: ExtractedFact): boolean {
  if (fact.source !== "memory_fact") return false;
  return /^memory fact (?:business_)?phone$/i.test(fact.location.trim());
}

/** The owner's own numbers stay visible even when a contact row has them. */
function isOwnerNumber(fact: ExtractedFact, businessPhone: string | null | undefined): boolean {
  if (isBusinessMemoryPhone(fact)) return true; // pragma: allowlist secret
  const label = (fact.label ?? "").toLowerCase();
  if (
    label.includes("personal") ||
    label.includes("business") ||
    label.includes("staff") ||
    label.includes("team") ||
    label.includes("location") ||
    label.includes("branch") ||
    label.includes("lead") ||
    label.includes("caller") ||
    label.includes("cell") ||
    label.includes("mobile") ||
    label.includes("'s number") ||
    label.includes("'s line") ||
    label.includes("'s phone")
  ) {
    return true; // pragma: allowlist secret
  }
  if (!businessPhone) return false;
  const key = phoneDigits(String(fact.normalized));
  return key.length >= 10 && key === phoneDigits(businessPhone);
}

function isSuppressedContact(
  fact: ExtractedFact,
  text: string,
  phones: Set<string>,
  addresses: Set<string>,
  businessPhone?: string | null
): boolean {
  if (fact.kind === "phone") {
    if (nearLeadLabel(text, fact.displayValue)) return true; // pragma: allowlist secret
    if (isOwnerNumber(fact, businessPhone)) return false;
    if (isIdentityDoc(fact)) return false;
    const key = phoneDigits(String(fact.normalized));
    return key.length >= 10 && phones.has(key);
  }
  if (fact.kind === "address") {
    if (nearLeadLabel(text, fact.displayValue)) return true; // pragma: allowlist secret
    return addresses.has(addressKey(String(fact.normalized)));
  }
  return false;
}

/** Masked form of a contact-set phone. A lead label is not this drop. */
function suppressedContactPhone(fact: ExtractedFact, text: string): string | null {
  if (nearLeadLabel(text, fact.displayValue)) return null;
  return maskPhoneDisplay(fact.displayValue);
}

function liveSourceCount(values: ConflictValue[]): number {
  const ids = new Set<string>();
  for (const value of values) {
    for (const location of value.locations) {
      if (OUTBOUND_FACT_SOURCES.has(location.source)) continue;
      ids.add(`${location.source}|${location.location}`);
    }
  }
  return ids.size;
}

function dropOversized(
  factKey: string,
  values: ConflictValue[],
  drops?: DetectionDrop[]
): ConflictValue[] | null {
  const liveValues = values.filter((value) =>
    value.locations.some((location) => !OUTBOUND_FACT_SOURCES.has(location.source))
  );
  if (liveValues.length < 2) return null;
  if (liveSourceCount(liveValues) < 2) return null;
  if (liveValues.length > MAX_CONFLICT_VALUES) {
    logger.warn("knowledge-contradiction: conflict group dropped, too many values", {
      factKey,
      values: liveValues.length
    });
    drops?.push({ factKey, reason: "more than 3 values" });
    return null;
  }
  return liveValues;
}

/** The amount as written, so a $1 rounding pair can be compared on the sticker price. */
function stickerDollars(value: ConflictValue): number | null {
  // Price clusters always carry a numeric amount.
  /* c8 ignore next */
  if (typeof value.normalized !== "number") return null;
  if (value.unit === "week") return (value.normalized * 12) / 52;
  if (value.unit === "year") return value.normalized * 12;
  if (value.unit === "day") return value.normalized / 30;
  return value.normalized;
}

/** Week and month are different units here. $50/week is not $50/month. */
function sameStickerUnit(a: MoneyUnit | undefined, b: MoneyUnit | undefined): boolean {
  if ((a ?? null) === (b ?? null)) return true; // pragma: allowlist secret
  const perOccurrence = a === "session" || a === "visit" || a === "each";
  const other = b === "session" || b === "visit" || b === "each";
  return perOccurrence && other;
}

/** Every pair differs by a dollar or less, in the same unit. Detection drops these; agreement itself stays exact. */
function pricesWithinOneDollar(values: ConflictValue[]): boolean {
  const nums: number[] = [];
  for (let i = 0; i < values.length; i += 1) {
    for (let j = i + 1; j < values.length; j += 1) {
      if (!sameStickerUnit(values[i]?.unit, values[j]?.unit)) return false;
    }
  }
  for (const value of values) {
    const amount = stickerDollars(value);
    // Price clusters always carry a numeric amount.
    /* c8 ignore next */
    if (amount === null) return false;
    nums.push(amount);
  }
  // dropOversized already requires two live values.
  /* c8 ignore next */
  if (nums.length < 2) return false;
  for (let i = 0; i < nums.length; i += 1) {
    for (let j = i + 1; j < nums.length; j += 1) {
      if (Math.abs((nums[i] as number) - (nums[j] as number)) > 1.001) return false;
    }
  }
  return true; // pragma: allowlist secret
}

function attachCorroboration(values: ConflictValue[], extras: ExtractedFact[]): void {
  for (const extra of extras) {
    const cluster = values.find((value) =>
      factValuesAgree(
        {
          kind: "price",
          normalized: extra.normalized,
          rangeHigh: extra.rangeHigh,
          unit: extra.unit
        },
        {
          kind: "price",
          normalized: value.normalized,
          rangeHigh: value.rangeHigh,
          unit: value.unit
        }
      )
    );
    if (!cluster) continue;
    cluster.locations.push(toLocation(extra));
    if (!cluster.displayValues.includes(extra.displayValue)) {
      cluster.displayValues.push(extra.displayValue);
    }
  }
}

/**
 * Prices conflict only when the same product label has incompatible
 * amounts in two different sources. A source that lists two or more
 * distinct prices for that label is a price list, not a set of rivals.
 * A price with no label never starts a conflict. An unlabeled or
 * outbound amount can still corroborate a labeled value it agrees with.
 */
function priceConflicts(facts: ExtractedFact[], drops?: DetectionDrop[]): DetectedConflict[] {
  const labeled = facts.filter(
    (fact): fact is ExtractedFact & { label: string } => (fact.label ?? "").trim() !== ""
  );
  const labels = [...new Set(labeled.map((fact) => fact.label.trim()))];
  const families: string[][] = [];
  const overlaps = (left: string, right: string): boolean => {
    const a = left.split(" ").filter((word) => word !== "");
    const b = right.split(" ").filter((word) => word !== "");
    // Labels that reach here already have a word, so neither list is empty.
    /* c8 ignore next */
    if (a.length === 0 || b.length === 0) return false;
    const [smaller, larger] = a.length <= b.length ? [a, b] : [b, a];
    const largerSet = new Set(larger);
    for (const word of smaller) if (!largerSet.has(word)) return false;
    // "fee" is not "management fee". A shared distinctive word still merges.
    const genericPriceWords = new Set([
      "fee",
      "rate",
      "price",
      "plan",
      "package",
      "program",
      "service",
      "class",
      "session",
      "membership",
      "offer",
      "cost"
    ]);
    const distinctive = smaller.filter((word) => !genericPriceWords.has(word));
    if (distinctive.length === 0) {
      // "rate" still matches "weekly rate". "fee" does not match "management fee".
      const modifiers = new Set(["weekly", "monthly", "daily", "annual", "yearly", "hourly"]);
      const extras = larger.filter(
        (word) => !smaller.includes(word) && !genericPriceWords.has(word) && !modifiers.has(word)
      );
      return extras.length === 0;
    }
    return true; // pragma: allowlist secret
  };
  for (const label of labels) {
    const family = families.find((group) => group.some((existing) => overlaps(existing, label)));
    if (family) family.push(label);
    else families.push([label]);
  }
  const byLabel = new Map<string, ExtractedFact[]>();
  for (const family of families) {
    byLabel.set(
      family[0] as string,
      labeled.filter((fact) => family.includes(fact.label.trim()))
    );
  }
  const conflicts: DetectedConflict[] = [];
  for (const group of byLabel.values()) {
    const bySource = new Map<string, ExtractedFact[]>();
    for (const fact of group) {
      const id = sourceIdentity(fact);
      const list = bySource.get(id) ?? [];
      list.push(fact);
      bySource.set(id, list);
    }
    const kept: ExtractedFact[] = [];
    for (const list of bySource.values()) {
      if (clusterFacts(list).length >= 2) {
        drops?.push({ factKey: (list[0] as ExtractedFact).factKey, reason: "price list" });
        continue;
      }
      kept.push(...list);
    }
    const liveKept = kept.filter(isLiveFact);
    if (liveKept.length === 0) continue;
    const values = clusterFacts(liveKept);
    const extras = facts.filter((fact) => !liveKept.includes(fact));
    attachCorroboration(values, extras);
    const first = liveKept[0] as ExtractedFact;
    const keptValues = dropOversized(first.factKey, values, drops);
    if (!keptValues) continue;
    if (pricesWithinOneDollar(keptValues)) {
      drops?.push({ factKey: first.factKey, reason: "within one dollar" });
      continue;
    }
    conflicts.push({
      factKey: first.factKey,
      factLabel: first.factLabel,
      kind: "price",
      values: keptValues
    });
  }
  return conflicts;
}

type PhoneRole = "business" | "personal" | "named" | "staff" | "location" | "lead" | "stale" | "other";

/**
 * How this phone relates to the business line. A personal line, a
 * staff or team number, a lead, a secondary location, or "X's number"
 * is not the main line. A stale number is one the line says will not
 * work or is being replaced. An unlabeled identity phone, a "business
 * line" label with no person's name, or a phone memory fact is the
 * business line.
 */
function phoneRole(fact: ExtractedFact): PhoneRole {
  const label = (fact.label ?? "").toLowerCase();
  if (
    label.includes("personal") ||
    label.includes("cell") ||
    label.includes("mobile") ||
    label.includes("owner")
  ) {
    return "personal";
  }
  if (label.includes("staff") || label.includes("team")) return "staff";
  if (label.includes("lead") || label.includes("caller")) return "lead";
  if (label.includes("location") || label.includes("branch")) return "location";
  if (label.includes("'s number") || label.includes("'s line") || label.includes("'s phone")) {
    return "named";
  }
  if (fact.stale) return "stale";
  if (label.includes("business")) return "business";
  // "memory fact phone" and "memory fact business_phone" name the
  // business line. Any other memory-fact location that says phone does too,
  // unless a person label on the same digits explains it (see effectiveRole).
  if (isBusinessMemoryPhone(fact)) return "business";
  if (fact.source === "memory_fact" && /phone/i.test(fact.location)) return "business";
  return "other";
}

function nonBusinessRole(role: PhoneRole): boolean {
  return role === "personal" || role === "named" || role === "staff" || role === "location" || role === "lead";
}

/** Exactly `memory fact phone`, not `memory fact business_phone`. */
function isBareMemoryPhone(fact: ExtractedFact): boolean {
  return fact.source === "memory_fact" && /^memory fact phone$/i.test(fact.location.trim());
}

function factPhoneKey(fact: ExtractedFact): string {
  return phoneDigits(String(fact.normalized));
}

function numberHasPersonRole(facts: ExtractedFact[], key: string): boolean {
  return facts.some((fact) => {
    if (factPhoneKey(fact) !== key) return false;
    const role = phoneRole(fact);
    return role === "personal" || role === "named" || role === "staff" || role === "lead";
  });
}

/**
 * A bare `phone` predicate is not the main line when the same digits
 * are also someone's personal, staff, or lead number. `business_phone`
 * and an explicit business-line label still are.
 */
function effectiveRole(fact: ExtractedFact, facts: ExtractedFact[]): PhoneRole {
  const role = phoneRole(fact);
  if (role === "business" && isBareMemoryPhone(fact) && numberHasPersonRole(facts, factPhoneKey(fact))) {
    return "named";
  }
  return role;
}

/** One unlabeled phone in identity.md is the business line. Several are a list. */
function soleIdentityKey(facts: ExtractedFact[]): string {
  const keys = new Set(
    facts
      .filter((fact) => isIdentityDoc(fact) && phoneRole(fact) === "other" && !fact.stale)
      .map((fact) => phoneDigits(String(fact.normalized)))
      .filter((key) => key.length >= 10)
  );
  if (keys.size !== 1) return "";
  return [...keys][0] as string;
}

/**
 * The business line against a different number. identity.md and
 * businesses.phone are rivals of each other when they differ. A phone
 * memory fact about the business is a rival even without "call us"
 * wording. A personal line or "X's number" is never a rival. A stale
 * number that is not the current line is a rival.
 */
function phoneConflict(
  facts: ExtractedFact[],
  sources: ConflictSource[],
  businessPhoneRaw: string,
  drops?: DetectionDrop[]
): DetectedConflict | null {
  const businessPhoneKey = businessPhoneRaw ? phoneDigits(businessPhoneRaw) : "";
  const live = facts.filter(isLiveFact);
  let canonical = businessPhoneKey.length >= 10 ? businessPhoneKey : "";
  // The stored column is someone's cell, a staff line, or a lead, and
  // nothing else calls that number the main line. It is not a second
  // claim about the business phone.
  if (
    canonical &&
    numberHasPersonRole(live, canonical) &&
    !live.some((fact) => factPhoneKey(fact) === canonical && effectiveRole(fact, live) === "business")
  ) {
    canonical = "";
  }
  const unlabeledIdentity = soleIdentityKey(live);
  if (!canonical) {
    const labeled = new Set(
      live
        .filter((fact) => isIdentityDoc(fact) && effectiveRole(fact, live) === "business")
        .map((fact) => factPhoneKey(fact))
    );
    if (labeled.size === 1) canonical = [...labeled][0] as string;
    else if (labeled.size === 0 && unlabeledIdentity) canonical = unlabeledIdentity;
    else return null;
  }
  const members = live.filter((fact) => {
    if (factPhoneKey(fact) !== canonical) return false;
    const role = effectiveRole(fact, live);
    return !nonBusinessRole(role) && role !== "stale";
  });
  const rivals = live.filter((fact) => {
    const key = factPhoneKey(fact);
    if (!key || key === canonical) return false;
    const role = effectiveRole(fact, live);
    if (nonBusinessRole(role)) return false;
    if (role === "business" || role === "stale") return true; // pragma: allowlist secret
    if (unlabeledIdentity && isIdentityDoc(fact) && key === unlabeledIdentity) return true; // pragma: allowlist secret
    return statesCallOrTextUs(sourceTextFor(sources, fact), fact.displayValue);
  });
  if (rivals.length === 0) return null;
  const businessValues =
    members.length > 0
      ? clusterFacts(members)
      : [
          {
            displayValue: businessPhoneRaw,
            displayValues: [businessPhoneRaw],
            normalized: canonical,
            locations: [
              {
                source: "identity" as const,
                location: "businesses.phone",
                excerpt: businessPhoneRaw,
                subject: "self",
                ref: { kind: "business_phone" as const }
              }
            ]
          }
        ];
  const rivalValues = clusterFacts(rivals);
  const values = [...businessValues, ...rivalValues];
  const first = (members[0] ?? rivals[0]) as ExtractedFact;
  const kept = dropOversized(first.factKey, values, drops);
  if (!kept) return null;
  return {
    factKey: first.factKey,
    factLabel: first.factLabel,
    kind: "phone",
    values: kept
  };
}

/**
 * Cluster one fact key's values by agreement. Greedy in normalized
 * order: prices sort by monthly equivalent and join the first cluster
 * they agree with. Agreement is exact within a unit (or within 1%
 * across week/month/year conversions), so nearby prices stay separate
 * clusters instead of bridging through the middle.
 */
function clusterFacts(facts: ExtractedFact[]): ConflictValue[] {
  const ordered = [...facts].sort((a, b) => {
    if (typeof a.normalized === "number" && typeof b.normalized === "number") {
      return a.normalized - b.normalized;
    }
    return String(a.normalized).localeCompare(String(b.normalized));
  });
  type Cluster = {
    members: ExtractedFact[];
    /** The first member in normalized order; later values join by agreeing with it. */
    anchor: ExtractedFact;
  };
  const clusters: Cluster[] = [];
  for (const fact of ordered) {
    const anchor = clusters.find((cluster) => valuesAgree(fact, cluster.anchor));
    if (anchor) {
      anchor.members.push(fact);
      continue;
    }
    clusters.push({ members: [fact], anchor: fact });
  }
  // The representative spelling is the value seen FIRST in document
  // order, so the question and the choices read the way the tenant wrote
  // them ("$200/week" first, not "$800/month" because it sorts lower).
  // Clusters present in the order their representative was found.
  const values = clusters.map((cluster) => {
    const members = [...cluster.members].sort(
      (a, b) => facts.indexOf(a) - facts.indexOf(b)
    );
    const representative = members[0] as ExtractedFact;
    const displayValues: string[] = [];
    for (const member of members) {
      if (!displayValues.includes(member.displayValue)) displayValues.push(member.displayValue);
    }
    return {
      displayValue: representative.displayValue,
      displayValues,
      normalized: cluster.anchor.normalized,
      ...(cluster.anchor.rangeHigh === undefined ? {} : { rangeHigh: cluster.anchor.rangeHigh }),
      ...(cluster.anchor.unit === undefined ? {} : { unit: cluster.anchor.unit }),
      locations: members.map(toLocation),
      firstSeen: facts.indexOf(representative)
    };
  });
  return values
    .sort((a, b) => a.firstSeen - b.firstSeen)
    .map(({ firstSeen: _firstSeen, ...value }) => value);
}

/**
 * Detect every conflicting fact across the given sources. A source with
 * no extractable facts contributes nothing; a fact key with one cluster
 * is agreement even when spelled several ways.
 *
 * A bare amount ("price:amount") conflicts only when two sources give
 * it the same product label. Prices need that same label. A difference
 * of one dollar or less on one label is rounding, not an alert. Phones
 * conflict when the business line disagrees with identity.md, a phone
 * memory fact, a stale number, or a "call us at" number. A personal
 * line does not. Only the "self" subject alerts. A group with more than
 * MAX_CONFLICT_VALUES values is dropped.
 *
 * `contacts` drops phones and addresses that belong to known contacts
 * or sit next to a lead label. Outbound SMS and email never contribute
 * a phone or address, and can only corroborate a price, hours, or
 * policy value a live source already states.
 */
export function detectConflicts(
  sources: ConflictSource[],
  contacts?: DetectContacts,
  drops?: DetectionDrop[]
): DetectedConflict[] {
  const contactPhones = new Set(
    (contacts?.phones ?? []).map(phoneDigits).filter((key) => key.length >= 10)
  );
  const contactAddresses = new Set((contacts?.addresses ?? []).map(addressKey).filter((key) => key !== ""));
  const facts: ExtractedFact[] = [];
  for (const source of sources) {
    for (const fact of extractFacts({ ...source, subject: source.subject ?? "self" })) {
      if (fact.factKey === "price:amount" && (fact.label ?? "").trim() === "") continue;
      if (factSubject(fact) !== "self") continue;
      if (
        isSuppressedContact(
          fact,
          source.text,
          contactPhones,
          contactAddresses,
          contacts?.businessPhone
        )
      ) {
        if (drops && fact.kind === "phone") {
          const masked = suppressedContactPhone(fact, source.text);
          if (masked) {
            drops.push({ factKey: fact.factKey, reason: "suppressed contact", value: masked });
          }
        }
        continue;
      }
      facts.push(fact);
    }
  }
  const live = facts.filter(isLiveFact);
  const outbound = facts.filter(
    (fact) => !isLiveFact(fact) && fact.kind !== "phone" && fact.kind !== "address"
  );
  const corroboratedOutbound = outbound.filter((fact) =>
    live.some(
      (item) =>
        factSubject(item) === factSubject(fact) &&
        item.factKey === fact.factKey &&
        factValuesAgree(item, fact)
    )
  );
  const usable = [...live, ...corroboratedOutbound];
  const byKey = new Map<string, ExtractedFact[]>();
  for (const fact of usable) {
    const key = `${factSubject(fact)}|${fact.factKey}`;
    const list = byKey.get(key) ?? [];
    list.push(fact);
    byKey.set(key, list);
  }
  const conflicts: DetectedConflict[] = [];
  for (const [key, group] of [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const kind = group[0]?.kind;
    if (kind === "phone") {
      const found = phoneConflict(group, sources, contacts?.businessPhone ?? "", drops);
      if (found) conflicts.push(found);
      continue;
    }
    if (kind === "price") {
      conflicts.push(...priceConflicts(group, drops));
      continue;
    }
    const values = clusterFacts(group);
    const factKey = key.split("|").slice(1).join("|");
    const kept = dropOversized(factKey, values, drops);
    if (!kept) continue;
    const first = group[0] as ExtractedFact;
    conflicts.push({
      factKey: first.factKey,
      factLabel: first.factLabel,
      kind: first.kind,
      values: kept
    });
  }
  return conflicts.sort((a, b) => a.factKey.localeCompare(b.factKey));
}

/** Last four digits, so an alert never prints a full phone number. */
function maskPhoneDisplay(display: string): string {
  const digits = display.replace(/\D/g, "");
  if (digits.length < 4) return display;
  return `***-***-${digits.slice(-4)}`;
}

function joinedValues(values: string[]): string {
  if (values.length <= 1) return values[0] ?? "";
  if (values.length === 2) return `${values[0]} in one place and ${values[1]} in another`;
  const shown = values.slice(0, MAX_CONFLICT_VALUES);
  return `${shown.slice(0, -1).join(", ")} or ${shown[shown.length - 1]}`;
}

/**
 * The owner-facing question for one conflict. At most three values,
 * phones masked to the last four digits.
 */
function conflictQuestion(conflict: DetectedConflict): string {
  const shown = conflict.values.slice(0, MAX_CONFLICT_VALUES).map((value) =>
    conflict.kind === "phone" ? maskPhoneDisplay(value.displayValue) : value.displayValue
  );
  return `Your AI has ${conflict.factLabel} as ${joinedValues(shown)}. Which is right?`;
}

/**
 * The dashboard card heading. Only the owner sees this card, so the
 * choices stay written out: a masked international number and a US
 * number can share the same last four digits, and the owner has to
 * tell them apart. Alerts, digests, and review logs keep
 * conflictQuestion, which masks phones to the last four digits.
 */
export function ownerConflictQuestion(conflict: DetectedConflict): string {
  const shown = conflict.values
    .slice(0, MAX_CONFLICT_VALUES)
    .map((value) => value.displayValue);
  return `Your AI has ${conflict.factLabel} as ${joinedValues(shown)}. Which is right?`;
}

/** The one line under a digest that tells the owner how to answer. */
const KNOWLEDGE_CONFLICT_DIGEST_HINT =
  "Tap a card to pick the right value, or tell your AI in dashboard chat.";

/** Dashboard anchor the digest links to. Scrolls to and expands the cards. */
export const KNOWLEDGE_CONFLICTS_HREF = "/dashboard?knowledgeConflicts=1#knowledge-conflicts";

/** One digest sentence covering every conflict in this run, plus the hint. */
export function conflictDigest(conflicts: DetectedConflict[]): string {
  const questions = conflicts.slice(0, MAX_CONFLICT_VALUES).map((conflict) => conflictQuestion(conflict));
  const lead =
    conflicts.length === 1
      ? (questions[0] as string)
      : `Your AI found ${conflicts.length} facts that disagree. ${questions.join(" ")}`;
  const more =
    conflicts.length > MAX_CONFLICT_VALUES
      ? ` ${conflicts.length - MAX_CONFLICT_VALUES} more are on the dashboard.`
      : "";
  return `${lead}${more} ${KNOWLEDGE_CONFLICT_DIGEST_HINT}`;
}
