/**
 * Resume a batch-flow run parked by a `place_ai_call` step (status
 * `awaiting_call`) with the call's outcome.
 *
 * Writers (status-guarded, so only the FIRST outcome lands):
 *   - telnyx-voice-call-end on the outbound leg's hangup ("transferred" /
 *     "answered" / "no_answer", derived from the session's transfer_initiated
 *     stamp, the reservation's answer_issued_at, and the caller-turn read:
 *     an answered leg with no caller speech scores "no_answer", while a
 *     missing transcript row is unknown and keeps "answered");
 *   - telnyx-voice-call-end on an inbound AI-intake hangup when a
 *     `wait_for_call` step stamped `flow_run` ("answered"). The bridge also
 *     writes this, after captured fields; hangup is the timely backstop when
 *     teardown never resumes. The wait step settles one beat if capture has
 *     not landed yet.
 *   - the VPS voice bridge the moment its live-transfer tool connects the
 *     callee to a human ("transferred", immediate, because a transferred
 *     human conversation can outlive the run's wait ceiling), and at inbound
 *     teardown ("answered"). The bridge is a separate Node codebase, so it
 *     carries its own copy of this write (see
 *     vps/voice-bridge/src/index.ts resumeFlowRunWithCallOutcome), keep the
 *     two in lockstep like the chat-spend-cap mirrors.
 *
 * The timeout sweep (resume_overdue_call_waits) is the no-webhook backstop.
 * Mirrors the wait_for_reply resume conventions: outcome into
 * context.vars[save_as], per-step marker stamped, waiting_call.result for the
 * run-detail audit view, revision-gated optimistic write. Never throws.
 */

import { callOutcomeCompanionVars, callOutcomeLabel } from "./call_outcome_meta.ts";

/** Outcomes a voice-path resume can deliver (sweep adds "no_answer" on timeout). */
export type PlaceCallOutcome = "transferred" | "answered" | "no_answer";

/**
 * Inputs for deriving the outcome a place_ai_call hangup resumes with.
 * `callerSpoke` is null when the transcript row is missing or unreadable:
 * the hangup raced the bridge finalize, so caller speech is UNKNOWN, not
 * silence, and the derivation must keep the current "answered".
 */
export type PlaceCallOutcomeInput = {
  transferInitiated: boolean;
  machine: boolean;
  answered: boolean;
  callerSpoke: boolean | null;
};

/**
 * Derive the outcome from the session stamps and the caller-turn read. A
 * connected leg with no caller speech is a no-answer for cadence purposes:
 * the lead never engaged (Joanne Patterson, 15 s, AI greeting only, the
 * no-answer text skipped because the leg counted as "answered"). Transfer
 * and machine verdicts keep their existing precedence.
 */
export function derivePlaceCallOutcome(input: PlaceCallOutcomeInput): PlaceCallOutcome {
  if (input.transferInitiated) return "transferred";
  if (input.machine) return "no_answer";
  if (input.answered && input.callerSpoke === false) return "no_answer";
  return input.answered ? "answered" : "no_answer";
}

/**
 * Did the caller say anything on this leg? Reads the transcript row for
 * the call_control_id, then its caller turns. Returns null when the row is
 * missing or either read fails: unknown, never silence. The bridge writes
 * turns live, turn by turn, so a present row with zero non-empty caller
 * turns means the caller never spoke. The 1000 cap only bounds the read;
 * no follow-up call has that many caller turns.
 */
