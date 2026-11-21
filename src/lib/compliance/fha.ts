const FORBIDDEN_TERMS = [
  "race",
  "color",
  "religion",
  "sex",
  "familial status",
  "disability",
  "national origin"
];

/**
 * Business types subject to Fair Housing Act guardrails. Real estate and
 * mortgage lending both fall under FHA, so they share the housing-specific
 * compliance prompt; every other industry gets the generic guardrail.
 */
const FHA_BUSINESS_TYPES = new Set(["real_estate", "mortgage_brokerage"]);

export function isFhaBusinessType(businessType?: string | null): boolean {
  return businessType != null && FHA_BUSINESS_TYPES.has(businessType);
}

export function hasFhaRisk(text: string): boolean {
  const normalized = text.toLowerCase();
  return FORBIDDEN_TERMS.some((term) => normalized.includes(term));
}

/**
 * Fair Housing / real-estate compliance language, as (label, pattern) pairs.
 * Deliberately narrower than {@link hasFhaRisk}: a single forbidden-term
 * word ("color", "sex") appears in ordinary business copy, but these phrases
 * only show up when housing compliance text was written or pasted in. The
 * label is what the tenant health check shows, so it names the language,
 * not the rule that matched it.
 *
 * Two phrases are narrower than they first look. Bare "steering" also
 * shows up in auto, marine and HR copy (power steering, steering cables,
 * steering committees), so steering only counts with a housing object, a
 * racial qualifier, or the "based on protected classes" compliance
 * sentence. "Reasonable accommodation" is standard ADA and HR language,
 * so on its own it is not a housing signal and is left out entirely.
 */
const FAIR_HOUSING_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: "Fair Housing", pattern: /\bfair housing\b/i },
  { label: "protected class", pattern: /\bprotected classes?\b/i },
  { label: "familial status", pattern: /\bfamilial status\b/i },
  {
    label: "steering",
    pattern:
      /\b(?:racial steering|steer(?:s|ing)? (?:buyers?|renters?|home ?buyers?|clients?|tenants?|families|homeowners?)|steer(?:s|ing)? based on protected class(?:es)?)\b/i
  },
  { label: "redlining", pattern: /\bredlining\b/i },
  { label: "equal housing", pattern: /\bequal housing\b/i },
  { label: "housing discrimination", pattern: /\bhousing discrimination\b/i },
  { label: "blockbusting", pattern: /\bblockbusting\b/i }
];

/**
 * The Fair Housing phrases present in `text`, in canonical order, each at
 * most once. Empty when the text carries none of them.
 */
export function findFairHousingLanguage(text: string): string[] {
  return FAIR_HOUSING_PATTERNS.filter(({ pattern }) => pattern.test(text)).map(
    ({ label }) => label
  );
}

export type FairHousingFlag = {
  /** Distinct Fair Housing phrases found, in canonical order. */
  matchedPhrases: string[];
  /** Which vault texts carry the language: soul.md, knowledge, or both. */
  sources: Array<"soul" | "knowledge">;
};

/**
 * Flag Fair Housing or real-estate compliance language in the soul or
 * knowledge of a tenant whose industry is NOT housing or real estate.
 * Housing tenants keep their guardrails, so they never flag; everyone else
 * carrying this language either copied it from a housing tenant's soul or
 * has the wrong industry on file, and both are worth a human look. Returns
 * null when there is nothing to flag.
 */
export function checkTenantFairHousingFlag(args: {
  businessType?: string | null;
  soulMd?: string | null;
  knowledgeMd?: string | null;
}): FairHousingFlag | null {
  if (isFhaBusinessType(args.businessType)) return null;
  const soulMatches = findFairHousingLanguage(args.soulMd ?? "");
  const knowledgeMatches = findFairHousingLanguage(args.knowledgeMd ?? "");
  const matchedPhrases = [...new Set([...soulMatches, ...knowledgeMatches])];
  if (matchedPhrases.length === 0) return null;
  const sources: Array<"soul" | "knowledge"> = [];
  if (soulMatches.length > 0) sources.push("soul");
  if (knowledgeMatches.length > 0) sources.push("knowledge");
  return { matchedPhrases, sources };
}

/**
 * Compliance guardrail injected into the agent's system prompt. Housing
 * business types (see {@link FHA_BUSINESS_TYPES}) keep the Fair Housing Act
 * guardrail verbatim; all other industries, and unknown/undefined types,
 * get an industry-neutral legal/ethical guardrail.
 */
export function buildComplianceSystemPrompt(businessType?: string | null): string {
  if (isFhaBusinessType(businessType)) {
    return [
      "Follow Fair Housing Act guardrails at all times.",
      "Never discriminate or steer based on protected classes.",
      "Escalate uncertain scenarios to the business owner.",
      "Keep responses factual, neutral, and professional."
    ].join(" ");
  }
  return [
    "Follow the legal and ethical guardrails that apply to your industry at all times.",
    "Never discriminate against or harass anyone, and do not make promises the business has not authorized.",
    "Escalate uncertain or sensitive scenarios to the business owner.",
    "Keep responses factual, neutral, and professional."
  ].join(" ");
}
