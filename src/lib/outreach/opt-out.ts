/**
 * AI backup for an outreach opt-out the keyword list did not catch.
 *
 * The keyword check is the one that must never miss "take me off your list".
 * This call only runs when that check said no and the row is still `sent`,
 * so a paraphrase ("please lose my address") still suppresses, and a
 * re-read of a reply we already recorded does not bill Gemini again.
 *
 * No key, a model failure, or anything other than a strict true is a no:
 * the reply is still recorded, and a lukewarm "not interested" stays a
 * reply rather than a permanent suppression.
 */

import { geminiGenerateTextDetailed } from "@/lib/gemini-generate-content";
import { meterGeminiSpendForBusiness } from "@/lib/billing/ai-spend-meter";
import {
  NO_EM_DASH_PROMPT_LINE,
  US_SPELLING_PROMPT_LINE
} from "../../../supabase/functions/_shared/sms_prompt_lines";
import { topReplyText } from "./compliance";

/** Same small JSON model the pitch polish and the do-not-contact check use. */
const OUTREACH_OPT_OUT_MODEL = "gemini-3.5-flash-lite";

const OPT_OUT_INSTRUCTION = [
  "You decide whether the email reply below asks to stop receiving outreach.",
  "Count it as an opt-out when they ask to be removed, unsubscribed, or left alone,",
  "including phrases like take me off your list, stop emailing, or not interested, remove.",
  "Do not count a bare not interested, a no thanks, or a question as an opt-out.",
  "Someone who is not interested in one part but asks about another is not an opt-out.",
  "Read only the reply above any quoted history.",
  'Return ONLY JSON of the form {"opt_out": true} or {"opt_out": false}.',
  NO_EM_DASH_PROMPT_LINE,
  US_SPELLING_PROMPT_LINE
].join(" ");

export type ClassifyOutreachOptOutDeps = {
  apiKey?: string;
  generate?: typeof geminiGenerateTextDetailed;
  meter?: typeof meterGeminiSpendForBusiness;
  model?: string;
};

/** True only when the model returns a strict boolean true. Failures are false. */
export async function classifyOutreachOptOut(
  businessId: string,
  replyText: string,
  deps: ClassifyOutreachOptOutDeps = {}
): Promise<boolean> {
  const text = topReplyText(replyText).trim();
  if (!text) return false;
  const apiKey =
    deps.apiKey !== undefined
      ? deps.apiKey
      : (process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY ?? "");
  if (!apiKey) return false;
  const generate = deps.generate ?? geminiGenerateTextDetailed;
  const meter = deps.meter ?? meterGeminiSpendForBusiness;
  const model = resolvedOptOutModel(deps.model);
  try {
    const result = await generate({
      apiKey,
      model,
      systemInstruction: OPT_OUT_INSTRUCTION,
      userText: text.slice(0, 4000),
      temperature: 0,
      maxOutputTokens: 80,
      responseMimeType: "application/json",
      thinkingLevel: "minimal"
    });
    await meter({
      businessId,
      model,
      surface: "outreach_opt_out",
      usage: result.usage,
      inputChars: text.length,
      outputChars: result.text.length
    }).catch(() => {});
    return parseOptOutFlag(result.text);
  } catch {
    return false;
  }
}

/** Blank argument falls through to the env pin, then the deploy default. */
function resolvedOptOutModel(explicit: string | undefined): string {
  const fromArg = (explicit ?? "").trim();
  if (fromArg) return fromArg;
  const fromEnv = (process.env.OUTREACH_OPT_OUT_MODEL ?? "").trim();
  return fromEnv || OUTREACH_OPT_OUT_MODEL;
}

function parseOptOutFlag(raw: string): boolean {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return false;
  try {
    const obj = JSON.parse(match[0]) as { opt_out?: unknown };
    return obj.opt_out === true;
  } catch {
    return false;
  }
}
