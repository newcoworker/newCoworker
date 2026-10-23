/**
 * Source pins for the bare-digit order in telnyx-sms-inbound. The webhook
 * is outside tsc and coverage, so the order itself has to be pinned: a
 * lead offer (including a lapsed warm call) is matched before a generic
 * approval digit. Oct 19: a "1" thirteen hours after a warm-call window
 * approved an Oct 8 contact-form gate because this order was reversed.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const webhook = readFileSync("supabase/functions/telnyx-sms-inbound/index.ts", "utf8");
const digitBlock = webhook.slice(webhook.indexOf("if (/^[1-9]$/.test(offerReplyBody))"));

describe("bare digit binds to the lead offer before an approval", () => {
  it("loads the eligible approval, then lets a newer offer win, then decides", () => {
    const lookup = digitBlock.indexOf('.eq("status", "awaiting_approval")');
    const late = digitBlock.indexOf("await tryLateClaim(");
    const decide = digitBlock.indexOf("ai_flow_runs approve from owner sms");
    expect(lookup).toBeGreaterThan(-1);
    expect(late).toBeGreaterThan(lookup);
    expect(decide).toBeGreaterThan(late);
    expect(digitBlock.indexOf("await tryLateClaim(", late + 1)).toBe(-1);
    expect(digitBlock).toContain("yieldToPromptAtMs");
    expect(digitBlock).toContain("claimYieldsToNewerApproval");
    expect(digitBlock).toContain("missingOfferClockYields: false");
    expect(digitBlock).toContain("ambiguousOffersYieldToApproval");
    const amb = webhook.indexOf('if (resolved.outcome === "ambiguous")');
    const yieldCall = webhook.indexOf("ambiguousOffersYieldToApproval(", amb);
    const consume = webhook.indexOf("consumeAmbiguousOfferReply(", amb);
    expect(yieldCall).toBeGreaterThan(amb);
    expect(consume).toBeGreaterThan(yieldCall);
  });

  it("does not yield a named comma claim", () => {
    const comma = webhook.slice(
      webhook.indexOf("const lateHandled = await tryLateClaim("),
      webhook.indexOf("if (/^[1-9]$/.test(offerReplyBody))")
    );
    expect(comma).not.toContain("yieldToPromptAtMs");
  });

  it("filters approvals and names the warm-call claim", () => {
    expect(digitBlock).toContain("pickApprovalSmsRun");
    expect(digitBlock).toContain("lookupLatestReplyPromptAtMs");
    expect(digitBlock).toContain("approvalDecisionAck");
    expect(digitBlock).toContain("warmCallClaimAck");
    expect(digitBlock).toContain('.limit(10)');
    expect(webhook.split("warmCallClaimAck(").length - 1).toBe(3);
    expect(webhook.split("countWaitingReplies: false").length - 1).toBe(2);
  });
});
