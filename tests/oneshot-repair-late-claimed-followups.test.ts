import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RESUME_STEP_ID_VAR } from "../supabase/functions/_shared/ai_flows/branching";
import {
  REPAIR_MARKER,
  buildRepairedContext,
  classifyLateClaimRepair,
  sleepReentryMarker,
  type FlatStepRef,
  type RunStepRow
} from "../scripts/oneshot/repair-late-claimed-followups";

const SUMMER_ACTIONS =
  "reminded 3 teammate(s) the lead is still unclaimed (round 3 of 3); " +
  "no agent claimed the lead; handed back to the owner; " +
  "placed an AI call to +15550001111; placed an AI call to +15550001111; " +
  "lead claimed late by Jason Lane";

/** A call that happened before the offer lapsed is not this bug. */
const REAL_LATE_ACTIONS =
  "placed an AI call to +15550001111; offered simultaneously to the team; " +
  "no agent claimed the lead; handed back to the owner; lead claimed late by Amy Laidlaw";

const FLAT: FlatStepRef[] = [
  { id: "route", type: "route_to_team" },
  { id: "week_5_call", type: "place_ai_call" },
  { id: "week_6", type: "branch" },
  { id: "week_6_sleep", type: "sleep" },
  { id: "week_6_call", type: "place_ai_call" }
];

const STEPS: RunStepRow[] = [
  { step_index: 0, step_type: "route_to_team", status: "done" },
  { step_index: 1, step_type: "place_ai_call", status: "done" },
  { step_index: 2, step_type: "branch", status: "done" },
  { step_index: 3, step_type: "sleep", status: "pending" }
];

function classify(actions: string, steps: RunStepRow[] = STEPS) {
  return classifyLateClaimRepair({
    actions,
    lateClaimed: true,
    routeStepIndex: 0,
    steps,
    flat: FLAT
  });
}

describe("classifyLateClaimRepair", () => {
  it("resumes the pending sleep when AI calls ran after the owner hand-back", () => {
    const decision = classify(SUMMER_ACTIONS);
    expect(decision).toEqual({
      repair: true,
      claimerName: "Jason Lane",
      resumeIndex: 3,
      resumeStepId: "week_6_sleep"
    });
  });

  it("skips a late claim that has no AI call after the hand-back", () => {
    const decision = classify(REAL_LATE_ACTIONS);
    expect(decision.repair).toBe(false);
    if (!decision.repair) {
      expect(decision.reason).toContain("hand-back");
    }
  });

  it("skips when the ladder has no pending sleep after the route step", () => {
    const decision = classify(
      SUMMER_ACTIONS,
      STEPS.map((s) => (s.step_type === "sleep" ? { ...s, status: "done" } : s))
    );
    expect(decision.repair).toBe(false);
    if (!decision.repair) expect(decision.reason).toContain("pending sleep");
  });

  it("skips a sleep that is not past the route step", () => {
    const decision = classifyLateClaimRepair({
      actions: SUMMER_ACTIONS,
      lateClaimed: true,
      routeStepIndex: 3,
      steps: STEPS,
      flat: FLAT
    });
    expect(decision.repair).toBe(false);
  });

  it("skips a run that already carries the repair marker", () => {
    const decision = classify(`${SUMMER_ACTIONS}; ${REPAIR_MARKER}`);
    expect(decision.repair).toBe(false);
    if (!decision.repair) expect(decision.reason).toContain("already repaired");
  });

  it("uses the same sleep re-entry prefix the planner stamps", () => {
    const src = readFileSync(
      join(__dirname, "../supabase/functions/_shared/ai_flows/steps.ts"),
      "utf8"
    );
    expect(src).toContain("const marker = `__slept_${step.id}`");
    expect(sleepReentryMarker("week_6_sleep")).toBe("__slept_week_6_sleep");
  });
});

describe("buildRepairedContext", () => {
  const context = {
    routing: {
      claimed_by: "+15550002222",
      claimed_name: "Jason Lane",
      claimed_at_ms: 1,
      late_claimed: true,
      tried: ["+15550002222"],
      offered_log: ["+15550002222"],
      route_step_index: 4
    },
    vars: {
      actions_taken: SUMMER_ACTIONS,
      claimed_agent: "Jason Lane",
      claimed_agent_phone: "+15550002222",
      claimed_agent_eta_minutes: "0",
      __slept_week_5_sleep: "1",
      __slept_week_6_sleep: "1",
      [RESUME_STEP_ID_VAR]: "__end__"
    }
  };

  it("clears the claim, re-arms only the interrupted sleep, and keeps who was offered", () => {
    const next = buildRepairedContext(context, "week_6_sleep");
    const routing = next.routing as Record<string, unknown>;
    const vars = next.vars as Record<string, unknown>;
    expect(routing.claimed_by).toBeUndefined();
    expect(routing.late_claimed).toBeUndefined();
    expect(routing.tried).toEqual(["+15550002222"]);
    expect(routing.offered_log).toEqual(["+15550002222"]);
    expect(vars.claimed_agent).toBe("none");
    expect(vars.__slept_week_6_sleep).toBeUndefined();
    expect(vars.__slept_week_5_sleep).toBe("1");
    expect(vars[RESUME_STEP_ID_VAR]).toBe("week_6_sleep");
    expect(vars.actions_taken).not.toContain("lead claimed late");
    expect(vars.actions_taken).toContain(REPAIR_MARKER);
  });

  it("does not stack a second repair marker", () => {
    const once = buildRepairedContext(context, "week_6_sleep");
    const twice = buildRepairedContext(once, "week_6_sleep");
    const actions = (twice.vars as { actions_taken: string }).actions_taken;
    expect(actions.split(REPAIR_MARKER)).toHaveLength(2);
  });
});
