import type { AiFlowDefinition, FlowStep } from "./types.ts";
import { flowDealsInLeadPhone } from "./claim_owner_gate.ts";
import { normalizeE164 } from "../normalize_e164.ts";
import { leadPhoneFromVars } from "./offer_identity.ts";

/**
 * "Customer Called" pause (Lead Management PRD Ch4 / Ch9 Scenario 3).
 *
 * A lead who receives our text and PHONES the business instead must not keep
 * getting automated follow-ups mid-call. When telnyx-voice-inbound sees an
 * inbound call whose caller has ACTIVE AiFlow automation for that business,
 * this module:
 *
 *   1. resolves parked `awaiting_reply` runs with the `customer_called`
 *      sentinel in the step's saveAs var (same mechanism as the `no_reply`
 *      timeout sentinel, so flows branch on it with a when/branch condition);
 *   2. defers that lead's QUEUED runs (e.g. a follow-up sleeping between
 *      nudges) via earliest_claim_at, so nothing texts them while they talk;
 *   3. tags the contact "Customer Called" for the dashboard CRM view.
 *
 * Everything is best-effort: a failure here must NEVER delay or break call
 * routing, the phone call is the customer's chosen channel and always wins.
 *
 * The sentinel is a branch token only. Owner alerts must not quote it.
 * prepareOwnerAlertMessage replaces it with the call summary or the
 * caller's own words, and guardOwnerFacingAlertText is the last-mile
 * backstop on every channel.
 */

/** Sentinel written into a wait_for_reply saveAs var when the lead phoned in. */
export const CUSTOMER_CALLED_SENTINEL = "customer_called";

/**
 * Run var stamped when a lead phones in (ISO timestamp of the call). The
 * worker's run-level gate reads this, not the sentinel in a branch var:
 * the sentinel only exists in whatever var the parked wait saved it to,
 * and a branch that never reads that var (or reads it through notEquals /
 * contains, or guards a send with `when`) would still text the lead. The
 * stamp survives the deferral too, so a queued run woken hours later
 * still stands down at its first lead-facing step.
 */
export const CUSTOMER_CALLED_AT_VAR = "__customer_called_at";

/**
 * Run var stamped alongside __customer_called_at: the caller's E.164
 * number. The lead's phone is not always in the run vars (an SMS-triggered
 * flow can text {{trigger.from}} without ever extracting lead_phone), so
 * the worker gate matches sends against this number too: a send to the
 * caller is a send to the lead, even when no lead_phone var exists.
 */
export const CUSTOMER_CALLED_FROM_VAR = "__customer_called_from";

/** True when the run carries the customer-called stamp (a non-empty string). */
export function isCustomerCalledRun(vars: Record<string, unknown> | undefined): boolean {
  const stamped = vars?.[CUSTOMER_CALLED_AT_VAR];
  return typeof stamped === "string" && stamped.trim() !== "";
}

/**
 * Engine var marking that this run already sent its customer-called owner
 * alert. The alert goes out once per run: a second gate that also sees the
 * sentinel still completes the run, but never pages the owner twice.
 */
export const CUSTOMER_CALLED_OWNER_ALERTED_VAR = "__customer_called_owner_alerted";

/** Skip reason recorded on the steps a customer-called diversion stands down. */
export const CUSTOMER_CALLED_RUN_SKIP = "customer_called";

/**
 * The branch-condition vars that currently hold the customer_called
 * sentinel. Scoped to the vars THIS branch step actually reads, so a
 * sentinel parked in an earlier gate's vars cannot divert a later,
 * unrelated gate (the sentinel lingers: a wait's saveAs var and its
 * classify output both keep it after the gate that read them).
 *
 * A flow that authors its own customer_called arm never reaches this
 * question: chooseBranchArm matches that arm, so the worker only asks
 * here when the branch fell through to "else".
 */
export function customerCalledBranchVars(
  step: Extract<FlowStep, { type: "branch" }>,
  vars: Record<string, unknown>
): string[] {
  const names = new Set<string>();
  for (const arm of Array.isArray(step.branches) ? step.branches : []) {
    const name = arm?.condition?.var;
    if (typeof name === "string" && name) names.add(name);
  }
  return [...names].filter((name) => vars[name] === CUSTOMER_CALLED_SENTINEL);
}