export async function callerSpokeOnCall(
  supabase: AnyClient,
  callControlId: string
): Promise<boolean | null> {
  try {
    const { data: transcript, error: transcriptErr } = await supabase
      .from("voice_call_transcripts")
      .select("id")
      .eq("call_control_id", callControlId)
      .maybeSingle();
    if (transcriptErr) {
      console.error("call_outcome: transcript lookup", transcriptErr);
      return null;
    }
    const transcriptId = (transcript as { id?: string } | null)?.id;
    if (!transcriptId) return null;
    const { data: turns, error: turnsErr } = await supabase
      .from("voice_call_transcript_turns")
      .select("content")
      .eq("transcript_id", transcriptId)
      .eq("role", "caller")
      .limit(1000);
    if (turnsErr) {
      console.error("call_outcome: caller turns lookup", turnsErr);
      return null;
    }
    return ((turns ?? []) as Array<{ content?: string | null }>).some(
      (t) => (t.content ?? "").trim().length > 0
    );
  } catch (e) {
    console.error("call_outcome: caller spoke check threw", e);
    return null;
  }
}

// Minimal structural client (matches the _shared convention).
// deno-lint-ignore no-explicit-any
type AnyClient = any;

/** The session context's flow_run link (see OutboundSessionContext.flow_run). */
export type FlowRunLink = {
  run_id?: unknown;
  save_as?: unknown;
  marker?: unknown;
  step_index?: unknown;
};

/**
 * Apply `outcome` to the linked parked run. Returns true when THIS write
 * resumed the run (false: no/invalid link, run not awaiting this call's step,
 * a racing writer won, or a read/write error, all safe to ignore because
 * the timeout sweep backstops a never-resumed run).
 *
 * `reason` sharpens the coarse outcome (a machine answering rides `no_answer`
 * with a voicemail reason, for instance). It is written alongside the outcome
 * as the two companion vars every place_ai_call step declares, so a template
 * reading `{{vars.call_outcome_label}}` after a call that completed NORMALLY
 * sees the same thing it would after a refusal, rather than an empty string.
 */
export async function resumeFlowRunWithCallOutcome(
  supabase: AnyClient,
  link: FlowRunLink | null | undefined,
  outcome: PlaceCallOutcome,
  reason?: string | null
): Promise<boolean> {
  const runId = typeof link?.run_id === "string" ? link.run_id : "";
  if (!runId) return false;
  const saveAs =
    typeof link?.save_as === "string" && link.save_as.trim() ? link.save_as : "call_outcome";
  const marker =
    typeof link?.marker === "string" && link.marker.trim() ? link.marker : "__called_unknown";
  try {
    const { data, error } = await supabase
      .from("ai_flow_runs")
      .select("id, status, context, revision")
      .eq("id", runId)
      .maybeSingle();
    if (error || !data) {
      if (error) console.error("call_outcome: run lookup", error);
      return false;
    }
    const run = data as {
      id: string;
      status: string;
      context: Record<string, unknown> | null;
      revision: number;
    };
    if (run.status !== "awaiting_call") return false;
    // Belt-and-braces: the parked step must be the one this call was placed
    // for (a stale link from a re-run must never resolve a different wait).
    const waiting = (run.context?.waiting_call ?? {}) as { step_index?: unknown };
    if (
      typeof link?.step_index === "number" &&
      typeof waiting.step_index === "number" &&
      waiting.step_index !== link.step_index
    ) {
      return false;
    }
    const prevVars =
      run.context?.vars && typeof run.context.vars === "object"
        ? (run.context.vars as Record<string, unknown>)
        : {};
    const [reasonVar, labelVar] = callOutcomeCompanionVars(saveAs);
    const nextContext = {
      ...(run.context ?? {}),
      vars: {
        ...prevVars,
        [saveAs]: outcome,
        // Always overwritten, never merged: a retry ladder can reuse one
        // outcome var across attempts, and a stale reason from the previous
        // attempt would be worse than none.
        [reasonVar]: reason ?? "",
        [labelVar]: callOutcomeLabel(outcome, reason),
        [marker]: "1"
      },
      waiting_call: {
        ...(run.context?.waiting_call as Record<string, unknown>),
        result: outcome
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
      .eq("status", "awaiting_call")
      .select("id");
    if (updErr) {
      console.error("call_outcome: run resume", updErr);
      return false;
    }
    return ((updated ?? []) as unknown[]).length > 0;
  } catch (e) {
    console.error("call_outcome: resume threw", e);
    return false;
  }
}
