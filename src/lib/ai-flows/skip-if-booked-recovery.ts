/**
 * Pure planning core for the skipIfBooked recovery one-shot
 * (scripts/oneshot/rerun-skipifbooked-skipped.ts).
 *
 * The one-shot re-runs ONLY the steps a run skipped with `already_booked`,
 * for the contacts (or run ids) the admin names. It does that by inserting a
 * NEW queued ai_flow_runs row per original run AND step, carrying the
 * recovery marker vars from _shared/ai_flows/skip_if_booked.ts, so the
 * worker sends exactly the listed step and records every other step
 * skipped. One step per recovery run: replaying several skipped sends in a
 * single run would put them back to back with none of the waits, branches,
 * or pacing the original flow had between them. The insert goes straight
 * into ai_flow_runs, never through an enqueue function, which is how the
 * re-entry block is bypassed: only for the named contacts, never anyone
 * else, because no other run is created.
 *
 * A parked original (queued or awaiting_*) is recoverable too, the real runs
 * this exists for are parked, not finished, as long as every recovered step
 * sits below the original's current_step: the original is left untouched and
 * keeps waiting where it parked. A running run and a canceled run are never
 * recovered.
 *
 * Everything here is pure (no Supabase, no clock) so it is unit-testable.
 * The script owns the DB reads/writes, the opt-out/DNC pre-screen, and the
 * ledger write; this module owns the decisions that must be exactly right.
 */
import {
  ALREADY_BOOKED_SKIP,
  SKIP_IF_BOOKED_RECOVERY_FOR_VAR,
  SKIP_IF_BOOKED_RECOVERY_STEP_IDS_VAR,
  SKIP_IF_BOOKED_RECOVERY_STEPS_VAR,
  SKIP_IF_BOOKED_RECOVERY_VAR
} from "../../../supabase/functions/_shared/ai_flows/skip_if_booked";
import { RESUME_STEP_ID_VAR } from "../../../supabase/functions/_shared/ai_flows/branching";
import {
  isOnActivePath,
  type BranchPathHop
} from "../../../supabase/functions/_shared/ai_flows/branching";
import {
  BOOKING_PRECHECK_BOOKED_VAR,
  BOOKING_PRECHECK_STAMP_VAR
} from "../../../supabase/functions/_shared/ai_flows/calendar_check";

/** The worker's quiet-hours bypass var; a recovery run never inherits it. */
export const BYPASS_QUIET_HOURS_VAR = "_bypass_quiet_hours";

export type RecoveryLeadIdentity = {
  name: string;
  phone: string;
  email: string;
};

/** Minimal shape of an ai_flow_runs row the planner reads. */
export type RecoverySourceRun = {
  id: string;
  flow_id: string;
  business_id: string;
  status: string;
  /** Flat cursor: steps below it already executed, the parked step sits on it. */
  current_step: number;
  context: Record<string, unknown>;
  /** The row's dedupe key, when the read selected it; a recovery run's is its recovery key. */
  dedupe_key?: string | null;
  /** When the run started; the script reads it so the inbound-reply guard can bound the reply window. */
  created_at?: string | null;
};

/** Minimal shape of an ai_flow_run_steps row the planner reads. */
export type RecoveryStepRow = {
  run_id: string;
  step_index: number;
  step_type: string;
  status: string;
  result: Record<string, unknown> | null;
  /** When the skip row was written; the script selects it so the planner can compare the step id the definition live then carried at this index. */
  created_at?: string;
};

/** One step a recovery run will send, with a dry-run preview line. */
export type RecoveryStepPreview = {
  index: number;
  type: string;
  preview: string;
};

/** One recovery run: exactly one already_booked step of one original run. */
export type RecoveryPlan = {
  originalRunId: string;
  businessId: string;
  flowId: string;
  contact: RecoveryLeadIdentity;
  step: RecoveryStepPreview;
  /** The step id the current definition carries at this index. */
  stepId: string;
};

export type RecoverySkipReason =
  | "already_recovered"
  | "no_already_booked_steps"
  | "run_not_found"
  | "run_not_recoverable"
  | "not_in_flow"
  | "step_not_reached"
  | "step_definition_changed"
  | "step_not_already_booked"
  | "step_off_active_path"
  | "recovery_run_skipped"
  | "multi_step_refused"
  | "inbound_reply_after_run_start"
  | "email_reply_not_visible"
  | "already_sent_out_of_band"
  | "possible_wrong_number"
  | "reply_check_failed";