/**
 * Does this flow author its own customer_called handling? True when ANY
 * step's condition explicitly tests a var for equality with the sentinel:
 * a branch arm (`{ var, equals: "customer_called" }`) or a per-step `when`
 * guard. The walk is recursive (arms, else paths) because the handling
 * arm can sit anywhere in the tree.
 *
 * Only `equals` counts. A `notEquals` arm MATCHES a customer_called value
 * (it is not "declined"), and a `contains` arm can match it incidentally;
 * neither is the flow handling the call, they are the shapes the run-level
 * gate exists to catch (live flow 4ad64fd1's s_text_mountain_last guards
 * on `intent_2 notEquals declined`). Matching is case-insensitive, the
 * way evaluateStepCondition reads `equals`.
 *
 * When true, the platform gate stays out entirely: the flow author owns
 * the call, and the worker must not second-guess their branch. When
 * false, a stamped __customer_called_at diverts the run at its first
 * lead-facing step.
 */
export function flowHandlesCustomerCalled(def: AiFlowDefinition): boolean {
  const conditionHandles = (condition: unknown): boolean => {
    if (!condition || typeof condition !== "object") return false;
    const equals = (condition as { equals?: unknown }).equals;
    return (
      typeof equals === "string" &&
      equals.trim().toLowerCase() === CUSTOMER_CALLED_SENTINEL
    );
  };
  const walk = (steps: unknown): boolean => {
    if (!Array.isArray(steps)) return false;
    for (const step of steps as Array<Record<string, unknown>>) {
      if (!step || typeof step !== "object") continue;
      if (conditionHandles(step.when)) return true;
      if (step.type === "branch") {
        const arms = Array.isArray(step.branches) ? step.branches : [];
        for (const arm of arms as Array<Record<string, unknown>>) {
          if (!arm || typeof arm !== "object") continue;
          if (conditionHandles(arm.condition)) return true;
          if (walk(arm.steps)) return true;
        }
        if (walk(step.else)) return true;
      }
    }
    return false;
  };
  return walk(def?.steps);
}

/**
 * Operational trigger channels: flows serving a booked appointment, a
 * clock-driven sweep, or an annual relationship touch, never a sales
 * cadence. A calendar trigger is the appointment lifecycle (reminders
 * and review asks: the product's own "Ask for a review after
 * appointments" template is calendar-triggered). A schedule trigger
 * carries no lead identity in its scope, so it cannot be a per-lead
 * cadence; it fires sweeps and digests. A birthday trigger is an annual
 * touch to an existing contact, not sales pursuit. A flow on one of
 * these channels is out of scope even when it waits for a reply: a
 * reminder that asks the contact to confirm is still a reminder.
 */
const OPERATIONAL_TRIGGER_CHANNELS = new Set(["calendar", "schedule", "birthday"]);

/**
 * Is this flow a lead follow-up automation (a sales/outreach cadence for
 * a contact)? P1 scope (Brian, Nov 20 2026): when a contact calls in,
 * ONLY pending lead follow-up automations stop. Owner alerts,
 * appointment reminders, and billing/operational runs keep running.
 *
 * Two tests, in order:
 *
 *   1. The trigger channel: an operational trigger (see
 *      OPERATIONAL_TRIGGER_CHANNELS) is out of scope outright.
 *   2. The steps: does any step (trunk, branch arm, else) pursue the
 *      lead? Only the four pursuit steps count (wait_for_reply,
 *      place_ai_call, warm_call, follow_up_cadence): a flow that only
 *      sends (a promo blast, a birthday gift, a booking confirmation)
 *      is not a follow-up, even when the send goes to the lead. A
 *      webhook booking or appointment confirmation keeps running when
 *      the contact calls.
 *
 * The walk is recursive because the pursuit step can sit inside a branch
 * arm. Malformed input returns false; callers fail OPEN toward pausing
 * when a flow cannot be scoped at all (missing row, malformed
 * definition, lookup error), because a missed stamp is a lead texted
 * mid-call. A flow that is positively known to be operational is the
 * only shape that is left alone.
 */
