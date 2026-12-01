/**
 * Telnyx Call Control v2 actions invoked by the voice bridge itself (distinct
 * from the Edge function client in `supabase/functions/_shared/telnyx_call_actions.ts`).
 * We keep this file standalone so the VPS build does not pull any Edge/Deno
 * dependencies.
 */

import { smsDestinationCountry, smsDestinationMultiplier } from "./sms-destination-rates.js";
import { smsTextUnits } from "./sms-text-units.js";

export type TelnyxTransferOptions = {
  /** E.164 destination for the warm transfer. */
  toE164: string;
  /** Caller ID presented to the transfer target. Defaults to the DID (`fromE164`). */
  fromE164?: string;
  /** Optional AMD / record flags; left empty for now, we don't want recording by default. */
  timeLimitSecs?: number;
  /**
   * Ring timeout (seconds) for the transfer target. Without it the target
   * rings forever and a carrier voicemail pickup bridges the caller straight
   * into the greeting. Lockstep with the Edge telnyxTransferCall option.
   */
  timeoutSecs?: number;
  /**
   * Answering-machine detection on the transfer's new leg. A target whose
   * phone is off reaches carrier voicemail within a couple of seconds, which
   * answers the leg; without a verdict the call-end handler reads the bridge
   * as a human answer. "premium" is what the ladder uses.
   */
  answeringMachineDetection?: string;
  /** Optional spoken line before the transfer connects; Telnyx uses this as a whisper greeting. */
  audioUrl?: string;
  /**
   * Opaque state echoed back on this transfer's resulting call-control webhooks
   * (call.bridged / call.hangup for the B leg). Used by telnyx-voice-call-end to
   * fire warm-transfer SMS notifications. Pass PLAIN text (e.g. `wt:<biz>:<caller>:<recipient>`);
   * Telnyx requires base64, so we encode it here.
   */
  clientState?: string;
};

export type TelnyxActionResult = {
  ok: boolean;
  status: number;
  body?: string;
};

