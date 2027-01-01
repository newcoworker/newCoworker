/**
 * Stop-on-response (GHL "stop on response" / FUB "pause on reply").
 *
 * When a lead texts back, every pending run of a flow whose
 * `options.stopOnResponse` is true is CANCELED for that lead, the whole
 * point of the setting is "once they answer, stop the scheduled follow-ups".
 * Mirrors goal_events.ts in shape and guarantees:
 *
 *   - only the machine-parked states are touched (queued, including
 *     sleep/quiet-hour deferrals, awaiting_reply, awaiting_call); runs
 *     parked on a HUMAN (awaiting_approval / awaiting_agent) are left alone;
 *   - a run waiting for THIS sender's reply is never canceled: the flow
 *     authored that wait, so the reply must flow through its branch logic.
 *     Two layers cover the two timings, `excludeRunIds` exempts runs whose
 *     resume already CONSUMED the reply (they are `queued` again by now),
 *     and the awaiting_reply-on-this-sender guard exempts runs whose resume
 *     lost its revision race (still parked), so a race can never turn the
 *     reply into a cancel that eats it;
 *   - test runs are never touched (a real reply must not eat a dry run);
 *   - revision-gated writes: losing a race to a claim/resume means the run
 *     moved on and this stop no longer applies;
 *   - best-effort everywhere: a failure here never breaks the inbound path.
 *
 * The cancel mirrors the owner "Stop this run" shape (`status: canceled`,
 * `context.canceled` audit entry) so the runs page renders it natively.
 *
 * Author-time contradiction (stopOnResponse + a "replied" goal) is rejected
 * by validateDefinitionSemantics, so the two reply reactions never compete
 * on one flow.
 *
 * Pause-on-response (`options.pauseOnResponse: { days }`) is the softer
 * sibling, kept in this module because it shares the lookup shapes and the
 * same guarantees: a lead reply PARKS their pending runs of the flow until
 * the pause ends instead of canceling them, so the follow-up cadence
 * resumes at the next pending step (no resends, no restart). A reply during
 * the pause extends it. Only signup/conversion (a goal jump), STOP/opt-out,
 * or DNC ends the sequence. The pause itself is one run var
 * (`__fu_response_paused_until`, see follow_up_cadence.ts) plus
 * `earliest_claim_at` pushed to the pause end, so the worker cannot wake
 * the run early; the cadence step defers past quiet hours on resume and
 * ignores replies from before the pause when deciding whether the lead
 * answered. The inbound row that caused the pause is recorded alongside
 * it (`__fu_response_pause_trigger`, one id per channel), so the backstop
 * can exclude exactly that message even if its row was inserted after the
 * pause was stamped. Never combined with stopOnResponse or a "replied" goal
 * (rejected at save, like the stop contradiction).
 *
 * Wait-for-reply sequences pause by default (Item E, BA Fitness): a
 * follow-up sequence built from `wait_for_reply` steps holds its canned
 * nudges for 5 days on any substantive inbound reply, even when the flow
 * never set pauseOnResponse, and including the run that was waiting on
 * that reply. Round 2 narrows what "pause" parks: the reply resumes the
 * run at once and every non-lead-facing authored step keeps running
 * immediately (branch, classify, extract, notify_owner, notify_team,
 * update_contact, upsert_customer, goal, tags, wait_for_reply), so an HQ
 * Demo/Webchat reply alert and a KYP closing update_contact/goal never
 * wait out the pause. Only a lead-facing send (send_sms, send_email, an
 * AI call to the lead) reached before the pause end is held: the stamp
 * here records the hold end on its own var
 * (`__fu_wait_sequence_paused_until`, distinct from the explicit
 * pauseOnResponse var) WITHOUT pushing earliest_claim_at, and the worker
 * reparks the run right before that step until the hold ends, resuming
 * there with the step gates re-checked. A send skipped by its own
 * when-gate holds nothing. Queued runs between nudges and runs parked on
 * a later wait get the same stamp and the same worker hold when they
 * next run. A new substantive reply during the hold extends it; when the
 * run is already reparked before a lead send, its claim moves with the
 * extension, and otherwise the claim is left exactly as it was. The
 * coworker's conversational reply is unaffected. Sequences end only on
 * booking/sign-up (goal jump), opt-out, or the authored decline branch.
 * Never paused this way: agent claim waits and owner approvals
 * (human-parked statuses, plus flows carrying route_to_team / warm_call /
 * approval_gate steps), booked-call reminders (calendar-triggered
 * flows), and stopOnResponse flows (they cancel instead). An explicit
 * pauseOnResponse keeps its own days, its wait exemption, and its
 * whole-run park; an invalid one is never guessed into the default.
 *
 * Round 3 closes the stamp race: a wait reply requeues its run before
 * the stamp lands and the worker can claim it first, so a lost stamp is
 * retried once after re-reading the run (pauseRunWithRetry), and a run
 * already executing is covered by the worker backstop, which re-reads
 * the lead's latest substantive reply right before a lead-facing send
 * and holds inside the 5 day window, so a reply during execution
 * extends the hold the same way. A held follow_up_cadence step honors
 * the wait-sequence var as a pause (cadenceRecordedPause) and resumes
 * after it instead of ending on the reply that opened it.
 */