export function flowIsLeadFollowUp(def: AiFlowDefinition): boolean {
  const trigger = (def as { trigger?: { channel?: unknown } } | null | undefined)?.trigger;
  if (
    trigger &&
    typeof trigger.channel === "string" &&
    OPERATIONAL_TRIGGER_CHANNELS.has(trigger.channel)
  ) {
    return false;
  }
  const isPursuitStep = (step: Record<string, unknown>): boolean => {
    switch (step.type) {
      case "wait_for_reply":
      case "place_ai_call":
      case "warm_call":
      case "follow_up_cadence":
        return true;
      default:
        return false;
    }
  };
  const walk = (steps: unknown): boolean => {
    if (!Array.isArray(steps)) return false;
    for (const step of steps as Array<Record<string, unknown>>) {
      if (!step || typeof step !== "object") continue;
      if (isPursuitStep(step)) return true;
      if (step.type === "branch") {
        const arms = Array.isArray(step.branches) ? step.branches : [];
        for (const arm of arms as Array<Record<string, unknown>>) {
          if (!arm || typeof arm !== "object") continue;
          if (walk(arm.steps)) return true;
        }
        if (walk(step.else)) return true;
      }
    }
    return false;
  };
  return walk(def?.steps);
}

/** Tag stamped on the contact so staff see the channel switch at a glance. */
export const CUSTOMER_CALLED_TAG = "Customer Called";

/** How long the lead's queued automation holds off after they call (2h). */
export const CUSTOMER_CALLED_DEFER_MINUTES = 120;

/** Max contact tags, mirrors contacts_tags_cap_chk / normalizeContactTags. */
const MAX_CONTACT_TAGS = 25;

// Minimal structural client (matches the _shared convention): only the query
// shapes this module uses, so both the edge runtime client and test fakes fit.
// deno-lint-ignore no-explicit-any
type AnyClient = any;

export type CustomerCalledResult = {
  /** Parked wait_for_reply runs resumed with the customer_called sentinel. */
  resumedWaits: number;
  /** Queued runs whose earliest_claim_at was pushed out. */
  deferredRuns: number;
  /** Whether the contact row was tagged (false when unmatched/already tagged). */
  tagged: boolean;
};

const NOOP: CustomerCalledResult = { resumedWaits: 0, deferredRuns: 0, tagged: false };

/**
 * Is this caller a routed-partner line for the tenant, not a lead?
 * Two tables carry the partner numbers: voice_caller_transfer_rules
 * (per-caller warm-transfer rules, e.g. Clever's +18332253837, seeded
 * per tenant) and voice_handoff_chains (per-caller handoff chains,
 * e.g. HomeLight's +14159851909, the call line, which rings Dave,
 * then Amy, then AI). HomeLight's texting line +14159157879 is in
 * neither table: it is the sender on the referral SMS, not a routed
 * call line, so it is not denylisted here and must not be treated as
 * the lead either (see isCallerTheRunsLead). A partner who phones in
 * must never pause the runs it started: one call would cancel every
 * queued or parked run that partner fed, across all its leads, and
 * page each lead's owner about a "called in" lead who never called.
 * Returns true only on a positive row; a lookup error fails open
 * toward pausing (the old behavior), because this module must never
 * break call routing. The read uses limit(1), not maybeSingle: a
 * duplicate row must still read as a partner, never error into "not
 * a partner".
 */
async function isRoutedPartnerNumber(
  supabase: AnyClient,
  businessId: string,
  callerE164: string
): Promise<boolean> {
  for (const table of ["voice_caller_transfer_rules", "voice_handoff_chains"] as const) {
    try {
      const { data, error } = await supabase
        .from(table)
        .select("from_e164")
        .eq("business_id", businessId)
        .eq("from_e164", callerE164)
        .limit(1);
      if (error) {
        console.error("customer_called: routed-partner lookup", error);
      } else if (Array.isArray(data) && data.length > 0) {
        return true;
      }
    } catch (e) {
      console.error("customer_called: routed-partner lookup", e);
    }
  }
  return false;
}

