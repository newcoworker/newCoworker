/**
 * Blank-parse guard (`failWhenBlank` on browse_action / browse_extract).
 *
 * Dec 8 2026, 9:59 AM MST: Amy's "Clever Lead - Accept" read a claimed Clever
 * lead as an empty name, phone, email, address and price and the flow went on
 * to text "NOBODY claimed the unreachable Clever lead" and "[AiFlow] Lead
 * type: Seller, Heads up: the AI did NOT call ()": alerts that look like a
 * real lead with nothing in them. An all-blank read now stops the run and pages
 * the team with the lead link.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import {
  BLANK_DETAILS_REASON,
  blankDetailsFailure,
  isBlankDetail,
  isBlankDetailsFailure,
} from "../supabase/functions/_shared/ai_flows/blank_details";
import { claimByHandMessage } from "../supabase/functions/_shared/ai_flows/claim_failure_alert";
import { ownerFacingFailureDetail } from "../supabase/functions/_shared/ai_flows/owner_failure_text";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";
import type { FlowStep } from "../supabase/functions/_shared/ai_flows/types";

const GUARD = ["lead_name", "lead_phone", "lead_email", "lead_address"];

describe("isBlankDetail", () => {
  it("treats empty, whitespace and none-words as blank", () => {
    for (const v of ["", "   ", "none", "None", " N/A ", "unknown", "null", "-", undefined, null]) {
      expect(isBlankDetail(v)).toBe(true);
    }
  });
  it("keeps real values", () => {
    for (const v of ["Jane Roe", "+16025550123", "a@b.co", "1 Main St, Phoenix, AZ 85016"]) {
      expect(isBlankDetail(v)).toBe(false);
    }
  });
});

describe("blankDetailsFailure", () => {
  it("fails only when EVERY named var is blank", () => {
    expect(blankDetailsFailure(GUARD, {}, "browse_action")).toMatch(/^browse_action: /);
    expect(
      blankDetailsFailure(
        GUARD,
        {
          lead_name: "",
          lead_phone: "none",
          lead_email: "none",
          lead_address: " ",
        },
        "browse_extract",
      ),
    ).toMatch(/^browse_extract: /);
  });

  it("passes when any one named var has a value", () => {
    expect(blankDetailsFailure(GUARD, { lead_name: "Jane Roe" }, "browse_action")).toBeNull();
    expect(blankDetailsFailure(GUARD, { lead_address: "1 Main St" }, "browse_action")).toBeNull();
    expect(blankDetailsFailure(GUARD, { lead_phone: "+16025550123" }, "browse_extract")).toBeNull();
  });

  it("is off when no names are listed", () => {
    expect(blankDetailsFailure(undefined, {}, "browse_action")).toBeNull();
    expect(blankDetailsFailure([], {}, "browse_action")).toBeNull();
  });

  it("is recognized by isBlankDetailsFailure, and nothing else is", () => {
    const err = blankDetailsFailure(GUARD, {}, "browse_action");
    expect(isBlankDetailsFailure(err)).toBe(true);
    expect(isBlankDetailsFailure("browse_action: no matching control on the page")).toBe(false);
    expect(isBlankDetailsFailure(null)).toBe(false);
  });
});

describe("the owner and team alert for a blank read", () => {
  const err = blankDetailsFailure(GUARD, {}, "browse_action") as string;

  it("survives ownerFacingFailureDetail whole, inside the 120 character cut", () => {
    const why = ownerFacingFailureDetail(err);
    expect(why).toBe(BLANK_DETAILS_REASON);
    expect(why.length).toBeLessThanOrEqual(120);
    expect(why).not.toMatch(/\u2014/);
  });

  it("says the run failed, carries the lead link, and never says claim by hand", () => {
    const text = claimByHandMessage(
      {
        lead_type: "seller",
        city: "Phoenix",
        lead_url: "https://agents-beta.listwithclever.com/c2c/invitation/1",
      },
      null,
      err,
    );
    expect(text).toContain("A referral run failed: this lead, seller in Phoenix");
    expect(text).toContain(BLANK_DETAILS_REASON);
    expect(text).toContain("Portal: https://agents-beta.listwithclever.com/c2c/invitation/1");
    expect(text).not.toMatch(/claim this lead by hand/i);
  });
});

describe("failWhenBlank in the flow schema", () => {
  const detailFields = GUARD.map((name) => ({
    name,
    description: `the ${name}`,
  }));
  const base = (readDetails: Record<string, unknown>) => ({
    version: 1,
    trigger: { channel: "sms", conditions: [{ type: "has_url" }] },
    steps: [
      { id: "url", type: "extract_url", saveAs: "lead_url" },
      {
        id: "accept",
        type: "browse_action",
        urlVar: "lead_url",
        actions: [{ kind: "click_text", target: "Claim this referral" }],
        fields: detailFields,
        failWhenBlank: GUARD,
      },
      {
        id: "read_details",
        type: "browse_extract",
        urlVar: "lead_url",
        fields: detailFields,
        ...readDetails,
      },
    ],
  });

  it("accepts it on browse_action and browse_extract", () => {
    const def = parseAiFlowDefinition(base({ failWhenBlank: GUARD }));
    const accept = def.steps.find((s) => s.id === "accept") as {
      failWhenBlank?: string[];
    };
    expect(accept.failWhenBlank).toEqual(GUARD);
    const read = def.steps.find((s) => s.id === "read_details") as {
      failWhenBlank?: string[];
    };
    expect(read.failWhenBlank).toEqual(GUARD);
  });

  it("refuses a name that is not one of the step's own fields", () => {
    let issues: string[] = [];
    try {
      parseAiFlowDefinition(base({ failWhenBlank: ["price"] }));
    } catch (e) {
      issues = (e as { issues?: string[] }).issues ?? [];
    }
    expect(issues.join("\n")).toMatch(/failWhenBlank on "price"/);
  });

  it("refuses a guard on a step that has no fields at all", () => {
    let issues: string[] = [];
    try {
      parseAiFlowDefinition(base({
          fields: undefined,
          extractLinks: [{ name: "only_link", matchText: "t" }],
          failWhenBlank: ["lead_name"]
        }));
    } catch (e) {
      issues = (e as { issues?: string[] }).issues ?? [];
    }
    expect(issues.join("\n")).toMatch(/failWhenBlank on "lead_name"/);
  });

  it("refuses an empty list", () => {
    expect(() => parseAiFlowDefinition(base({ failWhenBlank: [] }))).toThrow();
  });
});

describe("planStep carries failWhenBlank to the worker", () => {
  it("browse_extract", () => {
    const step = {
      id: "read_details",
      type: "browse_extract",
      urlVar: "lead_url",
      fields: [{ name: "lead_name", description: "name" }],
      failWhenBlank: ["lead_name"],
    } as FlowStep;
    const plan = planStep(step, {
      vars: { lead_url: "https://example.com/x" },
    });
    expect(plan).toMatchObject({
      ok: true,
      action: { kind: "browse", failWhenBlank: ["lead_name"] },
    });
  });

  it("browse_action", () => {
    const step = {
      id: "accept",
      type: "browse_action",
      urlVar: "lead_url",
      actions: [{ kind: "click_text", target: "Claim this referral" }],
      fields: [{ name: "lead_name", description: "name" }],
      failWhenBlank: ["lead_name"],
    } as FlowStep;
    const plan = planStep(step, {
      vars: { lead_url: "https://example.com/x" },
    });
    expect(plan).toMatchObject({
      ok: true,
      action: { kind: "browse_action", failWhenBlank: ["lead_name"] },
    });
  });

  it("omits it when the step does not set it", () => {
    const step = {
      id: "read_details",
      type: "browse_extract",
      urlVar: "lead_url",
      fields: [{ name: "lead_name", description: "name" }],
    } as FlowStep;
    const plan = planStep(step, {
      vars: { lead_url: "https://example.com/x" },
    });
    expect(plan.ok && "failWhenBlank" in plan.action).toBe(false);
  });
});

describe("worker wiring", () => {
  const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");

  it("checks the guard in both browse paths before the flow carries on", () => {
    expect(worker).toContain('"browse_extract"\n  );\n  if (blankRead) {');
    expect(worker).toContain('"browse_action"\n  );\n  if (blankAfterActions) {');
  });

  it("a claim step that read nothing pages with the reason, not claim-by-hand", () => {
    expect(worker).toContain("const blankRead = isBlankDetailsFailure(failureReason);");
    expect(worker).toContain("isPartnerLeadClaimStep(step) && !blankRead ? undefined : failureReason");
    // The thrown-error catch never reads `outcome`, which may be unassigned there.
    expect(worker).not.toContain("isBlankDetailsFailure(outcome.error)");
  });
});