import { emailIlikePattern } from "../contact_key.ts";
import {
  RESPONSE_PAUSE_VAR,
  WAIT_SEQUENCE_HOLD_VAR,
  WAIT_SEQUENCE_PAUSE_DAYS,
  WAIT_SEQUENCE_PAUSE_LEAD_VAR,
  WAIT_SEQUENCE_PAUSE_VAR,
  isSubstantiveReplyText,
  pauseOnResponseDays,
  readResponsePauseMs,
  readWaitSequencePauseMs,
  responsePauseUntilMs,
  topReplyText,
  writeResponsePauseTrigger
} from "../follow_up_cadence.ts";
import { isTestModeTrigger } from "./test_mode.ts";

export { WAIT_SEQUENCE_PAUSE_DAYS, isSubstantiveReplyText };

/** `context.canceled.by` marker for a stop-on-response cancel. */
export const STOP_ON_RESPONSE_CANCELED_BY = "stop_on_response";

/** Run statuses a response stop may cancel (never the human-parked ones). */
const STOPPABLE_STATUSES = ["queued", "awaiting_reply", "awaiting_call"] as const;

/** Most runs one reply will stop per lead (same bound as the goal jumps). */
const MAX_RUNS_PER_EVENT = 25;

// Minimal structural client (matches the _shared convention): only the query
// shapes this module uses, so both the edge runtime client and test fakes fit.
// deno-lint-ignore no-explicit-any
type AnyClient = any;

export type ResponseStopResult = {
  /** Runs canceled because their flow stops on response. */
  stoppedRuns: number;
};

const NOOP: ResponseStopResult = { stoppedRuns: 0 };

type CandidateRun = {
  id: string;
  flow_id: string;
  status: string;
  context: Record<string, unknown> | null;
  revision: number;
  earliest_claim_at?: string | null;
};

/** Is this run parked on a wait_for_reply watching exactly this sender? */
function isAwaitingThisSendersReply(run: CandidateRun, leadE164: string): boolean {
  if (run.status !== "awaiting_reply") return false;
  const waiting = run.context?.waiting_reply as { from?: unknown } | undefined;
  return typeof waiting?.from === "string" && waiting.from === leadE164;
}

/**
 * Cancel every pending stop-on-response run for this lead. Never throws; a
 * failure on one run never blocks the others.
 */
