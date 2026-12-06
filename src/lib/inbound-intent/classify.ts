/**
 * Inbound intent classifier. One Gemini JSON call, same client the
 * do-not-contact classifier uses, metered on the tenant's shared AI
 * budget, same model gemini-3.5-flash-lite. No production model switch.
 *
 * Conservative by construction: a model failure, an empty text, or an
 * unparseable verdict is not a decision. The caller (decideInboundIntent)
 * falls back to the deterministic fast path and the regex explicit-stop
 * rules instead of acting on a missing verdict.
 */

import {
  GeminiEmptyError,
  geminiGenerateTextDetailed
} from "@/lib/gemini-generate-content";
import { meterGeminiSpendForBusiness } from "@/lib/billing/ai-spend-meter";
import {
  INBOUND_INTENT_SYSTEM_INSTRUCTION,
  clampForInboundIntent,
  parseInboundIntentDecision,
  type ClassifiedInboundIntent,
  type InboundIntentDecision
} from "../../../supabase/functions/_shared/inbound_intent";

/**
 * Default model; override with GEMINI_INBOUND_INTENT_MODEL.
 * gemini-3.5-flash-lite: the same small JSON model the call summary and
 * the do-not-contact classifier use.
 */
const INBOUND_INTENT_DEFAULT_MODEL = "gemini-3.5-flash-lite";

const GEMINI_TIMEOUT_MS = 8_000;

export async function classifyInboundIntent(
  input: { text: string; businessId: string },
  deps: {
    generate?: typeof geminiGenerateTextDetailed;
    meter?: typeof meterGeminiSpendForBusiness;
    apiKey?: string | null;
    model?: string;
  } = {}
): Promise<ClassifiedInboundIntent> {
  const text = input.text.trim();
  if (!text) return { ok: false, reason: "empty" };

  const generate = deps.generate ?? geminiGenerateTextDetailed;
  const meter = deps.meter ?? meterGeminiSpendForBusiness;
  const apiKey = deps.apiKey !== undefined ? deps.apiKey : process.env.GEMINI_API_KEY;
  if (!apiKey) return { ok: false, reason: "model_failed" };

  const configured = deps.model ?? process.env.GEMINI_INBOUND_INTENT_MODEL;
  const model =
    configured && configured.trim().length > 0
      ? configured.trim()
      : INBOUND_INTENT_DEFAULT_MODEL;
  const userText = clampForInboundIntent(text);

  let raw: string;
  let usage: Awaited<ReturnType<typeof geminiGenerateTextDetailed>>["usage"] = null;
  try {
    const res = await generate({
      apiKey,
      model,
      systemInstruction: INBOUND_INTENT_SYSTEM_INSTRUCTION,
      userText,
      temperature: 0,
      maxOutputTokens: 200,
      responseMimeType: "application/json",
      thinkingLevel: "minimal",
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS)
    });
    raw = res.text;
    usage = res.usage;
  } catch (err) {
    if (err instanceof GeminiEmptyError) {
      await meter({
        businessId: input.businessId,
        model,
        surface: "inbound_intent",
        usage: err.usage,
        inputChars: userText.length,
        outputChars: 0
      });
    }
    return { ok: false, reason: "model_failed" };
  }

  await meter({
    businessId: input.businessId,
    model,
    surface: "inbound_intent",
    usage,
    inputChars: userText.length,
    outputChars: raw.length
  });
  // An unparseable verdict is "other" with zero confidence, never a match:
  // the caller treats it as unsure and falls back to the deterministic rules.
  const decision: InboundIntentDecision = parseInboundIntentDecision(raw) ?? {
    intent: "other",
    confidence: 0,
    quote: null
  };
  return { ok: true, decision };
}