/**
 * Is the caller this run's lead? For a flow that deals in lead phones
 * (see flowDealsInLeadPhone), trigger.from is the partner's line when
 * the flow is partner-fed, so the caller counts as the lead only when
 * the run's extracted lead phone is the caller. When the lead phone
 * is not yet known (not extracted, extracted empty, or not
 * normalizable), the caller is NOT the lead: fail closed, matching
 * ownershipLeadPhone, which returns null for a lead-phone flow with
 * no extracted number. The denylist cannot save this case: a
 * partner line that is in neither routing table (HomeLight's
 * texting line +14159157879, the sender on the referral SMS) would
 * otherwise match on trigger.from and stamp and cancel every
 * unclaimed run that partner fed, paging each lead's owner about a
 * "called in" lead who never called. A run whose lead phone is
 * known and differs from the caller is a different lead's run (or a
 * partner-fed run), and stays untouched.
 */
function isCallerTheRunsLead(
  context: Record<string, unknown> | null,
  caller: string
): boolean {
  const vars =
    context?.vars && typeof context.vars === "object"
      ? (context.vars as Record<string, unknown>)
      : {};
  const leadPhone = leadPhoneFromVars(vars);
  if (!leadPhone) return false;
  const leadE164 = normalizeE164(leadPhone);
  if (leadE164 === null) return false;
  return leadE164 === normalizeE164(caller);
}

/**
 * Pause a calling lead's SMS automation. Returns what changed so the caller
 * can decide whether to notify the owner. Never throws.
 */
export async function pauseLeadAutomationOnCall(
  supabase: AnyClient,
  businessId: string,
  callerE164: string,
  nowMs: number = Date.now()
): Promise<CustomerCalledResult> {
  if (!callerE164) return NOOP;
  try {
    // A routed-partner line never pauses: a partner who phones in is
    // not a lead calling in, and pausing on its number would cancel
    // every run that partner started, across all its leads.
    if (await isRoutedPartnerNumber(supabase, businessId, callerE164)) return NOOP;
    // Defer FIRST, resume second: the resume flips a parked wait back to
    // "queued", and the defer scan matches queued runs by lead phone, so
    // resuming first would re-defer the run it just woke
    // (earliest_claim_at +120 min) and the worker could not claim it until
    // then, delaying the diversion and the owner alert by two hours. The
    // two scans partition cleanly this way: the defer sees only runs that
    // were already queued when the call came in, the resume sees only the
    // awaiting_reply waits. A run can never be both.
    const deferredRuns = await deferQueuedRuns(supabase, businessId, callerE164, nowMs);
    const resumedWaits = await resumeWaitsWithSentinel(supabase, businessId, callerE164, nowMs);
    // Only tag when the call actually intersected live automation, a random
    // caller with no runs is not a "Customer Called" lead-state transition.
    let tagged = false;
    if (resumedWaits > 0 || deferredRuns > 0) {
      tagged = await tagContactCustomerCalled(supabase, businessId, callerE164);
    }
    return { resumedWaits, deferredRuns, tagged };
  } catch (e) {
    console.error("pauseLeadAutomationOnCall", e);
    return NOOP;
  }
}

/**
 * Resolve every parked wait_for_reply run watching this caller with the
 * customer_called sentinel (revision-gated like the SMS-reply resume in
 * wait_reply_resume.ts; losing a race means that run already resolved).
 * P1 scope (see flowIsLeadFollowUp): only lead follow-up runs resolve
 * here. A run parked at a confirmation wait in an appointment reminder
 * or a billing flow is not lead pursuit, so it stays parked: its wait
 * keeps its own timeout and the reminder still goes out. The scope read
 * mirrors deferQueuedRuns (one ai_flows query for the distinct flow
 * ids); anything unknown fails open toward resolving (missing row,
 * malformed definition, lookup error, or no flow_id on the row),
 * because a missed resume is a lead texted mid-call. For a flow that
 * deals in lead phones, the wait resolves only when it is parked on
 * the lead's number: a partner-fed flow's wait can be parked on the
 * partner's line, and resolving it would cancel that partner's run
 * for a lead who never called.
 */
