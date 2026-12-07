/**
 * Telnyx Programmable Voice: OUTBOUND origination for an `outbound_call` AiFlow
 * (and, via a per-call payload, a batch flow's `place_ai_call` step).
 *
 * Invoked server-to-server (NOT by Telnyx) from the app's "Place call" action
 * (src/app/api/aiflows/[id]/place-call), from the ai-flow-worker schedule
 * sweep for scheduled outbound flows, AND from the ai-flow-worker's
 * place_ai_call step executor (which sends a fully-resolved `call` payload,
 * callee, persona, notify, transfer config, parked-run link, instead of
 * reading an outbound_call step). It validates the outbound voice flow,
 * runs a READ-ONLY pre-dial budget probe (so an over-budget tenant's callee is
 * never even rung), dials the callee, then RESERVES voice budget under the real
 * call_control_id BEFORE any media. If the reservation is refused (over budget /
 * concurrency), it hangs the leg up before answer so no minutes are billed. The
 * post-dial reserve is the AUTHORITATIVE gate; the pre-dial probe is a
 * best-effort optimization. It also writes a
 * voice_handoff_sessions row (status=ai_intake) carrying the step's persona /
 * capture fields / notify number so the VPS bridge runs the configured outbound
 * AI and texts the post-call summary. The AI bridge is attached later by
 * telnyx-voice-call-end on the call.answered webhook (the dispatcher routes
 * call.answered there); this function never touches media.
 *
 * Metering is therefore a system-level invariant for outbound exactly as for
 * inbound: the same voice_reserve_for_call RPC + the same settlement lifecycle.
 *
 * Response contract: success is { ok:true, callControlId, ... }. Every refusal
 * is { ok:false, error/reason, ... } and carries `dialed: false` when the callee
 * was NEVER rung (auth/validation/config refusals and the pre-dial budget
 * block) so a scheduled caller may safely retry the occurrence; refusals that
 * happen AFTER the dial (post-dial budget refusal, lost call id,
 * session_persist_failed) omit `dialed` and must NOT be retried.
 *
 * Auth: Authorization: Bearer <INTERNAL_CRON_SECRET> (assertCronAuth), the
 * shared server-to-server secret. Callers are our own Next.js Place-call route
 * (which already authenticated the owner) and the ai-flow-worker schedule
 * sweep. No public access. (We deliberately do NOT authenticate against
 * SUPABASE_SERVICE_ROLE_KEY: the platform-injected service-role key can differ
 * from the one callers hold under the new API-key system.)
 *
 * Secrets: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TELNYX_API_KEY, INTERNAL_CRON_SECRET.
 * Optional: STRIPE_SECRET_KEY (JIT period refresh), VOICE_AI_STREAM_ENABLED.
 */
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.45.0";
import { assertCronAuth } from "../_shared/cron_auth.ts";
import { outboundAiCallsAllowedForTier } from "../_shared/outbound_ai_call_tier.ts";
import { telnyxDialCall, telnyxHangupCall } from "../_shared/telnyx_call_actions.ts";
import { checkVoiceBudgetAvailable, reserveVoiceBudget } from "../_shared/voice_reserve.ts";
import { gateFromConfig, readTelnyxCapacityConfig } from "../_shared/platform_capacity.ts";
import { TENANT_OUTBOUND_DIAL_HEADROOM_DEFAULT } from "../_shared/voice_reservation_limits.ts";
import { normalizeE164 } from "../_shared/normalize_e164.ts";
import { telemetryRecord } from "../_shared/telemetry.ts";
import { systemLog } from "../_shared/system_log.ts";
import {
  encodeOutboundClientState,
  ingestTelnyxDialError,
  NUMBER_NOT_REACHABLE_ERROR,
  NUMBER_NOT_REACHABLE_PHRASE,
  outboundSessionContext,
  parsePlaceCallPayload,
  resolveOutboundCallPlan,
  TELNYX_UNREACHABLE_NUMBER_CODE
} from "../_shared/voice_outbound.ts";
import {
  flagContactPhoneUnreachable,
  numberNotReachableNotification
} from "../_shared/phone_unreachable.ts";
import { sendVoiceCapacityAlertOnce } from "../_shared/voice_capacity_alert.ts";
import type { AiFlowDefinition } from "../_shared/ai_flows/types.ts";
import { resolveVoiceContactRefs } from "../_shared/ai_flows/contact_ref.ts";
import {
  availableHandoffTargets,
  availableSummaryRecipients,
  loadRosterAvailability
} from "../_shared/ai_flows/roster_availability.ts";
import { bridgeHttpOrigin, postEarlyVoiceSetup } from "../_shared/voice_early_setup.ts";
import { callDialGuard } from "../_shared/ai_flows/call_guards.ts";
import {
  parseWarmCallDialRequest,
  warmCallOwnerContext,
  warmCallOwnerDial,
  type WarmCallDialRequest,
  type WarmCallSession
} from "../_shared/ai_flows/warm_call.ts";

