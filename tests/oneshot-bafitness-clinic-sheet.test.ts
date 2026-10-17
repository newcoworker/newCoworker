import { describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { BRANCH_ELSE_ARM, chooseBranchArm } from "../supabase/functions/_shared/ai_flows/branching";
import { evaluateStepCondition } from "../supabase/functions/_shared/ai_flows/engine";
import {
  BAFITNESS_BOOKING_URL,
  BAFITNESS_CALL_DELAY_MINUTES,
  BAFITNESS_CLINIC_SOURCE,
  BAFITNESS_WELCOME_FROM_CONNECTION_ID,
  buildBafitnessClinicSheetDefinition
} from "../scripts/oneshot/bafitness-clinic-sheet-definition";

describe("BA Fitness clinic sheet call", () => {
  const OWNER = "+15555550100";
  const def = buildBafitnessClinicSheetDefinition({ ownerAlertE164: OWNER });

  it("parses, waits 7 minutes, and only starts from the sheet source", () => {
    expect(() => parseAiFlowDefinition(def)).not.toThrow();
    expect(def.trigger).toMatchObject({
      channel: "webhook",
      conditions: [{ type: "from_matches", value: BAFITNESS_CLINIC_SOURCE, caseInsensitive: true }]
    });
    expect(def.steps[2].type).toBe("branch");
    expect(BAFITNESS_CALL_DELAY_MINUTES).toBe(7);
    expect(JSON.stringify(def)).toContain("10-Day Jumpstart");
    expect(JSON.stringify(def)).toContain("{{vars.lead_name.first}}");
    expect(JSON.stringify(def)).toContain("{{vars.clinic_name}}");
  });

  it("calls Dane on Pacific time and everyone else on Eastern, and does not create a contact", () => {
    const branch = def.steps[2];
    expect(branch.type).toBe("branch");
    if (branch.type !== "branch") return;
    const daneCall = branch.branches[0].steps.find((step) => step.type === "place_ai_call");
    const easternCall = branch.else.find((step) => step.type === "place_ai_call");
    expect(daneCall).toMatchObject({
      type: "place_ai_call",
      callWindow: { timezone: "America/Los_Angeles", start: "09:00", end: "18:00", outside: "defer" }
    });
    expect(easternCall).toMatchObject({
      type: "place_ai_call",
      callWindow: { timezone: "America/New_York", outside: "defer" }
    });
    expect(JSON.stringify(def)).not.toContain("upsert_customer");
    expect(JSON.stringify(def)).toContain(BAFITNESS_BOOKING_URL);
    expect(BAFITNESS_BOOKING_URL).toBe(
      "https://cal.com/coachbrett/intro-to-10-day-wellness-coaching"
    );
    expect(JSON.stringify(def)).not.toContain("glp-1-weight-loss-strategy-call");
    expect(JSON.stringify(def)).not.toContain("glp-1-wieght-loss-strategy-call");
    expect(JSON.stringify(def)).not.toContain("glp-1-clinic-coaching-partnership");
    expect(JSON.stringify(def)).toContain("Quinn");
    expect(JSON.stringify(def)).not.toContain("\u2014");
    expect(JSON.stringify(def).toLowerCase()).not.toContain("enquiry");
  });

  function taken(clinic: string | undefined) {
    const branch = def.steps[2];
    if (branch.type !== "branch") throw new Error("expected a branch step");
    const armId = chooseBranchArm(branch, {
      vars: clinic === undefined ? {} : { clinic_name: clinic }
    });
    const steps =
      armId === BRANCH_ELSE_ARM
        ? branch.else
        : (branch.branches.find((arm) => arm.id === armId)?.steps ?? []);
    return { armId, steps };
  }

  it("notifies and does not dial when the clinic name is blank or none", () => {
    // extract_text writes "" when the field is absent. equals "none" does not
    // match that, so the old arm never won and the Eastern call ran instead.
    for (const clinic of ["", "   ", "none", "None", undefined] as const) {
      const { steps } = taken(clinic);
      expect(steps[0], `clinic ${JSON.stringify(clinic)}`).toMatchObject({ type: "notify_owner" });
      expect(steps.some((step) => step.type === "place_ai_call")).toBe(false);
    }
  });

  it("emails from the connected mailbox when an address is present, then texts unless they already booked", () => {
    const email = def.steps[1];
    expect(email.type).toBe("branch");
    if (email.type !== "branch") return;
    expect(email.branches[0].steps).toEqual([]);
    expect(email.else[0]).toMatchObject({
      type: "send_email",
      to: "{{vars.lead_email}}",
      fromConnectionId: BAFITNESS_WELCOME_FROM_CONNECTION_ID
    });
    const dane = taken("Dane Functional Health");
    expect(dane.steps[0]).toMatchObject({
      type: "send_sms",
      to: OWNER,
      body: "New clinic lead added: {{vars.lead_name}} - {{vars.clinic_name}}"
    });
    expect(dane.steps[1]).toMatchObject({ type: "sleep", minutes: 7 });
    expect(dane.steps[2]).toMatchObject({ type: "place_ai_call" });
    const outcomeTexts = dane.steps.filter((step) => step.type === "send_sms" && step.when);
    expect(outcomeTexts.map((step) => (step.type === "send_sms" ? step.when : null))).toEqual([
      { var: "call_outcome", equals: "no_answer" },
      { var: "call_outcome", equals: "not_placed" },
      { var: "call_outcome", equals: "failed" },
      { var: "call_outcome", equals: "answered" },
      { var: "call_outcome", equals: "transferred" }
    ]);
    expect(JSON.stringify(dane.steps)).toContain("Reply stop");
    expect(JSON.stringify(dane.steps)).toContain("declined");
    expect(def.steps.at(-1)).toMatchObject({
      type: "goal",
      events: [{ kind: "appointment_booked" }]
    });
    expect(JSON.stringify(dane.steps)).toContain(BAFITNESS_BOOKING_URL);
    const eros = taken("Eros Vitality");
    expect(eros.armId).toBe(BRANCH_ELSE_ARM);
    expect(eros.steps.find((step) => step.type === "place_ai_call")).toMatchObject({
      type: "place_ai_call",
      callWindow: { timezone: "America/New_York" }
    });
    const jersey = taken("New Jersey Weight Loss Company");
    expect(jersey.armId).toBe(BRANCH_ELSE_ARM);
    expect(jersey.steps.find((step) => step.type === "place_ai_call")).toMatchObject({
      type: "place_ai_call",
      callWindow: { timezone: "America/New_York" }
    });
  });
});

describe("evaluateStepCondition blank", () => {
  it("matches only a missing or whitespace-only value", () => {
    expect(evaluateStepCondition({ var: "clinic_name", blank: true }, { vars: { clinic_name: "" } })).toBe(
      true
    );
    expect(
      evaluateStepCondition({ var: "clinic_name", blank: true }, { vars: { clinic_name: "   " } })
    ).toBe(true);
    expect(evaluateStepCondition({ var: "clinic_name", blank: true }, { vars: {} })).toBe(true);
    expect(
      evaluateStepCondition({ var: "clinic_name", blank: true }, { vars: { clinic_name: "none" } })
    ).toBe(false);
    expect(
      evaluateStepCondition({ var: "clinic_name", blank: true }, { vars: { clinic_name: "Eros Vitality" } })
    ).toBe(false);
  });
});
