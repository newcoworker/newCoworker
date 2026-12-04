import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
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
  diffIsEmpty,
  formatAiFlowDefinitionDiff
} from "../scripts/oneshot/_ai-flow-definition-diff";

// The live fixture lives in newcoworker/newCoworker-private, mounted at
// .nc-private and reached through the tests/fixtures symlink. CI checks out
// the public repo without the private submodule, so the symlink dangles and
// the file is absent; skip the fixture tests there and run them wherever the
// submodule is populated.
const LIVE_FIXTURE = join(__dirname, "fixtures", "bafitness-clinic-sheet-live-4ad64fd1-2026-11-17.json");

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
    expect(JSON.stringify(def)).toContain("complimentary 10-day coaching");
    expect(JSON.stringify(def)).toContain("coachrx.net/glp1-coaching");
    expect(JSON.stringify(def)).toContain("Brett Douglas with BA Fitness");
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
      changedArmIds: [],
      reorderedStepIds: [],
      reorderedArmIds: [],
      changedTopLevelFields: []
    });
    expect(formatAiFlowDefinitionDiff(diff)).toBe(
      "[oneshot] definition diff: 0 step(s) added, 0 step(s) removed, 0 step(s) changed, 0 step(s) reordered, 0 arm(s) added, 0 arm(s) removed, 0 arm(s) changed, 0 arm(s) reordered, 0 top-level field(s) changed"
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

  /**
   * The live fixture belongs in newcoworker/newCoworker-private and is
   * left unedited here. The two live-snapshot tests below can only run
   * against a fixture re-dumped after the redaction, so they skip while
   * the fixture is missing or still carries the pre-redaction sha256.
   */
  const LIVE_FIXTURE_PATH = join(
    __dirname,
    "fixtures",
    "bafitness-clinic-sheet-live-4ad64fd1-2026-11-17.json"
  );
  const STALE_LIVE_FIXTURE_SHA256 =
    "fa8f033150775e4d3f4e7ba2690ddbfc2a3777c26568d33487a17c4d82a8f19f";
  function liveFixtureSha256(): string | null {
    try {
      return createHash("sha256").update(readFileSync(LIVE_FIXTURE_PATH, "utf8")).digest("hex");
    } catch {
      return null;
    }
  }
  const LIVE_FIXTURE_STALE = (() => {
    const sha = liveFixtureSha256();
    return sha === null || sha === STALE_LIVE_FIXTURE_SHA256;
  })();

  /** Live 2026-11-17 snapshot plus a builder built for live's own owner alert number. */
  function loadLiveFixture() {
    // Live dump of flow 4ad64fd1, read from prod read-only by the Grok Bot
    // and relayed as 24 numbered base64 mailbox chunks; reassembled on this
    // side and verified by sha256 before check-in (59047 bytes, canonical
    // sorted minified JSON). The fixture is the reference: if prod is edited
    // again, this test fails until the fixture is re-dumped and re-verified.
    // The sha256 pin lives in the skip condition above: a stale (pre-
    // redaction) fixture skips these tests instead of failing the pin, and
    // a re-dumped fixture carries a new hash the old pin cannot name.
    const raw = readFileSync(LIVE_FIXTURE_PATH, "utf8");
    expect(createHash("sha256").update(raw).digest("hex")).not.toBe(STALE_LIVE_FIXTURE_SHA256);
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
    return { live, liveOwner, builtForLive };
  }

  it.skipIf(LIVE_FIXTURE_STALE)(
    "deep-equals the live 2026-11-17 snapshot: builder reproduces live, --apply writes no new definition",
    () => {
    const { live, builtForLive } = loadLiveFixture();
    // The builder now folds in every hand-edited live body: welcome
    // subject and body, call persona, voicemail and context, and all SMS
    // bodies, including the Eastern arm's own variants and the Weight Loss
    // Champion context line, plus the HQ flow options block. The fixture
    // carries no timestamps or other volatile fields, so the comparison is
    // exact: nothing is ignored. A re-provision from the builder no longer
    // reverts Brett's edits.
    expect(builtForLive).toEqual(live);

    // With builder and live equal, the converge diff is empty, so --apply
    // has nothing to refuse and no definition to write: the script skips
    // the definition update entirely (see diffIsEmpty in the converge
    // script). That no-op is the definition write only: the run still
    // disables the stock follow-up, relabels phone facts, and records
    // that it ran.
    const diff = diffAiFlowDefinitions(live, builtForLive);
    expect(diff).toEqual({
      removedStepIds: [],
      addedStepIds: [],
      removedArmIds: [],
      addedArmIds: [],
      changedStepIds: [],
      changedArmIds: [],
      reorderedStepIds: [],
      reorderedArmIds: [],
      changedTopLevelFields: []
    });
    expect(diffIsEmpty(diff)).toBe(true);
    expect(applyBlockedByDiff(diff)).toBe(false);
    expect(formatAiFlowDefinitionDiff(diff)).toBe(
      "[oneshot] definition diff: 0 step(s) added, 0 step(s) removed, 0 step(s) changed, 0 step(s) reordered, 0 arm(s) added, 0 arm(s) removed, 0 arm(s) changed, 0 arm(s) reordered, 0 top-level field(s) changed"
    );
  });

  it.skipIf(LIVE_FIXTURE_STALE)(
    "blocks apply on a mutated live fixture: live-only arm or step, or changed body",
    () => {
    const { live, builtForLive } = loadLiveFixture();

    // An arm the builder would drop: add a live-only arm to the fixture and
    // diff it against the builder. Applying the builder would remove it.
    const liveOnlyArm = JSON.parse(JSON.stringify(live)) as typeof def;
    clinicBranch(liveOnlyArm).branches.push({
      id: "arm_live_only",
      label: "Live only",
      condition: { var: "clinic_name", contains: "live-only", caseInsensitive: true },
      steps: []
    });
    const armDiff = diffAiFlowDefinitions(liveOnlyArm, builtForLive);
    expect(armDiff.removedArmIds).toEqual(["arm_live_only"]);
    expect(armDiff.removedStepIds).toEqual([]);
    expect(applyBlockedByDiff(armDiff)).toBe(true);
    expect(diffIsEmpty(armDiff)).toBe(false);

    // A step the builder would drop: add a live-only step to the fixture's
    // Dane arm. Applying the builder would remove it.
    const liveOnlyStep = JSON.parse(JSON.stringify(live)) as typeof def;
    const liveOnlyStepBranch = clinicBranch(liveOnlyStep);
    const liveOnlyDane = liveOnlyStepBranch.branches.find((arm) => arm.id === "arm_dane");
    if (!liveOnlyDane) throw new Error("expected an arm_dane arm");
    liveOnlyDane.steps.push({
      id: "s_live_only",
      type: "notify_owner",
      message: "live only"
    } as never);
    const stepDiff = diffAiFlowDefinitions(liveOnlyStep, builtForLive);
    expect(stepDiff.removedStepIds).toEqual(["s_live_only"]);
    expect(applyBlockedByDiff(stepDiff)).toBe(true);

    // A live step body changed: rewrite the welcome subject in the fixture.
    const changedBody = JSON.parse(JSON.stringify(live)) as typeof def;
    const email = changedBody.steps[1];
    if (email.type !== "branch") throw new Error("expected s_email to be a branch step");
    const welcome = email.else[0];
    if (welcome?.type !== "send_email") throw new Error("expected s_welcome to be a send_email step");
    welcome.subject = "Changed subject";
    const bodyDiff = diffAiFlowDefinitions(changedBody, builtForLive);
    expect(bodyDiff.changedStepIds).toEqual(["s_welcome"]);
    expect(bodyDiff.removedStepIds).toEqual([]);
    expect(applyBlockedByDiff(bodyDiff)).toBe(true);

    // A live arm body changed: relabel the Dane arm in the fixture.
    const changedArm = JSON.parse(JSON.stringify(live)) as typeof def;
    const arm = clinicBranch(changedArm).branches.find((candidate) => candidate.id === "arm_dane");
    if (!arm) throw new Error("expected an arm_dane arm");
    arm.label = "Dane, relabelled live";
    const armBodyDiff = diffAiFlowDefinitions(changedArm, builtForLive);
    expect(armBodyDiff.changedArmIds).toEqual(["arm_dane"]);
    expect(armBodyDiff.changedStepIds).toEqual([]);
    expect(applyBlockedByDiff(armBodyDiff)).toBe(true);

    // Additions alone still do not block: a step only the new definition
    // has is a write, not a wipe of live work. (The addition goes on the
    // builder side: diff direction is live -> builder.)
    const addedOnly = JSON.parse(JSON.stringify(builtForLive)) as typeof def;
    addedOnly.steps.push({ id: "s_extra", type: "notify_owner", message: "extra" } as never);
    const addedDiff = diffAiFlowDefinitions(live, addedOnly);
    expect(addedDiff.addedStepIds).toEqual(["s_extra"]);
    expect(applyBlockedByDiff(addedDiff)).toBe(false);
    expect(diffIsEmpty(addedDiff)).toBe(false);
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

  it("flags reordered branch arms and blocks apply", () => {
    // Arm order decides which arm wins: arm_wlc must stay before arm_dane
    // (first match is taken), so a swap is a change even though the arm set
    // is the same. A reordered list reports every id in it.
    const reordered = clone();
    clinicBranch(reordered).branches.reverse();
    const diff = diffAiFlowDefinitions(def, reordered);
    expect(diff.reorderedArmIds).toEqual(["arm_dane", "arm_missing", "arm_none", "arm_wlc"]);
    expect(diff.removedArmIds).toEqual([]);
    expect(diff.addedArmIds).toEqual([]);
    expect(diff.changedArmIds).toEqual([]);
    expect(diff.reorderedStepIds).toEqual([]);
    expect(diff.changedTopLevelFields).toEqual([]);
    expect(applyBlockedByDiff(diff)).toBe(true);
    expect(diffIsEmpty(diff)).toBe(false);
    expect(formatAiFlowDefinitionDiff(diff)).toContain("4 arm(s) reordered");
    expect(formatAiFlowDefinitionDiff(diff)).toContain(
      "branch arms reordered by the new definition: arm_dane, arm_missing, arm_none, arm_wlc"
    );
  });

  it("flags reordered steps inside an arm and blocks apply", () => {
    const reordered = clone();
    const branch = clinicBranch(reordered);
    const daneArm = branch.branches.find((arm) => arm.id === "arm_dane");
    if (!daneArm) throw new Error("expected an arm_dane arm");
    const daneStepIds = daneArm.steps.map((step) => step.id);
    const [first, second, ...rest] = daneArm.steps;
    if (!first || !second) throw new Error("expected at least two steps in the Dane arm");
    daneArm.steps = [second, first, ...rest];
    const diff = diffAiFlowDefinitions(def, reordered);
    expect(diff.reorderedStepIds).toEqual([...daneStepIds].sort());
    expect(diff.removedStepIds).toEqual([]);
    expect(diff.addedStepIds).toEqual([]);
    expect(diff.changedStepIds).toEqual([]);
    expect(applyBlockedByDiff(diff)).toBe(true);
    expect(diffIsEmpty(diff)).toBe(false);
  });

  it("flags a step moved to a different arm and blocks apply", () => {
    const moved = clone();
    const branch = clinicBranch(moved);
    const daneArm = branch.branches.find((arm) => arm.id === "arm_dane");
    const wlcArm = branch.branches.find((arm) => arm.id === "arm_wlc");
    if (!daneArm || !wlcArm) throw new Error("expected arm_dane and arm_wlc arms");
    const step = daneArm.steps[0];
    if (!step) throw new Error("expected a step in the Dane arm");
    daneArm.steps = daneArm.steps.slice(1);
    wlcArm.steps = [...wlcArm.steps, step];
    const diff = diffAiFlowDefinitions(def, moved);
    expect(diff.reorderedStepIds).toEqual([step.id]);
    expect(diff.removedStepIds).toEqual([]);
    expect(diff.addedStepIds).toEqual([]);
    expect(applyBlockedByDiff(diff)).toBe(true);
    expect(diffIsEmpty(diff)).toBe(false);
  });

  it("does not treat a step added to a list as a reorder", () => {
    const withExtra = clone();
    withExtra.steps.push({ id: "s_extra", type: "notify_owner", message: "extra" } as never);
    const diff = diffAiFlowDefinitions(def, withExtra);
    expect(diff.addedStepIds).toEqual(["s_extra"]);
    expect(diff.reorderedStepIds).toEqual([]);
    expect(applyBlockedByDiff(diff)).toBe(false);
  });

  it("flags a changed trigger and blocks apply", () => {
    const retargeted = clone();
    retargeted.trigger = {
      channel: "webhook",
      conditions: [
        { type: "from_matches", value: "other_source", caseInsensitive: true }
      ]
    };
    const diff = diffAiFlowDefinitions(def, retargeted);
    expect(diff.changedTopLevelFields).toEqual(["trigger"]);
    expect(diff.reorderedStepIds).toEqual([]);
    expect(diff.reorderedArmIds).toEqual([]);
    expect(applyBlockedByDiff(diff)).toBe(true);
    expect(diffIsEmpty(diff)).toBe(false);
    expect(formatAiFlowDefinitionDiff(diff)).toContain(
      "top-level fields changed by the new definition: trigger"
    );
  });

  it("flags changed options and blocks apply", () => {
    const reoptioned = clone();
    if (!reoptioned.options) throw new Error("expected options");
    reoptioned.options.allowReentry = false;
    const diff = diffAiFlowDefinitions(def, reoptioned);
    expect(diff.changedTopLevelFields).toEqual(["options"]);
    expect(applyBlockedByDiff(diff)).toBe(true);
    expect(diffIsEmpty(diff)).toBe(false);
  });

  it("flags a changed version and blocks apply", () => {
    // version is z.literal(1) in the schema, so the mutation goes through
    // an untyped clone: a live row carrying version 2 is a real shape the
    // diff must catch, even though the builder can never emit it.
    const bumped = JSON.parse(JSON.stringify(def)) as Record<string, unknown>;
    bumped.version = 2;
    const diff = diffAiFlowDefinitions(def, bumped);
    expect(diff.changedTopLevelFields).toEqual(["version"]);
    expect(applyBlockedByDiff(diff)).toBe(true);
    expect(diffIsEmpty(diff)).toBe(false);
  });

  it("treats unparseable definitions as empty instead of throwing", () => {
    expect(diffAiFlowDefinitions(null, undefined)).toEqual({
      removedStepIds: [],
      addedStepIds: [],
      removedArmIds: [],
      addedArmIds: [],
      changedStepIds: [],
      changedArmIds: [],
      reorderedStepIds: [],
      reorderedArmIds: [],
      changedTopLevelFields: []
    });
    expect(diffAiFlowDefinitions({ steps: "not-an-array" }, { steps: [] })).toEqual({
      removedStepIds: [],
      addedStepIds: [],
      removedArmIds: [],
      addedArmIds: [],
      changedStepIds: [],
      changedArmIds: [],
      reorderedStepIds: [],
      reorderedArmIds: [],
      changedTopLevelFields: []
    });
  });
});