export async function stopRunsOnResponse(
  supabase: AnyClient,
  businessId: string,
  leadE164: string,
  excludeRunIds: string[] = []
): Promise<ResponseStopResult> {
  if (!leadE164) return NOOP;
  try {
    // The lead's pending runs, matched by the same identity keys the goal
    // jumps use: the triggering sender, the extracted lead phone, or the
    // number a wait/call is parked on.
    const { data, error } = await supabase
      .from("ai_flow_runs")
      .select("id, flow_id, status, context, revision")
      .eq("business_id", businessId)
      .in("status", [...STOPPABLE_STATUSES])
      .or(
        `context->trigger->>from.eq.${leadE164},context->vars->>lead_phone.eq.${leadE164},context->waiting_reply->>from.eq.${leadE164},context->waiting_call->>to.eq.${leadE164}`
      )
      .limit(MAX_RUNS_PER_EVENT);
    if (error) {
      console.error("response_stop: run lookup", error);
      return NOOP;
    }
    const runs = ((data ?? []) as CandidateRun[]).filter(
      (r) =>
        !excludeRunIds.includes(r.id) &&
        !isTestModeTrigger(r.context?.trigger as Record<string, unknown> | undefined) &&
        // A run parked awaiting THIS sender's reply owns that reply by
        // definition, the resume path feeds it through the authored wait
        // logic. excludeRunIds covers resumes that WON their revision race;
        // this guard covers the ones that LOST it (the run is still
        // awaiting_reply here) so a race can never turn the reply into a
        // cancel that eats it. Waits parked on a DIFFERENT number remain
        // cancelable like any other pending follow-up.
        !isAwaitingThisSendersReply(r, leadE164)
    );
    if (runs.length === 0) return NOOP;

    const stopFlowIds = await loadStopOnResponseFlowIds(supabase, [
      ...new Set(runs.map((r) => r.flow_id))
    ]);
    if (stopFlowIds.size === 0) return NOOP;

    let stopped = 0;
    for (const run of runs) {
      if (!stopFlowIds.has(run.flow_id)) continue;
      if (await cancelRun(supabase, run)) stopped += 1;
    }
    return { stoppedRuns: stopped };
  } catch (e) {
    console.error("stopRunsOnResponse", e);
    return NOOP;
  }
}

/**
 * Cancel pending stop-on-response runs for a person who emailed back.
 * The address is matched with a filter, never spliced into an or() string:
 * commas and dots in an email break that filter. Never throws.
 */
export async function stopRunsOnEmailResponse(
  supabase: AnyClient,
  businessId: string,
  leadEmail: string
): Promise<ResponseStopResult> {
  const email = leadEmail.trim().toLowerCase();
  if (!email || !email.includes("@")) return NOOP;
  try {
    const { data, error } = await supabase
      .from("ai_flow_runs")
      .select("id, flow_id, status, context, revision")
      .eq("business_id", businessId)
      .in("status", [...STOPPABLE_STATUSES])
      .filter("context->vars->>lead_email", "ilike", emailIlikePattern(email))
      .limit(MAX_RUNS_PER_EVENT);
    if (error) {
      console.error("response_stop: email run lookup", error);
      return NOOP;
    }
    const runs = ((data ?? []) as CandidateRun[]).filter(
      (r) => !isTestModeTrigger(r.context?.trigger as Record<string, unknown> | undefined)
    );
    if (runs.length === 0) return NOOP;
    const stopFlowIds = await loadStopOnResponseFlowIds(supabase, [
      ...new Set(runs.map((r) => r.flow_id))
    ]);
    if (stopFlowIds.size === 0) return NOOP;
    let stopped = 0;
    for (const run of runs) {
      if (!stopFlowIds.has(run.flow_id)) continue;
      if (await cancelRun(supabase, run)) stopped += 1;
    }
    return { stoppedRuns: stopped };
  } catch (e) {
    console.error("stopRunsOnEmailResponse", e);
    return NOOP;
  }
}

export type ResponsePauseResult = {
  /** Runs paused because their flow pauses on response. */
  pausedRuns: number;
};

const PAUSE_NOOP: ResponsePauseResult = { pausedRuns: 0 };

/** `context.response_pause` marker for a pause-on-response park. */
export const PAUSE_ON_RESPONSE_PAUSED_BY = "pause_on_response";

