import { describe, expect, it } from "vitest";
import { geminiGenerateTextDetailed } from "@/lib/gemini-generate-content";
import {
  WARM_CALL_LEAD_REWRITE_MAX_OUTPUT_TOKENS,
  WARM_CALL_LEAD_REWRITE_THINKING_LEVEL,
  acceptWarmCallLeadFollowUp,
  warmCallLeadFollowUpPrompt,
  warmCallMissedLeadText
} from "../../supabase/functions/_shared/ai_flows/warm_call";
import { smsBodyIncompleteReason } from "../../supabase/functions/_shared/sms_outbound_guard";
import { requireGeminiKey } from "./gemini";

/**
 * The HQ warm-call follow-ups of Nov 8 and Nov 11 2026. The summaries are
 * the ones stored on those calls. A 400-token cap with thinkingLevel "low"
 * cut the rewrite mid-sentence. This calls the same prompt and the same
 * budget the sender uses now, and the text that would actually go out
 * (the rewrite, or the generic note if the rewrite is refused) must be a
 * finished sentence.
 */
const CASES = [
  {
    name: "Camalott",
    leadFirst: "Camalott",
    summary:
      "The call went to a voicemail system indicating the number was not available, and no business was discussed."
  },
  {
    name: "Tom",
    leadFirst: "Tom",
    summary:
      "Brian from North called to discuss AI phone and lead qualification services. The person was unavailable, and Brian left a message requesting a callback."
  }
];

async function rewrite(summary: string, leadFirst: string): Promise<string> {
  const prompt = warmCallLeadFollowUpPrompt({
    summary,
    leadFirst,
    ownerFirst: "Brian",
    businessName: "North"
  });
  let last = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const res = await geminiGenerateTextDetailed({
      apiKey: requireGeminiKey(),
      model: process.env.GEMINI_CALL_SUMMARY_MODEL?.trim() || "gemini-3.5-flash-lite",
      systemInstruction: "Follow the instructions in the user message exactly.",
      userText: prompt,
      temperature: 0.2,
      maxOutputTokens: WARM_CALL_LEAD_REWRITE_MAX_OUTPUT_TOKENS,
      thinkingLevel: WARM_CALL_LEAD_REWRITE_THINKING_LEVEL
    });
    last = res.text;
    const accepted = acceptWarmCallLeadFollowUp(res.text);
    const finish = (res.finishReason ?? "").toUpperCase();
    if (accepted && finish !== "MAX_TOKENS" && finish !== "LENGTH") return accepted;
  }
  return (
    acceptWarmCallLeadFollowUp(last) ??
    warmCallMissedLeadText({ leadFirst, ownerFirst: "Brian", businessName: "North" })
  );
}

describe("warm-call lead follow-up stays a finished sentence", () => {
  for (const item of CASES) {
    it(`rewrites the ${item.name} summary without a dangling ending`, async () => {
      const text = await rewrite(item.summary, item.leadFirst);
      expect(smsBodyIncompleteReason(text)).toBeNull();
      expect(text).not.toMatch(/\b(am|went)\s*$/i);
      expect(text.toLowerCase()).not.toContain("reply stop");
      expect(text.startsWith(`Hi ${item.leadFirst}`)).toBe(true);
    });
  }
});