async function resumeWaitsWithSentinel(
  supabase: AnyClient,
  businessId: string,
  from: string,
  nowMs: number
): Promise<number> {
  const { data, error } = await supabase
    .from("ai_flow_runs")
    .select("id, flow_id, context, revision")
    .eq("business_id", businessId)
    .eq("status", "awaiting_reply")
    .eq("context->waiting_reply->>from", from)
    .limit(10);
  if (error) {
    console.error("customer_called: awaiting_reply lookup", error);
    return 0;
  }
  const rows = (data ?? []) as Array<{
    id: string;
    flow_id: string | null;
    context: Record<string, unknown> | null;
    revision: number;
  }>;
  // P1 scope: partition the parked waits by flow, exactly like the
  // defer below. The lookup is skipped when no row carries a flow_id,
  // so the unscoped path (old behavior) is untouched.
  const flowIds = [
    ...new Set(
      rows
        .map((r) => r.flow_id)
        .filter((f): f is string => typeof f === "string" && f.length > 0)
    )
  ];
  const followUpByFlow = new Map<string, boolean>();
  const dealsInLeadPhoneByFlow = new Map<string, boolean>();
  if (flowIds.length > 0) {
    const { data: flows, error: flowsErr } = await supabase
      .from("ai_flows")
      .select("id, definition")
      .in("id", flowIds);
    if (flowsErr) {
      console.error(
        "customer_called: lead-follow-up lookup failed, resolving all parked waits",
        flowsErr
      );
    } else {
      for (const row of (flows ?? []) as Array<{ id: string; definition: unknown }>) {
        const steps = (row.definition as { steps?: unknown } | null)?.steps;
        if (Array.isArray(steps)) {
          followUpByFlow.set(row.id, flowIsLeadFollowUp(row.definition as AiFlowDefinition));
          dealsInLeadPhoneByFlow.set(
            row.id,
            flowDealsInLeadPhone(row.definition as AiFlowDefinition)
          );
        }
      }
    }
  }
  const inScope = rows.filter((r) => {
    if (typeof r.flow_id !== "string" || !r.flow_id) return true;
    if (followUpByFlow.get(r.flow_id) === false) return false;
    if (dealsInLeadPhoneByFlow.get(r.flow_id) !== true) return true;
    // The query matched waiting_reply.from to the caller, so the wait
    // is parked on the lead only when the run's lead phone is the
    // caller (see isCallerTheRunsLead: an unknown lead phone fails
    // closed, so a wait parked on a partner's line stays parked).
    return isCallerTheRunsLead(r.context, from);
  });
  let resumed = 0;
  for (const run of inScope) {
    const waiting =
      (run.context?.waiting_reply as { save_as?: unknown; marker?: unknown } | undefined) ?? {};
    const saveAs =
      typeof waiting.save_as === "string" && waiting.save_as.trim()
        ? waiting.save_as
        : "reply_text";
    const prevVars =
      run.context?.vars && typeof run.context.vars === "object"
        ? (run.context.vars as Record<string, unknown>)
        : {};
    const markerVars =
      typeof waiting.marker === "string" && waiting.marker.trim()
        ? { [waiting.marker]: "1" }
        : {};
    const nextContext = {
      ...(run.context ?? {}),
      // Run-level stamp alongside the sentinel: the worker gate reads this
      // var, so the diversion no longer depends on a branch ever reading
      // the wait's saveAs var. Stamped with the call time, not the resume
      // time, so the owner alert can say when they called.
      vars: {
        ...prevVars,
        [saveAs]: CUSTOMER_CALLED_SENTINEL,
        [CUSTOMER_CALLED_AT_VAR]: new Date(nowMs).toISOString(),
        [CUSTOMER_CALLED_FROM_VAR]: from,
        ...markerVars
      },
      waiting_reply: {
        ...(run.context?.waiting_reply as Record<string, unknown>),
        result: CUSTOMER_CALLED_SENTINEL
      }
    };
    const { data: updated, error: updErr } = await supabase
      .from("ai_flow_runs")
      .update({
        status: "queued",
        respond_by_at: null,
        claimed_at: null,
        context: nextContext,
        updated_at: new Date().toISOString()
      })
      .eq("id", run.id)
      .eq("revision", run.revision)
      .eq("status", "awaiting_reply")
      .select("id");
    if (updErr) {
      console.error("customer_called: wait resume", updErr);
      continue;
    }
    if ((updated ?? []).length > 0) resumed += 1;
  }
  return resumed;
}