/**
 * Pause every pending run of a pausing flow for this lead until the reply
 * plus the flow's pause days. Same candidate shape and guards as the stop
 * path (machine-parked states only, test runs exempt, revision-gated
 * writes, best-effort everywhere), but the run is never canceled. An
 * explicit pauseOnResponse parks the whole run (pause var stamped,
 * `earliest_claim_at` pushed to the pause end, wait-consuming runs
 * exempt); a default wait-sequence pause stamps its own hold var and
 * leaves the claim alone, so only lead-facing sends wait (see pauseRun).
 * A second reply during the pause extends it: the new end is the later
 * of the recorded end and this reply plus the flow's days.
 * `triggerSmsId` is the sms_inbound_jobs row that carried this reply; it is
 * recorded on the run so the backstop never counts that message as a new
 * reply, even if its row lands after the pause stamp. When the id is
 * unknown (a retried webhook whose insert deduped) the existing trigger is
 * kept, never cleared.
 */
export async function pauseRunsOnResponse(
  supabase: AnyClient,
  businessId: string,
  leadE164: string,
  excludeRunIds: string[] = [],
  nowMs: number = Date.now(),
  triggerSmsId?: string,
  bodyText?: string
): Promise<ResponsePauseResult> {
  if (!leadE164) return PAUSE_NOOP;
  try {
    const runs = await loadSmsResponseRuns(supabase, businessId, leadE164);
    if (runs === null || runs.length === 0) return PAUSE_NOOP;
    const plans = await loadFlowPausePlans(
      supabase,
      [...new Set(runs.map((r) => r.flow_id))],
      isSubstantiveReplyText(bodyText)
    );
    if (plans.size === 0) return PAUSE_NOOP;
    let paused = 0;
    for (const run of runs) {
      const plan = plans.get(run.flow_id);
      if (plan === undefined) continue;
      // The run whose wait consumed this reply (resumed, or still parked
      // after a lost race) is exempt for an explicit pauseOnResponse flow,
      // whose authored branch logic owns the turn. A default wait-sequence
      // pause stamps exactly that run: the reply is the reason its next
      // canned nudge must wait, while its branch logic runs at once.
      const consumedThisReply =
        excludeRunIds.includes(run.id) || isAwaitingThisSendersReply(run, leadE164);
      if (consumedThisReply && !plan.includeWaitConsumed) continue;
      const days = plan.days;
      if (
        await pauseRunWithRetry(
          supabase,
          run,
          responsePauseUntilMs(nowMs, days),
          days,
          nowMs,
          triggerSmsId ? { channel: "sms", id: triggerSmsId } : undefined,
          plan,
          leadE164,
          // On a re-read, an explicit pause still never stamps a run that
          // parked on this sender's reply during the race.
          (fresh) => plan.includeWaitConsumed || !isAwaitingThisSendersReply(fresh, leadE164)
        )
      ) {
        paused += 1;
      }
    }
    return { pausedRuns: paused };
  } catch (e) {
    console.error("pauseRunsOnResponse", e);
    return PAUSE_NOOP;
  }
}

/**
 * Pause pending pause-on-response runs for a person who emailed back.
 * Same email match as the stop path (filter, never spliced into an or()
 * string). `triggerEmailId` is the email_log row that carried this reply,
 * recorded on the run for the same backstop exclusion as the SMS path.
 * Only the sender-typed top of the email is judged substantive, never
 * the quoted history below it, matching the worker backstop.
 * Never throws.
 */