/** Finished runs are recovered; their step rows are final. */
export const RECOVERABLE_RUN_STATUSES = ["done", "failed"];

/**
 * Parked runs are recovered too, when every recovered step sits below the
 * original's current_step. Running and canceled runs are never recovered.
 */
export const RECOVERABLE_PARKED_STATUSES = [
  "queued",
  "awaiting_reply",
  "awaiting_call",
  "awaiting_agent",
  "awaiting_approval"
];

export type RecoverySkipped = {
  runId: string;
  reason: RecoverySkipReason;
  /** The step index the skip is about, when it is about one step. */
  stepIndex?: number;
};

export type RecoveryPlanResult = {
  plans: RecoveryPlan[];
  skipped: RecoverySkipped[];
  /** Selectors (run ids or contacts) that matched no run at all. */
  unmatchedSelectors: string[];
};

/**
 * Normalize one contact selector for comparison: a phone-like value becomes
 * its digits with a leading North American 1 stripped, anything else becomes
 * lowercase trimmed text. A phone never equals an email or a name this way.
 */
export function normalizeRecoveryContactKey(value: string): string {
  const trimmed = value.trim();
  if (/^[+()\-.\s\d]+$/.test(trimmed)) {
    const digits = trimmed.replace(/\D/g, "");
    if (digits.length >= 7) {
      return digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
    }
  }
  return trimmed.toLowerCase();
}

/** The lead identity a run carries, from its vars with trigger fallbacks. */
export function leadIdentityFromRunContext(
  context: Record<string, unknown> | null | undefined
): RecoveryLeadIdentity {
  const vars =
    context?.vars && typeof context.vars === "object"
      ? (context.vars as Record<string, unknown>)
      : {};
  const trigger =
    context?.trigger && typeof context.trigger === "object"
      ? (context.trigger as Record<string, unknown>)
      : {};
  const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
  return {
    name: text(vars.lead_name) || text(trigger.guest_name),
    phone: text(vars.lead_phone) || text(trigger.from) || text(trigger.guest_phone),
    email: text(vars.lead_email) || text(trigger.contact_email) || text(trigger.guest_email)
  };
}

/** True when the run's lead matches any of the admin's contact selectors. */
export function runMatchesContacts(
  run: RecoverySourceRun,
  contacts: string[]
): boolean {
  if (contacts.length === 0) return false;
  const identity = leadIdentityFromRunContext(run.context);
  const keys = [identity.name, identity.phone, identity.email]
    .filter((v) => v.length > 0)
    .map(normalizeRecoveryContactKey);
  return contacts.some((c) => keys.includes(normalizeRecoveryContactKey(c)));
}

/**
 * The flat step indexes a run skipped with already_booked, unique and
 * ascending. step_index is the worker's flat cursor, the same index the
 * recovery marker lists.
 */
export function alreadyBookedStepIndexes(stepRows: RecoveryStepRow[]): number[] {
  return alreadyBookedSteps(stepRows).map((r) => r.step_index);
}

/**
 * The step rows behind alreadyBookedStepIndexes: one row per skipped
 * already_booked step index, ascending. First row wins on a duplicate index.
 */
export function alreadyBookedSteps(stepRows: RecoveryStepRow[]): RecoveryStepRow[] {
  const byIndex = new Map<number, RecoveryStepRow>();
  for (const row of stepRows) {
    if (row.status !== "skipped") continue;
    if (row.result?.skipped !== ALREADY_BOOKED_SKIP) continue;
    if (!Number.isInteger(row.step_index) || row.step_index < 0) continue;
    if (!byIndex.has(row.step_index)) byIndex.set(row.step_index, row);
  }
  return [...byIndex.values()].sort((a, b) => a.step_index - b.step_index);
}

/**
 * Key for one skip row's live-then step in the planner's stepsAtSkipTime
 * map: run id plus flat step index. The script builds the map with this
 * key so the two sides cannot drift apart.
 */
export function skipStepKey(runId: string, stepIndex: number): string {
  return `${runId}:${stepIndex}`;
}

