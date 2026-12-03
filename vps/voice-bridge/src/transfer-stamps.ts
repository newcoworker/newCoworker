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
