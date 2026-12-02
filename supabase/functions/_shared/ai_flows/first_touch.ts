/**
 * First-touch lookup for the platform default first-touch window (9 AM to
 * 8 PM lead local): a run's first outbound text / first outbound AI call
 * holds to 9 AM when the lead's local time is outside 9-8, unless the step
 * carries a stricter window of its own. Text and call are separate firsts:
 * a sent text does not consume the first call, and vice versa.
 *
 * A touch counts as sent when a step row for this run and step type is
 * done, or (for texts) when an sms_outbound_log row exists for the run.
 * A pending (deferred) step is NOT a completed touch, so a run parked by
 * the window keeps gating its next first-touch attempt until one lands.
 *
 * Fails safe: on any lookup error this returns false (no touch found), so
 * the gate applies and only delays a later touch, rather than skipping the
 * gate and risking an early first touch.
 *
 * The client type is a minimal structural subset of the Supabase client,
 * following contact_ref.ts, so this module is unit-testable with a fake
 * (see tests/ai-flows-first-touch.test.ts).
 */
export type FirstTouchQuery = {
  eq(column: string, value: unknown): FirstTouchQuery;
  limit(n: number): PromiseLike<{ data: unknown; error: { message: string } | null }>;
};
export type FirstTouchSupabase = {
  from(table: string): { select(columns: string): FirstTouchQuery };
};

/**
 * Trigger channels whose runs are cold outreach: the run's first text/call
 * is a first contact with a new lead, so the platform default first-touch
 * window (9 AM to 8 PM lead local) applies to it.
 *
 *   - webhook: an external lead source posted a new lead (Meta Lead Ads via
 *     a Zapier/Make bridge, ...).
 *   - contact_created: a new contact landed (dashboard, CSV/lead import, or
 *     a flow's upsert_customer step).
 *
 * Every other trigger type is NOT cold outreach: an inbound reply (sms /
 * email / tenant_email / inbound_call_completed), a booking or reminder
 * (calendar), a schedule sweep, a manual run, a birthday greeting, or a
 * contact-event follow-up is a reply or a transactional send to someone
 * already in the system, so the gate must not delay it. A trigger that
 * carries no channel (the telnyx-sms-inbound hook stores none) or an
 * unknown one FAILS OPEN (no gate): the gate is a courtesy window for
 * cold outreach, never a reason to strand a send we cannot classify.
 */
export const FIRST_TOUCH_COLD_OUTREACH_CHANNELS: readonly string[] = [
  "webhook",
  "contact_created"
];

export function firstTouchGateApplies(
  trigger: { channel?: unknown } | null | undefined
): boolean {
  if (!trigger || typeof trigger.channel !== "string") return false;
  return FIRST_TOUCH_COLD_OUTREACH_CHANNELS.includes(trigger.channel);
}

/**
 * A send_sms step's recipient fields, enough to tell a lead text from an
 * internal one. Structural (not the FlowStep type) so this module stays
 * import-free. `replyToGroup` is carried because a group send is
 * lead-facing (it goes to the lead's group), not internal.
 */
export type FirstTouchSmsStep = {
  type?: unknown;
  toAgentName?: unknown;
  toAgentNameVar?: unknown;
  toRef?: { source?: unknown } | null | undefined;
  ownerFacing?: unknown;
  replyToGroup?: unknown;
};

/**
 * Whether a send_sms step is a lead-facing text: the step's own recipient
 * is the lead, not a teammate, an employee ref, or an owner-facing alert.
 * Mirrors the gate's own internal-send exemption in runStep (ai-flow-worker),
 * so a done internal step never counts as the run's first touch on the
 * lead. A replyToGroup send is lead-facing (it goes to the lead's group),
 * and a toRef contact is a normal 1:1 lead recipient; only an employee
 * ref is internal. The dynamic roster-phone case is not detectable from
 * the step (the planner resolves it to a plain phone), so it reads as a
 * lead text; that only ever counts a touch, never sends one early.
 */
export function isLeadFacingSmsStep(step: FirstTouchSmsStep): boolean {
  if (step.type !== "send_sms") return false;
  if (step.toAgentName || step.toAgentNameVar) return false;
  if (step.toRef?.source === "employee") return false;
  if (step.ownerFacing === true) return false;
  return true;
}

export async function runHasFirstTouch(
  db: FirstTouchSupabase,
  runId: string,
  kind: "send_sms" | "place_ai_call",
  leadFacingSmsStepIndexes?: ReadonlySet<number>
): Promise<boolean> {
  try {
    const { data: stepRows, error: stepErr } = await db
      .from("ai_flow_run_steps")
      .select("step_index")
      .eq("run_id", runId)
      .eq("step_type", kind)
      .eq("status", "done")
      .limit(1);
    if (stepErr) return false;
    if (Array.isArray(stepRows) && stepRows.length > 0) return true;
    // Belt-and-braces for sends that left no done step row. Residency:
    // sms_outbound_log is a PURGED table, but this is the run's own send
    // from minutes ago, inside the 72h purge keep floor, so central is
    // complete for it; see the PURGED_READ_ENGINE_CENTRAL entry in
    // tests/residency-read-coverage.test.ts. A stale miss only delays a
    // later touch, never sends early.
    if (kind === "send_sms") {
      const { data: smsRows, error: smsErr } = await db
        .from("sms_outbound_log")
        .select("id")
        .eq("run_id", runId)
        .limit(1);
      if (smsErr) return false;
      if (Array.isArray(smsRows) && smsRows.length > 0) return true;
    }
    return false;
  } catch {
    return false;
  }
}
