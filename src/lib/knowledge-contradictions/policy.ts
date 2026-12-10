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
 *   - A conversation rule is not a customer-facing policy, and a
 *     promotional reward is not a refund. Code drops both after the
 *     model replies, so a mislabel cannot become a conflict: "never
 *     offer or discuss refunds", "don't mention refunds", and
 *     "escalate refund requests to the owner" are coworker
 *     instructions, and "$50 back completion reward" is a promo.
 *     "No refunds" beside "full refund within 30 days" still
 *     conflicts. "We do not offer refunds" stays a refund policy.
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
  "- An instruction to the AI coworker about what it may say is NOT a",
  "  customer-facing policy. Do not extract it. These are not refund",
  "  policies: \"never offer or discuss refunds\", \"don't mention refunds\",",
  "  \"escalate refund requests to the owner\". \"No refunds\" and",
  "  \"we do not offer refunds\" ARE refund policies: they state what",
  "  the customer gets, so extract them.",
  "- A promotional reward is NOT a refund policy. Do not label it",
  "  refund. Completion rewards, cashback promos, challenge rewards,",
  "  referral bonuses, rebates, and gift cards are promotions when the",
  "  text offers them (for example \"$50 back completion reward\") and",
  "  the sentence does not state a refund. A sentence that states a",
  "  refund, including a refund paid as a gift card, is a refund policy.",
  "  A refund policy says whether purchase money comes back, such as",
  "  \"no refunds\" or \"full refund within 30 days\".",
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
 * Fold the text the filter compares: lowercase, curly apostrophes
 * (iOS and macOS) to the ASCII one, whitespace collapsed. The same
 * folds grounding uses, so a guardrail the model copied and the
 * sentence it was copied from compare the same way.
 */
function policyFilterText(text: string): string {
  return text.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ");
}

/**
 * A speech instruction to the coworker, immediately after the
 * "never" / "don't" / "do not". The verb has to sit next to that
 * word: "never offer or discuss refunds" and "don't mention refunds"
 * are rules about what the coworker may say. "We do not offer
 * refunds" is a policy, and a later "mention" in the same sentence
 * ("we do not offer refunds to customers who mention a change of
 * mind") must not pull the policy down with it.
 */
const BEHAVIOR_SPEECH =
  /\b(?:never|do not|don't|dont|must not|should not|cannot|can't|cant|avoid|refrain(?:\s+from)?|not allowed to|not to)\s+(?:(?:ever|also|just)\s+)?(?:offer or discuss|discuss\w*|mention\w*|talk about|bring up)\b/;

/** "Escalate refund requests to the owner": a handoff, not a policy. */
const BEHAVIOR_ESCALATION =
  /\b(?:escalat\w*|hand off|hand-off|handoff)\b[^.]{0,80}\b(?:owner|manager|human|staff)\b/;

function isAgentBehaviorGuardrail(text: string): boolean {
  const normalized = policyFilterText(text);
  if (BEHAVIOR_SPEECH.test(normalized)) return true; // pragma: allowlist secret
  if (BEHAVIOR_ESCALATION.test(normalized)) return true; // pragma: allowlist secret
  return false;
}

/**
 * Commas, semicolons, and "and" / "but" start a new clause. A period
 * already split the span in groundingSentence, so this is how a
 * policy and a handoff share one sentence.
 */