export async function telnyxTransferCall(
  apiKey: string,
  callControlId: string,
  opts: TelnyxTransferOptions,
  fetchImpl: typeof fetch = fetch
): Promise<TelnyxActionResult> {
  if (!apiKey) return { ok: false, status: 0, body: "missing TELNYX_API_KEY" };
  if (!callControlId) return { ok: false, status: 0, body: "missing call_control_id" };
  if (!opts.toE164) return { ok: false, status: 0, body: "missing toE164" };

  const url = `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/transfer`;
  const body: Record<string, unknown> = { to: opts.toE164 };
  if (opts.fromE164) body.from = opts.fromE164;
  if (opts.timeLimitSecs && opts.timeLimitSecs > 0) body.time_limit_secs = opts.timeLimitSecs;
  if (typeof opts.timeoutSecs === "number" && opts.timeoutSecs > 0) {
    body.timeout_secs = Math.floor(opts.timeoutSecs);
  }
  if (opts.answeringMachineDetection) {
    body.answering_machine_detection = opts.answeringMachineDetection;
  }
  if (opts.audioUrl) body.audio_url = opts.audioUrl;
  if (opts.clientState) body.client_state = Buffer.from(opts.clientState, "utf8").toString("base64");

  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });
    const text = await res.text().catch(() => "");
    return { ok: res.ok, status: res.status, body: text.slice(0, 500) };
  } catch (err) {
    return { ok: false, status: 0, body: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Dial a brand-new outbound leg (POST /v2/calls). The reach_teammate ladder
 * uses this for each teammate's B leg while the caller stays on the A leg
 * with the assistant. `timeoutSecs` bounds how long the phone rings before
 * Telnyx gives up on its own; `clientState` (plain text here, base64 on the
 * wire) is what routes the leg's webhooks to handleReachLeg. Lockstep with
 * _shared/telnyx_call_actions.ts telnyxDialCall.
 */
export async function telnyxDialCall(
  apiKey: string,
  opts: {
    connectionId: string;
    to: string;
    from: string;
    timeoutSecs?: number;
    /**
     * Answering-machine detection on the dialed leg. A teammate whose phone
     * is off reaches carrier voicemail within a couple of seconds, which
     * ANSWERS the leg; without a verdict the reach ladder cannot tell that
     * answer from a person and bridges the caller into the greeting. Wire
     * value passes through verbatim ("premium" is what the ladder uses).
     */
    answeringMachineDetection?: string;
    clientState?: string;
  },
  fetchImpl: typeof fetch = fetch
): Promise<TelnyxActionResult & { callControlId?: string }> {
  if (!apiKey) return { ok: false, status: 0, body: "missing TELNYX_API_KEY" };
  if (!opts.connectionId) return { ok: false, status: 0, body: "missing connectionId" };
  if (!opts.to || !opts.from) return { ok: false, status: 0, body: "missing to/from" };
  const body: Record<string, unknown> = {
    connection_id: opts.connectionId,
    to: opts.to,
    from: opts.from
  };
  if (typeof opts.timeoutSecs === "number" && opts.timeoutSecs > 0) {
    body.timeout_secs = Math.floor(opts.timeoutSecs);
  }
  if (opts.answeringMachineDetection) {
    body.answering_machine_detection = opts.answeringMachineDetection;
  }
  if (opts.clientState) {
    body.client_state = Buffer.from(opts.clientState, "utf8").toString("base64");
  }
  try {
    const res = await fetchImpl("https://api.telnyx.com/v2/calls", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });
    const text = await res.text().catch(() => "");
    let callControlId: string | undefined;
    try {
      const parsed = JSON.parse(text) as { data?: { call_control_id?: string } };
      if (typeof parsed.data?.call_control_id === "string") {
        callControlId = parsed.data.call_control_id;
      }
    } catch {
      // Non-JSON error body; the status carries the story.
    }
    return { ok: res.ok, status: res.status, body: text.slice(0, 500), callControlId };
  } catch (err) {
    return { ok: false, status: 0, body: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Bridge two ALREADY-ESTABLISHED legs (POST .../actions/bridge). Joins the
 * teammate's answered B leg to the caller's A leg. `park_after_unbridge` is
 * the STRING "self" (the wire value names which leg to park); a boolean is
 * silently ignored, and the failure is invisible until a teammate drops and
 * the caller is hung up on. Lockstep with _shared/telnyx_call_actions.ts
 * telnyxBridgeCall.
 */
export async function telnyxBridgeCall(
  apiKey: string,
  callControlId: string,
  opts: { otherCallControlId: string; parkAfterUnbridge?: boolean; commandId?: string },
  fetchImpl: typeof fetch = fetch
): Promise<TelnyxActionResult> {
  if (!apiKey) return { ok: false, status: 0, body: "missing TELNYX_API_KEY" };
  if (!callControlId) return { ok: false, status: 0, body: "missing call_control_id" };
  if (!opts.otherCallControlId) return { ok: false, status: 0, body: "missing other leg" };
  const url = `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/bridge`;
  const body: Record<string, unknown> = { call_control_id: opts.otherCallControlId };
  if (opts.parkAfterUnbridge === true) body.park_after_unbridge = "self";
  if (opts.commandId) body.command_id = opts.commandId;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });
    const text = await res.text().catch(() => "");
    return { ok: res.ok, status: res.status, body: text.slice(0, 500) };
  } catch (err) {
    return { ok: false, status: 0, body: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Hang up a live call leg. Used by the bridge's `end_call` tool so the
 * assistant can end the conversation cleanly. Telnyx closes the media stream
 * once the leg hangs up, which fires the bridge's ws `close` handler (transcript
 * finalize + reservation settlement), so this is the only network call needed.
 */
export async function telnyxHangupCall(
  apiKey: string,
  callControlId: string,
  fetchImpl: typeof fetch = fetch
): Promise<TelnyxActionResult> {
  if (!apiKey) return { ok: false, status: 0, body: "missing TELNYX_API_KEY" };
  if (!callControlId) return { ok: false, status: 0, body: "missing call_control_id" };

  const url = `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/hangup`;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: "{}"
    });
    const text = await res.text().catch(() => "");
    return { ok: res.ok, status: res.status, body: text.slice(0, 500) };
  } catch (err) {
    return { ok: false, status: 0, body: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Digits Telnyx accepts on send_dtmf: the keypad, plus `w` (0.5s pause) and
 * `W` (1s pause). Anything else is rejected before the request so a model-chosen
 * argument can never reach the API as a malformed sequence.
 */
const DTMF_DIGITS_RE = /^[0-9A-D#*wW]{1,32}$/;

/**
 * Press keypad digits on a live call leg. Used by the bridge's `press_digits`
 * tool so the assistant can clear a partner IVR ("press 1 to accept") when it
 * HEARS the prompt, instead of the answer webhook guessing how long the
 * announcement runs.
 */
export async function telnyxSendDtmf(
  apiKey: string,
  callControlId: string,
  digits: string,
  fetchImpl: typeof fetch = fetch
): Promise<TelnyxActionResult> {
  if (!apiKey) return { ok: false, status: 0, body: "missing TELNYX_API_KEY" };
  if (!callControlId) return { ok: false, status: 0, body: "missing call_control_id" };
  if (!DTMF_DIGITS_RE.test(digits)) return { ok: false, status: 0, body: "invalid digits" };

  const url = `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/send_dtmf`;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ digits })
    });
    const text = await res.text().catch(() => "");
    return { ok: res.ok, status: res.status, body: text.slice(0, 500) };
  } catch (err) {
    return { ok: false, status: 0, body: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Stop the bidirectional media stream on a call leg WITHOUT hanging it up.
 * Used after a successful warm transfer so the AI's media fork is removed while
 * the caller stays bridged to the human. Telnyx closes our media WebSocket when
 * the stream stops, which fires the bridge's ws `close` handler (transcript
 * finalize + reservation settlement). The PSTN leg itself stays up.
 */
export async function telnyxStreamingStop(
  apiKey: string,
  callControlId: string,
  fetchImpl: typeof fetch = fetch
): Promise<TelnyxActionResult> {
  if (!apiKey) return { ok: false, status: 0, body: "missing TELNYX_API_KEY" };
  if (!callControlId) return { ok: false, status: 0, body: "missing call_control_id" };

  const url = `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/streaming_stop`;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: "{}"
    });
    const text = await res.text().catch(() => "");
    return { ok: res.ok, status: res.status, body: text.slice(0, 500) };
  } catch (err) {
    return { ok: false, status: 0, body: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Speak text on a live call leg via Telnyx TTS (`/actions/speak`). Lockstep
 * body with `_shared/telnyx_call_actions.ts` telnyxSpeak: payload, voice,
 * language. Used by the bridge-side deterministic voicemail speaker when
 * the uplink beep detector fires.
 */
export async function telnyxSpeak(
  apiKey: string,
  callControlId: string,
  text: string,
  voice = "female",
  fetchImpl: typeof fetch = fetch,
  language = "en-US"
): Promise<TelnyxActionResult> {
  if (!apiKey) return { ok: false, status: 0, body: "missing TELNYX_API_KEY" };
  if (!callControlId) return { ok: false, status: 0, body: "missing call_control_id" };
  if (!text) return { ok: false, status: 0, body: "missing text" };

  const url = `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/speak`;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        payload: text,
        voice,
        language
      })
    });
    const body = await res.text().catch(() => "");
    return { ok: res.ok, status: res.status, body: body.slice(0, 500) };
  } catch (err) {
    return { ok: false, status: 0, body: err instanceof Error ? err.message : String(err) };
  }
}

