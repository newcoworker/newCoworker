/**
 * Do-not-contact classifier. One Gemini JSON call, same client the call
 * summaries use, metered on the tenant's shared AI budget.
 *
 * Conservative by construction: a model failure, an empty transcript, or a
 * "true" with no verbatim quote is not a match. We would rather miss a
 * polite "stop calling me" until the next message than cancel follow-ups
 * for "stop, I'll call you back".
 */

import {
  GeminiEmptyError,
  geminiGenerateTextDetailed
} from "@/lib/gemini-generate-content";
import { meterGeminiSpendForBusiness } from "@/lib/billing/ai-spend-meter";
import {
  DO_NOT_CONTACT_SYSTEM_INSTRUCTION,
  type DoNotContactDecision,
  clampForDoNotContact,
  parseDoNotContactDecision
} from "../../../supabase/functions/_shared/do_not_contact";

/**
 * Default model; override with GEMINI_DO_NOT_CONTACT_MODEL.
 * gemini-3.5-flash-lite: the same small JSON model the call summary uses.
 */
export const DO_NOT_CONTACT_DEFAULT_MODEL = "gemini-3.5-flash-lite";

const GEMINI_TIMEOUT_MS = 8_000;

export type ClassifyDoNotContactResult =
  | { ok: true; decision: DoNotContactDecision }
  | { ok: false; reason: "empty" | "model_failed" };

export async function classifyDoNotContact(
  input: { text: string; businessId: string },
  deps: {
    generate?: typeof geminiGenerateTextDetailed;
    meter?: typeof meterGeminiSpendForBusiness;
    apiKey?: string | null;
    model?: string;
  } = {}
): Promise<ClassifyDoNotContactResult> {
  const text = input.text.trim();
  if (!text) return { ok: false, reason: "empty" };

  const generate = deps.generate ?? geminiGenerateTextDetailed;
  const meter = deps.meter ?? meterGeminiSpendForBusiness;
  const apiKey = deps.apiKey !== undefined ? deps.apiKey : process.env.GEMINI_API_KEY;
  if (!apiKey) return { ok: false, reason: "model_failed" };

  const configured = deps.model ?? process.env.GEMINI_DO_NOT_CONTACT_MODEL;
  const model =
    configured && configured.trim().length > 0
      ? configured.trim()
      : DO_NOT_CONTACT_DEFAULT_MODEL;
  const userText = clampForDoNotContact(text);

  let raw: string;
  let usage: Awaited<ReturnType<typeof geminiGenerateTextDetailed>>["usage"] = null;
  try {
    const res = await generate({
      apiKey,
      model,
      systemInstruction: DO_NOT_CONTACT_SYSTEM_INSTRUCTION,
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
        surface: "do_not_contact",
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
    surface: "do_not_contact",
    usage,
    inputChars: userText.length,
    outputChars: raw.length
  });
  return { ok: true, decision: parseDoNotContactDecision(raw) };
}
