/**
 * How a `wait_for_call` step resolves when it comes back from the park.
 *
 * The park is shared with `place_ai_call`, so the timeout sweep
 * (`resume_overdue_call_waits`) writes the outbound sentinel `no_answer`.
 * This step only ever promises `answered` / `no_call`. That mapping used to
 * treat every sweep as `no_call`, even when the linked inbound session had
 * already finished (HomeLight Referral run 61550503, 2026-09-15: AI spoke
 * for ~10 minutes, hangup did not resume the wait, sweep fired, flow recorded
 * `no_call` with the captured seller details sitting on the session).
 *
 * A session row for this wait means the partner DID place the call. Timeout
 * then is "the webhook never woke us", not "no call came in".
 */

/**
 * The completed step result a wait_for_call finish records. It carries
 * call_control_id whenever the finish hydrates from a session (`from`
 * non-null in the worker): a partner call that already finished never
 * got the session flow_run link (voice_link_call_run only stamps a live
 * ai_intake session), so this result is the owning run's only durable
 * tie to that call, and the suppressed-SMS backstop reads it to tell
 * that a voice owner summary for the call was this run's team notice.
 * A finish with no session to claim (the call is owned by another run,
 * or no call ever came) records no call id, so another referral's call
 * is never tied to this run.
 */
export function waitForCallFinishResult(opts: {
  detail: Record<string, unknown>;
  outcome: string;
  captured: string[];
  backfilled: string[];
  callControlId?: string | null;
}): Record<string, unknown> {
  return {
    ...opts.detail,
    outcome: opts.outcome,
    captured: opts.captured,
    backfilled: opts.backfilled,
    ...(opts.callControlId ? { call_control_id: opts.callControlId } : {})
  };
}

/**
 * The run a session is flow_run-linked to, or null when it is unlinked
 * (or the stamp is junk). voice_link_call_run only stamps a live
 * ai_intake session, so a partner call that finished before any run
 * waited on it stays unlinked; a non-empty stamp naming a DIFFERENT
 * run means that call is another referral's conversation.
 */
export function waitCallSessionOwnerRunId(context: unknown): string | null {
  if (!context || typeof context !== "object") return null;
  const flowRun = (context as Record<string, unknown>).flow_run;
  if (!flowRun || typeof flowRun !== "object") return null;
  const runId = (flowRun as Record<string, unknown>).run_id;
  return typeof runId === "string" && runId.trim().length > 0 ? runId.trim() : null;
}

export type WaitCallFinishedOwnership =
  | "refuse_owned_by_another_run"
  | "finish_record_call_id"
  | "finish_without_call_id";

/**
 * Whether a wait_for_call finish may hydrate from an already-finished
 * session and record its call_control_id against this run.
 *
 * The live path gets this from voice_link_call_run's atomic refusal,
 * but a finished session skips that RPC, so the same ownership rule
 * has to be re-checked here or a later referral run binds an earlier
 * referral's call (hydrating its captured details and letting the
 * suppressed-SMS backstop count that call's owner summary as this
 * lead's team notice).
 *
 * - Linked to another run: refuse outright, hydrate nothing.
 * - Linked to this run: ours, record the id.
 * - Unlinked: another run may already have claimed the finished call
 *   by recording its id on a step result (`otherRunClaim`). Claimed
 *   refuses like the linked case. `unknown` (the claim lookup
 *   errored) still finishes from the session, preserving the flow's
 *   captured details, but records no id, so the backstop fails safe
 *   and alerts rather than risk silencing another lead. Unclaimed
 *   (or not checked because there is no call id to claim) records.
 */
export function waitCallFinishedOwnership(opts: {
  ownerRunId: string | null;
  runId: string;
  otherRunClaim: "claimed" | "unclaimed" | "unknown" | "not_checked";
}): WaitCallFinishedOwnership {
  if (opts.ownerRunId !== null) {
    return opts.ownerRunId === opts.runId
      ? "finish_record_call_id"
      : "refuse_owned_by_another_run";
  }
  if (opts.otherRunClaim === "claimed") return "refuse_owned_by_another_run";
  if (opts.otherRunClaim === "unknown") return "finish_without_call_id";
  return "finish_record_call_id";
}

export function waitCallOutcomeFromResume(opts: {
  resumedOutcome: string;
  sessionStatus?: string | null;
}): { outcome: string; timedOut: boolean } {
  const sweepTimedOut = opts.resumedOutcome === "no_answer";
  const sessionHappened =
    typeof opts.sessionStatus === "string" && opts.sessionStatus.trim().length > 0;
  if (sweepTimedOut && sessionHappened) {
    return { outcome: "answered", timedOut: true };
  }
  const outcome = !opts.resumedOutcome || sweepTimedOut ? "no_call" : opts.resumedOutcome;
  return { outcome, timedOut: sweepTimedOut };
}
