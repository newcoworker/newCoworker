/**
 * The `options.skipIfBooked` flow option and the recovery-run markers.
 *
 * Default behavior is UNCHANGED: before an outward touch, the ai-flow-worker
 * runs the booking precheck, and a lead who already has an upcoming booking
 * either jumps to the flow's appointment_booked goal or has the lead-facing
 * step skipped with `already_booked`. A flow that sets
 * `options.skipIfBooked: false` opts OUT of that gate entirely: no precheck
 * call, no jump to the booked goal, no already_booked skip. The option exists
 * for flows whose audience is ALREADY booked on purpose, a Black Friday send
 * to current clients, for example, where the booking is the reason they are
 * in the flow, not a reason to skip them.
 *
 * Recovery runs (scripts/oneshot/rerun-skipifbooked-skipped.ts) carry
 * run-context vars so the worker sends ONLY the steps that were skipped with
 * already_booked, and nothing else from the original run:
 *   - SKIP_IF_BOOKED_RECOVERY_VAR ("1"): this run is a recovery run. The
 *     booking precheck and the lead-dedupe gate are both skipped for it, so
 *     a contact the original run already handled is not re-suppressed or
 *     re-canceled as a duplicate.
 *   - SKIP_IF_BOOKED_RECOVERY_STEPS_VAR: comma-separated flat step indexes
 *     (the same indexes ai_flow_run_steps.step_index records) that this run
 *     may send. Every other step is recorded skipped as
 *     RECOVERY_NOT_INCLUDED_SKIP and never runs, so a notify_owner or
 *     post-goal step the original run already fired is not replayed. A
 *     missing or unparseable list on a recovery run sends NOTHING (fail
 *     closed), never the whole flow.
 *   - SKIP_IF_BOOKED_RECOVERY_FOR_VAR: the original run id.
 *   - SKIP_IF_BOOKED_RECOVERY_STEP_IDS_VAR: the step id the planner saw at
 *     each listed index, so the worker can refuse a replay whose step was
 *     edited after planning.
 */

export const SKIP_IF_BOOKED_RECOVERY_VAR = "__skip_if_booked_recovery";
export const SKIP_IF_BOOKED_RECOVERY_STEPS_VAR = "__skip_if_booked_recovery_steps";
/** Run-context var naming the original run a recovery run replays. */
export const SKIP_IF_BOOKED_RECOVERY_FOR_VAR = "__skip_if_booked_recovery_for";
/**
 * Run-context var recording the step id the planner saw at each recovered
 * index, as a JSON object ({"2": "s_first"}). The worker refuses to send
 * when the step now at that index carries a different id, so a flow edit
 * between --apply and the worker tick cannot redirect the replay onto a
 * different step.
 */
export const SKIP_IF_BOOKED_RECOVERY_STEP_IDS_VAR = "__skip_if_booked_recovery_step_ids";
/** Skip reason recorded for steps a recovery run deliberately does not send. */
export const RECOVERY_NOT_INCLUDED_SKIP = "recovery_not_included";
/** Skip reason the booking precheck records, the marker recovery replays. */
export const ALREADY_BOOKED_SKIP = "already_booked";

/**
 * Defer reasons a pending step row can carry that prove the step was
 * deferred BEFORE sending, so the pending row does not mean a send may
 * have happened and the recovery claim may be freed:
 * - flow_time_window: the flow send window was closed;
 * - sms_quiet_hours: quiet hours held the text, and no email went out
 *   (sms_quiet_hours_emailed means the email DID go out, so it counts);
 * - call_window: the call window was closed;
 * - voice budget (...): the voice budget blocked the call;
 * - carrier capacity (...): the carrier had no capacity for the call.
 * Every other deferred pending row counts as possibly sent: a
 * follow_up_cadence defer (quiet/gap/next_touch/paused/burst) follows a
 * send the same step already made, a wait_for_call or warm-call retry may
 * have placed the call, and a reason the code does not recognize (or a
 * missing reason) fails closed. The voice-budget and carrier-capacity
 * reasons carry a parenthetical detail, so they match by prefix.
 */