export async function pauseRunsOnEmailResponse(
  supabase: AnyClient,
  businessId: string,
  leadEmail: string,
  nowMs: number = Date.now(),
  triggerEmailId?: string,
  bodyText?: string
): Promise<ResponsePauseResult> {
  const email = leadEmail.trim().toLowerCase();
  if (!email || !email.includes("@")) return PAUSE_NOOP;
  try {
    const { data, error } = await supabase
      .from("ai_flow_runs")
      .select("id, flow_id, status, context, revision, earliest_claim_at")
      .eq("business_id", businessId)
      .in("status", [...STOPPABLE_STATUSES])
      .filter("context->vars->>lead_email", "ilike", emailIlikePattern(email))
      .limit(MAX_RUNS_PER_EVENT);
    if (error) {
      console.error("response_pause: email run lookup", error);
      return PAUSE_NOOP;
    }
    const runs = ((data ?? []) as CandidateRun[]).filter(
      (r) =>
        (STOPPABLE_STATUSES as readonly string[]).includes(r.status) &&
        !isTestModeTrigger(r.context?.trigger as Record<string, unknown> | undefined)
    );
    if (runs.length === 0) return PAUSE_NOOP;
    const plans = await loadFlowPausePlans(
      supabase,
      [...new Set(runs.map((r) => r.flow_id))],
      isSubstantiveReplyText(bodyText === undefined ? undefined : topReplyText(bodyText))
    );
    if (plans.size === 0) return PAUSE_NOOP;
    let paused = 0;
    for (const run of runs) {
      const plan = plans.get(run.flow_id);
      if (plan === undefined) continue;
      const days = plan.days;
      if (
        await pauseRunWithRetry(
          supabase,
          run,
          responsePauseUntilMs(nowMs, days),
          days,
          nowMs,
          triggerEmailId ? { channel: "email", id: triggerEmailId } : undefined,
          plan,
          email
        )
      ) {
        paused += 1;
      }
    }
    return { pausedRuns: paused };
  } catch (e) {
    console.error("pauseRunsOnEmailResponse", e);
    return PAUSE_NOOP;
  }
}

/**
 * The lead's pending SMS runs, matched by the same identity keys the stop
 * path uses. Returns null when the lookup itself failed (logged), so the
 * caller can noop without trusting an empty page.
 */
async function loadSmsResponseRuns(
  supabase: AnyClient,
  businessId: string,
  leadE164: string
): Promise<CandidateRun[] | null> {
  const { data, error } = await supabase
    .from("ai_flow_runs")
    .select("id, flow_id, status, context, revision, earliest_claim_at")
    .eq("business_id", businessId)
    .in("status", [...STOPPABLE_STATUSES])
    .or(
      `context->trigger->>from.eq.${leadE164},context->vars->>lead_phone.eq.${leadE164},context->waiting_reply->>from.eq.${leadE164},context->waiting_call->>to.eq.${leadE164}`
    )
    .limit(MAX_RUNS_PER_EVENT);
  if (error) {
    console.error("response_pause: run lookup", error);
    return null;
  }
  // Human-parked runs (awaiting_agent claim waits, awaiting_approval
  // owner approvals) are never candidates, even if a lookup ever returned
  // one: the status filter above is the query shape, this is the guard.
  // Wait-consuming runs stay in the page; whether they pause depends on
  // the flow's plan, decided by the caller.
  return ((data ?? []) as CandidateRun[]).filter(
    (r) =>
      (STOPPABLE_STATUSES as readonly string[]).includes(r.status) &&
      !isTestModeTrigger(r.context?.trigger as Record<string, unknown> | undefined)
  );
}

/** Step types a flow definition carries, branch arms included. */
function collectStepTypes(definition: unknown): Set<string> {
  const types = new Set<string>();
  const visit = (steps: unknown): void => {
    if (!Array.isArray(steps)) return;
    for (const step of steps) {
      if (!step || typeof step !== "object") continue;
      const s = step as { type?: unknown; branches?: unknown; else?: unknown };
      if (typeof s.type === "string") types.add(s.type);
      if (Array.isArray(s.branches)) {
        for (const arm of s.branches) {
          if (arm && typeof arm === "object") visit((arm as { steps?: unknown }).steps);
        }
      }
      visit(s.else);
    }
  };
  if (definition && typeof definition === "object") {
    visit((definition as { steps?: unknown }).steps);
  }
  return types;
}