function splitPolicyClauses(text: string): string[] {
  return text
    .split(/[,;]|\s+and\s+|\s+but\s+/i)
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/**
 * A customer-facing term, as opposed to the word "refund" inside an
 * instruction. "Escalate refund requests to the owner" has "refund"
 * and is still only a handoff. "Full refund within 30 days" and
 * "we do not offer refunds" state what the customer gets.
 */
function statesCustomerPolicyTerm(text: string): boolean {
  const normalized = policyFilterText(text).replace(/-/g, "");
  if (/\b(?:no refunds?|full refund|partial refund|nonrefundable)\b/.test(normalized)) return true; // pragma: allowlist secret
  if (/\b(?:do not offer|don't offer|dont offer)\s+refunds?\b/.test(normalized)) return true; // pragma: allowlist secret
  if (/\brefunds?\b[^.]{0,40}\bwithin\b|\bwithin\b[^.]{0,20}\b\d+\b[^.]{0,20}\brefunds?\b/.test(normalized)) return true; // pragma: allowlist secret
  if (/\b(?:free cancellation|no cancellations?|satisfaction guaranteed|no guarantee)\b/.test(normalized)) return true; // pragma: allowlist secret
  return false;
}

/** A guardrail with no customer-facing term in it. */
function isPureGuardrail(text: string): boolean {
  if (!isAgentBehaviorGuardrail(text)) return false;
  if (statesCustomerPolicyTerm(text)) return false;
  return true; // pragma: allowlist secret
}

/**
 * A promotional payout, not a refund of a purchase. Completion
 * rewards, cashback, challenge rewards, referral bonuses, rebates,
 * and gift cards stay out of the refund family. "$50 back" on its
 * own can be a refund ("you get $50 back"), so the amount has to sit
 * next to reward, bonus, challenge, completion, promo, or referral.
 * "complete" and "completely" do not count: "you get $50 back once
 * the repair is completely finished" is the refund itself.
 */
const PROMO_REWARD =
  /\b(?:completion rewards?|challenge rewards?|referral bonuses|referral bonus|cashback|cash-back|cash back|gift cards?|rebates?)\b|\bcomplet\w+\b[^.]{0,40}\b(?:reward|bonus|challenge)\b|\b(?:reward|bonus)\b[^.]{0,40}\bcomplet\w+\b|\$\s*\d[\d,]*(?:\.\d+)?\s+back\b[^.]{0,50}\b(?:reward|bonus|completion|challenge|promo|referral)\b/;

function isPromotionalReward(text: string): boolean {
  return PROMO_REWARD.test(policyFilterText(text));
}

/** The sentence states a refund entitlement, not merely "back". */
function statesRefundEntitlement(text: string): boolean {
  const normalized = policyFilterText(text).replace(/-/g, "");
  return /\b(?:refunds?|refunded|refundable|nonrefundable)\b/.test(normalized);
}

/**
 * Whether the model labeled something as a policy that is not one.
 * Guardrails drop for every kind. Promotional rewards drop only from
 * the refund family, so a real promotion can still be a promo fact.
 * A reward sentence that also states a refund ("refunds are issued
 * as a gift card", "full refund within 30 days, plus a $50
 * completion reward") keeps the refund and drops a claim that is
 * only the reward. The grounded sentence is the source of truth: a
 * model that renames "never offer or discuss refunds" to "no
 * refunds" still drops, because that sentence is only the
 * guardrail. A policy clause beside a handoff stays: "full refund
 * within 30 days; escalate refund requests to the owner" is the
 * refund, and so is "full refund within 30 days if you hand off
 * the receipt to the owner". A speech rule rewritten as "no
 * refunds" still drops when that claim only grounds in the
 * instruction, even if another clause in the same sentence states
 * a real refund.
 */
function dropGuardrailClaim(statement: string, span: string): boolean {
  if (isPureGuardrail(statement)) return true; // pragma: allowlist secret
  if (!isAgentBehaviorGuardrail(span)) return false;
  // Keep the claim only when it grounds in a clause that states the
  // policy. A pure instruction does not count, including when a
  // different clause of the same sentence states a real refund.
  // A single clause can do both: "full refund within 30 days if you
  // hand off the receipt to the owner" states the policy and names
  // a handoff, so it is not a pure instruction.
  const groundsInPolicy = splitPolicyClauses(span).some((clause) => {
    if (groundingSentence(statement, clause) === undefined) return false;
    return !isPureGuardrail(clause);
  });
  return !groundsInPolicy;
}

function dropMisclassifiedPolicy(kind: PolicyKind, statement: string, span: string): boolean {
  if (dropGuardrailClaim(statement, span)) return true; // pragma: allowlist secret
  if (kind !== "refund") return false;
  if (isPromotionalReward(span) && !statesRefundEntitlement(span)) return true; // pragma: allowlist secret
  if (isPromotionalReward(statement) && !statesRefundEntitlement(statement)) return true; // pragma: allowlist secret
  return false;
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
  // A conversation rule, or a promotional reward the model labeled as
  // a refund, is dropped here too. The prompt asks the model to skip
  // them, and this filter makes that skip deterministic.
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
    if (dropMisclassifiedPolicy(rawFact.kind, statement, span)) continue;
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
