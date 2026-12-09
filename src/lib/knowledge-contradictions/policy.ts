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
import { factValuesAgree, groundingSentence, spanHash, MAX_CONFLICT_VALUES, type ConflictValue, type DetectedConflict } from "./detect";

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
  /** Content hash of the excerpt, the verbatim span the claim was grounded in. */
  spanHash?: string;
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

const OFFER_STOP = new Set([
  "a", "an", "the", "to", "of", "for", "and", "or", "in", "on", "with",
  "within", "per", "all", "our", "your", "its", "their"
]);
const OFFER_NEGATION = new Set(["no", "not", "never", "without", "none", "non"]);

/**
 * The specific offer, with numbers and negation removed, so "20% off
 * first month" and "10% off first month" share a group while "clinic
 * 10-day trial" and "$50 back holiday head start" do not. Refunds,
 * cancellations, and guarantees stay one family per kind: a polarity
 * flip has to be able to meet its opposite.
 */
function offerSignature(statement: string): string {
  const words = statement
    .toLowerCase()
    .replace(/n't\b/g, " not")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .flatMap((word) => (word.startsWith("non") && word.length > 3 ? [word.slice(3)] : [word]))
    .filter((word) => word !== "" && !OFFER_STOP.has(word) && !OFFER_NEGATION.has(word) && !/^\d+$/.test(word));
  return [...new Set(words)].sort().join(" ");
}

function policyGroupKey(fact: PolicyFact): string {
  if (fact.kind !== "promo") return fact.factKey;
  const signature = offerSignature(fact.normalized);
  return signature === "" ? fact.factKey : `${fact.factKey}:${signature}`;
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

function toLocation(fact: PolicyFact): ConflictValue["locations"][number] {
  return {
    source: fact.source,
    location: fact.location,
    excerpt: fact.excerpt,
    ...(fact.spanHash ? { spanHash: fact.spanHash } : {}),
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
    const groupKey = policyGroupKey(fact);
    const list = byKey.get(groupKey) ?? [];
    list.push(fact);
    byKey.set(groupKey, list);
  }
  const conflicts: PolicyConflict[] = [];
  for (const [, group] of [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    type Cluster = { members: PolicyFact[]; anchor: PolicyFact };
    const clusters: Cluster[] = [];
    for (const fact of group) {
      const anchor = clusters.find((cluster) =>
        factValuesAgree(
          { kind: "policy", normalized: fact.normalized },
          { kind: "policy", normalized: cluster.anchor.normalized }
        )
      );
      if (anchor) {
        anchor.members.push(fact);
        continue;
      }
      clusters.push({ members: [fact], anchor: fact });
    }
    if (clusters.length < 2) continue;
    const places = new Set(group.map((fact) => `${fact.source}|${fact.location}`));
    if (places.size < 2) continue;
    if (clusters.length > MAX_CONFLICT_VALUES) {
      logger.warn("knowledge-contradiction: policy conflict dropped, too many values", {
        factKey: group[0]?.factKey,
        values: clusters.length
      });
      continue;
    }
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
      factKey: first.factKey,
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
    // The span: the verbatim sentence in the source that states the
    // claim. A model claim is a canonicalization, not source text, so
    // storing it as the excerpt leaves resolve with nothing it can
    // find in the live text: the confirm rolls back and the conflict
    // and its hold-off stay open forever. A claim no sentence grounds
    // is dropped: an ungroundable fact would only ever produce an
    // unresolvable row.
    const span = groundingSentence(statement, source.text);
    if (!span) continue;
    // Dedupe per source: the same claim stated by two sources is two
    // locations of one conflict, and dropping the second leaves a
    // live spot the resolve never rewrites. A claim repeated within
    // one source still dedupes.
    const dedupeKey = `${rawFact.sourceIndex}|${policyFactKey(rawFact.kind)}|${normalized}`;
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
      excerpt: span,
      spanHash: spanHash(span),
      ref: source.ref
    });
  }
  return { ok: true, facts };
}