/** Trigger channels a flow definition declares (primary plus extras). */
function triggerChannels(definition: unknown): string[] {
  if (!definition || typeof definition !== "object") return [];
  const def = definition as { trigger?: unknown; triggers?: unknown };
  const channels: string[] = [];
  const read = (trigger: unknown): void => {
    if (trigger && typeof trigger === "object") {
      const channel = (trigger as { channel?: unknown }).channel;
      if (typeof channel === "string") channels.push(channel);
    }
  };
  read(def.trigger);
  if (Array.isArray(def.triggers)) for (const trigger of def.triggers) read(trigger);
  return channels;
}

type FlowPausePlan = {
  /** Days this reply pauses the flow's runs. */
  days: number;
  /**
   * True for the default wait-sequence pause: the run whose wait consumed
   * this reply is stamped too. False for an explicit pauseOnResponse,
   * whose wait-consuming runs stay exempt as before.
   */
  includeWaitConsumed: boolean;
  /**
   * True for the default wait-sequence pause: only lead-facing sends are
   * held (the worker reparks right before one), so the stamp records the
   * hold end on its own var and does not push earliest_claim_at. False
   * for an explicit pauseOnResponse, which parks the whole run exactly as
   * before.
   */
  leadHoldOnly: boolean;
};

/**
 * How one flow reacts to this reply, or null when it does not pause.
 * An explicit pauseOnResponse wins with its own days (an invalid one is
 * never guessed into the default). Otherwise a follow-up sequence built
 * from wait_for_reply steps pauses 5 days on a substantive reply, unless
 * it is a claim/approval flow (route_to_team, warm_call, approval_gate),
 * a booked-call reminder (calendar trigger), or a stopOnResponse flow.
 */
function flowPausePlan(definition: unknown, substantive: boolean): FlowPausePlan | null {
  const def =
    definition && typeof definition === "object"
      ? (definition as { options?: Record<string, unknown> })
      : null;
  const options =
    def?.options && typeof def.options === "object" ? def.options : undefined;
  if (options && "pauseOnResponse" in options) {
    const days = pauseOnResponseDays(options);
    return days === null ? null : { days, includeWaitConsumed: false, leadHoldOnly: false };
  }
  if (!substantive) return null;
  if (options?.stopOnResponse === true) return null;
  if (triggerChannels(definition).includes("calendar")) return null;
  const types = collectStepTypes(definition);
  if (!types.has("wait_for_reply")) return null;
  if (types.has("route_to_team") || types.has("warm_call") || types.has("approval_gate")) {
    return null;
  }
  return { days: WAIT_SEQUENCE_PAUSE_DAYS, includeWaitConsumed: true, leadHoldOnly: true };
}

/**
 * Is this definition a default wait-sequence hold flow, the kind the
 * worker backstop re-reads the lead's latest substantive reply for right
 * before a lead-facing send? An explicit pauseOnResponse flow is not:
 * its whole-run park is unchanged and its wait-consuming runs stay
 * exempt.
 */
export function isWaitSequenceHoldFlow(definition: unknown): boolean {
  return flowPausePlan(definition, true)?.leadHoldOnly === true;
}

/** Pause plan per flow id for flows that pause on this reply. */
async function loadFlowPausePlans(
  supabase: AnyClient,
  flowIds: string[],
  substantive: boolean
): Promise<Map<string, FlowPausePlan>> {
  const out = new Map<string, FlowPausePlan>();
  const { data, error } = await supabase
    .from("ai_flows")
    .select("id, definition")
    .in("id", flowIds)
    .eq("enabled", true)
    .is("deleted_at", null);
  if (error) {
    console.error("response_pause: flow lookup", error);
    return out;
  }
  for (const row of (data ?? []) as Array<{ id: string; definition?: unknown }>) {
    const plan = flowPausePlan(row.definition, substantive);
    if (plan !== null) out.set(row.id, plan);
  }
  return out;
}

