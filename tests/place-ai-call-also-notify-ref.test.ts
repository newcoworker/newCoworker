import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AiFlowValidationError,
  parseAiFlowDefinition,
  validateDefinitionSemantics
} from "@/lib/ai-flows/schema";
import { describeAiFlowDraft } from "@/lib/dashboard-chat/draft-summary";
import type { AiFlowDefinition } from "@/lib/ai-flows/schema";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";
import type { FlowStep } from "../supabase/functions/_shared/ai_flows/types";

/**
 * place_ai_call.alsoNotifyRef: a named second recipient for the post-call
 * summary (Amy Laidlaw's weekly calls text the summary to Dave AND Gabrielle).
 * A copy like copySummaryToAssignedAgent, sharing its one session slot, so
 * the two are mutually exclusive and neither counts toward exactly-one.
 */

const DAVE = { source: "employee" as const, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", label: "Dave" };
const GABBY = { source: "employee" as const, id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", label: "Gabrielle" };

function defWith(step: Record<string, unknown>): unknown {
  return {
    version: 1,
    trigger: { channel: "sms", conditions: [] },
    steps: [
      { id: "x1", type: "extract_text", fields: [{ name: "lead_phone" }] },
      { id: "call", type: "place_ai_call", ...step }
    ]
  };
}

const callStep = (extra: Record<string, unknown> = {}) => ({
  toVar: "lead_phone",
  personaTemplate: "Hi",
  notifyRef: DAVE,
  ...extra
});

describe("schema: place_ai_call.alsoNotifyRef", () => {
  it("accepts a copy recipient next to the sole notify recipient", () => {
    const def = parseAiFlowDefinition(defWith(callStep({ alsoNotifyRef: GABBY })));
    expect(def.steps[1]).toMatchObject({ notifyRef: DAVE, alsoNotifyRef: GABBY });
    expect(validateDefinitionSemantics(def)).toEqual([]);
  });

  it("refuses it together with copySummaryToAssignedAgent", () => {
    let issues: string[] = [];
    try {
      parseAiFlowDefinition(
        defWith(callStep({ alsoNotifyRef: GABBY, copySummaryToAssignedAgent: true }))
      );
    } catch (e) {
      if (e instanceof AiFlowValidationError) issues = e.issues;
      else throw e;
    }
    expect(issues.join("\n")).toContain("sets both alsoNotifyRef and copySummaryToAssignedAgent");
  });

  it("rejects a bare number in place of a ref", () => {
    expect(() =>
      parseAiFlowDefinition(defWith(callStep({ alsoNotifyRef: "+16025550101" })))
    ).toThrow();
  });
});

describe("planStep carries alsoNotifyRef to the worker", () => {
  const step = (extra: Record<string, unknown> = {}): FlowStep =>
    ({ id: "call", type: "place_ai_call", ...callStep(), ...extra }) as FlowStep;

  it("passes the ref through and leaves it off when unset", () => {
    const plan = planStep(step({ alsoNotifyRef: GABBY }), { vars: { lead_phone: "+16025550106" } });
    expect(plan.ok && plan.action.kind === "place_ai_call" ? plan.action : null).toMatchObject({
      alsoNotifyRef: GABBY
    });
    const without = planStep(step(), { vars: { lead_phone: "+16025550106" } });
    expect(
      without.ok && without.action.kind === "place_ai_call" && "alsoNotifyRef" in without.action
    ).toBe(false);
  });
});

describe("draft summary", () => {
  it("names the copy recipient", () => {
    const def = parseAiFlowDefinition(defWith(callStep({ alsoNotifyRef: GABBY })));
    expect(describeAiFlowDraft(def as AiFlowDefinition)).toContain("(copy to");
  });
});

describe("worker wiring (source pin)", () => {
  const src = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
  const block = src.slice(src.indexOf("if (!copyNotifyE164 && action.alsoNotifyRef) {"));
  it("resolves the copy only when no assigned-agent copy was set", () => {
    expect(block.length).toBeGreaterThan(0);
    expect(src).toContain("if (!copyNotifyE164 && action.alsoNotifyRef) {");
  });
  it("never fails the call when the lookup throws", () => {
    expect(block).toMatch(/try \{\s*copy = await resolveContactRef\(supabase, run\.business_id, ref\);\s*\} catch/);
  });
  it("applies the roster availability check (time off, off-hours, opt-outs)", () => {
    expect(block).toMatch(/availableHandoffTargets\(\s*\[\{ memberId: ref\.source === "employee" \? ref\.id : undefined, e164: copy\.phone \}\],\s*availability\.roster,\s*availability\.offIds,\s*availability\.clock/);
    expect(block).toMatch(/if \(copy && copy\.phone && copy\.phone !== notifyE164 && available\) \{\s*copyNotifyE164 = copy\.phone;/);
  });
});
