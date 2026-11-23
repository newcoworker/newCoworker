/**
 * Pure planning core for the skipIfBooked recovery one-shot
 * (scripts/oneshot/rerun-skipifbooked-skipped.ts).
 *
 * The one-shot re-runs ONLY the steps a run skipped with `already_booked`,
 * for the contacts (or run ids) the admin names. It does that by inserting a
 * NEW queued ai_flow_runs row per original run, carrying the recovery marker
 * vars from _shared/ai_flows/skip_if_booked.ts, so the worker sends exactly
 * the listed steps and records every other step skipped. The insert goes
 * straight into ai_flow_runs, never through an enqueue function, which is
 * how the re-entry block is bypassed: only for the named contacts, never
 * anyone else, because no other run is created.
 *
 * Everything here is pure (no Supabase, no clock) so it is unit-testable.
 * The script owns the DB reads/writes, the opt-out/DNC pre-screen, and the
 * ledger write; this module owns the decisions that must be exactly right.
 */
import {
  ALREADY_BOOKED_SKIP,
  SKIP_IF_BOOKED_RECOVERY_FOR_VAR,
  SKIP_IF_BOOKED_RECOVERY_STEPS_VAR,
  SKIP_IF_BOOKED_RECOVERY_VAR
} from "../../../supabase/functions/_shared/ai_flows/skip_if_booked";
import { RESUME_STEP_ID_VAR } from "../../../supabase/functions/_shared/ai_flows/branching";
import {
  BOOKING_PRECHECK_BOOKED_VAR,
  BOOKING_PRECHECK_STAMP_VAR
} from "../../../supabase/functions/_shared/ai_flows/calendar_check";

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
  context: Record<string, unknown>;
};

/** Minimal shape of an ai_flow_run_steps row the planner reads. */
export type RecoveryStepRow = {
  run_id: string;
  step_index: number;
  step_type: string;
  status: string;
  result: Record<string, unknown> | null;
};

/** One step a recovery run will send, with a dry-run preview line. */
export type RecoveryStepPreview = {
  index: number;
  type: string;
  preview: string;
};

export type RecoveryPlan = {
  originalRunId: string;
  businessId: string;
  flowId: string;
  contact: RecoveryLeadIdentity;
  steps: RecoveryStepPreview[];
};

export type RecoverySkipReason =
  | "already_recovered"
  | "no_already_booked_steps"
  | "run_not_found"
  | "run_not_recoverable"
  | "not_in_flow";

/** Only finished runs are recovered, never one still in flight or canceled. */
export const RECOVERABLE_RUN_STATUSES = ["done", "failed"];

export type RecoverySkipped = {
  runId: string;
  reason: RecoverySkipReason;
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
 * Decide which original runs get a recovery run. Exactly one selector kind
 * is honored: run ids win when any are given, otherwise contacts. A run
 * that already has a recovery run is skipped (idempotency: a second script
 * run sends nothing), as is a run with no already_booked steps left.
 */
export function planSkipIfBookedRecovery(args: {
  flowId: string;
  runs: RecoverySourceRun[];
  stepRowsByRunId: Map<string, RecoveryStepRow[]>;
  runIds?: string[];
  contacts?: string[];
  alreadyRecoveredRunIds: Set<string>;
  stepPreview: (flowId: string, stepIndex: number, stepType: string) => string;
}): RecoveryPlanResult {
  const runIds = args.runIds ?? [];
  const contacts = args.contacts ?? [];
  const recoverable = new Set(RECOVERABLE_RUN_STATUSES);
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
    if (!recoverable.has(run.status)) {
      skipped.push({ runId: run.id, reason: "run_not_recoverable" });
      return;
    }
    if (args.alreadyRecoveredRunIds.has(run.id)) {
      skipped.push({ runId: run.id, reason: "already_recovered" });
      return;
    }
    const stepRows = args.stepRowsByRunId.get(run.id) ?? [];
    const booked = alreadyBookedSteps(stepRows);
    if (booked.length === 0) {
      skipped.push({ runId: run.id, reason: "no_already_booked_steps" });
      return;
    }
    plans.push({
      originalRunId: run.id,
      businessId: run.business_id,
      flowId: run.flow_id,
      contact: leadIdentityFromRunContext(run.context),
      steps: booked.map((row) => ({
        index: row.step_index,
        type: row.step_type,
        preview: args.stepPreview(run.flow_id, row.step_index, row.step_type)
      }))
    });
  }

  return { plans, skipped, unmatchedSelectors };
}

/** Dedupe key for a recovery run: unique per original run, traceable. */
export function recoveryDedupeKey(originalRunId: string): string {
  return `skipifbooked-recovery:${originalRunId}`;
}

/**
 * The ai_flow_runs row a recovery run inserts. The context is the original
 * run's context, cloned, with the recovery markers stamped and the stale
 * booking-precheck vars and resume anchor removed: a stale resume anchor
 * would relocate the run onto the step the original run parked on last
 * (usually the end), and a stale booked marker would be a lie about a
 * check this run never makes. current_step 0: the worker's recovery filter
 * skips every step outside the listed set, so the run starts at the top
 * and sends only the listed steps.
 */
export function buildRecoveryRunInsert(plan: RecoveryPlan, originalRun: RecoverySourceRun): {
  business_id: string;
  flow_id: string;
  status: string;
  current_step: number;
  attempt_count: number;
  context: Record<string, unknown>;
  dedupe_key: string;
} {
  const context = JSON.parse(JSON.stringify(originalRun.context ?? {})) as Record<
    string,
    unknown
  >;
  const vars =
    context.vars && typeof context.vars === "object"
      ? (context.vars as Record<string, unknown>)
      : {};
  context.vars = vars;
  delete vars[RESUME_STEP_ID_VAR];
  delete vars[BOOKING_PRECHECK_STAMP_VAR];
  delete vars[BOOKING_PRECHECK_BOOKED_VAR];
  vars[SKIP_IF_BOOKED_RECOVERY_VAR] = "1";
  vars[SKIP_IF_BOOKED_RECOVERY_STEPS_VAR] = plan.steps.map((s) => s.index).join(",");
  vars[SKIP_IF_BOOKED_RECOVERY_FOR_VAR] = plan.originalRunId;
  return {
    business_id: plan.businessId,
    flow_id: plan.flowId,
    status: "queued",
    current_step: 0,
    attempt_count: 0,
    context,
    dedupe_key: recoveryDedupeKey(plan.originalRunId)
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