export type TelnyxSmsOptions = {
  toE164: string;
  fromE164: string;
  messagingProfileId?: string;
  text: string;
};

/**
 * Minimal outbound SMS helper for the bridge's operational alerts
 * (missed-call fallback, intake lead summary, transfer pre-alert). The
 * transport itself does not meter; deliverBridgeOperationalSms reserves a
 * slot before sending and releases it when Telnyx rejects.
 */
export async function telnyxSendPlainSms(
  apiKey: string,
  opts: TelnyxSmsOptions,
  fetchImpl: typeof fetch = fetch
): Promise<TelnyxActionResult> {
  if (!apiKey) return { ok: false, status: 0, body: "missing TELNYX_API_KEY" };
  if (!opts.toE164 || !opts.fromE164 || !opts.text) {
    return { ok: false, status: 0, body: "missing to/from/text" };
  }
  const body: Record<string, string> = {
    to: opts.toE164,
    from: opts.fromE164,
    text: opts.text
  };
  if (opts.messagingProfileId) body.messaging_profile_id = opts.messagingProfileId;

  try {
    const res = await fetchImpl("https://api.telnyx.com/v2/messages", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });
    const text = await res.text().catch(() => "");
    return { ok: res.ok, status: res.status, body: text.slice(0, 500) };
  } catch (err) {
    return { ok: false, status: 0, body: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Once-per-period key for the bridge's SMS cap alert (YYYY-MM-DD).
 * Lockstep copy of smsCapPeriodKey in
 * supabase/functions/_shared/cap_alerts.ts: the bridge is its own package
 * and cannot import Edge/Deno modules. The reserve RPC carries no
 * window_start today, so the fallback (UTC month start) is the live path;
 * a window the RPC reports later still wins.
 */
function bridgeSmsCapPeriodKey(
  windowStart?: string | null,
  now: Date = new Date()
): string {
  const trimmed = typeof windowStart === "string" ? windowStart.slice(0, 10) : "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
    .toISOString()
    .slice(0, 10);
}

/**
 * Fire the once-per-window sms_cap_reached alert from the bridge. Mirror
 * of sendCapAlertOnce in supabase/functions/_shared/cap_alerts.ts, kept
 * local for the same standalone reason as the period key above: the mark
 * RPC claims the guard BEFORE the post, and a failed post rolls the claim
 * back so the next capped refusal retries instead of the owner staying
 * silent for the window. Never throws. Without a notify URL/bearer the
 * alert is skipped (warned), the refusal itself still stands.
 */
async function sendBridgeCapAlertOnce(params: {
  supabase: BridgeMeterClient;
  businessId: string;
  periodKey: string;
  surface: BridgeOperationalSmsSource;
  notifyUrl?: string;
  bearer?: string;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  if (!params.notifyUrl || !params.bearer) {
    console.warn(
      `voice-bridge: cap alert skipped for ${params.businessId} (no notify URL/bearer)`
    );
    return;
  }
  const unmark = async () => {
    try {
      const { error } = await params.supabase.rpc("unmark_usage_cap_alert", {
        p_business_id: params.businessId,
        p_cap_kind: "sms_monthly",
        p_period_key: params.periodKey
      });
      if (error) console.error("voice-bridge: cap_alert unmark failed", error.message);
    } catch (err) {
      console.error(
        "voice-bridge: cap_alert unmark failed",
        err instanceof Error ? err.message : String(err)
      );
    }
  };
  let marked = false;
  try {
    const { data, error } = await params.supabase.rpc("mark_usage_cap_alert", {
      p_business_id: params.businessId,
      p_cap_kind: "sms_monthly",
      p_period_key: params.periodKey
    });
    if (error) {
      console.error("voice-bridge: cap_alert mark failed", error.message);
      return;
    }
    if (data !== true) return;
    marked = true;
    const doFetch = params.fetchImpl ?? fetch;
    const res = await doFetch(params.notifyUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${params.bearer}`
      },
      body: JSON.stringify({
        type: "INSERT",
        table: "coworker_logs",
        record: {
          id: crypto.randomUUID(),
          business_id: params.businessId,
          task_type: "sms_cap_reached",
          status: "urgent_alert",
          log_payload: { period_key: params.periodKey, surface: params.surface },
          created_at: new Date().toISOString()
        }
      })
    });
    if (!res.ok) {
      console.error("voice-bridge: cap_alert post failed", res.status);
      await unmark();
    }
  } catch (err) {
    console.error(
      "voice-bridge: cap_alert unexpected",
      err instanceof Error ? err.message : String(err)
    );
    if (marked) await unmark();
  }
}

/** The slice of a Supabase client the meter needs (injectable in tests). */
export type BridgeMeterClient = {
  rpc(
    fn: string,
    args: Record<string, unknown>
  ): PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

/**
 * Count one bridge-sent operational SMS against the tenant's pool, the
 * same `meter_sms_operational_send` ledger the notifications function
 * uses. The bridge's three sends (missed-call fallback, intake lead
 * summary, transfer pre-alert) used to claim "tracked on the Edge/web
 * side" while nothing counted them; this closes that. Never throws and
 * never refuses: the send has already happened, this is bookkeeping.
 */
export async function meterBridgeOperationalSms(
  supabase: BridgeMeterClient,
  businessId: string,
  /**
   * Billable carrier parts for the send, from smsTextUnits on the FINAL
   * body. #1189 denominated the ledger in parts; a flat 1 undercounted a
   * long intake summary by ~20x.
   */
  textUnits: number
): Promise<void> {
  try {
    const { error } = await supabase.rpc("meter_sms_operational_send", {
      p_business_id: businessId,
      p_text_units: textUnits
    });
    if (error) {
      console.warn(`voice-bridge: sms meter rpc failed (${businessId}): ${error.message}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`voice-bridge: sms meter threw (${businessId}): ${message}`);
  }
}

/**
 * sms_outbound_log.source values for the bridge's operational texts.
 * In-call send_follow_up_sms stays `voice_follow_up` (logged by the app
 * route). These three are the sends that used to leave Telnyx with no row
 * for the dashboard thread to read.
 */
export type BridgeOperationalSmsSource =
  | "voice_owner_summary"
  | "voice_transfer_alert"
  | "voice_transfer_correction"
  | "voice_missed_live";

/** Supabase slice deliverBridgeOperationalSms needs (injectable in tests). */
export type BridgeSmsLogClient = BridgeMeterClient & {
  from(table: string): {
    insert(
      values: Record<string, unknown>
    ): PromiseLike<{ error: { message: string } | null }>;
  };
};

/** Telnyx message id from a send response body, or null when it is absent. */
export function telnyxMessageIdFromSendBody(body: string | undefined): string | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as { data?: { id?: unknown } };
    const id = parsed.data?.id;
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/**
 * After a successful bridge send, write the exact body into sms_outbound_log
 * so the dashboard Texts thread (and a vps tenant's box copy, via the
 * residency journal) shows it. Best-effort: the SMS already left Telnyx.
 */
export async function recordBridgeOutboundSms(
  supabase: BridgeSmsLogClient,
  row: {
    businessId: string;
    toE164: string;
    fromE164: string;
    body: string;
    source: BridgeOperationalSmsSource;
    telnyxMessageId: string | null;
    meterChargeId?: string | null;
  }
): Promise<void> {
  try {
    const { error } = await supabase.from("sms_outbound_log").insert({
      business_id: row.businessId,
      to_e164: row.toE164,
      from_e164: row.fromE164,
      body: row.body,
      source: row.source,
      run_id: null,
      flow_id: null,
      telnyx_message_id: row.telnyxMessageId,
      channel: "sms",
      ...(row.meterChargeId ? { meter_charge_id: row.meterChargeId } : {})
    });
    if (error) {
      console.warn(
        `voice-bridge: sms history insert failed (${row.businessId}): ${error.message}`
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`voice-bridge: sms history insert threw (${row.businessId}): ${message}`);
  }
}

/** Reserve result shape from try_reserve_sms_outbound_slot. */
export type BridgeSmsReserve = {
  ok?: boolean;
  reason?: string;
  source?: string;
  window_start?: string | null;
  charge_id?: string | null;
};

/**
 * How long to wait for an in-flight pack purchase before the last reserve.
 * Same wait as retrySmsReserveAfterAutoReload.
 */
const BRIDGE_RELOAD_WAIT_MS = 1500;

/**
 * One auto-reload, then reserve again.
 *
 * Lockstep with recoverMonthlySmsReserve in
 * supabase/functions/_shared/sms_cap_recovery.ts. The bridge package cannot
 * import that file (tsconfig rootDir is src). Missing app URL or bearer
 * returns null immediately, which is the old "alert and stop" behavior.
 * The bearer is VOICE_BRIDGE_SMS_RELOAD_SECRET, not INTERNAL_CRON_SECRET.
 */
async function retryBridgeSmsReserveAfterAutoReload(opts: {
  businessId: string;
  textUnits: number;
  destinationE164: string;
  rpc: BridgeMeterClient["rpc"];
  appUrl?: string;
  bearer?: string;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<BridgeSmsReserve | null> {
  const appUrl = (opts.appUrl ?? "").trim().replace(/\/$/, "");
  const bearer = (opts.bearer ?? "").trim();
  if (!appUrl || !bearer) return null;
  const fetchFn = opts.fetchFn ?? fetch;
  const wait =
    opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const reserve = async (): Promise<BridgeSmsReserve | null> => {
    const { data, error } = await opts.rpc("try_reserve_sms_outbound_slot", {
      p_business_id: opts.businessId,
      p_text_units: opts.textUnits,
      p_destination_e164: opts.destinationE164
    });
    if (error || data === null || typeof data !== "object") return null;
    return data as BridgeSmsReserve;
  };
  let outcome = "unavailable";
  try {
    const res = await fetchFn(`${appUrl}/api/internal/usage-pack-auto-reload-now`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearer}`,
        Origin: appUrl
      },
      body: JSON.stringify({ businessId: opts.businessId, category: "sms" })
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { outcome?: string } };
    outcome = body.data?.outcome ?? "unavailable";
  } catch {
    return null;
  }
  const again = await reserve();
  if (again?.ok) return again;
  if (outcome === "granted" || outcome === "in_flight") {
    await wait(BRIDGE_RELOAD_WAIT_MS);
    const third = await reserve();
    if (third?.ok) return third;
  }
  return null;
}

/**
 * Send one operational bridge SMS under the same monthly hard stop as the
 * Edge senders (PO review, PR #2206): reserve a slot via
 * try_reserve_sms_outbound_slot BEFORE Telnyx, retry once after a
 * bridge-scoped auto-reload when the reason is the monthly cap, REFUSE at
 * the cap (one once-per-window cap alert, then nothing goes out), and
 * release the reservation when Telnyx rejects so a failed send never burns
 * quota. A successful send records the exact body in sms_outbound_log; the
 * reserve already counted it, so there is no post-send meter call (that
 * would double count). A failed Telnyx call meters nothing and writes no
 * row. `capped` tells the caller the refusal was the monthly cap, not a
 * transport failure, so the call sites log it instead of a send error.
 */
export async function deliverBridgeOperationalSms(params: {
  supabase: BridgeSmsLogClient;
  apiKey: string;
  businessId: string;
  toE164: string;
  fromE164: string;
  messagingProfileId?: string;
  text: string;
  source: BridgeOperationalSmsSource;
  fetchImpl?: typeof fetch;
  /** `${SUPABASE_URL}/functions/v1/notifications`; without it the cap alert is skipped but the refusal stands. */
  capAlertNotifyUrl?: string;
  /** Service-role key (or notifications webhook token) for the cap alert post. */
  capAlertBearer?: string;
  /** App origin. With reloadBearer, one auto-reload is attempted before the cap alert. */
  reloadAppUrl?: string;
  /** VOICE_BRIDGE_SMS_RELOAD_SECRET. Never the cron secret. */
  reloadBearer?: string;
  /** Test hook for the in-flight pack wait. */
  sleep?: (ms: number) => Promise<void>;
}): Promise<TelnyxActionResult & { capped?: boolean }> {
  const units =
    smsTextUnits(params.text) *
    smsDestinationMultiplier(smsDestinationCountry(params.toE164));
  // Named type, not `as typeof reserve`: the typeof query reads the
  // narrowed (still null) type at the assignment and collapses the
  // variable to never below (same trap as notifications/index.ts).
  let reserve: BridgeSmsReserve | null = null;
  try {
    const { data, error } = await params.supabase.rpc("try_reserve_sms_outbound_slot", {
      p_business_id: params.businessId,
      p_text_units: units,
      p_destination_e164: params.toE164
    });
    if (error) {
      console.error(
        `voice-bridge: sms reserve failed (${params.businessId}): ${error.message}`
      );
      return { ok: false, status: 0, body: "sms_reserve_failed", capped: false };
    }
    reserve = (data ?? null) as BridgeSmsReserve | null;
  } catch (err) {
    console.error(
      `voice-bridge: sms reserve threw (${params.businessId}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return { ok: false, status: 0, body: "sms_reserve_failed", capped: false };
  }
  if (!reserve?.ok && reserve?.reason === "monthly_sms_limit") {
    const recovered = await retryBridgeSmsReserveAfterAutoReload({
      businessId: params.businessId,
      textUnits: units,
      destinationE164: params.toE164,
      rpc: (fn, args) => params.supabase.rpc(fn, args),
      appUrl: params.reloadAppUrl,
      bearer: params.reloadBearer,
      fetchFn: params.fetchImpl,
      sleep: params.sleep
    });
    if (recovered?.ok) reserve = recovered;
  }
  if (!reserve?.ok) {
    // A ledger outage must not become an unmetered send: refuse, and only
    // the monthly cap spends the once-per-window alert.
    if (reserve?.reason === "monthly_sms_limit") {
      await sendBridgeCapAlertOnce({
        supabase: params.supabase,
        businessId: params.businessId,
        periodKey: bridgeSmsCapPeriodKey(reserve?.window_start),
        surface: params.source,
        notifyUrl: params.capAlertNotifyUrl,
        bearer: params.capAlertBearer,
        fetchImpl: params.fetchImpl
      });
      return { ok: false, status: 0, body: "monthly_sms_limit", capped: true };
    }
    return {
      ok: false,
      status: 0,
      body: reserve?.reason ?? "sms_reserve_failed",
      capped: false
    };
  }
  const res = await telnyxSendPlainSms(
    params.apiKey,
    {
      toE164: params.toE164,
      fromE164: params.fromE164,
      messagingProfileId: params.messagingProfileId,
      text: params.text
    },
    params.fetchImpl
  );
  if (!res.ok) {
    // The send never left Telnyx: give the reserved slot back, refunding
    // bonus texts when the reserve consumed them.
    try {
      const { error } = await params.supabase.rpc("release_sms_outbound_slot", {
        p_business_id: params.businessId,
        p_refund_bonus: reserve.source === "bonus" || reserve.source === "split",
        p_text_units: units,
        ...(typeof reserve.charge_id === "string" ? { p_charge_id: reserve.charge_id } : {})
      });
      if (error) {
        console.warn(
          `voice-bridge: sms release failed (${params.businessId}): ${error.message}`
        );
      }
    } catch (err) {
      console.warn(
        `voice-bridge: sms release threw (${params.businessId}): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    return { ...res, capped: false };
  }
  await recordBridgeOutboundSms(params.supabase, {
    businessId: params.businessId,
    toE164: params.toE164,
    fromE164: params.fromE164,
    body: params.text,
    source: params.source,
    telnyxMessageId: telnyxMessageIdFromSendBody(res.body),
    meterChargeId: typeof reserve.charge_id === "string" ? reserve.charge_id : null
  });
  return { ...res, capped: false };
}
