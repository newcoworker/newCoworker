/**
 * Owner text when an outbound AI follow-up call rings out.
 *
 * The voice bridge sends the post-call summary when the audio stream closes.
 * A leg that rings the full timeout and is never answered never opens that
 * stream, so the bridge never texts anyone. telnyx-voice-call-end calls
 * `sendRingoutOwnerSms` from the unanswered hangup, after it resumes the
 * parked flow with `no_answer`.
 *
 * The send uses the same operational path as the bridge summary: Telnyx,
 * `meter_sms_operational_send`, and an `sms_outbound_log` row with source
 * `voice_owner_summary` so the dashboard Texts thread shows it. It also
 * writes the bridge's durable `voice_owner_summary_sent` system_logs row
 * naming the call: the suppressed-SMS backstop ties a summary to the run
 * that placed the call through that row, and `sms_outbound_log` has no
 * call_control_id column to tie by (so ring-out summaries sent before
 * this row existed cannot be tied to their call and never count as
 * backstop evidence; matching them by timing or phone would risk
 * counting an unrelated call's summary).
 *
 * call.hangup and call.ended both reach this branch, and Telnyx redelivers
 * webhooks. `voice_claim_ringout_owner_sms` is the exactly-once guard. The
 * Telnyx Idempotency-Key is the backstop for a send that Telnyx accepted
 * and our HTTP client still reported as failed.
 */
import { sendQuotaReservedSms } from "./sms_operational_meter.ts";
import { applyLeadAlertCategoryHeader } from "./lead_alert_category_header.ts";
import { VOICE_OWNER_SUMMARY_SENT_EVENT } from "./sms_suppressed_backstop.ts";
import { systemLog } from "./system_log.ts";
import {
  composeRingoutOwnerSms,
  readRingoutOwnerContext,
  ringoutOwnerSmsApplies
} from "./voice_outbound.ts";

type RpcResult = { data: unknown; error: { message: string } | null };

type QueryResult = { data: unknown; error: { message: string } | null };

/** The slice of supabase-js this send actually uses. */
export interface RingoutOwnerSmsDb {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<RpcResult>;
  from(table: string): {
    select(columns: string): RingoutOwnerSmsFilter;
    insert(values: Record<string, unknown>): PromiseLike<{ error: { message: string } | null }>;
  };
}

export interface RingoutOwnerSmsFilter {
  eq(column: string, value: string): RingoutOwnerSmsFilter;
  or(filters: string): RingoutOwnerSmsFilter;
  limit(n: number): PromiseLike<QueryResult>;
  maybeSingle(): PromiseLike<QueryResult>;
}

export type RingoutOwnerSmsDeps = {
  supabase: RingoutOwnerSmsDb;
  apiKey: string;
  /** Injected in tests. Production uses global fetch via telnyxSendSms. */
  fetchImpl?: typeof fetch;
};

export type RingoutOwnerSmsArgs = {
  businessId: string;
  callControlId: string;
  /** The number we dialed. Session from_e164, with the hangup `to` as backup. */
  leadE164: string;
  /** voice_handoff_sessions.context, as stored by telnyx-voice-originate. */
  context: unknown;
  answered: boolean;
};

export type RingoutOwnerSmsResult = { sent: boolean; reason: string };