/**
 * Decide which original runs get a recovery run. Exactly one selector kind
 * is honored: run ids win when any are given, otherwise contacts. One plan
 * is produced per (original run, already_booked step), so a step replayed
 * now and another hours later are separate applies with separate dedupe
 * keys. A step that already has a recovery run is skipped (per-step
 * idempotency: a second script run sends nothing for it), as is a step the
 * current definition no longer carries under the recorded type, and a step
 * at or past a parked original's current step, which the original has not
 * executed yet.
 *
 * One step per run per apply, unless allowMultiStep is set: replaying
 * several skipped sends for one run in a single apply would put them back
 * to back with none of the waits, branches, or pacing the original flow
 * had between them (the worker claims each recovery run within a minute of
 * its insert). The default plans only the lowest-index plannable step of a
 * run and reports the rest as multi_step_refused; the admin replays the
 * next step as a separate apply, or passes --allow-multi-step to take the
 * old behavior. A step refused for another reason (already recovered, held
 * by the definition check, off the active path) never consumes the one
 * slot: only a step that would actually plan counts toward it.
 */
export function planSkipIfBookedRecovery(args: {
  flowId: string;
  runs: RecoverySourceRun[];
  stepRowsByRunId: Map<string, RecoveryStepRow[]>;
  runIds?: string[];
  contacts?: string[];
  /** Dedupe keys (recoveryDedupeKey) of steps that already have a recovery run. */
  alreadyRecoveredKeys: Set<string>;
  /** When given, only these flat step indexes are recovered. */
  stepIndexes?: number[];
  /**
   * When true, a run may plan more than one already_booked step in a
   * single apply (the pre-durable-fix behavior). Default false: one step
   * per run per apply, further plannable steps report multi_step_refused.
   */
  allowMultiStep?: boolean;
  /** Flat definition steps (id and type per index) the recorded rows are checked against. */
  currentSteps: Array<{
    id: string;
    type: string;
    /** Branch arms the step lives under; empty on the trunk. The planner refuses a step whose recorded branch choice is missing or changed. */
    branchPath?: BranchPathHop[];
  } | null>;
  /**
   * The step the definition live when each skip row was written carried at
   * that index, keyed by skipStepKey(runId, stepIndex). ai_flow_run_steps
   * carries no step id, and index plus type cannot tell a same-type insert
   * above the step from the step itself, so the planner compares the id
   * that sat at the index then with the id the current definition carries
   * there and holds with step_definition_changed when they differ. A null
   * entry means the definition live then had no step at that index. Absent
   * (no entry, or the map itself omitted) means the caller could not
   * determine the live-then definition, and the type check below is the
   * only guard, as in earlier rounds.
   */
  stepsAtSkipTime?: Map<string, { id: string; type: string } | null>;
  stepPreview: (flowId: string, stepIndex: number, stepType: string) => string;
}): RecoveryPlanResult {
  const runIds = args.runIds ?? [];
  const contacts = args.contacts ?? [];
  const finished = new Set(RECOVERABLE_RUN_STATUSES);
  const parked = new Set(RECOVERABLE_PARKED_STATUSES);
  const wanted = args.stepIndexes && args.stepIndexes.length > 0 ? new Set(args.stepIndexes) : null;
  const byId = new Map(args.runs.map((r) => [r.id, r]));
  const plans: RecoveryPlan[] = [];
  const skipped: RecoverySkipped[] = [];
  const unmatchedSelectors: string[] = [];

  if (runIds.length > 0) {
    for (const runId of runIds) {
      const run = byId.get(runId);
      if (!run) {
        skipped.push({ runId, reason: "run_not_found" });
        unmatchedSelectors.push(runId);
        continue;
      }
      if (run.flow_id !== args.flowId) {
        skipped.push({ runId, reason: "not_in_flow" });
        continue;
      }
      planOneRun(run);
    }
  } else {
    for (const run of args.runs) {
      if (run.flow_id !== args.flowId) continue;
      if (!runMatchesContacts(run, contacts)) continue;
      // A recovery run clones the original's lead identity (phone, email,
      // name), so it matches the contact too. It is never an original: skip
      // it with its own reason instead of the misleading
      // no_already_booked_steps a recovery run would otherwise report (its
      // own steps are sends, never already_booked skips).
      const runVars =
        run.context?.vars && typeof run.context.vars === "object"
          ? (run.context.vars as Record<string, unknown>)
          : {};
      if (runVars[SKIP_IF_BOOKED_RECOVERY_VAR] === "1") {
        skipped.push({ runId: run.id, reason: "recovery_run_skipped" });
        continue;
      }
      planOneRun(run);
    }
    for (const contact of contacts) {
      const anyMatch = args.runs.some(
        (r) => r.flow_id === args.flowId && runMatchesContacts(r, [contact])
      );
      if (!anyMatch) unmatchedSelectors.push(contact);
    }
  }

  function planOneRun(run: RecoverySourceRun): void {
    const isFinished = finished.has(run.status);
    const isParked = parked.has(run.status);
    if (!isFinished && !isParked) {
      skipped.push({ runId: run.id, reason: "run_not_recoverable" });
      return;
    }
    const stepRows = args.stepRowsByRunId.get(run.id) ?? [];
    const booked = alreadyBookedSteps(stepRows);
    if (booked.length === 0) {
      if (wanted) {
        for (const index of wanted) {
          skipped.push({ runId: run.id, reason: "step_not_already_booked", stepIndex: index });
        }
      } else {
        skipped.push({ runId: run.id, reason: "no_already_booked_steps" });
      }
      return;
    }
    if (wanted) {
      for (const index of wanted) {
        if (!booked.some((row) => row.step_index === index)) {
          skipped.push({ runId: run.id, reason: "step_not_already_booked", stepIndex: index });
        }
      }
    }
    const selected = wanted ? booked.filter((row) => wanted.has(row.step_index)) : booked;
    // One step per run per apply, unless the caller opted into multi-step:
    // only the first step that would actually plan counts toward the slot,
    // so a step refused for another reason never blocks the next one.
    let plannedForRun = 0;
    for (const row of selected) {
      const index = row.step_index;
      if (args.alreadyRecoveredKeys.has(recoveryDedupeKey(run.id, index))) {
        skipped.push({ runId: run.id, reason: "already_recovered", stepIndex: index });
        continue;
      }
      if (isParked && index >= run.current_step) {
        skipped.push({ runId: run.id, reason: "step_not_reached", stepIndex: index });
        continue;
      }
      const current = args.currentSteps[index] ?? null;
      if (!current || current.type !== row.step_type) {
        skipped.push({ runId: run.id, reason: "step_definition_changed", stepIndex: index });
        continue;
      }
      // Index-shift check: ai_flow_run_steps carries no step id, and the
      // type check above cannot tell a same-type insert above the step
      // from the step itself. Compare the id that sat at this index when
      // the skip row was written with the id the current definition
      // carries there; a difference means the definition shifted under
      // the step, so hold it. Ids, not updated_at: an options-only edit
      // (skipIfBooked: false) keeps the ids, so it still plans.
      const atSkip = args.stepsAtSkipTime?.get(skipStepKey(run.id, index));
      if (atSkip !== undefined && (atSkip === null || atSkip.id !== current.id)) {
        skipped.push({ runId: run.id, reason: "step_definition_changed", stepIndex: index });
        continue;
      }
      // A step inside a branch arm replays only when the original run's own
      // vars still put it on the active path under the current definition.
      // The original took the arm (its already_booked row proves it), and
      // the recovery run clones the __branch_* vars, so a taken arm sends.
      // A missing or changed branch choice means the original never reached
      // this step under the current definition: refuse it here, before any
      // recovery run is created, so no dedupe key is consumed and a later
      // plan (once the flow is fixed) can still recover it.
      const originalVars =
        run.context?.vars && typeof run.context.vars === "object"
          ? (run.context.vars as Record<string, unknown>)
          : {};
      if (!isOnActivePath(current.branchPath ?? [], originalVars)) {
        skipped.push({ runId: run.id, reason: "step_off_active_path", stepIndex: index });
        continue;
      }
      if (plannedForRun >= 1 && !args.allowMultiStep) {
        skipped.push({ runId: run.id, reason: "multi_step_refused", stepIndex: index });
        continue;
      }
      plannedForRun += 1;
      plans.push({
        originalRunId: run.id,
        businessId: run.business_id,
        flowId: run.flow_id,
        contact: leadIdentityFromRunContext(run.context),
        step: {
          index,
          type: row.step_type,
          preview: args.stepPreview(run.flow_id, index, row.step_type)
        },
        stepId: current.id
      });
    }
  }

  return { plans, skipped, unmatchedSelectors };
}

