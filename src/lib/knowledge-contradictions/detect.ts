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

import {
  extractFacts,
  moneyValuesAgree,
  type ConflictLocation,
  type ExtractedFact,
  type ExtractInput,
  type FactKind,
  type MoneyUnit
} from "./extract";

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
  return a.normalized === b.normalized;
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
  return substringAtWordBoundary(a, b) || substringAtWordBoundary(b, a);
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
    ref: fact.ref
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
 * Bare amounts ("price:amount") never conflict in v1: a $500 setup fee
 * next to a $200 deposit shares the key but the two figures are
 * unrelated facts, not two spellings of one price.
 */
export function detectConflicts(sources: ConflictSource[]): DetectedConflict[] {
  const byKey = new Map<string, ExtractedFact[]>();
  const meta = new Map<string, { factLabel: string; kind: FactKind }>();
  for (const source of sources) {
    for (const fact of extractFacts(source)) {
      if (fact.factKey === "price:amount") continue;
      const list = byKey.get(fact.factKey) ?? [];
      list.push(fact);
      byKey.set(fact.factKey, list);
      if (!meta.has(fact.factKey)) {
        meta.set(fact.factKey, { factLabel: fact.factLabel, kind: fact.kind });
      }
    }
  }
  const conflicts: DetectedConflict[] = [];
  for (const [factKey, facts] of [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const values = clusterFacts(facts);
    if (values.length < 2) continue;
    const info = meta.get(factKey) as { factLabel: string; kind: FactKind };
    conflicts.push({ factKey, factLabel: info.factLabel, kind: info.kind, values });
  }
  return conflicts;
}

/**
 * The owner-facing question for one conflict, e.g. "Your AI says
 * $100/week in one place and $200/week in another. Which is current?"
 */
export function conflictQuestion(conflict: DetectedConflict): string {
  const shown = conflict.values.map((v) => v.displayValue).join(" and ");
  return `Your AI says ${shown} in different places. Which is current?`;
}
