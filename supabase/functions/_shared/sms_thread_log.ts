/**
 * Best-effort `sms_outbound_log` insert so a voice-originated text shows up
 * in the dashboard thread. The thread reader merges this table with
 * `sms_inbound_jobs` (src/lib/db/sms-history.ts). A logging failure must
 * never fail a send that Telnyx already accepted.
 */

export type SmsThreadLogClient = {
  from(table: string): {
    insert(values: Record<string, unknown>): PromiseLike<{
      error: { message: string } | null;
    }>;
  };
};

export type VoiceThreadLogSource = "voice_bridge" | "missed_call_autotext";

export async function logSmsForThread(
  supabase: SmsThreadLogClient,
  row: {
    businessId: string;
    toE164: string;
    fromE164: string | null;
    body: string;
    source: VoiceThreadLogSource;
    telnyxMessageId: string | null;
  }
): Promise<void> {
  try {
    const { error } = await supabase.from("sms_outbound_log").insert({
      business_id: row.businessId,
      to_e164: row.toE164,
      from_e164: row.fromE164,
      body: row.body,
      source: row.source,
      telnyx_message_id: row.telnyxMessageId,
      channel: "sms"
    });
    if (error) {
      console.error("sms thread log insert", row.source, error.message);
    }
  } catch (err) {
    console.error(
      "sms thread log insert threw",
      row.source,
      err instanceof Error ? err.message : String(err)
    );
  }
}

/** Telnyx message id from a `/v2/messages` response body, or null. */
export function telnyxMessageIdFromBody(body: string | undefined | null): string | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as { data?: { id?: unknown } };
    const id = parsed.data?.id;
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}
