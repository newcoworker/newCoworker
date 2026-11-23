/**
 * Policy and offer contradictions (gap (c)): refunds, cancellation,
 * guarantees, promos.
 *
 * Free-text policies and offers have no stable comparable form for the
 * deterministic extractor, so this module is the model-extraction
 * extension point the PR body names. The model PROPOSES and code
 * DISPOSES, the same fence demo-suggest uses: the model returns
 * structured policy facts (one canonical claim per source, with a
 * confidence), and code decides what counts as a conflict and what
 * may alert. Detection is conservative on purpose:
 *
 *   - Only facts of the same policy kind are ever compared. A refund
 *     statement and a promo are different fact families, never a
 *     conflict, the same way $100/week (a management fee) and $30/day
 *     (ad spend) are different price families in extract.ts.
 *   - Only clearly different canonical claims conflict. A vague claim
 *     that is a substring of a specific one ("full refund" beside
 *     "full refund within 30 days") is not a clear disagreement.
 *     A polarity change is the exception: a claim that adds or
 *     removes a negation ("refunds" beside "no refunds") is a clear
 *     disagreement, never a refinement, even though one is a
 *     substring of the other.
 *   - Only high-confidence conflicts may alert an owner. A
 *     lower-confidence detection is DROPPED, not stored: the scan's
 *     retry path re-alerts any open row whose alert never landed, and
 *     it cannot see a stored row's confidence, so storing a
 *     never-to-alert row would alert it anyway on the next scan.
 *     Dropping keeps the gate airtight; the next daily scan re-runs
 *     extraction from scratch, so a later high-confidence read of the
 *     same disagreement still surfaces it.
 *
 * The model call follows the repo's established structured-output
 * pattern (geminiGenerateTextDetailed with responseMimeType
 * "application/json", temperature 0, thinkingLevel "low", zod parse,
 * spend metered per business): see src/lib/ai-flows/demo-suggest.ts.
 * A missing API key or a failed/unparseable call fails closed with no
 * policy facts, so the deterministic scan is never blocked by it.
 */

import { z } from "zod";
import {
  GeminiEmptyError,
  geminiGenerateTextDetailed,
  type GeminiUsage
} from "@/lib/gemini-generate-content";
import { meterGeminiSpendForBusiness } from "@/lib/billing/ai-spend-meter";
import { flowCompileModel } from "@/lib/ai-flows/compile-service";
import { logger } from "@/lib/logger";
import { NO_EM_DASH_PROMPT_LINE } from "../../../supabase/functions/_shared/sms_prompt_lines";
import type {
  ConflictLocationRef,
  FactKind,
  FactSourceKind
} from "./extract";
import type { ConflictValue, DetectedConflict } from "./detect";

/** Policy families the model may extract. Nothing else is a policy fact. */
type PolicyKind = "refund" | "cancellation" | "guarantee" | "promo";

/** How sure the model is that this statement is what the source says. */
type PolicyConfidence = "high" | "medium" | "low";

/** Only a high-confidence policy conflict may alert an owner. */
const POLICY_ALERT_MIN_CONFIDENCE: PolicyConfidence = "high";

/** One structured policy or offer fact, as extracted for one source. */
export type PolicyFact = {
  kind: PolicyKind;
  /** Stable identity for comparison, e.g. "policy:refund". */
  factKey: string;
  /** Human label for the owner question, e.g. "refund policy". */
  factLabel: string;
  /** Canonical short claim, e.g. "full refund within 30 days". */
  statement: string;
  /** Comparable form of the claim, lowercased and whitespace-collapsed. */
  normalized: string;
  confidence: PolicyConfidence;
  source: FactSourceKind;
  location: string;
  excerpt: string;
  ref: ConflictLocationRef;
};

/**
 * A detected policy disagreement. It is a DetectedConflict (so the
 * scan stores, dedupes, and alerts it through the same loop as a
 * deterministic conflict) plus the gate inputs: the lowest confidence
 * across its disagreeing facts, and whether it may alert.
 */