const MAX_BODY = 16 * 1024;

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function envVoiceAiStreamEnabled(): boolean {
  const v = (Deno.env.get("VOICE_AI_STREAM_ENABLED") ?? "true").trim().toLowerCase();
  return v !== "false" && v !== "0" && v !== "no";
}

// deno-lint-ignore no-explicit-any
type AnyClient = any;

/**
 * Dial the business owner for a warm call and store the listen-only session.
 * The lead is not rung here. call.answered on this leg does that, then bridges.
 */
async function originateWarmOwner(
  supabase: AnyClient,
  apiKey: string,
  businessId: string,
  flowId: string,
  req: WarmCallDialRequest
): Promise<Response> {
  const [{ data: settingsRow }, { data: routeRow }] = await Promise.all([
    supabase
      .from("business_telnyx_settings")
      .select("telnyx_connection_id, voice_outbound_dial_headroom, bridge_media_wss_origin")
      .eq("business_id", businessId)
      .maybeSingle(),
    supabase
      .from("telnyx_voice_routes")
      .select("to_e164, media_wss_origin")
      .eq("business_id", businessId)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle()
  ]);
  const settings = settingsRow as {
    telnyx_connection_id?: string | null;
    voice_outbound_dial_headroom?: number | null;
    bridge_media_wss_origin?: string | null;
  } | null;
  const connectionId = settings?.telnyx_connection_id;
  const tenantDialHeadroom =
    typeof settings?.voice_outbound_dial_headroom === "number"
      ? settings.voice_outbound_dial_headroom
      : TENANT_OUTBOUND_DIAL_HEADROOM_DEFAULT;
  const route = routeRow as { to_e164?: string | null; media_wss_origin?: string | null } | null;
  const fromDid = route?.to_e164;
  if (!connectionId) return json(422, { ok: false, error: "no_telnyx_connection", dialed: false });
  if (!fromDid) return json(422, { ok: false, error: "no_caller_id", dialed: false });

  const capacityConfig = await readTelnyxCapacityConfig(supabase, (name) => Deno.env.get(name));
  const availability = await checkVoiceBudgetAvailable(supabase, {
    businessId,
    platformMaxOutbound: gateFromConfig(capacityConfig),
    outboundDialHeadroom: tenantDialHeadroom,
    // The headroom exists so this dial can use a line an AI flow left free.
    usesReservedHeadroom: true
  });
  if (availability.status === "blocked") {
    return json(200, {
      ok: false,
      error: availability.reason === "platform_capacity" || availability.reason === "concurrent_limit"
        ? "capacity"
        : "budget",
      reason: availability.reason,
      dialed: false
    });
  }

  const sessionId = crypto.randomUUID();
  const clientState = encodeOutboundClientState(businessId, sessionId);
  const ownerDial = warmCallOwnerDial();
  const dialRes = await telnyxDialCall(apiKey, {
    connectionId,
    to: req.ownerE164,
    from: fromDid,
    timeoutSecs: ownerDial.timeoutSecs,
    answeringMachineDetection: ownerDial.answeringMachineDetection,
    clientState,
    commandId: `warm-owner-${req.runId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80)}`
  });
  if (!dialRes.ok) {
    const fullErr = await dialRes.text();
    const { failure, snippet: errText } = ingestTelnyxDialError(dialRes.status, fullErr);
    console.error("originate warm: dial failed", dialRes.status, errText);
    if (failure.badNumber) {
      return json(200, {
        ok: false,
        error: NUMBER_NOT_REACHABLE_ERROR,
        reason: NUMBER_NOT_REACHABLE_ERROR,
        dialed: false
      });
    }
    return json(failure.capacity ? 503 : 502, {
      ok: false,
      error: failure.capacity ? "capacity" : "dial_failed",
      reason: failure.capacity ? "carrier_channel_limit" : "dial_failed",
      dialed: false
    });
  }
  const dialJson = (await dialRes.json().catch(() => null)) as
    | { data?: { call_control_id?: string } }
    | null;
  const callControlId = dialJson?.data?.call_control_id ?? "";
  if (!callControlId) {
    return json(502, { ok: false, error: "no_call_control_id" });
  }
  const reserve = await reserveVoiceBudget(supabase, {
    businessId,
    callControlId,
    stripeSecret: Deno.env.get("STRIPE_SECRET_KEY") ?? "",
    direction: "outbound"
  });
  if (!reserve.ok) {
    try {
      await telnyxHangupCall(apiKey, callControlId);
    } catch (e) {
      console.error("originate warm: hangup after refused reservation failed", e);
    }
    return json(200, { ok: false, error: "budget", reason: reserve.reason });
  }
  const session: WarmCallSession = {
    role: "owner",
    owner_leg_id: callControlId,
    lead_e164: req.leadE164,
    lead_first: req.leadFirst,
    owner_first: req.ownerFirst,
    owner_e164: req.ownerE164,
    business_name: req.businessName,
    booking_url: req.bookingUrl,
    follow_up_body: req.followUpBody,
    listen_only: true,
    flow_run: {
      run_id: req.runId,
      save_as: req.saveAs,
      marker: req.marker,
      step_index: req.stepIndex
    }
  };
  const { error: sessErr } = await supabase.from("voice_handoff_sessions").upsert(
    {
      call_control_id: callControlId,
      business_id: businessId,
      from_e164: req.ownerE164,
      chain_from_e164: req.ownerE164,
      status: "ai_intake",
      current_step: 0,
      context: warmCallOwnerContext(session)
    },
    { onConflict: "call_control_id" }
  );
  if (sessErr) {
    console.error("originate warm: session upsert failed", sessErr);
    try {
      await telnyxHangupCall(apiKey, callControlId);
    } catch (e) {
      console.error("originate warm: hangup after session failure", e);
    }
    return json(500, { ok: false, error: "session_persist_failed" });
  }
  const early = await postEarlyVoiceSetup({
    origin: bridgeHttpOrigin(
      route?.media_wss_origin,
      settings?.bridge_media_wss_origin,
      Deno.env.get("BRIDGE_MEDIA_WSS_ORIGIN")
    ),
    secret: Deno.env.get("STREAM_URL_SIGNING_SECRET") ?? "",
    action: "early_setup",
    callControlId,
    businessId,
    toE164: fromDid,
    fromE164: req.ownerE164,
    direction: "outbound"
  });
  if (early !== "ok" && early !== "skipped") {
    console.warn("originate warm: early gemini setup", early, callControlId);
  }
  return json(200, { ok: true, callControlId, sessionId, to: req.ownerE164 });
}

serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const apiKey = Deno.env.get("TELNYX_API_KEY") ?? "";
  if (!supabaseUrl || !serviceKey || !apiKey) {
    console.error("telnyx-voice-originate: missing env");
    return new Response("Server misconfigured", { status: 500 });
  }

  // Caller auth: the shared INTERNAL_CRON_SECRET bearer (assertCronAuth), the
  // same server-to-server secret the worker sweep is itself authed with. We do
  // NOT compare against SUPABASE_SERVICE_ROLE_KEY: on projects using the new API
  // key / JWT-signing-key system the platform injects a service-role key into
  // the function that differs from the legacy service_role key external callers
  // (the Next.js Place-call route, this worker) hold, so that compare 401s every
  // real caller. serviceKey below is still used for the privileged DB client.
  if (!(await assertCronAuth(req))) {
    return json(401, { ok: false, error: "unauthorized", dialed: false });
  }

  const len = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(len) && len > MAX_BODY) {
    return new Response("Body too large", { status: 413 });
  }
  const rawBody = await req.text();
  if (rawBody.length > MAX_BODY) {
    return new Response("Body too large", { status: 413 });
  }

  let body: {
    businessId?: unknown;
    flowId?: unknown;
    toE164?: unknown;
    call?: unknown;
    warmCall?: unknown;
  };
  try {
    body = JSON.parse(rawBody);
  } catch {
    return json(400, { ok: false, error: "bad_json", dialed: false });
  }
  const businessId = typeof body.businessId === "string" ? body.businessId.trim() : "";
  const flowId = typeof body.flowId === "string" ? body.flowId.trim() : "";
  if (!businessId || !flowId) {
    return json(422, { ok: false, error: "missing_business_or_flow", dialed: false });
  }

  if (!envVoiceAiStreamEnabled()) {
    return json(409, { ok: false, error: "voice_ai_disabled", dialed: false });
  }

  const supabase = createClient(supabaseUrl, serviceKey);

  // Standard+ gate: refuse before any Telnyx dial so Starter never rings.
  const { data: bizRow, error: bizErr } = await supabase
    .from("businesses")
    .select("tier")
    .eq("id", businessId)
    .maybeSingle();
  if (bizErr) {
    console.error("originate: business tier lookup", bizErr);
    return json(500, { ok: false, error: "tier_lookup_failed", dialed: false });
  }
  if (!outboundAiCallsAllowedForTier((bizRow as { tier?: string } | null)?.tier)) {
    return json(200, { ok: false, reason: "tier_blocked", error: "tier_blocked", dialed: false });
  }

  // Load the flow. Two caller shapes:
  //   - outbound VOICE flow ("Place call" / schedule sweep): the plan is read
  //     from the flow's single outbound_call step;
  //   - batch flow place_ai_call step (ai-flow-worker): the plan arrives fully
  //     resolved in `body.call` (callee, persona, notify, transfer, run link),
  //     the flow row is still checked (exists, this business, enabled) so a
  //     disabled/deleted flow can never keep placing calls.
  const { data: flowRow, error: flowErr } = await supabase
    .from("ai_flows")
    .select("id, definition, enabled")
    .eq("id", flowId)
    .eq("business_id", businessId)
    .maybeSingle();
  if (flowErr) {
    console.error("originate: flow lookup", flowErr);
    return json(500, { ok: false, error: "flow_lookup_failed", dialed: false });
  }
  const flow = flowRow as { definition?: unknown; enabled?: boolean } | null;
  if (!flow) return json(404, { ok: false, error: "flow_not_found", dialed: false });
  if (flow.enabled !== true) return json(409, { ok: false, error: "flow_disabled", dialed: false });

  // Warm call: dial the OWNER from the business number. The lead leg is
  // dialed later, when this leg is answered. No machine detection, no
  // recording, no consent line, no calling-hours window.
  if (body.warmCall !== undefined) {
    const warmReq = parseWarmCallDialRequest(body.warmCall);
    if (!warmReq) return json(422, { ok: false, error: "bad_warm_call", dialed: false });
    return await originateWarmOwner(supabase, apiKey, businessId, flowId, warmReq);
  }

  let plan = await (async () => {
    if (body.call !== undefined) {
      // Per-call payload (place_ai_call). A malformed payload is a caller
      // bug, refuse (dialed:false) rather than dialing a half-read config.
      return parsePlaceCallPayload(body.call);
    }
    try {
      // Resolve dynamic contact refs (toRef/notifyRef → live numbers) BEFORE
      // the pure plan reader runs (resolve-before-compile).
      const resolvedDef = await resolveVoiceContactRefs(
        supabase,
        businessId,
        flow.definition as AiFlowDefinition
      );
      return resolveOutboundCallPlan(resolvedDef);
    } catch (e) {
      console.error("originate: resolveOutboundCallPlan", e);
      return null;
    }
  })();
  if (!plan) {
    return json(422, {
      ok: false,
      error: body.call !== undefined ? "bad_call_payload" : "not_an_outbound_flow",
      dialed: false
    });
  }

  // place_ai_call already filtered body.call. The legacy outbound_call path
  // still reads the flow here, so apply the same summary and transfer skip.
  // A lookup failure leaves the plan unchanged: this dial is not a live
  // inbound caller we can fall through for, and refusing the whole call
  // because time off could not be read is worse than the worker's retry
  // (this function has no run to retry).
  if (body.call === undefined) {
    try {
      const availability = await loadRosterAvailability(supabase, businessId, new Date());
      const summary = availableSummaryRecipients({
        roster: availability.roster,
        offIds: availability.offIds,
        clock: availability.clock,
        ownerE164: availability.ownerE164,
        recipients: [plan.notifyE164]
      });
      let notifyE164 = plan.notifyE164;
      if (summary.recipients.length > 0) notifyE164 = summary.recipients[0]!;
      else if (availability.ownerE164) notifyE164 = availability.ownerE164;
      else notifyE164 = "";
      let transfer = plan.transfer;
      if (transfer) {
        const kept = availableHandoffTargets(
          [{ e164: transfer.toE164, name: transfer.agentName }],
          availability.roster,
          availability.offIds,
          availability.clock
        );
        if (kept.length === 0) transfer = undefined;
      }
      if (notifyE164 !== plan.notifyE164 || transfer !== plan.transfer) {
        await systemLog(supabase, {
          businessId,
          source: "voice",
          level: "warn",
          event: "voice_handoff_unavailable",
          message: "Outbound call skipped a teammate who is not on the active, available roster",
          payload: {
            flow_id: flowId,
            notify_e164: notifyE164,
            transfer_to: transfer?.toE164 ?? null
          }
        });
        plan = { ...plan, notifyE164, transfer };
      }
    } catch (err) {
      console.error(
        "originate: availability lookup failed; leaving notify unchanged",
        err instanceof Error ? err.message : err
      );
    }
  }

  // Callee: per-call override wins, else the step default.
  const overrideTo = typeof body.toE164 === "string" ? body.toE164 : "";
  const callee = normalizeE164(overrideTo || plan.toE164);
  if (!callee) return json(422, { ok: false, error: "invalid_callee", dialed: false });

  // Consent gate for lead callees, before anything is dialed. This is the
  // choke point for the scheduled outbound_call sweep, the dashboard Place
  // call route, and MCP place_call: none of them knows the callee, so none
  // of them can guard at the caller. place_ai_call already guarded upstream;
  // the double guard is harmless. The warm-call branch above dials the
  // OWNER, never the lead, so it is not guarded here; the lead leg is
  // guarded at the warm_call step before it originates. A lookup error
  // fails closed: never dial a number whose status is unknown.
  let guard;
  try {
    guard = await callDialGuard(supabase, {
      businessId,
      toE164: callee,
      nowMs: Date.now()
    });
  } catch (err) {
    console.error("originate: do-not-contact lookup failed", err);
    return json(500, { ok: false, error: "do_not_contact_lookup_failed", dialed: false });
  }
  if (!guard.allowed) {
    return json(200, {
      ok: false,
      error: guard.reason,
      reason: guard.reason,
      dialed: false
    });
  }

  // Caller ID + connection: the business's own DID (a telnyx_voice_routes row)
  // presented as `from`, dialed on its Call Control connection.
  const [{ data: settingsRow }, { data: routeRow }] = await Promise.all([
    supabase
      .from("business_telnyx_settings")
      .select("telnyx_connection_id, voice_outbound_dial_headroom, bridge_media_wss_origin")
      .eq("business_id", businessId)
      .maybeSingle(),
    supabase
      .from("telnyx_voice_routes")
      .select("to_e164, media_wss_origin")
      .eq("business_id", businessId)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle()
  ]);
  const settings = settingsRow as {
    telnyx_connection_id?: string | null;
    voice_outbound_dial_headroom?: number | null;
    bridge_media_wss_origin?: string | null;
  } | null;
  const connectionId = settings?.telnyx_connection_id;
  // Per-tenant reserve for transfer/reach legs; null = platform default.
  const tenantDialHeadroom =
    typeof settings?.voice_outbound_dial_headroom === "number"
      ? settings.voice_outbound_dial_headroom
      : TENANT_OUTBOUND_DIAL_HEADROOM_DEFAULT;
  const route = routeRow as { to_e164?: string | null; media_wss_origin?: string | null } | null;
  const fromDid = route?.to_e164;
  if (!connectionId) return json(422, { ok: false, error: "no_telnyx_connection", dialed: false });
  if (!fromDid) return json(422, { ok: false, error: "no_caller_id", dialed: false });

  // Pre-dial budget gate (honor "metered before spend" before a leg exists).
  // voice_reserve_for_call keys a reservation by a Telnyx call_control_id, which
  // only exists once dialing starts; so we probe the read-only availability RPC
  // first and NEVER ring the callee for an over-budget tenant. This is
  // best-effort: an `indeterminate` result (stale/missing cached period, etc.)
  // falls through to the dial because the post-dial reserve below, which does
  // the authoritative JIT period refresh, is the real gate, and it hangs the
  // leg up before answer so a slip-through is never billed.
  // The granted Telnyx pool lives in admin_platform_settings (it changes as
  // support tickets land); env is only the fallback. Never throws.
  const capacityConfig = await readTelnyxCapacityConfig(supabase, (name) => Deno.env.get(name));
  const availability = await checkVoiceBudgetAvailable(supabase, {
    businessId,
    platformMaxOutbound: gateFromConfig(capacityConfig),
    outboundDialHeadroom: tenantDialHeadroom
  });
  if (availability.status === "blocked") {
    await telemetryRecord(supabase, "voice_outbound_blocked", {
      business_id: businessId,
      flow_id: flowId,
      reason: availability.reason,
      phase: "pre_dial"
    });
    await systemLog(supabase, {
      businessId,
      source: "voice",
      level: "warn",
      event: "voice_outbound_blocked",
      message: `Outbound call not placed (pre-dial): ${availability.reason}`,
      payload: { reason: availability.reason, to: callee, phase: "pre_dial" }
    });
    if (
      availability.reason === "platform_capacity" ||
      availability.reason === "concurrent_limit"
    ) {
      // Capacity conditions, not budget problems: the FLEET at its Telnyx
      // channel ceiling, or THIS tenant at its dial gate (cap minus the
      // transfer/reach headroom). Channels free within minutes as calls
      // end, so route both into the same short jittered retry path as a
      // carrier 403 (error "capacity"), never the 4-hour budget defer.
      // dialed:false, the callee was never rung.
      return json(200, {
        ok: false,
        error: "capacity",
        reason: availability.reason,
        dialed: false
      });
    }
    // dialed:false, the callee was never rung, so a scheduled caller may safely
    // retry this occurrence later (budget may free up within its window).
    return json(200, { ok: false, error: "budget", reason: availability.reason, dialed: false });
  }

  const sessionId = crypto.randomUUID();
  const clientState = encodeOutboundClientState(businessId, sessionId);

  // Dial first, the originated leg's events (answered/hangup) return to the
  // shared voice webhook and drive the call-control machine.
  const dialRes = await telnyxDialCall(apiKey, {
    connectionId,
    to: callee,
    from: fromDid,
    timeoutSecs: 30,
    // Answering-machine detection, on FLOW-placed calls only (plan.flowRun is
    // the parked place_ai_call run). Those are the calls whose outcome drives
    // a follow-up decision, and without AMD a voicemail picking up is
    // indistinguishable from a person: the leg is answered either way, so the
    // run would resume "answered" and any retry ladder would stop on a lead
    // who never heard a word.
    //
    // Left OFF for the owner's manual Place-call button and for scheduled
    // outbound flows: a person is already deciding what to do about those, AMD
    // is billed per call, and its verdict is not free of false positives.
    //
    // The iOS variant is premium PLUS Apple call screening awareness: same
    // verdicts and price tier, and additionally
    // call.machine.premium.call_screening.detected when an iPhone's screening
    // answered. Screening is a live person deciding whether to pick up, so the
    // bridge's outbound persona answers the screening prompt with one
    // identification sentence instead of being classified away as a machine.
    ...(plan.flowRun
      ? { answeringMachineDetection: "premium_ios_call_screening_detection" as const }
      : {}),
    clientState,
    commandId: sessionId
  });
  if (!dialRes.ok) {
    // Parse the FULL body, then truncate. Slicing first made code and title
    // null whenever the JSON ran past 300 characters.
    const fullErr = await dialRes.text();
    const { failure, snippet: errText } = ingestTelnyxDialError(dialRes.status, fullErr);
    console.error("originate: dial failed", dialRes.status, errText);
    if (failure.badNumber) {
      // 10010 is permanent. Flag the contact, tell the owner in plain
      // words, and do NOT write a level-error voice_outbound_dial_failed
      // row (that paints the System Errors card red for a bad lead number).
      // dialed:false so no leg exists. The worker treats this error as
      // not retryable and still continues the flow.
      try {
        await flagContactPhoneUnreachable(
          supabase,
          businessId,
          callee,
          TELNYX_UNREACHABLE_NUMBER_CODE
        );
      } catch (e) {
        console.error("originate: flag unreachable phone", e);
      }
      const { error: noteErr } = await supabase.from("notifications").insert(
        numberNotReachableNotification({
          businessId,
          toE164: callee,
          flowId,
          id: crypto.randomUUID()
        })
      );
      if (noteErr) console.error("originate: number not reachable notice", noteErr);
      await telemetryRecord(supabase, "voice_outbound_number_unreachable", {
        business_id: businessId,
        flow_id: flowId,
        run_id: plan.flowRun?.runId ?? null,
        to_e164: callee,
        http_status: dialRes.status,
        telnyx_code: failure.code,
        telnyx_title: failure.title
      });
      await systemLog(supabase, {
        businessId,
        source: "voice",
        level: "info",
        event: "voice_outbound_number_unreachable",
        message: `${NUMBER_NOT_REACHABLE_PHRASE} (${callee})`,
        payload: {
          to: callee,
          http_status: dialRes.status,
          telnyx_code: failure.code,
          telnyx_title: failure.title
        }
      });
      return json(200, {
        ok: false,
        error: NUMBER_NOT_REACHABLE_ERROR,
        reason: NUMBER_NOT_REACHABLE_ERROR,
        http_status: dialRes.status,
        dialed: false
      });
    }
    // A channel-limit rejection (HTTP 403 + "channel limit exceeded") is a
    // TRANSIENT capacity condition: no leg, no CDR, no webhook. Classified
    // apart from permanent config/auth failures so the worker defers and
    // retries instead of burning the follow-up attempt (2026-08-16 incident:
    // this exact rejection resolved not_placed, cancelled a seller ladder,
    // and false-alerted the owner that "the AI did NOT call").
    await telemetryRecord(supabase, "voice_outbound_dial_failed", {
      business_id: businessId,
      flow_id: flowId,
      run_id: plan.flowRun?.runId ?? null,
      to_e164: callee,
      http_status: dialRes.status,
      telnyx_code: failure.code,
      telnyx_title: failure.title,
      error_snippet: errText,
      connection_id: connectionId,
      capacity: failure.capacity
    });
    await systemLog(supabase, {
      businessId,
      source: "voice",
      level: "error",
      event: "voice_outbound_dial_failed",
      message: failure.capacity
        ? "Outbound call rejected by Telnyx: concurrent channel limit reached (will retry)"
        : `Outbound call dial failed (Telnyx HTTP ${dialRes.status})`,
      payload: {
        to: callee,
        http_status: dialRes.status,
        telnyx_code: failure.code,
        telnyx_title: failure.title,
        capacity: failure.capacity
      }
    });
    if (failure.capacity) {
      // Deduped fleet-wide (one email per hour bucket); never throws.
      const alertResult = await sendVoiceCapacityAlertOnce(
        supabase,
        {
          businessId,
          flowId: flowId || null,
          toE164: callee,
          httpStatus: dialRes.status,
          telnyxCode: failure.code,
          telnyxTitle: failure.title,
          connectionId: connectionId ?? null
        },
        (name) => Deno.env.get(name)
      );
      if (alertResult !== "sent" && alertResult !== "already_alerted") {
        console.warn("originate: capacity alert not sent", alertResult);
      }
      // dialed:false, no leg was created and the callee was not rung. The
      // distinct error code routes place_ai_call into its bounded
      // defer-and-retry path instead of the terminal not_placed outcome.
      return json(503, {
        ok: false,
        error: "capacity",
        reason: "carrier_channel_limit",
        http_status: dialRes.status,
        dialed: false
      });
    }
    // dialed:false, Telnyx rejected POST /v2/calls so NO call leg was created
    // and the callee was not rung; a scheduled caller may safely retry.
    return json(502, { ok: false, error: "dial_failed", http_status: dialRes.status, dialed: false });
  }
  const dialJson = (await dialRes.json().catch(() => null)) as
    | { data?: { call_control_id?: string } }
    | null;
  const callControlId = dialJson?.data?.call_control_id ?? "";
  if (!callControlId) {
    // Telnyx's POST /v2/calls always returns data.call_control_id on a 2xx, so
    // this is a defensive branch. Without the id we cannot hang up, reserve, or
    // write a session for this leg directly, but it was dialed with our `vob:`
    // client_state, so if it ever materializes it self-identifies on every
    // webhook: a call.answered hits handleOutboundAnswered, finds no `ai_intake`
    // session (we never wrote one), and hangs the leg up; a no-answer rings out
    // and settles with no reservation to leak. Log for visibility, then fail.
    console.error("originate: dial response missing call_control_id", dialJson);
    await telemetryRecord(supabase, "voice_outbound_dial_no_call_control_id", {
      business_id: businessId,
      flow_id: flowId
    });
    return json(502, { ok: false, error: "no_call_control_id" });
  }

  // Reserve budget under the REAL leg id BEFORE we make the leg bridgeable. The
  // reservation is the AUTHORITATIVE budget gate: only after it succeeds do we
  // write the `ai_intake` session that lets call.answered attach the AI bridge.
  // On refusal we never write a session, so a racing call.answered finds no
  // active intake session and hangs up, the refused call can never be metered
  // or bridged behind the UI's back.
  const reserve = await reserveVoiceBudget(supabase, {
    businessId,
    callControlId,
    stripeSecret: Deno.env.get("STRIPE_SECRET_KEY") ?? "",
    // Stamps voice_reservations.direction so the fleet-wide outbound gate
    // (the platform_capacity probe above) counts this leg while it rings.
    direction: "outbound"
  });
  if (!reserve.ok) {
    try {
      await telnyxHangupCall(apiKey, callControlId);
    } catch (e) {
      console.error("originate: hangup after refused reservation failed", e);
    }
    await telemetryRecord(supabase, "voice_outbound_blocked", {
      business_id: businessId,
      flow_id: flowId,
      call_control_id: callControlId,
      reason: reserve.reason
    });
    await systemLog(supabase, {
      businessId,
      source: "voice",
      level: "warn",
      event: "voice_outbound_blocked",
      message: `Outbound call refused: ${reserve.reason}`,
      payload: { call_control_id: callControlId, reason: reserve.reason, to: callee }
    });
    return json(200, { ok: false, error: "budget", reason: reserve.reason });
  }

  // Budget held → make the leg bridgeable. The VPS bridge reads this row by
  // call_control_id on connect to switch into intake mode (run the configured
  // persona, capture the configured fields, text the post-call summary to
  // notifyE164). Because we only reach here AFTER a successful reservation,
  // `status='ai_intake'` is the single signal call.answered needs that the leg
  // is both budgeted and configured.
  const { error: sessErr } = await supabase.from("voice_handoff_sessions").upsert(
    {
      call_control_id: callControlId,
      business_id: businessId,
      from_e164: callee,
      chain_from_e164: callee,
      status: "ai_intake",
      current_step: 0,
      context: (() => {
        const ctx = { ...outboundSessionContext(plan), session_id: sessionId };
        // The bridge dials the reach B legs itself; hand it the connection
        // and caller id this function already resolved for the A leg.
        if (ctx.reach_targets) {
          ctx.reach_targets = {
            ...ctx.reach_targets,
            connection_id: connectionId,
            from_e164: fromDid
          };
        }
        return ctx;
      })()
    },
    { onConflict: "call_control_id" }
  );
  if (sessErr) {
    // The intake session IS the call's config: without it the bridge runs the
    // default receptionist and never texts the summary, so reporting success
    // would silently place a misconfigured call. Abort: release the reservation
    // we just made (so we don't hold a slot for a dead leg) and hang up.
    console.error("originate: intake session upsert failed; aborting", sessErr);
    const { error: relErr } = await supabase.rpc("voice_release_reservation_on_answer_fail", {
      p_call_control_id: callControlId
    });
    if (relErr) console.error("originate: release reservation after session fail failed", relErr);
    try {
      await telnyxHangupCall(apiKey, callControlId);
    } catch (e) {
      console.error("originate: hangup after session upsert failure failed", e);
    }
    await telemetryRecord(supabase, "voice_outbound_session_upsert_failed", {
      business_id: businessId,
      flow_id: flowId,
      call_control_id: callControlId
    });
    return json(500, { ok: false, error: "session_persist_failed" });
  }

  // The phone is already ringing. Open Gemini while it rings so answer does
  // not wait on the system instruction. No-answer closes this in call-end.
  const early = await postEarlyVoiceSetup({
    origin: bridgeHttpOrigin(
      route?.media_wss_origin,
      settings?.bridge_media_wss_origin,
      Deno.env.get("BRIDGE_MEDIA_WSS_ORIGIN")
    ),
    secret: Deno.env.get("STREAM_URL_SIGNING_SECRET") ?? "",
    action: "early_setup",
    callControlId,
    businessId,
    toE164: fromDid,
    fromE164: callee,
    direction: "outbound"
  });
  if (early !== "ok" && early !== "skipped") {
    console.warn("originate: early gemini setup", early, callControlId);
  }

  await telemetryRecord(supabase, "voice_outbound_originated", {
    business_id: businessId,
    flow_id: flowId,
    call_control_id: callControlId
  });
  await systemLog(supabase, {
    businessId,
    source: "voice",
    level: "info",
    event: "voice_outbound_originated",
    message: `Placed outbound AI call to ${callee} (flow ${flowId})`,
    payload: { call_control_id: callControlId, to: callee, from: fromDid }
  });

  return json(200, { ok: true, callControlId, sessionId, to: callee });
});