/**
 * Stamp one run's pause, retrying a lost stamp once after re-reading
 * the run (round 3). A wait reply requeues its run before this stamp
 * lands, so the revision-gated write can miss a run that is still
 * parked or queued under a newer revision; that stamp must not be
 * dropped, or the canned nudge goes out unstamped. The re-read row is
 * stamped only while it is still machine-parked and still eligible: a
 * run the worker already claimed is executing from its own copy of the
 * context, so a stamp here would be clobbered on its next persist. That
 * run is covered instead by the worker backstop, which re-reads the
 * lead's latest substantive reply right before a lead-facing send and
 * holds inside the window, extension replies included.
 */
async function pauseRunWithRetry(
  supabase: AnyClient,
  run: CandidateRun,
  untilMs: number,
  days: number,
  nowMs: number,
  trigger: { channel: "sms" | "email"; id: string } | undefined,
  plan: FlowPausePlan,
  leadIdentity: string,
  stillEligible?: (fresh: CandidateRun) => boolean
): Promise<boolean> {
  if (await pauseRun(supabase, run, untilMs, days, nowMs, trigger, plan, leadIdentity)) {
    return true;
  }
  const { data, error } = await supabase
    .from("ai_flow_runs")
    .select("id, flow_id, status, context, revision, earliest_claim_at")
    .eq("id", run.id)
    .maybeSingle();
  if (error) {
    console.error("response_pause: run re-read", error);
    return false;
  }
  const fresh = data as CandidateRun | null;
  if (
    !fresh ||
    !(STOPPABLE_STATUSES as readonly string[]).includes(fresh.status) ||
    isTestModeTrigger(fresh.context?.trigger as Record<string, unknown> | undefined) ||
    (stillEligible !== undefined && !stillEligible(fresh))
  ) {
    return false;
  }
  return pauseRun(supabase, fresh, untilMs, days, nowMs, trigger, plan, leadIdentity);
}

/**
 * Stamp one run's pause until `untilMs`, per the flow's plan. The pause
 * var is the later of the recorded end and this reply's end, so a reply
 * during the pause extends it. When `trigger` is given, the inbound row
 * that caused this pause is recorded on the run so the backstop excludes
 * exactly that message; without one the existing trigger is kept, never
 * cleared. Returns whether the stamp landed (false = revision race lost
 * or a write failure). Status is untouched either way.
 *
 * An explicit pauseOnResponse parks the whole run: the claim is pushed to
 * the pause end (never pulled earlier than a later resume the run already
 * holds), exactly as before.
 *
 * A default wait-sequence pause holds only lead-facing sends, so the
 * stamp records the hold end and the lead identity on their own vars and
 * leaves earliest_claim_at exactly as it was: a resumed run runs its
 * non-lead steps at once, a queued run keeps its authored sleep or quiet
 * deferral, and a run parked on a later wait keeps its park. The one
 * exception is a run the worker already reparked right before a held
 * lead send (hold marker set, claim at the old hold end): an extension
 * moves its claim to the new end too, so the held send cannot wake at
 * the old end. A goal jump clears the claim, so a jumped run never
 * matches that shape and its goal step is never delayed by an extension.
 */
