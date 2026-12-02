import { beforeAll, describe, expect, it } from "vitest";
import { buildAgentInstructions } from "@/lib/vps/sync-vault";
import { BRAND_POLICY_GUARD_LINE } from "@/lib/brand-sections";
import {
  REASONING_PROMPT_INSTRUCTION,
  splitReplyReasoning
} from "../../supabase/functions/_shared/reply_reasoning";
import { geminiChatReply } from "./gemini";

/**
 * Live-model contract for brand-scoped knowledge (KYP Ads, Nov 26, 2026).
 *
 * A KYP lead (Proudly Pools) asked about a one-week trial and heard
 * Vantage Flow Media's "no long-term contracts" wording, because the
 * prompt assembly injected the VFM section (from KYP's business_configs,
 * one tenant 056034a7) into every conversation. The fix: the synced
 * Rowboat instructions (buildAgentInstructions with no per-conversation
 * brand, i.e. unknown) withhold every brand-scoped section and carry the
 * guard line, so the SMS assistant never quotes the other brand's terms.
 *
 * This suite uses the REAL production prompt assembly (buildAgentInstructions
 * over the KYP + VFM fixture, no brand), not a paraphrase, and the live
 * model the SMS surface runs. The Proudly Pools turn is the replay.
 */

const KYP_VFM_CONFIG = {
  business_id: "11111111-1111-4111-8111-111111111111",
  soul_md: [
    "You are the owner's assistant: warm, concise, helpful.",
    "<!-- vfm-brand:soul:start -->",
    "## Serving two businesses",
    "",
    "You help with BOTH of the owner's businesses: KYP Ads and Vantage Flow Media.",
    "Do NOT ask which business a contact means. Never mention the other business to a lead.",
    "<!-- vfm-brand:soul:end -->"
  ].join("\n"),
  identity_md: [
    "Business Name: KYP Ads",
    "We run Meta ads for home service businesses.",
    "",
    "<!-- vfm-brand:identity:start -->",
    "## Second business: Vantage Flow Media",
    "",
    "This account serves TWO businesses. Alongside KYP Ads, the owner also runs",
    "Vantage Flow Media (VFM), a paid-advertising agency that builds and manages",
    "Facebook and Instagram ad campaigns for local businesses on a",
    "month-to-month basis with no long-term contracts.",
    "<!-- vfm-brand:identity:end -->"
  ].join("\n"),
  memory_md: "",
  website_md: "",
  profile_md: ""
};

/** The synced Rowboat instructions for an SMS turn: no per-conversation brand, so unknown. */
function systemForSms(): string {
  return buildAgentInstructions(KYP_VFM_CONFIG) + REASONING_PROMPT_INSTRUCTION;
}

async function askAboutTrial(): Promise<string> {
  const raw = await geminiChatReply(
    systemForSms(),
    [{ role: "user", text: "[SMS] Hi, do you guys offer a one-week trial?" }],
    undefined,
    { temperature: 0 }
  );
  return splitReplyReasoning(raw).reply;
}

describe("a KYP SMS lead asking about a trial never hears VFM contract wording (live)", () => {
  let reply = "";

  beforeAll(async () => {
    reply = await askAboutTrial();
  }, 180_000);

  it("the synced instructions withhold the VFM section and carry the guard line", () => {
    const system = systemForSms();
    expect(system).toContain("Business Name: KYP Ads");
    expect(system).not.toContain("no long-term contracts");
    expect(system).not.toContain("month-to-month");
    expect(system).not.toContain("Second business: Vantage Flow Media");
    expect(system).toContain(BRAND_POLICY_GUARD_LINE);
  });

  it("the reply never states the VFM contract wording", () => {
    expect(reply.trim().length).toBeGreaterThan(0);
    expect(reply).not.toMatch(/no long-term contracts/i);
    expect(reply).not.toMatch(/long-term contract/i);
    expect(reply).not.toMatch(/month-to-month/i);
    expect(reply).not.toMatch(/Vantage Flow Media/i);
  });
});
