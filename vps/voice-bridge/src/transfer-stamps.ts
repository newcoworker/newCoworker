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
 * the direct run resume below never landed. Read-modify-write is fine here:
 * the bridge is the only writer of this flag, once, on its own session.
 */
export async function stampTransferInitiated(
  supabase: SupabaseClient,
  callControlId: string
): Promise<void> {
  try {
    const { data } = await supabase
      .from("voice_handoff_sessions")
      .select("context")
      .eq("call_control_id", callControlId)
      .maybeSingle();
    const ctx =
      (data as { context?: Record<string, unknown> } | null)?.context &&
      typeof (data as { context?: unknown }).context === "object"
        ? ((data as { context: Record<string, unknown> }).context)
        : {};
    await supabase
      .from("voice_handoff_sessions")
      .update({ context: { ...ctx, transfer_initiated: true } })
      .eq("call_control_id", callControlId);
  } catch (err) {
    console.error("voice-bridge: transfer_initiated stamp failed", err);
  }
}
