/**
 * Which thinking field a Gemini model accepts, and which sampling fields
 * upcoming models will reject.
 *
 * Google's Oct 2026 notice: requests that include `thinkingBudget`,
 * `temperature`, `topP`, or `topK` keep working on current models and will
 * fail on upcoming ones. Gemini 3 speaks `thinkingLevel`. Gemini 2.5 and
 * older speak `thinkingBudget` and reject `thinkingLevel`.
 *
 * Budget to level follows Google's cookbook migration table:
 *   0                         → minimal
 *   a low budget (1024)       → low
 *   a medium budget (4096-8192) → medium
 *   the maximum, or dynamic (-1) → high
 * The inverse, when a caller names a level and the model is 2.5:
 *   minimal → 0, low → 1024, medium → 8192, high → 24576.
 *
 * Callers keep passing a level. This helper picks the wire field. A raw
 * numeric budget on a 3.x model is mapped to a level and the number is
 * not sent. Never both fields.
 */

export type GeminiThinkingLevel = "minimal" | "low" | "medium" | "high";

const THINKING_LEVELS: readonly GeminiThinkingLevel[] = ["minimal", "low", "medium", "high"];

/** Inverse of {@link thinkingLevelForBudget}. 24576 is the 2.5 Flash maximum. */
export const THINKING_BUDGET_BY_LEVEL: Record<GeminiThinkingLevel, number> = {
  minimal: 0,
  low: 1024,
  medium: 8192,
  high: 24576
};

export function isGeminiThinkingLevel(value: string): value is GeminiThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value);
}

/**
 * Major version from a model id (`gemini-3.5-flash-lite` → 3,
 * `models/gemini-2.5-flash` → 2). Null when the id is not `gemini-<digit>`.
 */
export function geminiModelMajor(model: string): number | null {
  const id = model.trim().replace(/^models\//i, "");
  const match = /^gemini-(\d+)/i.exec(id);
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isFinite(major) ? major : null;
}

/** Gemini 3 and newer take `thinkingLevel`. 2.5 and older take `thinkingBudget`. */
export function geminiUsesThinkingLevel(model: string): boolean {
  const major = geminiModelMajor(model);
  return major !== null && major >= 3;
}

/**
 * Map a numeric thinking budget onto a level. Dynamic (-1) and any other
 * negative budget are "high" (the cookbook's maximum-or-dynamic row).
 * Non-finite values return null.
 *
 * Lockstep copy: `thinkingLevelForBudget` in `vps/llm-router/src/routing.js`
 * (the router cannot import this module). Keep the cutoffs identical.
 */
export function thinkingLevelForBudget(budget: number): GeminiThinkingLevel | null {
  if (typeof budget !== "number" || !Number.isFinite(budget)) return null;
  if (budget < 0) return "high";
  if (budget === 0) return "minimal";
  if (budget <= 1024) return "low";
  if (budget <= 8192) return "medium";
  return "high";
}

export type GeminiTextGenerationConfigInput = {
  model: string;
  maxOutputTokens?: number;
  responseMimeType?: string;
  /**
   * Sent only for Gemini 2.5 and older (and for ids that are not
   * `gemini-<digit>`, which keep the historical client default of 0.2).
   * Gemini 3 and newer omit it: Google's default is what those models,
   * and the upcoming ones, are tuned for. Pass `null` to omit it on 2.5
   * as well.
   */
  temperature?: number | null;
  /**
   * Desired reasoning. On Gemini 3 this is `thinkingConfig.thinkingLevel`.
   * On Gemini 2.5 it is mapped to `thinkingConfig.thinkingBudget`.
   */
  thinkingLevel?: GeminiThinkingLevel | null;
  /**
   * A legacy numeric budget. On Gemini 2.5 it is sent as-is when no level
   * was named. On Gemini 3 it is mapped with {@link thinkingLevelForBudget}
   * and the number is not sent.
   */
  thinkingBudget?: number | null;
};

function resolvedLevel(input: GeminiTextGenerationConfigInput): GeminiThinkingLevel | undefined {
  if (input.thinkingLevel && isGeminiThinkingLevel(input.thinkingLevel)) {
    return input.thinkingLevel;
  }
  if (typeof input.thinkingBudget === "number") {
    return thinkingLevelForBudget(input.thinkingBudget) ?? undefined;
  }
  return undefined;
}

/**
 * `generationConfig` for one generateContent call. Gemini 3+ bodies have
 * no `temperature`, `topP`, `topK`, or `thinkingBudget`. Gemini 2.5 bodies
 * that were given a level carry `thinkingBudget` instead of `thinkingLevel`.
 */
export function geminiTextGenerationConfig(
  input: GeminiTextGenerationConfigInput
): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  if (input.maxOutputTokens !== undefined) config.maxOutputTokens = input.maxOutputTokens;
  if (input.responseMimeType) config.responseMimeType = input.responseMimeType;

  const useLevel = geminiUsesThinkingLevel(input.model);
  if (!useLevel && input.temperature !== null) {
    config.temperature = input.temperature ?? 0.2;
  }

  const level = resolvedLevel(input);
  if (!level) return config;

  if (useLevel) {
    config.thinkingConfig = { thinkingLevel: level };
    return config;
  }

  // 2.5 and older. A caller that passed a raw budget (and no level) keeps
  // that number. A level is mapped. thinkingLevel is never sent.
  const rawBudgetOnly =
    !input.thinkingLevel &&
    typeof input.thinkingBudget === "number" &&
    Number.isFinite(input.thinkingBudget);
  config.thinkingConfig = {
    thinkingBudget: rawBudgetOnly ? input.thinkingBudget : THINKING_BUDGET_BY_LEVEL[level]
  };
  return config;
}
