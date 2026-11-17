import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { BRANCH_ELSE_ARM, chooseBranchArm } from "../supabase/functions/_shared/ai_flows/branching";
import { evaluateStepCondition } from "../supabase/functions/_shared/ai_flows/engine";
import {
  BAFITNESS_BOOKING_URL,
  BAFITNESS_CALL_DELAY_MINUTES,
  BAFITNESS_CLINIC_FLOW_ID,
  BAFITNESS_CLINIC_SOURCE,
  BAFITNESS_WELCOME_FROM_CONNECTION_ID,
  buildBafitnessClinicSheetDefinition
} from "../scripts/oneshot/bafitness-clinic-sheet-definition";
import {
  applyBlockedByDiff,
  diffAiFlowDefinitions,
  formatAiFlowDefinitionDiff
} from "../scripts/oneshot/_ai-flow-definition-diff";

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

  it("calls Dane on Pacific time and the unnamed clinics on Eastern, and does not create a contact", () => {
    const branch = def.steps[2];
    expect(branch.type).toBe("branch");
    if (branch.type !== "branch") return;
    const daneArm = branch.branches.find((arm) => arm.id === "arm_dane");
    expect(daneArm).toBeDefined();
    const daneCall = daneArm?.steps.find((step) => step.type === "place_ai_call");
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

  it("routes Weight Loss Champion to Denver first, with the same steps as Dane", () => {
    const branch = def.steps[2];
    expect(branch.type).toBe("branch");
    if (branch.type !== "branch") return;
    expect(branch.branches[0]?.id).toBe("arm_wlc");
    expect(branch.branches[0]).toMatchObject({
      label: "Weight Loss Champion (Mountain)",
      condition: { var: "clinic_name", contains: "champion", caseInsensitive: true }
    });
    const extract = def.steps[0];
    expect(extract.type).toBe("extract_text");
    if (extract.type !== "extract_text") return;
    const clinicField = extract.fields.find((field) => field.name === "clinic_name");
    expect(clinicField?.description).toContain("Weight Loss Champion");
    for (const clinic of [
      "Weight Loss Champion",
      "weight loss champion",
      "WEIGHT LOSS CHAMPION",
      "Weight Loss Champion (Mountain)"
    ] as const) {
      const { armId, steps } = taken(clinic);
      expect(armId, `clinic ${clinic}`).toBe("arm_wlc");
      const call = steps.find((step) => step.type === "place_ai_call");
      expect(call, `clinic ${clinic}`).toMatchObject({
        type: "place_ai_call",
        callWindow: { timezone: "America/Denver", start: "09:00", end: "18:00", outside: "defer" }
      });
      expect(steps[0]).toMatchObject({
        type: "send_sms",
        quietHours: { timezone: "America/Denver", noSendAfter: "21:00", resumeAt: "09:00" }
      });
    }
    const wlc = taken("Weight Loss Champion");
    const dane = taken("Dane Functional Health");
    expect(dane.armId).toBe("arm_dane");
    expect(wlc.steps.map((step) => step.type)).toEqual(dane.steps.map((step) => step.type));
    expect(wlc.steps.length).toBe(dane.steps.length);
  });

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

describe("clinic sheet converge targets the flow by id", () => {
  const OWNER = "+15555550100";
  const def = buildBafitnessClinicSheetDefinition({ ownerAlertE164: OWNER });

  it("pins the live flow id", () => {
    expect(BAFITNESS_CLINIC_FLOW_ID).toBe("4ad64fd1-b99b-4e57-bea9-1e1e6f6d41c4");
    expect(BAFITNESS_CLINIC_FLOW_ID).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
  });

  function clone() {
    return JSON.parse(JSON.stringify(def)) as typeof def;
  }

  function clinicBranch(definition: typeof def) {
    const branch = definition.steps[2];
    if (branch.type !== "branch") throw new Error("expected s_clinic to be a branch step");
    return branch;
  }

  it("reports no diff for identical definitions", () => {
    const diff = diffAiFlowDefinitions(def, clone());
    expect(diff).toEqual({
      removedStepIds: [],
      addedStepIds: [],
      removedArmIds: [],
      addedArmIds: [],
      changedStepIds: [],
      changedArmIds: []
    });
    expect(formatAiFlowDefinitionDiff(diff)).toBe(
      "[oneshot] definition diff: 0 step(s) added, 0 step(s) removed, 0 step(s) changed, 0 arm(s) added, 0 arm(s) removed, 0 arm(s) changed"
    );
    expect(applyBlockedByDiff(diff)).toBe(false);
  });

  it("flags a live-only branch arm as removed", () => {
    const live = clone();
    clinicBranch(live).branches.push({
      id: "arm_live_only",
      label: "Live only",
      condition: { var: "clinic_name", contains: "live-only", caseInsensitive: true },
      steps: []
    });
    const diff = diffAiFlowDefinitions(live, def);
    expect(diff.removedArmIds).toEqual(["arm_live_only"]);
    expect(diff.removedStepIds).toEqual([]);
    expect(diff.addedStepIds).toEqual([]);
    expect(diff.addedArmIds).toEqual([]);
    expect(diff.changedStepIds).toEqual([]);
    expect(diff.changedArmIds).toEqual([]);
    const formatted = formatAiFlowDefinitionDiff(diff);
    expect(formatted).toContain("1 arm(s) removed");
    expect(formatted).toContain("arm_live_only");
    expect(applyBlockedByDiff(diff)).toBe(true);
  });

  it("shows no removals when the live definition matches the builder", () => {
    // The live row after the HQ-added Weight Loss Champion arm is folded
    // into the builder: live-shaped means built from the same builder.
    const liveShaped = clone();
    const diff = diffAiFlowDefinitions(liveShaped, def);
    expect(diff.removedStepIds).toEqual([]);
    expect(diff.removedArmIds).toEqual([]);
    expect(diff.changedStepIds).toEqual([]);
    expect(diff.changedArmIds).toEqual([]);
    expect(applyBlockedByDiff(diff)).toBe(false);
  });

  it("pins the live 2026-11-17 snapshot: same structure, known copy drift, converge refuses", () => {
    // Live dump of flow 4ad64fd1, read from prod read-only by the Grok Bot
    // and relayed as 24 numbered base64 mailbox chunks; reassembled on this
    // side and verified by sha256 before check-in (59047 bytes, canonical
    // sorted minified JSON). The fixture is the reference: if prod is edited
    // again, this test fails until the fixture is re-dumped and re-verified.
    const raw = readFileSync(
      join(__dirname, "fixtures", "bafitness-clinic-sheet-live-4ad64fd1-2026-11-17.json"),
      "utf8"
    );
    expect(createHash("sha256").update(raw).digest("hex")).toBe(
      "fa8f033150775e4d3f4e7ba2690ddbfc2a3777c26568d33487a17c4d82a8f19f"
    );
    const live = JSON.parse(raw) as typeof def;
    expect(() => parseAiFlowDefinition(live)).not.toThrow();
    expect(live.version).toBe(1);

    // The builder takes the owner alert number as a parameter; read live's
    // out of the fixture so the comparison is apples-to-apples instead of
    // flagging the placeholder the other tests use.
    const liveSteps = live.steps as unknown as Array<{
      type: string;
      branches?: Array<{ steps: Array<{ to?: string }> }>;
    }>;
    const liveOwner = liveSteps[2]?.branches?.[0]?.steps[0]?.to;
    expect(liveOwner).toMatch(/^\+[1-9]\d{7,14}$/);
    if (typeof liveOwner !== "string") throw new Error("expected live fixture to carry an owner alert number");
    const builtForLive = buildBafitnessClinicSheetDefinition({ ownerAlertE164: liveOwner });

    // Trigger and version match; the builder does not emit the HQ options
    // block, which the step/arm diff below does not cover.
    expect(live.trigger).toEqual(builtForLive.trigger);

    const diff = diffAiFlowDefinitions(live, builtForLive);
    // Structure matches exactly: every live step and arm is in the builder
    // (including the HQ-added arm_wlc, first in s_clinic) and vice versa.
    expect(diff.removedStepIds).toEqual([]);
    expect(diff.addedStepIds).toEqual([]);
    expect(diff.removedArmIds).toEqual([]);
    expect(diff.addedArmIds).toEqual([]);
    expect(diff.changedArmIds).toEqual([]);
    // But the builder does NOT reproduce live byte-for-byte: live carries
    // hand-edited copy the builder never had (welcome email subject/body,
    // call persona/voicemail/context templates, SMS bodies — "Brett Douglas
    // with BA Fitness" wording, no GLP-1 references). Pin exactly which
    // steps differ so any new drift, in either direction, fails loudly.
    // Applying the builder over live would rewrite that patient-facing copy,
    // so converge --apply must refuse: there is no force flag.
    expect(diff.changedStepIds).toEqual([
      "s_call_eastern",
      "s_call_mountain",
      "s_call_pacific",
      "s_text_eastern_answered",
      "s_text_eastern_failed",
      "s_text_eastern_last",
      "s_text_eastern_no_answer",
      "s_text_eastern_not_placed",
      "s_text_eastern_nudge",
      "s_text_eastern_transferred",
      "s_text_mountain_answered",
      "s_text_mountain_failed",
      "s_text_mountain_last",
      "s_text_mountain_no_answer",
      "s_text_mountain_not_placed",
      "s_text_mountain_nudge",
      "s_text_mountain_transferred",
      "s_text_pacific_answered",
      "s_text_pacific_failed",
      "s_text_pacific_last",
      "s_text_pacific_no_answer",
      "s_text_pacific_not_placed",
      "s_text_pacific_nudge",
      "s_text_pacific_transferred",
      "s_welcome"
    ]);
    expect(applyBlockedByDiff(diff)).toBe(true);
  });

  it("blocks apply on a dropped live step and on a changed step body, but not on additions", () => {
    const droppedStep = clone();
    const branch = clinicBranch(droppedStep);
    const daneArm = branch.branches.find((arm) => arm.id === "arm_dane");
    if (!daneArm) throw new Error("expected an arm_dane arm");
    const nestedId = daneArm.steps[0]?.id;
    if (!nestedId) throw new Error("expected a nested step in the Dane arm");
    daneArm.steps = daneArm.steps.slice(1);
    const droppedDiff = diffAiFlowDefinitions(def, droppedStep);
    expect(droppedDiff.removedStepIds).toEqual([nestedId]);
    expect(applyBlockedByDiff(droppedDiff)).toBe(true);

    const changedBody = clone();
    const email = changedBody.steps[1];
    if (email.type !== "branch") throw new Error("expected s_email to be a branch step");
    const welcome = email.else[0];
    if (welcome?.type !== "send_email") throw new Error("expected s_welcome to be a send_email step");
    welcome.subject = "Changed subject";
    const changedDiff = diffAiFlowDefinitions(def, changedBody);
    expect(changedDiff.changedStepIds).toEqual(["s_welcome"]);
    expect(changedDiff.removedStepIds).toEqual([]);
    expect(applyBlockedByDiff(changedDiff)).toBe(true);

    const changedArm = clone();
    const arm = clinicBranch(changedArm).branches.find((candidate) => candidate.id === "arm_dane");
    if (!arm) throw new Error("expected an arm_dane arm");
    arm.label = "Dane, relabelled live";
    const armDiff = diffAiFlowDefinitions(def, changedArm);
    expect(armDiff.changedArmIds).toEqual(["arm_dane"]);
    expect(armDiff.changedStepIds).toEqual([]);
    expect(applyBlockedByDiff(armDiff)).toBe(true);

    const addedOnly = clone();
    addedOnly.steps.push({ id: "s_extra", type: "notify_owner", message: "extra" } as never);
    const addedDiff = diffAiFlowDefinitions(def, addedOnly);
    expect(addedDiff.addedStepIds).toEqual(["s_extra"]);
    expect(applyBlockedByDiff(addedDiff)).toBe(false);
  });

  it("flags steps added by the new definition and steps nested inside arms", () => {
    const withExtra = clone();
    withExtra.steps.push({ id: "s_extra", type: "notify_owner", message: "extra" } as never);
    expect(diffAiFlowDefinitions(def, withExtra).addedStepIds).toEqual(["s_extra"]);

    const pruned = clone();
    const branch = clinicBranch(pruned);
    const daneArm = branch.branches.find((arm) => arm.id === "arm_dane");
    if (!daneArm) throw new Error("expected an arm_dane arm");
    const firstNested = daneArm.steps[0];
    if (!firstNested) throw new Error("expected a nested step in the Dane arm");
    const nestedId = firstNested.id;
    daneArm.steps = daneArm.steps.slice(1);
    expect(diffAiFlowDefinitions(def, pruned).removedStepIds).toEqual([nestedId]);
  });

  it("treats unparseable definitions as empty instead of throwing", () => {
    expect(diffAiFlowDefinitions(null, undefined)).toEqual({
      removedStepIds: [],
      addedStepIds: [],
      removedArmIds: [],
      addedArmIds: [],
      changedStepIds: [],
      changedArmIds: []
    });
    expect(diffAiFlowDefinitions({ steps: "not-an-array" }, { steps: [] })).toEqual({
      removedStepIds: [],
      addedStepIds: [],
      removedArmIds: [],
      addedArmIds: [],
      changedStepIds: [],
      changedArmIds: []
    });
  });
});
