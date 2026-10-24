/**
 * Pure edit of HQ's Meta lead flow: drop the one-week wait and the booking
 * text, and park a follow_up_cadence step ahead of the signup/booking goal.
 * The one-shot is the only caller. It is not applied by CI.
 */
import type { AiFlowDefinition, FlowStep } from "@/lib/ai-flows/schema";

const DROP_IDS = new Set(["s_wait_reply", "s_followup_book"]);

const FIRST_NAME_FIELD = {
  name: "lead_first_name",
  description: "The lead's first name only. If you only have a full name, use its first word."
};

const GOAL_EVENTS = [
  { kind: "appointment_booked" as const },
  { kind: "tag_added" as const, tag: "Signed up" },
  { kind: "tag_added" as const, tag: "Booked" }
];

function cadenceStep(): FlowStep {
  return {
    id: "s_cadence",
    type: "follow_up_cadence",
    source: "stored",
    phoneVar: "lead_phone",
    emailVar: "lead_email",
    nameVar: "lead_first_name",
    when: { var: "warm_call_outcome_continue", notEquals: "no" }
  };
}

function ensureLeadFirstName(steps: FlowStep[]): boolean {
  let changed = false;
  for (const step of steps) {
    if (step.type === "extract_text") {
      const hasLead = step.fields.some((field) => field.name === "lead_name" || field.name === "lead_phone");
      if (hasLead && !step.fields.some((field) => field.name === "lead_first_name")) {
        step.fields.push(FIRST_NAME_FIELD);
        changed = true;
      }
    } else if (step.type === "branch") {
      for (const arm of step.branches) {
        if (ensureLeadFirstName(arm.steps)) changed = true;
      }
      if (ensureLeadFirstName(step.else)) changed = true;
    }
  }
  return changed;
}

function sameCadence(step: FlowStep): boolean {
  return step.type === "follow_up_cadence" && JSON.stringify(step) === JSON.stringify(cadenceStep());
}

function strip(steps: FlowStep[]): { steps: FlowStep[]; removed: boolean } {
  let removed = false;
  const next: FlowStep[] = [];
  for (const step of steps) {
    if (DROP_IDS.has(step.id)) {
      removed = true;
      continue;
    }
    if (step.type !== "branch") {
      next.push(step);
      continue;
    }
    let armChanged = false;
    const branches = step.branches.map((arm) => {
      const inner = strip(arm.steps);
      if (!inner.removed) return arm;
      armChanged = true;
      removed = true;
      return { ...arm, steps: inner.steps };
    });
    const els = strip(step.else);
    if (els.removed) removed = true;
    next.push(armChanged || els.removed ? { ...step, branches, else: els.steps } : step);
  }
  return { steps: next, removed };
}

function withGoalEvents(step: Extract<FlowStep, { type: "goal" }>): {
  step: Extract<FlowStep, { type: "goal" }>;
  changed: boolean;
} {
  const events = [...step.events];
  let changed = false;
  if (!events.some((event) => event.kind === "appointment_booked")) {
    events.push({ kind: "appointment_booked" });
    changed = true;
  }
  if (!events.some((event) => event.kind === "tag_added" && event.tag === "Signed up")) {
    events.push({ kind: "tag_added", tag: "Signed up" });
    changed = true;
  }
  if (!events.some((event) => event.kind === "tag_added" && event.tag === "Booked")) {
    events.push({ kind: "tag_added", tag: "Booked" });
    changed = true;
  }
  return changed ? { step: { ...step, events }, changed } : { step, changed: false };
}

export function patchHqMetaLeadDefinition(definition: AiFlowDefinition): {
  definition: AiFlowDefinition;
  changed: boolean;
} {
  const stripped = strip(structuredClone(definition.steps));
  const steps = stripped.steps;
  // Always add the first name. `||` would skip that call when the wait or
  // the booking text is removed, which is the live HQ flow on the first apply.
  const firstNameAdded = ensureLeadFirstName(steps);
  let changed = stripped.removed || firstNameAdded;

  const cadenceAt = steps.findIndex((step) => step.id === "s_cadence");
  const goalAt = steps.findIndex((step) => step.type === "goal" && step.id === "s_goal_booked");
  if (cadenceAt === -1) {
    const step = cadenceStep();
    if (goalAt === -1) steps.push(step);
    else steps.splice(goalAt, 0, step);
    changed = true;
  } else if (!sameCadence(steps[cadenceAt])) {
    steps[cadenceAt] = cadenceStep();
    changed = true;
  }

  const goalIndex = steps.findIndex((step) => step.type === "goal" && step.id === "s_goal_booked");
  if (goalIndex === -1) {
    steps.push({
      id: "s_goal_booked",
      type: "goal",
      label: "Signed up or booked",
      events: [...GOAL_EVENTS]
    });
    changed = true;
  } else {
    const goal = steps[goalIndex] as Extract<FlowStep, { type: "goal" }>;
    const merged = withGoalEvents(goal);
    if (merged.changed) {
      steps[goalIndex] = merged.step;
      changed = true;
    }
  }

  const options = { ...(definition.options ?? {}) };
  if (options.stopOnResponse !== true) {
    options.stopOnResponse = true;
    changed = true;
  }
  if (options.suppressDefaultReply === true) {
    delete options.suppressDefaultReply;
    changed = true;
  }

  return { definition: { ...definition, options, steps }, changed };
}