/**
 * Push out this lead's QUEUED runs (identified by the triggering sender or
 * the extracted lead phone) so sleeping follow-ups don't fire mid-call. Only
 * runs that would wake sooner than the defer window are touched. For a flow
 * that deals in lead phones, only runs whose lead phone is the caller are
 * touched: a partner-fed run matched on the partner's trigger.from stays
 * untouched, and a run whose lead phone is not yet known fails closed
 * (see isCallerTheRunsLead).
 */
async function deferQueuedRuns(
  supabase: AnyClient,
  businessId: string,
  caller: string,
  nowMs: number
): Promise<number> {
  const resumeIso = new Date(nowMs + CUSTOMER_CALLED_DEFER_MINUTES * 60_000).toISOString();
  // Two-step (select the lead's runs, then update by id): a single UPDATE
  // with two chained .or() logic trees is ambiguous in PostgREST (the second
  // can clobber the first), which would defer EVERY queued run for the
  // business. Selecting first keeps the lead filter authoritative.
  const { data, error } = await supabase
    .from("ai_flow_runs")
    .select("id, flow_id, context, earliest_claim_at, revision")
    .eq("business_id", businessId)
    .eq("status", "queued")
    .or(`context->trigger->>from.eq.${caller},context->vars->>lead_phone.eq.${caller}`)
    .limit(50);
  if (error) {
    console.error("customer_called: queued lookup", error);
    return 0;
  }
  const rows = (data ?? []) as Array<{
    id: string;
    flow_id: string | null;
    context: Record<string, unknown> | null;
    earliest_claim_at: string | null;
    revision: number;
  }>;
  // Only push runs that would wake SOONER than the pause window; a run
  // already sleeping past it keeps its later resume time.
  const due = rows.filter(
    (r) => r.earliest_claim_at === null || r.earliest_claim_at < resumeIso
  );
  if (due.length === 0) return 0;
  // P1 lead-follow-up scope (see flowIsLeadFollowUp): the definition
  // lives in ai_flows, never in run.context, so it is read here, one
  // query for the distinct flow ids. A run is paused only when its flow
  // is known to be a lead follow-up; anything unknown fails OPEN toward
  // pausing (a missing row, a malformed definition, or a lookup error
  // stamps the run, the old behavior), because a missed stamp is a lead
  // texted mid-call. A run with no flow_id on the row cannot be scoped,
  // so it fails open the same way.
  const flowIds = [
    ...new Set(
      due
        .map((r) => r.flow_id)
        .filter((f): f is string => typeof f === "string" && f.length > 0)
    )
  ];
  const followUpByFlow = new Map<string, boolean>();
  const dealsInLeadPhoneByFlow = new Map<string, boolean>();
  if (flowIds.length > 0) {
    const { data: flows, error: flowsErr } = await supabase
      .from("ai_flows")
      .select("id, definition")
      .in("id", flowIds);
    if (flowsErr) {
      console.error(
        "customer_called: lead-follow-up lookup failed, pausing all due runs",
        flowsErr
      );
    } else {
      for (const row of (flows ?? []) as Array<{ id: string; definition: unknown }>) {
        const steps = (row.definition as { steps?: unknown } | null)?.steps;
        if (Array.isArray(steps)) {
          followUpByFlow.set(row.id, flowIsLeadFollowUp(row.definition as AiFlowDefinition));
          dealsInLeadPhoneByFlow.set(
            row.id,
            flowDealsInLeadPhone(row.definition as AiFlowDefinition)
          );
        }
      }
    }
  }
  const scoped = due.filter((r) => {
    if (typeof r.flow_id !== "string" || !r.flow_id) return true;
    if (followUpByFlow.get(r.flow_id) === false) return false;
    if (dealsInLeadPhoneByFlow.get(r.flow_id) !== true) return true;
    // The query matched trigger.from or lead_phone to the caller, so
    // for a lead-phone flow the caller is the lead only when the
    // run's lead phone is the caller (see isCallerTheRunsLead: an
    // unknown lead phone fails closed). A partner-fed run matched on
    // the partner's trigger.from stays untouched.
    return isCallerTheRunsLead(r.context, caller);
  });
  if (scoped.length === 0) return 0;
  // Per-run update, not one bulk `.in("id", ...)`: the stamp is a run-level
  // var merged into that run's own context, and a bulk update cannot carry
  // a different context per row. The stamp is what stops the run sending
  // when it wakes hours later; the deferral alone only delays it.
  //
  // The update is revision-guarded (like the SMS-reply resume and the
  // wait resume above): it writes the WHOLE context, so without the guard
  // a worker that claimed, stepped and re-queued the run in between would
  // have its newer context overwritten, including RESUME_STEP_ID_VAR, and
  // a lead text could repeat. On a lost race the run is re-read once and
  // the stamp re-applied against the fresh revision; a second loss means
  // the run moved on, leave it alone.
  const calledAtIso = new Date(nowMs).toISOString();
  const applyDefer = async (
    id: string,
    revision: number,
    context: Record<string, unknown>
  ): Promise<boolean> => {
    const { data: updated, error: updErr } = await supabase
      .from("ai_flow_runs")
      .update({
        earliest_claim_at: resumeIso,
        context,
        updated_at: new Date().toISOString()
      })
      .eq("id", id)
      .eq("status", "queued")
      .eq("revision", revision)
      .select("id");
    if (updErr) {
      console.error("customer_called: queued defer", updErr);
      return false;
    }
    return (updated ?? []).length > 0;
  };
  let deferred = 0;
  for (const run of scoped) {
    const prevVars =
      run.context?.vars && typeof run.context.vars === "object"
        ? (run.context.vars as Record<string, unknown>)
        : {};
    const nextContext = {
      ...(run.context ?? {}),
      vars: {
        ...prevVars,
        [CUSTOMER_CALLED_AT_VAR]: calledAtIso,
        [CUSTOMER_CALLED_FROM_VAR]: caller
      }
    };
    if (await applyDefer(run.id, run.revision, nextContext)) {
      deferred += 1;
      continue;
    }
    const { data: fresh, error: freshErr } = await supabase
      .from("ai_flow_runs")
      .select("id, context, earliest_claim_at, revision, status")
      .eq("id", run.id)
      .maybeSingle();
    if (freshErr) {
      console.error("customer_called: queued defer re-read", freshErr);
      continue;
    }
    const freshRow = fresh as {
      id: string;
      context: Record<string, unknown> | null;
      earliest_claim_at: string | null;
      revision: number;
      status: string;
    } | null;
    if (!freshRow || freshRow.status !== "queued") continue;
    if (freshRow.earliest_claim_at !== null && freshRow.earliest_claim_at >= resumeIso) continue;
    const freshVars =
      freshRow.context?.vars && typeof freshRow.context.vars === "object"
        ? (freshRow.context.vars as Record<string, unknown>)
        : {};
    const freshContext = {
      ...(freshRow.context ?? {}),
      vars: {
        ...freshVars,
        [CUSTOMER_CALLED_AT_VAR]: calledAtIso,
        [CUSTOMER_CALLED_FROM_VAR]: caller
      }
    };
    if (await applyDefer(freshRow.id, freshRow.revision, freshContext)) deferred += 1;
  }
  return deferred;
}

/** Append the "Customer Called" tag to the caller's contact (alias-aware). */
async function tagContactCustomerCalled(
  supabase: AnyClient,
  businessId: string,
  caller: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from("contacts")
    .select("id, tags")
    .eq("business_id", businessId)
    .or(`customer_e164.eq.${caller},alias_e164s.cs.{${caller}}`)
    .maybeSingle();
  if (error) {
    console.error("customer_called: contact lookup", error);
    return false;
  }
  const contact = data as { id: string; tags?: string[] | null } | null;
  if (!contact) return false;
  const tags = Array.isArray(contact.tags) ? contact.tags : [];
  const already = tags.some((t) => t.toLowerCase() === CUSTOMER_CALLED_TAG.toLowerCase());
  if (already || tags.length >= MAX_CONTACT_TAGS) return false;
  const { error: updErr } = await supabase
    .from("contacts")
    .update({ tags: [...tags, CUSTOMER_CALLED_TAG], updated_at: new Date().toISOString() })
    .eq("id", contact.id);
  if (updErr) {
    console.error("customer_called: contact tag", updErr);
    return false;
  }
  return true;
}