export type PolicyConflict = DetectedConflict & {
  confidence: PolicyConfidence;
  /** True only when confidence is high; see the module header. */
  alertable: boolean;
};

const POLICY_KINDS: ReadonlySet<string> = new Set([
  "refund",
  "cancellation",
  "guarantee",
  "promo"
]);

const POLICY_CONFIDENCES: ReadonlySet<string> = new Set(["high", "medium", "low"]);

function policyFactKey(kind: PolicyKind): string {
  return `policy:${kind}`;
}

function policyFactLabel(kind: PolicyKind): string {
  switch (kind) {
    case "refund":
      return "refund policy";
    case "cancellation":
      return "cancellation policy";
    case "guarantee":
      return "guarantee";
    case "promo":
      return "promotion";
  }
}

/** Comparable form of a canonical claim. */
function normalizePolicyStatement(statement: string): string {
  return statement.toLowerCase().replace(/\s+/g, " ").replace(/[.?!]+$/g, "").trim();
}

function confidenceRank(confidence: PolicyConfidence): number {
  switch (confidence) {
    case "high":
      return 3;
    case "medium":
      return 2;
    case "low":
      return 1;
  }
}

function minConfidence(confidences: PolicyConfidence[]): PolicyConfidence {
  let lowest: PolicyConfidence = "high";
  for (const confidence of confidences) {
    if (confidenceRank(confidence) < confidenceRank(lowest)) lowest = confidence;
  }
  return lowest;
}

/**
 * Whether two canonical claims in the same policy kind clearly
 * disagree. Equal claims agree, and a vague claim that is a substring
 * of a specific one agrees too: "full refund" beside "full refund
 * within 30 days" is vagueness, not a contradiction. The one
 * exception is polarity: a claim that adds or removes a negation
 * ("refunds" beside "no refunds") disagrees, even though one is a
 * substring of the other. Anything else that differs is a clear
 * disagreement, because the model was told to canonicalize spellings
 * of the same claim to one form.
 */
function policyClaimsAgree(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length === 0 || b.length === 0) return false;
  if (polarityFlipped(a, b)) return false;
  return a.includes(b) || b.includes(a);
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

function toLocation(fact: PolicyFact): ConflictValue["locations"][number] {
  return {
    source: fact.source,
    location: fact.location,
    excerpt: fact.excerpt,
    ref: fact.ref
  };
}

/**
 * Detect every clear policy/offer disagreement across the extracted
 * facts. Pure: no model, no database. Facts group by policy kind;
 * within a kind, claims cluster by agreement (equal, or one a
 * substring of the other, except a polarity flip, which never
 * agrees). More than one cluster is a conflict.
 * Different kinds never compare, so a refund beside a promo is a
 * non-conflict by construction.
 */