async function pauseRun(
  supabase: AnyClient,
  run: CandidateRun,
  untilMs: number,
  days: number,
  nowMs: number,
  trigger: { channel: "sms" | "email"; id: string } | undefined,
  plan: FlowPausePlan,
  leadIdentity: string
): Promise<boolean> {
  const vars = { ...((run.context?.vars as Record<string, unknown> | undefined) ?? {}) };
  const existingClaim =
    typeof run.earliest_claim_at === "string" ? Date.parse(run.earliest_claim_at) : NaN;
  let nextUntilMs: number;
  let earliestClaimAt: string | null;
  if (plan.leadHoldOnly) {
    const recordedUntilMs = readWaitSequencePauseMs(vars);
    nextUntilMs = Math.max(recordedUntilMs, untilMs);
    vars[WAIT_SEQUENCE_PAUSE_VAR] = String(nextUntilMs);
    vars[WAIT_SEQUENCE_PAUSE_LEAD_VAR] = leadIdentity;
    const reparkedBeforeLeadSend =
      run.status === "queued" &&
      recordedUntilMs > 0 &&
      vars[WAIT_SEQUENCE_HOLD_VAR] === String(recordedUntilMs) &&
      existingClaim === recordedUntilMs;
    earliestClaimAt = reparkedBeforeLeadSend
      ? new Date(Math.max(existingClaim, nextUntilMs)).toISOString()
      : (run.earliest_claim_at ?? null);
  } else {
    nextUntilMs = Math.max(readResponsePauseMs(vars), untilMs);
    vars[RESPONSE_PAUSE_VAR] = String(nextUntilMs);
    earliestClaimAt = new Date(
      Number.isFinite(existingClaim) ? Math.max(existingClaim, nextUntilMs) : nextUntilMs
    ).toISOString();
  }
  if (trigger) writeResponsePauseTrigger(vars, trigger.channel, trigger.id);
  const nextContext = {
    ...(run.context ?? {}),
    vars,
    response_pause: {
      by: PAUSE_ON_RESPONSE_PAUSED_BY,
      at: new Date(nowMs).toISOString(),
      until: new Date(nextUntilMs).toISOString(),
      days,
      from_status: run.status,
      ...(plan.leadHoldOnly ? { lead_hold_only: true } : {}),
      ...(trigger ? { trigger: { channel: trigger.channel, id: trigger.id } } : {})
    }
  };
  // Optimistic concurrency: gate on the revision we read (trigger-bumped on
  // every update) so a concurrent claim/resume/timeout wins cleanly.
  const { data: updated, error: updErr } = await supabase
    .from("ai_flow_runs")
    .update({
      context: nextContext,
      earliest_claim_at: earliestClaimAt,
      updated_at: new Date(nowMs).toISOString()
    })
    .eq("id", run.id)
    .eq("revision", run.revision)
    .in("status", [...STOPPABLE_STATUSES])
    .select("id");
  if (updErr) {
    console.error("response_pause: run pause", updErr);
    return false;
  }
  return ((updated ?? []) as unknown[]).length > 0;
}

/** Ids of the given flows whose options.stopOnResponse is true (enabled only). */
async function loadStopOnResponseFlowIds(
  supabase: AnyClient,
  flowIds: string[]
): Promise<Set<string>> {
  const out = new Set<string>();
  const { data, error } = await supabase
    .from("ai_flows")
    .select("id, definition")
    .in("id", flowIds)
    .eq("enabled", true)
    .is("deleted_at", null);
  if (error) {
    console.error("response_stop: flow lookup", error);
    return out;
  }
  for (const row of (data ?? []) as Array<{ id: string; definition?: unknown }>) {
    const def = row.definition as { options?: { stopOnResponse?: unknown } } | null;
    if (def?.options?.stopOnResponse === true) out.add(row.id);
  }
  return out;
}

/**
 * Cancel one run with the owner-stop shape. Returns whether the cancel
 * landed (false = revision race lost or a write failure).
 */
async function cancelRun(supabase: AnyClient, run: CandidateRun): Promise<boolean> {
  const nextContext = {
    ...(run.context ?? {}),
    canceled: {
      by: STOP_ON_RESPONSE_CANCELED_BY,
      at: new Date().toISOString(),
      from_status: run.status
    }
  };
  // Optimistic concurrency: gate on the revision we read (trigger-bumped on
  // every update) so a concurrent claim/resume/timeout wins cleanly.
  const { data: updated, error: updErr } = await supabase
    .from("ai_flow_runs")
    .update({
      status: "canceled",
      context: nextContext,
      claimed_at: null,
      respond_by_at: null,
      updated_at: new Date().toISOString()
    })
    .eq("id", run.id)
    .eq("revision", run.revision)
    .in("status", [...STOPPABLE_STATUSES])
    .select("id");
  if (updErr) {
    console.error("response_stop: run cancel", updErr);
    return false;
  }
  return ((updated ?? []) as unknown[]).length > 0;
}
