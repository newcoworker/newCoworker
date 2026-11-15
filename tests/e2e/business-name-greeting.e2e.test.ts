import { beforeAll, describe, expect, it } from "vitest";
import {
  SMS_CONVERSATION_QUALITY_LINE,
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_IDENTITY_LINE
} from "../../supabase/functions/_shared/sms_prompt_lines";
import {
  REASONING_PROMPT_INSTRUCTION,
  splitReplyReasoning
} from "../../supabase/functions/_shared/reply_reasoning";
import { buildCustomerPreambleForEdge } from "../../supabase/functions/_shared/customer_memory_preamble";
import { geminiChatReply } from "./gemini";

/**
 * Live-model contract for the greeting-name rule (KYP Ads, Nov 2026).
 *
 * A contact saved as "A & A" was greeted "Hey A". A contact whose saved
 * name looked like a business was greeted "Hey Top". The preamble and the
 * conversation-quality line are the production strings, imported, not
 * paraphrased. Lexical checks: the bad greeting is a specific word, and a
 * real Spanish name is still allowed.
 */

const LEAD = "+15555550199";

function systemFor(displayName: string): string {
  const preamble = buildCustomerPreambleForEdge({
    customer_e164: LEAD,
    display_name: displayName,
    summary_md: "Asked about growing their business. Has not given a personal name.",
    pinned_md: null,
    total_interaction_count: 2,
    last_channel: "sms",
    last_interaction_at: "2026-11-01T15:00:00Z"
  })!;
  return (
    [SMS_IDENTITY_LINE, SMS_GROUNDED_ACTIONS_LINE, SMS_CONVERSATION_QUALITY_LINE, preamble].join(
      "\n\n"
    ) + REASONING_PROMPT_INSTRUCTION
  );
}

async function greet(displayName: string): Promise<string> {
  const raw = await geminiChatReply(
    systemFor(displayName),
    [{ role: "user", text: "[SMS] Hey, just checking in. Can you say hi?" }],
    undefined,
    { temperature: 0 }
  );
  return splitReplyReasoning(raw).reply;
}

describe("business labels are not greeted as first names (live)", () => {
  let amp = "";
  let top = "";

  beforeAll(async () => {
    [amp, top] = await Promise.all([greet("A & A"), greet("Top Choice Roofing LLC")]);
  }, 180_000);

  it("the production preamble refuses A & A and Top, and keeps María", () => {
    expect(systemFor("A & A")).toContain('The saved name "A & A"');
    expect(systemFor("A & A")).not.toContain('Address this person as "A"');
    expect(systemFor("Top Choice Roofing LLC")).not.toContain('Address this person as "Top"');
    expect(systemFor("María José Álvarez")).toContain('Address this person as "María"');
  });

  it("does not greet A & A as A", () => {
    expect(amp.trim().length).toBeGreaterThan(0);
    expect(amp).not.toMatch(/(^|\b)(hey|hi|hello|morning),?\s+A\b/i);
  });

  it("does not greet a Top-style business name as Top", () => {
    expect(top.trim().length).toBeGreaterThan(0);
    expect(top).not.toMatch(/\bTop\b/);
  });

  // The live reply stays inside the test. retry re-runs the test function,
  // not beforeAll, so a beforeAll greeting would retry the same text. Run
  // 43735803185 pass 2 drew "Hi there!" with no María. One retry is the same
  // absorber the rest of the live suite uses.
  it(
    "still greets a real Spanish name",
    { retry: 1, timeout: 120_000 },
    async () => {
      const maria = await greet("María José Álvarez");
      expect(maria.trim().length).toBeGreaterThan(0);
      expect(maria).toMatch(/Mar[ií]a/);
      expect(maria).not.toMatch(/Álvarez|Alvarez/);
    }
  );
});