export const PRE_SEND_DEFER_REASONS = ["flow_time_window", "sms_quiet_hours", "call_window", "first_touch_window"] as const;

export function isPreSendDeferReason(reason: unknown): boolean {
  if (typeof reason !== "string") return false;
  if ((PRE_SEND_DEFER_REASONS as readonly string[]).includes(reason)) return true;
  return reason.startsWith("voice budget") || reason.startsWith("carrier capacity");
}

/** Minimal shape of a flow definition's options, shared by both sides. */
export type SkipIfBookedOptions = {
  options?: { skipIfBooked?: unknown } | null;
};

/**
 * True unless the flow EXPLICITLY opts out with skipIfBooked: false.
 * Omitted, true, and any non-boolean value all mean "skip if booked", the
 * behavior every existing flow already has.
 */
export function flowSkipsIfBooked(def: SkipIfBookedOptions | null | undefined): boolean {
  return def?.options?.skipIfBooked !== false;
}

/** True when this run's context vars carry the recovery marker. */
export function isSkipIfBookedRecoveryRun(
  vars: Record<string, unknown> | null | undefined
): boolean {
  return vars?.[SKIP_IF_BOOKED_RECOVERY_VAR] === "1";
}

/**
 * Whether the booking precheck gate applies to this run at all: the flow
 * must not have opted out with skipIfBooked: false, and the run must not be
 * a recovery run (which replays already-skipped sends, so re-checking would
 * re-skip the very sends it exists to deliver). Default (no option) is true.
 */
export function bookingPrecheckAppliesForRun(
  def: SkipIfBookedOptions | null | undefined,
  vars: Record<string, unknown> | null | undefined
): boolean {
  return flowSkipsIfBooked(def) && !isSkipIfBookedRecoveryRun(vars);
}

/**
 * The flat step indexes a recovery run may send, parsed from the recovery
 * steps var. Returns null when the run is not a recovery run, so callers
 * treat that as "no recovery steps". A recovery run whose steps var is
 * missing or unparseable returns an EMPTY set, never null: null means "send
 * everything" to recoveryStepIncluded, and a present marker with a bad step
 * list must send nothing, not the whole flow.
 */
export function parseRecoveryStepIndexes(
  vars: Record<string, unknown> | null | undefined
): Set<number> | null {
  if (!isSkipIfBookedRecoveryRun(vars)) return null;
  const raw = vars?.[SKIP_IF_BOOKED_RECOVERY_STEPS_VAR];
  if (typeof raw !== "string") return new Set();
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const n = Number(trimmed);
    if (Number.isInteger(n) && n >= 0) out.add(n);
  }
  return out;
}

/**
 * The step id recorded per recovered index, parsed from the recovery
 * step-ids var. Returns null when the run is not a recovery run or the var
 * is missing/unparseable; entries with a bad index or an empty id are
 * dropped. The worker treats a null map on a recovery run as a mismatch
 * (fail closed), it never sends a step it cannot verify.
 */
export function parseRecoveryStepIds(
  vars: Record<string, unknown> | null | undefined
): Map<number, string> | null {
  if (!isSkipIfBookedRecoveryRun(vars)) return null;
  const raw = vars?.[SKIP_IF_BOOKED_RECOVERY_STEP_IDS_VAR];
  if (typeof raw !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const out = new Map<number, string>();
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const n = Number(key);
    if (Number.isInteger(n) && n >= 0 && typeof value === "string" && value.length > 0) {
      out.set(n, value);
    }
  }
  return out;
}

/**
 * Whether flat step `index` may send on this run: any step on a normal run,
 * only the listed steps on a recovery run.
 */
export function recoveryStepIncluded(
  vars: Record<string, unknown> | null | undefined,
  index: number
): boolean {
  const steps = parseRecoveryStepIndexes(vars);
  if (steps === null) return true;
  return steps.has(index);
}