export function detectPolicyConflicts(facts: PolicyFact[]): PolicyConflict[] {
  const byKey = new Map<string, PolicyFact[]>();
  for (const fact of facts) {
    const list = byKey.get(fact.factKey) ?? [];
    list.push(fact);
    byKey.set(fact.factKey, list);
  }
  const conflicts: PolicyConflict[] = [];
  for (const [factKey, group] of [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    type Cluster = { members: PolicyFact[]; anchor: PolicyFact };
    const clusters: Cluster[] = [];
    for (const fact of group) {
      const anchor = clusters.find((cluster) =>
        policyClaimsAgree(fact.normalized, cluster.anchor.normalized)
      );
      if (anchor) {
        anchor.members.push(fact);
        continue;
      }
      clusters.push({ members: [fact], anchor: fact });
    }
    if (clusters.length < 2) continue;
    const values: ConflictValue[] = clusters.map((cluster) => {
      const representative = cluster.members[0] as PolicyFact;
      const displayValues: string[] = [];
      for (const member of cluster.members) {
        if (!displayValues.includes(member.statement)) displayValues.push(member.statement);
      }
      return {
        displayValue: representative.statement,
        displayValues,
        normalized: representative.normalized,
        locations: cluster.members.map(toLocation)
      };
    });
    const confidence = minConfidence(group.map((fact) => fact.confidence));
    const first = group[0] as PolicyFact;
    conflicts.push({
      factKey,
      factLabel: first.factLabel,
      kind: "policy" satisfies FactKind,
      values,
      confidence,
      alertable: confidence === POLICY_ALERT_MIN_CONFIDENCE
    });
  }
  return conflicts;
}

/** One text source for policy extraction, e.g. identity.md or one flow step. */
export type PolicySource = {
  source: FactSourceKind;
  location: string;
  ref: ConflictLocationRef;
  text: string;
};

type PolicyExtractFailure = "not_configured" | "generation_failed";

export type PolicyExtractResult =
  | { ok: true; facts: PolicyFact[] }
  | { ok: false; error: PolicyExtractFailure };

export type PolicyExtractDeps = {
  /** Injectable model call (tests). */
  generate?: typeof geminiGenerateTextDetailed;
  /**
   * Abort signal for the model call, from the scan's per-tenant
   * timeout. An aborted call surfaces as generation_failed and the
   * deterministic scan still runs, so a hung tenant cannot stall
   * the fleet sweep.
   */
  signal?: AbortSignal;
};

/** Bounds on what rides into the prompt. */
const POLICY_EXTRACT_MAX_SOURCES = 40;
const POLICY_EXTRACT_SOURCE_TEXT_MAX = 2000;
const POLICY_EXTRACT_MAX_OUTPUT_TOKENS = 8000;
const POLICY_EXTRACT_THINKING_LEVEL = "low" as const;
/** A canonical claim longer than this is dropped as unparseable noise. */
const POLICY_STATEMENT_MAX = 200;

const POLICY_SYSTEM_PROMPT = [
  "You extract refund, cancellation, guarantee, and promotion policies",
  "from a business's own records, so the business can be asked when two",
  "records disagree.",
  "",
  "Reply with JSON only, in this exact shape:",
  '{ "facts": [{ "kind": "<refund|cancellation|guarantee|promo>",',
  '  "statement": "<one short canonical claim>",',
  '  "confidence": "<high|medium|low>", "sourceIndex": <number> }] }',
  "",
  "Rules:",
  "- Extract ONLY an explicit policy or offer the text plainly states.",
  "  Never infer, never guess, never combine two sentences into one claim.",
  "- Canonicalize each claim: lowercase words, digits for numbers, one",
  "  short phrase (e.g. \"full refund within 30 days\", \"no refunds\",",
  "  \"20% off first month\"). Two spellings of the same claim must come",
  "  back as the SAME statement.",
  "- A price, a fee, hours, a phone number, or an address is NOT a",
  "  policy: do not extract it. \"$100/week\" beside \"$30/day\" is two",
  "  different facts, not a policy disagreement.",
  "- A refund statement and a promotion are different families: extract",
  "  both, never compare them.",
  "- confidence is high only when the text states the claim plainly and",
  "  completely. When the wording is vague, hedged, or could mean two",
  "  things, use medium or low. When unsure whether a claim exists at",
  "  all, extract nothing for it.",
  "- sourceIndex is the 0-based index of the source the claim came from.",
  NO_EM_DASH_PROMPT_LINE
].join("\n");

const policyResponseSchema = z.object({
  facts: z
    .array(
      z.object({
        kind: z.string(),
        statement: z.string(),
        confidence: z.string(),
        sourceIndex: z.number().int()
      })
    )
    .max(100)
});

function buildUserText(sources: PolicySource[]): string {
  return sources
    .map((source, i) => `Source ${i} (${source.location}):\n${source.text}`)
    .join("\n\n");
}

function isPolicyKind(value: string): value is PolicyKind {
  return POLICY_KINDS.has(value);
}

function isPolicyConfidence(value: string): value is PolicyConfidence {
  return POLICY_CONFIDENCES.has(value);
}

/**
 * Extract structured policy/offer facts from the scan's sources via
 * the model, then clamp every fact in code: the kind must be one of
 * the four families, the statement short and non-empty, the confidence
 * one of the three levels, and the source index in range. Anything
 * else is dropped, never stored. An empty fact list is a normal
 * answer ("no policies stated"), not a failure.
 */
export async function extractPolicyFacts(
  businessId: string,
  sources: PolicySource[],
  deps: PolicyExtractDeps = {}
): Promise<PolicyExtractResult> {
  /* c8 ignore next -- production default; tests inject */
  const generate = deps.generate ?? geminiGenerateTextDetailed;
  const apiKey = process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY ?? "";
  if (!apiKey) return { ok: false, error: "not_configured" };
  const model = flowCompileModel();
  const bounded = sources.slice(0, POLICY_EXTRACT_MAX_SOURCES).map((source) => ({
    ...source,
    text: source.text.slice(0, POLICY_EXTRACT_SOURCE_TEXT_MAX)
  }));
  if (bounded.length === 0) return { ok: true, facts: [] };
  const userText = buildUserText(bounded);

  let raw: string;
  let usage: GeminiUsage | null;
  try {
    ({ text: raw, usage } = await generate({
      apiKey,
      model,
      systemInstruction: POLICY_SYSTEM_PROMPT,
      userText,
      temperature: 0,
      maxOutputTokens: POLICY_EXTRACT_MAX_OUTPUT_TOKENS,
      responseMimeType: "application/json",
      thinkingLevel: POLICY_EXTRACT_THINKING_LEVEL,
      signal: deps.signal
    }));
  } catch (err) {
    // Empty replies (thinking-only output) are still billed; meter them
    // before surfacing the failure, same as demo-suggest.
    if (err instanceof GeminiEmptyError) {
      await meterGeminiSpendForBusiness({
        businessId,
        model,
        surface: "knowledge_policy_extract",
        usage: err.usage,
        inputChars: POLICY_SYSTEM_PROMPT.length + userText.length,
        outputChars: 0
      });
    }
    logger.warn("knowledge-policy-extract: generation failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { ok: false, error: "generation_failed" };
  }
  await meterGeminiSpendForBusiness({
    businessId,
    model,
    surface: "knowledge_policy_extract",
    usage,
    inputChars: POLICY_SYSTEM_PROMPT.length + userText.length,
    outputChars: raw.length
  });

  let parsed: z.infer<typeof policyResponseSchema>;
  try {
    parsed = policyResponseSchema.parse(JSON.parse(raw));
  } catch {
    logger.warn("knowledge-policy-extract: unparseable model reply", { businessId });
    return { ok: false, error: "generation_failed" };
  }

  // The clamps. A fact survives only when its kind, statement,
  // confidence, and source all check out in code, not just in prose.
  const facts: PolicyFact[] = [];
  const seen = new Set<string>();
  for (const rawFact of parsed.facts) {
    if (!isPolicyKind(rawFact.kind)) continue;
    if (!isPolicyConfidence(rawFact.confidence)) continue;
    const statement = rawFact.statement.trim().replace(/\s+/g, " ");
    if (statement.length === 0 || statement.length > POLICY_STATEMENT_MAX) continue;
    const source = bounded[rawFact.sourceIndex];
    if (!source) continue;
    const normalized = normalizePolicyStatement(statement);
    const dedupeKey = `${policyFactKey(rawFact.kind)}|${normalized}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    facts.push({
      kind: rawFact.kind,
      factKey: policyFactKey(rawFact.kind),
      factLabel: policyFactLabel(rawFact.kind),
      statement,
      normalized,
      confidence: rawFact.confidence,
      source: source.source,
      location: source.location,
      excerpt: statement,
      ref: source.ref
    });
  }
  return { ok: true, facts };
}
