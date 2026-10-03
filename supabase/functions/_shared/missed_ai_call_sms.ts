/**
 * Text the owner that the AI coworker couldn't take a live call because the
 * shared AI budget is exhausted. Same gate as the voice-bridge missed-call
 * SMS: only when `sms_fallback_enabled` is on AND a forward number and
 * messaging profile are set. We never text the caller from this path.
 * Best-effort; never throws.
 *
 * A successful send is logged to `sms_outbound_log` (source voice_bridge)
 * so it shows in that recipient's dashboard thread.
 */

import { telnyxSendSms } from "./telnyx_sms_compliance.ts";
import { logSmsForThread, telnyxMessageIdFromBody } from "./sms_thread_log.ts";

type Row = { data: unknown; error: { message: string } | null };

export type MissedAiCallSmsClient = {
  from(table: string): {
    select(columns: string): {
      eq(column: string, value: string): {
        maybeSingle(): PromiseLike<Row>;
      };
    };
    insert(values: Record<string, unknown>): PromiseLike<{
      error: { message: string } | null;
    }>;
  };
};

export async function sendMissedAiCallSms(
  supabase: MissedAiCallSmsClient,
  params: {
    apiKey: string;
    businessId: string;
    callerE164: string;
    fetchImpl?: typeof fetch;
  }
): Promise<void> {
  try {
    const { data: settingsRow } = await supabase
      .from("business_telnyx_settings")
      .select(
        "sms_fallback_enabled, forward_to_e164, telnyx_sms_from_e164, telnyx_messaging_profile_id"
      )
      .eq("business_id", params.businessId)
      .maybeSingle();
    const s = settingsRow as
      | {
          sms_fallback_enabled?: boolean | null;
          forward_to_e164?: string | null;
          telnyx_sms_from_e164?: string | null;
          telnyx_messaging_profile_id?: string | null;
        }
      | null;
    if (!s?.sms_fallback_enabled || !s.forward_to_e164 || !s.telnyx_messaging_profile_id) {
      return;
    }
    const { data: bizRow } = await supabase
      .from("businesses")
      .select("name")
      .eq("id", params.businessId)
      .maybeSingle();
    const businessName = (bizRow as { name?: string | null } | null)?.name || "your business";
    const caller = params.callerE164 || "an unknown number";
    const text =
      `[${businessName}] your AI coworker couldn't take a live call from ${caller} ` +
      `because the AI budget for this billing period is used up. Please call them back, ` +
      `or add budget from your dashboard.`;
    const res = await telnyxSendSms({
      apiKey: params.apiKey,
      messagingProfileId: s.telnyx_messaging_profile_id,
      fromE164: s.telnyx_sms_from_e164 ?? undefined,
      toE164: s.forward_to_e164,
      text,
      fetchImpl: params.fetchImpl
    });
    if (!res.ok) {
      console.error("voice-inbound: missed AI call SMS failed", res.status, res.body.slice(0, 200));
      return;
    }
    await logSmsForThread(supabase, {
      businessId: params.businessId,
      toE164: s.forward_to_e164,
      fromE164: s.telnyx_sms_from_e164 ?? null,
      body: text,
      source: "voice_bridge",
      telnyxMessageId: telnyxMessageIdFromBody(res.body)
    });
  } catch (err) {
    console.error(
      "voice-inbound: missed AI call SMS threw",
      err instanceof Error ? err.message : String(err)
    );
  }
}
