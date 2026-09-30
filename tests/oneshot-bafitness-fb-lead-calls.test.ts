import { describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { evaluateTriggerConditions } from "@/lib/ai-flows/trigger-eval";
import { BRANCH_ELSE_ARM, chooseBranchArm } from "../supabase/functions/_shared/ai_flows/branching";
import {
  BAFITNESS_CLINIC_OWNER_BOOKING_URL,
  BAFITNESS_FB_CALL_DELAY_MINUTES,
  BAFITNESS_FB_SOURCE,
  BAFITNESS_PATIENT_BOOKING_URL,
  buildBafitnessFbLeadCallsDefinition
} from "../scripts/oneshot/bafitness-fb-lead-calls-definition";

describe("BA Fitness FB Patient + Clinic Quinn call", () => {
  const def = buildBafitnessFbLeadCallsDefinition();

  it("parses, waits 7 minutes, and only starts from facebook_lead_ads", () => {
    expect(() => parseAiFlowDefinition(def)).not.toThrow();
    expect(def.trigger).toMatchObject({
      channel: "webhook",
      conditions: [{ type: "from_matches", value: BAFITNESS_FB_SOURCE, caseInsensitive: true }]
    });
    expect(def.steps[1].type).toBe("branch");
    const patient = def.steps[1].type === "branch" ? def.steps[1].branches[0].steps : [];
    expect(patient[0]).toMatchObject({ type: "send_sms" });
    expect(patient[1]).toMatchObject({
      type: "wait_for_reply",
      phoneVar: "lead_phone",
      timeoutMinutes: BAFITNESS_FB_CALL_DELAY_MINUTES
    });
    expect(BAFITNESS_FB_CALL_DELAY_MINUTES).toBe(7);
    expect(patient[2]).toMatchObject({ type: "classify" });
    expect(JSON.stringify(patient)).not.toContain('"minutes":120');
    const preGate = patient[3];
    expect(preGate).toMatchObject({ type: "branch" });
    if (preGate?.type !== "branch") throw new Error("expected the pre-call gate");
    expect(JSON.stringify(preGate.branches[0].steps)).not.toContain("place_ai_call");
    expect(preGate.else[0]).toMatchObject({ type: "place_ai_call" });
    expect(JSON.stringify(def)).toContain("better results from your GLP-1 program");
    expect(JSON.stringify(def)).toContain("GLP-1 lifestyle coaching to your patients");
  });

  it("matches facebook_lead_ads and does not match clinic_google_sheet", () => {
    const conditions = def.trigger && "conditions" in def.trigger ? def.trigger.conditions : [];
    expect(
      evaluateTriggerConditions(conditions, "clinic_type: Wellness clinic", "facebook_lead_ads")
    ).toBe(true);
    expect(
      evaluateTriggerConditions(conditions, "biggest_challenge: Exercise", "facebook_lead_ads")
    ).toBe(true);
    expect(
      evaluateTriggerConditions(conditions, "clinic_type: Wellness clinic", "clinic_google_sheet")
    ).toBe(false);
    expect(evaluateTriggerConditions(conditions, "name: Test", "webhook")).toBe(false);
  });

  it("does not create a contact, uses Quinn, and has no em dash", () => {
    const raw = JSON.stringify(def);
    expect(raw).not.toContain("upsert_customer");
    expect(raw).toContain(BAFITNESS_PATIENT_BOOKING_URL);
    expect(raw).toContain(BAFITNESS_CLINIC_OWNER_BOOKING_URL);
    expect(raw).not.toContain("intro-to-10-day-wellness-coaching");
    expect(raw).toContain("Quinn");
    expect(raw).not.toContain("\u2014");
    expect(raw.toLowerCase()).not.toContain("enquiry");
  });

  function taken(clinicType: string | undefined) {
    const branch = def.steps[1];
    if (branch.type !== "branch") throw new Error("expected a branch step");
    const armId = chooseBranchArm(branch, {
      vars: clinicType === undefined ? {} : { clinic_type: clinicType }
    });
    const steps =
      armId === BRANCH_ELSE_ARM
        ? branch.else
        : (branch.branches.find((arm) => arm.id === armId)?.steps ?? []);
    return { armId, steps };
  }

  function findCall(steps: readonly { type: string }[]): { type: "place_ai_call"; personaTemplate: string } | undefined {
    for (const step of steps) {
      if (step.type === "place_ai_call" && "personaTemplate" in step) {
        return step as { type: "place_ai_call"; personaTemplate: string };
      }
      if (step.type === "branch" && "branches" in step && "else" in step) {
        const branch = step as {
          branches: { steps: readonly { type: string }[] }[];
          else: readonly { type: string }[];
        };
        for (const arm of branch.branches) {
          const found = findCall(arm.steps);
          if (found) return found;
        }
        const found = findCall(branch.else);
        if (found) return found;
      }
    }
    return undefined;
  }

  it("uses the patient script when clinic_type is blank or none", () => {
    for (const clinic of ["", "   ", "none", undefined] as const) {
      const { steps } = taken(clinic);
      const call = findCall(steps);
      expect(call, `clinic_type ${JSON.stringify(clinic)}`).toMatchObject({
        type: "place_ai_call",
        callWindow: {
          timezone: "America/New_York",
          start: "09:00",
          end: "18:00",
          outside: "defer"
        }
      });
      const persona = call && call.type === "place_ai_call" ? call.personaTemplate : "";
      expect(persona).toContain("patient or consumer");
      expect(persona).toContain("better results from your GLP-1 program");
      expect(steps[0]).toMatchObject({ type: "send_sms" });
      expect(JSON.stringify(steps)).toContain(BAFITNESS_PATIENT_BOOKING_URL);
      expect(JSON.stringify(steps)).not.toContain(BAFITNESS_CLINIC_OWNER_BOOKING_URL);
      expect(persona).not.toContain("clinic Google Sheet 10-day patient script");
    }
  });

  it("uses the clinic-owner script when clinic_type is present", () => {
    const { armId, steps } = taken("Wellness clinic");
    expect(armId).toBe(BRANCH_ELSE_ARM);
    const call = findCall(steps);
    const persona = call && call.type === "place_ai_call" ? call.personaTemplate : "";
    expect(persona).toContain("clinic owner");
    expect(persona).toContain("GLP-1 lifestyle coaching to your patients");
    expect(steps[0]).toMatchObject({ type: "send_sms" });
    expect(JSON.stringify(steps)).toContain(BAFITNESS_CLINIC_OWNER_BOOKING_URL);
    expect(JSON.stringify(steps)).not.toContain(BAFITNESS_PATIENT_BOOKING_URL);
    expect(JSON.stringify(steps)).toContain("Reply stop");
    expect(def.steps.at(-1)).toMatchObject({
      type: "goal",
      events: [{ kind: "appointment_booked" }]
    });
  });
});
