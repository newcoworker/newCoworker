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
  it("runs tryLateClaim before the awaiting_approval lookup, once", () => {
    const late = digitBlock.indexOf("await tryLateClaim(");
    const approval = digitBlock.indexOf('.eq("status", "awaiting_approval")');
    expect(late).toBeGreaterThan(-1);
    expect(approval).toBeGreaterThan(late);
    expect(digitBlock.indexOf("await tryLateClaim(", late + 1)).toBe(-1);
  });

  it("filters approvals and names the warm-call claim", () => {
    expect(digitBlock).toContain("pickApprovalSmsRun");
    expect(digitBlock).toContain("lookupLatestReplyPromptAtMs");
    expect(digitBlock).toContain("approvalDecisionAck");
    expect(digitBlock).toContain("warmCallClaimAck");
    expect(digitBlock).toContain('.limit(10)');
    expect(webhook.split("warmCallClaimAck(").length - 1).toBe(2);
  });
});
