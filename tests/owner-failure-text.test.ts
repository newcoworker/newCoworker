import { describe, expect, it } from "vitest";
import {
  aiflowFailureSummary,
  ownerFacingFailureDetail
} from "../supabase/functions/_shared/ai_flows/owner_failure_text";

/**
 * Amy's Oct 26 2026 text was cut off on the referrals-row selector. Owner
 * and team alerts keep the lead summary and drop the step, the selector,
 * and the stack. The raw line stays in system logs.
 */

const SELECTOR =
  'browse_action: click_selector "[data-test="referralsList-row"]:has([data-test="referralsList-rowClientName"]:has-text("Ronald"))": Timeout 10000ms exceeded';

describe("ownerFacingFailureDetail", () => {
  it("drops a selector, a step name, and a timeout", () => {
    expect(ownerFacingFailureDetail(SELECTOR)).toBe("");
    expect(ownerFacingFailureDetail("")).toBe("");
    expect(ownerFacingFailureDetail(null)).toBe("");
    expect(ownerFacingFailureDetail("   ")).toBe("");
    expect(ownerFacingFailureDetail(SELECTOR)).not.toContain("referralsList-row");
    expect(ownerFacingFailureDetail(SELECTOR)).not.toContain("click_selector");
    expect(ownerFacingFailureDetail(SELECTOR)).not.toContain("browse_action");
    expect(ownerFacingFailureDetail(SELECTOR)).not.toContain("Timeout");
    expect(ownerFacingFailureDetail(SELECTOR)).not.toContain("still trying");
  });

  it("keeps a plain sentence and strips a leading step name", () => {
    expect(ownerFacingFailureDetail('send_sms: agent "Lead Desk" is not on the active roster')).toBe(
      'agent "Lead Desk" is not on the active roster'
    );
    expect(ownerFacingFailureDetail("x".repeat(900))).toHaveLength(300);
    expect(ownerFacingFailureDetail("click failed")).toBe("click failed");
    expect(ownerFacingFailureDetail("send_sms:")).toBe("");
    expect(ownerFacingFailureDetail("Timeout  10000")).toBe("");
  });

  it("drops a stack frame even when a sentence is mixed in", () => {
    expect(ownerFacingFailureDetail("failed at performActions (actions.mjs:1160)")).toBe("");
  });
});

describe("aiflowFailureSummary", () => {
  it("names the lead and leaves the selector out", () => {
    const summary = aiflowFailureSummary("Ronald", SELECTOR);
    expect(summary).toBe(
      "An AiFlow stopped while handling Ronald. Follow up with them yourself and check the flow's run history on your dashboard."
    );
    expect(summary).not.toContain("referralsList");
    expect(summary).not.toContain("click_selector");
    expect(summary).not.toContain("browse_action");
    expect(summary).not.toContain("still trying");
    expect(summary).not.toContain("pending");
    expect(summary.includes("\u2014")).toBe(false);
  });

  it("keeps a plain reason and drops the step prefix", () => {
    const summary = aiflowFailureSummary(
      "Dwight Colclough (+14168775223)",
      'send_sms: agent "Lead Desk" is not on the active roster.'
    );
    expect(summary).toContain("is not on the active roster");
    expect(summary).not.toContain("send_sms");
    expect(summary).not.toMatch(/roster\.\./);
  });

  it("says a lead when the label is blank", () => {
    expect(aiflowFailureSummary("  ", "")).toContain("handling a lead.");
  });
});