/** Dedupe key for a recovery run: unique per original run AND step index. */
export const RECOVERY_DEDUPE_KEY_PREFIX = "skipifbooked-recovery:";

export function recoveryDedupeKey(originalRunId: string, stepIndex: number): string {
  return `${RECOVERY_DEDUPE_KEY_PREFIX}${originalRunId}:${stepIndex}`;
}

/**
 * The ai_flow_runs row a recovery run inserts. The context is built from
 * the original run's trigger and vars ONLY: waiting_reply, waiting_call,
 * drip, approval, routing, and any other parked-state key are dropped, so
 * the recovery run cannot steal the original's reply, resume its call, or
 * re-offer a route the original still owns. Inside vars the stale booking
 * precheck vars, the resume anchor, and the quiet-hours bypass are removed:
 * a stale resume anchor would relocate the run onto the step the original
 * run parked on last (usually the end), a stale booked marker would be a
 * lie about a check this run never makes, and a bypass the owner granted
 * the original run does not carry to the replay. The recovery markers are
 * stamped, including the step id the planner saw at this index, so the
 * worker can refuse the replay if the definition changed after planning.
 * current_step 0: the worker's recovery filter skips every step outside the
 * listed set, so the run starts at the top and sends only the listed step.
 * The original run row is never touched.
 *
 * opts.earliestClaimAt paces the run: claim_ai_flow_runs skips a queued
 * run whose earliest_claim_at is in the future and clears it on claim, so
 * the worker cannot pick this run up before the given ISO time. Omitted
 * means claimable immediately, as before.
 */
