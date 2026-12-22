/**
 * Session-context stamps for the voice bridge.
 *
 * The stamps here write the shared voice_handoff_sessions context row.
 * They must use the atomic `voice_session_context_merge` RPC: several
 * writers stamp the same row (machine_detected, voicemail_spoken,
 * silence_hangup, transfer_failed), so a read-modify-write could
 * overwrite a stamp that landed between the read and the write, and
 * call-end reads those stamps to pick the outcome and reason.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Stamp `transfer_initiated: true` on the handoff session context so
 * telnyx-voice-call-end derives the "transferred" outcome at hangup even if
 * the direct run resume below never landed. Uses the atomic
 * `voice_session_context_merge` RPC, like the other stamps on this shared
 * row (machine_detected, voicemail_spoken, silence_hangup, transfer_failed):
 * a read-modify-write here could overwrite a stamp that landed between the
 * select and the update, and call-end reads those stamps to pick the outcome
 * and reason. Never throws: logs the RPC error and returns.
 */
export async function stampTransferInitiated(
  supabase: SupabaseClient,
  callControlId: string
): Promise<void> {
  try {
    const { error } = await supabase.rpc("voice_session_context_merge", {
      p_call_control_id: callControlId,
      p_patch: { transfer_initiated: true }
    });
    if (error) console.error("voice-bridge: transfer_initiated stamp failed", error);
  } catch (err) {
    console.error("voice-bridge: transfer_initiated stamp failed", err);
  }
}

/**
 * Record the single-leg transfer marker on the A-leg reservation after a
 * successful transfer_to_owner / place_ai_call live transfer. These paths
 * create no voice_handoff_sessions row, so without the marker the
 * maintenance sweeps read the ended AI media row as a finished call and
 * settle (and warn) while the caller and owner are still talking. The
 * RPC stamps server time. Best-effort and never throws: a missing marker
 * only re-opens the old sweep behavior for that call, and the transfer
 * itself must never fail or wait on bookkeeping.
 */
export async function recordSingleLegTransfer(
  supabase: SupabaseClient,
  callControlId: string
): Promise<void> {
  try {
    const { error } = await supabase.rpc("voice_record_single_leg_transfer", {
      p_call_control_id: callControlId
    });
    if (error) console.error("voice-bridge: single_leg_transfer stamp failed", error);
  } catch (err) {
    console.error("voice-bridge: single_leg_transfer stamp failed", err);
  }
}

/**
 * Clear the marker when the transfer failed and the caller stayed with
 * the AI, so the call settles through the normal AI hangup path instead
 * of being held as a live transfer. Best-effort, never throws.
 */
export async function clearSingleLegTransfer(
  supabase: SupabaseClient,
  callControlId: string
): Promise<void> {
  try {
    const { error } = await supabase.rpc("voice_clear_single_leg_transfer", {
      p_call_control_id: callControlId
    });
    if (error) console.error("voice-bridge: single_leg_transfer clear failed", error);
  } catch (err) {
    console.error("voice-bridge: single_leg_transfer clear failed", err);
  }
}
