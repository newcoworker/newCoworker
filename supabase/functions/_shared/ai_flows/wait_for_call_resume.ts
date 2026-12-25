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