function telnyxMessageId(body: string): string | null {
  try {
    const id = (JSON.parse(body) as { data?: { id?: unknown } }).data?.id;
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

async function lookupLeadName(
  supabase: RingoutOwnerSmsDb,
  businessId: string,
  leadE164: string
): Promise<string> {
  const phone = leadE164.trim();
  if (!phone) return "";
  try {
    const { data, error } = await supabase
      .from("contacts")
      .select("display_name")
      .eq("business_id", businessId)
      .or(`customer_e164.eq.${phone},alias_e164s.cs.{${phone}}`)
      .limit(1);
    if (error || !Array.isArray(data) || data.length === 0) return "";
    const name = (data[0] as { display_name?: unknown }).display_name;
    return typeof name === "string" ? name.trim() : "";
  } catch (err) {
    console.error("ring-out owner SMS: lead name lookup threw", err);
    return "";
  }
}

async function releaseClaim(supabase: RingoutOwnerSmsDb, callControlId: string): Promise<void> {
  try {
    const { error } = await supabase.rpc("voice_release_ringout_owner_sms", {
      p_call_control_id: callControlId
    });
    if (error) console.error("ring-out owner SMS: release claim failed", error.message);
  } catch (err) {
    console.error("ring-out owner SMS: release claim threw", err);
  }
}

async function recordRingoutOwnerSms(
  supabase: RingoutOwnerSmsDb,
  row: {
    businessId: string;
    toE164: string;
    fromE164: string;
    body: string;
    telnyxMessageId: string | null;
  }
): Promise<void> {
  try {
    const { error } = await supabase.from("sms_outbound_log").insert({
      business_id: row.businessId,
      to_e164: row.toE164,
      from_e164: row.fromE164,
      body: row.body,
      source: "voice_owner_summary",
      run_id: null,
      flow_id: null,
      telnyx_message_id: row.telnyxMessageId,
      channel: "sms"
    });
    if (error) console.error("ring-out owner SMS: history insert failed", error.message);
  } catch (err) {
    console.error("ring-out owner SMS: history insert threw", err);
  }
}

/**
 * The bridge's per-(call, recipient) summary key, mirrored from
 * vps/voice-bridge/src/owner-summary.ts (`ownerSummaryIdempotencyKey`) so
 * a ring-out row and a bridge row for the same call and recipient are the
 * same durable record, and the bridge's already-handled check would see
 * this send if its stream ever did close afterwards.
 */
function ownerSummaryKey(callControlId: string, notifyE164: string): string {
  const digits = notifyE164.replace(/[^0-9]/g, "");
  const normalized =
    digits.length === 11 && digits.startsWith("1")
      ? `+${digits}`
      : digits.length === 10
        ? `+1${digits}`
        : notifyE164.trim();
  return `voice_owner_summary:${callControlId}:${normalized}`;
}

/**
 * Record a delivered ring-out summary durably, one row per recipient,
 * exactly as the bridge does for a streamed call. This row is what lets
 * the suppressed-SMS backstop count the summary as team evidence for the
 * run that placed this call (payload.call_control_id is the tie; the
 * sms_outbound_log row carries neither a run id nor a call id).
 * Best-effort via systemLog, which never throws: a logging failure must
 * not fail the send or turn the hangup webhook into a redelivery. The
 * backstop then simply has no summary evidence for this call and alerts
 * past grace, the fail-safe direction.
 */
async function recordRingoutSummarySent(
  supabase: RingoutOwnerSmsDb,
  args: { businessId: string; callControlId: string; notifyE164: string }
): Promise<void> {
  await systemLog(supabase, {
    businessId: args.businessId,
    source: "telnyx-voice-call-end",
    level: "info",
    event: VOICE_OWNER_SUMMARY_SENT_EVENT,
    message: `Owner summary sent for call ${args.callControlId} to ${args.notifyE164}.`,
    payload: {
      idempotency_key: ownerSummaryKey(args.callControlId, args.notifyE164),
      call_control_id: args.callControlId,
      notify_e164: args.notifyE164,
      ringout: true
    }
  });
}

/**
 * Send the ring-out owner text, or skip. Never throws: a failure here must
 * not turn the hangup webhook into a 500 (Telnyx would redeliver it).
 */
export async function sendRingoutOwnerSms(
  deps: RingoutOwnerSmsDeps,
  args: RingoutOwnerSmsArgs
): Promise<RingoutOwnerSmsResult> {
  const read = readRingoutOwnerContext(args.context);
  if (
    !args.businessId.trim() ||
    !args.callControlId.trim() ||
    !ringoutOwnerSmsApplies({
      answered: args.answered,
      machineOrVoicemail: read.machineOrVoicemail,
      transferred: read.transferred,
      notifyE164: read.notifyE164
    })
  ) {
    return { sent: false, reason: "skipped" };
  }
  if (!deps.apiKey.trim()) return { sent: false, reason: "no_api_key" };

  const { supabase } = deps;
  let settingsRes: QueryResult;
  try {
    settingsRes = await supabase
      .from("business_telnyx_settings")
      .select("telnyx_sms_from_e164, telnyx_messaging_profile_id")
      .eq("business_id", args.businessId)
      .maybeSingle();
  } catch (err) {
    console.error("ring-out owner SMS: settings lookup threw", err);
    return { sent: false, reason: "settings_error" };
  }
  if (settingsRes.error || !settingsRes.data || typeof settingsRes.data !== "object") {
    console.error(
      "ring-out owner SMS: no SMS sender",
      settingsRes.error?.message ?? "missing settings"
    );
    return { sent: false, reason: "no_sms_sender" };
  }
  const settings = settingsRes.data as {
    telnyx_sms_from_e164?: string | null;
    telnyx_messaging_profile_id?: string | null;
  };
  const profile = (settings.telnyx_messaging_profile_id ?? "").trim();
  const fromE164 = (settings.telnyx_sms_from_e164 ?? "").trim();
  // The bridge summary refuses without a from-number. Match it: a pool
  // sender would log a blank from and the thread would not show who texted.
  if (!profile || !fromE164) return { sent: false, reason: "no_sms_sender" };

  let claim: RpcResult;
  try {
    claim = await supabase.rpc("voice_claim_ringout_owner_sms", {
      p_call_control_id: args.callControlId
    });
  } catch (err) {
    console.error("ring-out owner SMS: claim threw", err);
    return { sent: false, reason: "claim_failed" };
  }
  if (claim.error) {
    console.error("ring-out owner SMS: claim failed", claim.error.message);
    return { sent: false, reason: "claim_failed" };
  }
  if (claim.data !== true) return { sent: false, reason: "duplicate" };

  const leadName = await lookupLeadName(supabase, args.businessId, args.leadE164);
  const text = composeRingoutOwnerSms({
    leadName,
    leadE164: args.leadE164,
    noAnswerSummaryNote: read.noAnswerSummaryNote
  });
  // Amy-only: an outbound follow-up call that rang out is a follow-up alert.
  const alertText = applyLeadAlertCategoryHeader(args.businessId, text, {
    idempotencyKey: `ringout-owner:${args.callControlId}`
  });

  let send: { ok: boolean; body: string; capped: boolean };
  try {
    send = await sendQuotaReservedSms(supabase, args.businessId, {
      apiKey: deps.apiKey,
      messagingProfileId: profile,
      fromE164,
      toE164: read.notifyE164,
      text: alertText,
      idempotencyKey: `ringout-owner:${args.callControlId}`,
      fetchImpl: deps.fetchImpl
    }, { surface: "ringout_owner_sms" });
  } catch (err) {
    console.error("ring-out owner SMS: send threw", err);
    await releaseClaim(supabase, args.callControlId);
    return { sent: false, reason: "send_failed" };
  }
  if (send.capped) {
    // The monthly cap refused the ring-out notice: release the claim so a
    // later window can retry, and report the cap (the once-per-window cap
    // alert already went out from the helper).
    await releaseClaim(supabase, args.callControlId);
    return { sent: false, reason: "monthly_sms_limit" };
  }
  if (!send.ok) {
    console.error("ring-out owner SMS: send failed", send.body.slice(0, 200));
    await releaseClaim(supabase, args.callControlId);
    return { sent: false, reason: "send_failed" };
  }

  await recordRingoutOwnerSms(supabase, {
    businessId: args.businessId,
    toE164: read.notifyE164,
    fromE164,
    body: alertText,
    telnyxMessageId: telnyxMessageId(send.body)
  });
  // Durable summary evidence before the copy attempt: the owner has the
  // summary now, whatever the copy does.
  await recordRingoutSummarySent(supabase, {
    businessId: args.businessId,
    callControlId: args.callControlId,
    notifyE164: read.notifyE164
  });

  // The assigned-agent copy: a ring-out never opens the media stream, so
  // the bridge's copy never runs either. Same text, its own idempotency
  // key, its own history row. The copy is best-effort: a copy failure
  // keeps the owner claim held, so a redelivery is a duplicate and never
  // re-texts the owner, writes a second owner history row, or reserves
  // quota again. A copy that needs a retry wants its own claim; that
  // retry is not built here.
  if (!read.copyE164) return { sent: true, reason: "sent" };
  let copySend: { ok: boolean; body: string; capped: boolean };
  try {
    copySend = await sendQuotaReservedSms(
      supabase,
      args.businessId,
      {
        apiKey: deps.apiKey,
        messagingProfileId: profile,
        fromE164,
        toE164: read.copyE164,
        text: alertText,
        idempotencyKey: `ringout-copy:${args.callControlId}`,
        fetchImpl: deps.fetchImpl
      },
      { surface: "ringout_owner_sms" }
    );
  } catch (err) {
    console.error("ring-out owner SMS: copy send threw", err);
    return { sent: true, reason: "sent_copy_failed" };
  }
  if (copySend.capped || !copySend.ok) {
    console.error("ring-out owner SMS: copy send failed", copySend.body.slice(0, 200));
    return { sent: true, reason: "sent_copy_failed" };
  }

  await recordRingoutOwnerSms(supabase, {
    businessId: args.businessId,
    toE164: read.copyE164,
    fromE164,
    body: alertText,
    telnyxMessageId: telnyxMessageId(copySend.body)
  });
  await recordRingoutSummarySent(supabase, {
    businessId: args.businessId,
    callControlId: args.callControlId,
    notifyE164: read.copyE164
  });
  return { sent: true, reason: "sent" };
}