export function buildRecoveryRunInsert(
  plan: RecoveryPlan,
  originalRun: RecoverySourceRun,
  opts?: { earliestClaimAt?: string }
): {
  business_id: string;
  flow_id: string;
  status: string;
  current_step: number;
  attempt_count: number;
  context: Record<string, unknown>;
  dedupe_key: string;
  earliest_claim_at?: string;
} {
  const sourceContext =
    originalRun.context && typeof originalRun.context === "object" ? originalRun.context : {};
  const trigger =
    sourceContext.trigger && typeof sourceContext.trigger === "object"
      ? JSON.parse(JSON.stringify(sourceContext.trigger))
      : {};
  const vars =
    sourceContext.vars && typeof sourceContext.vars === "object"
      ? (JSON.parse(JSON.stringify(sourceContext.vars)) as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  delete vars[RESUME_STEP_ID_VAR];
  delete vars[BOOKING_PRECHECK_STAMP_VAR];
  delete vars[BOOKING_PRECHECK_BOOKED_VAR];
  delete vars[BYPASS_QUIET_HOURS_VAR];
  vars[SKIP_IF_BOOKED_RECOVERY_VAR] = "1";
  vars[SKIP_IF_BOOKED_RECOVERY_STEPS_VAR] = String(plan.step.index);
  vars[SKIP_IF_BOOKED_RECOVERY_STEP_IDS_VAR] = JSON.stringify({
    [plan.step.index]: plan.stepId
  });
  vars[SKIP_IF_BOOKED_RECOVERY_FOR_VAR] = plan.originalRunId;
  return {
    business_id: plan.businessId,
    flow_id: plan.flowId,
    status: "queued",
    current_step: 0,
    attempt_count: 0,
    context: { trigger, vars },
    dedupe_key: recoveryDedupeKey(plan.originalRunId, plan.step.index),
    ...(opts?.earliestClaimAt ? { earliest_claim_at: opts.earliestClaimAt } : {})
  };
}

/** One-line preview of a flow step for the dry-run report. */
export function describeRecoveryStep(step: Record<string, unknown> | null): string {
  if (!step || typeof step !== "object") return "(step not found in the current flow definition)";
  const type = typeof step.type === "string" ? step.type : "unknown";
  const clip = (v: unknown, max = 100): string => {
    if (typeof v !== "string") return "";
    const oneLine = v.replace(/\s+/g, " ").trim();
    return oneLine.length > max ? `${oneLine.slice(0, max)}...` : oneLine;
  };
  const to = typeof step.to === "string" ? step.to : "";
  if (type === "send_sms" || type === "send_whatsapp") {
    return `${type}${to ? ` to ${to}` : ""}: "${clip(step.body)}"`;
  }
  if (type === "send_email") {
    return `send_email${to ? ` to ${to}` : ""}: "${clip(step.subject)}"`;
  }
  if (type === "place_ai_call") {
    return `place_ai_call: "${clip(step.personaTemplate)}"`;
  }
  if (type === "reply_to_comment") {
    return `reply_to_comment: "${clip(step.body)}"`;
  }
  return `${type}: "${clip(step.body ?? step.subject ?? step.personaTemplate)}"`;
}

/** Contact display for the dry-run report: name, then phone, then email. */
export function describeRecoveryContact(contact: RecoveryLeadIdentity): string {
  return [contact.name, contact.phone, contact.email].filter((v) => v.length > 0).join(" ") || "(unnamed contact)";
}
