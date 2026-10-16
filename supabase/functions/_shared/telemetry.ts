type RpcSupabase = {
  // PromiseLike (not Promise) so supabase-js's thenable PostgrestFilterBuilder
  // satisfies the interface structurally (same approach as _shared/cap_alerts.ts).
  rpc: (
    fn: string,
    args?: Record<string, unknown>
  ) => PromiseLike<{ error: { message: string } | null }>;
};

async function writeTelemetry(
  supabase: RpcSupabase,
  eventType: string,
  payload?: Record<string, unknown>
): Promise<{ message: string } | null> {
  const { error } = await supabase.rpc("telemetry_record", {
    p_event_type: eventType,
    p_payload: payload ?? {}
  });
  return error;
}

/**
 * Same write as {@link telemetryRecord}, but a failed RPC throws.
 *
 * The voice-bridge auto-recovery cap counts these rows. Swallowing the
 * error would let the next check act again, because it would see no attempt.
 * A thrown transport error still propagates from both writers. Only an RPC
 * error result is turned into a thrown Error here.
 */
export async function telemetryRecordOrThrow(
  supabase: RpcSupabase,
  eventType: string,
  payload?: Record<string, unknown>
): Promise<void> {
  const error = await writeTelemetry(supabase, eventType, payload);
  if (error) throw new Error(`telemetry_record ${eventType}: ${error.message}`);
}

export async function telemetryRecord(
  supabase: RpcSupabase,
  eventType: string,
  payload?: Record<string, unknown>
): Promise<void> {
  const error = await writeTelemetry(supabase, eventType, payload);
  if (error) {
    console.error("telemetry_record", eventType, error);
  }
}
