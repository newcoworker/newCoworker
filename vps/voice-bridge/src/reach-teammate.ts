/**
 * The reach_teammate ladder: dial each teammate IN ORDER on a separate B leg
 * while the caller keeps talking to the assistant on the A leg, bridge the
 * first who answers, and report failure honestly when nobody does.
 *
 * The state machine and client-state format are LOCKSTEP COPIES of
 * supabase/functions/_shared/voice_reach.ts (the bridge cannot import Deno
 * modules); the webhook side (telnyx-voice-call-end's handleReachLeg) parses
 * exactly this client_state and stamps the outcome onto the A leg's session
 * `context.reach`, which `pollReachOutcome` here reads. Change one side and
 * you must change the other.
 *
 * Why polling the session, not webhooks: this VPS receives no Telnyx
 * webhooks, and the call-status endpoint reports only `is_alive`, which is
 * equally true of a phone that is merely ringing. The webhook edge function
 * is the one place that learns "they actually answered", and the session row
 * is the agreed meeting point.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export const REACH_CS_PREFIX = "rt";

export type ReachTarget = { name: string; e164: string };

export type ReachLadderConfig = {
  targets: ReachTarget[];
  ringSeconds: number;
  preSmsBody: string;
  /** Telnyx connection the B legs dial through (stamped by originate). */
  connectionId: string;
  /** Caller id presented to the teammates: the tenant DID. */
  fromE164: string;
};

/** `rt:<businessId>:<aLegCallControlId>:<attempt>` (see voice_reach.ts). */
export function encodeReachClientState(
  businessId: string,
  aLegCallControlId: string,
  attempt: number
): string {
  return [REACH_CS_PREFIX, businessId, aLegCallControlId, String(attempt)].join(":");
}

export const DEFAULT_REACH_RING_SECONDS = 20;
export const MIN_REACH_RING_SECONDS = 5;
export const MAX_REACH_RING_SECONDS = 45;

/**
 * The one-line correction sent to a teammate who got a pre-SMS and whose
 * ladder then ended with the lead's line proven a voicemail. Once per
 * teammate per call (dedupe key: call id + attempt).
 */
export const REACH_CORRECTION_SMS_BODY =
  "Never mind, the lead's line went to voicemail. No need to pick up.";

/**
 * Tool detail when the A leg is not confirmed live at the gate: keep
 * identifying, wait for a person, retry when one answers.
 */
export const LEAD_NOT_LIVE_DETAIL =
  "the lead's line is not confirmed live right now; keep identifying yourself and wait for a person to answer. Do not transfer yet; you may retry this tool when a person answers";

/**
 * Tool detail when the lead's line went to voicemail mid-ladder: the team
 * was told not to pick up, so the model closes out instead of retrying.
 */
export const LEAD_VOICEMAIL_DETAIL =
  "the lead's line went to voicemail; the team was told not to pick up. Do not call this tool again on this call; close out honestly";

export function clampReachRingSeconds(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : NaN;
  if (!Number.isFinite(n)) return DEFAULT_REACH_RING_SECONDS;
  if (n < MIN_REACH_RING_SECONDS) return MIN_REACH_RING_SECONDS;
  if (n > MAX_REACH_RING_SECONDS) return MAX_REACH_RING_SECONDS;
  return n;
}

/** Parse the session-context block originate writes (context.reach_targets). */
export function parseReachLadderConfig(raw: unknown): ReachLadderConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const rawTargets = Array.isArray(r.targets) ? r.targets : [];
  const targets: ReachTarget[] = [];
  for (const rt of rawTargets) {
    const t = rt as Record<string, unknown> | null;
    const e164 = t && typeof t.e164 === "string" ? t.e164.trim() : "";
    if (!e164) continue;
    targets.push({ name: typeof t!.name === "string" ? t!.name.trim() : "", e164 });
  }
  if (targets.length === 0) return null;
  const connectionId = typeof r.connection_id === "string" ? r.connection_id.trim() : "";
  const fromE164 = typeof r.from_e164 === "string" ? r.from_e164.trim() : "";
  // Originate stamps both alongside the targets; a ladder without them
  // cannot dial and registering the tool anyway would let the model promise
  // a transfer that can only fail.
  if (!connectionId || !fromE164) return null;
  return {
    targets,
    ringSeconds: clampReachRingSeconds(r.ring_seconds),
    preSmsBody: typeof r.pre_sms_body === "string" ? r.pre_sms_body.trim() : "",
    connectionId,
    fromE164
  };
}

/** The Telnyx surface the ladder needs, injectable so tests run without wire. */
export type ReachTelnyxDeps = {
  dial: (opts: {
    connectionId: string;
    to: string;
    from: string;
    timeoutSecs?: number;
    answeringMachineDetection?: string;
    clientState?: string;
  }) => Promise<{ ok: boolean; status: number; body?: string; callControlId?: string }>;
  bridge: (
    callControlId: string,
    opts: { otherCallControlId: string; parkAfterUnbridge?: boolean; commandId?: string }
  ) => Promise<{ ok: boolean; status: number; body?: string }>;
  hangup: (callControlId: string) => Promise<{ ok: boolean; status: number; body?: string }>;
  /** Best-effort pre-alert SMS; a failure must never block the dial. */
  sendPreSms?: (toE164: string, body: string) => Promise<void>;
  /**
   * Best-effort correction SMS, sent when a pre-SMS went out and the ladder
   * then ended with the lead's line proven a voicemail. Same best-effort
   * contract as sendPreSms; a failure must never block the abort. Resolves
   * true ONLY when the correction was confirmed sent: the ladder stamps
   * reach_voicemail_correction_sent on a true resolution, so a false
   * (refused, capped, Telnyx failure) leaves the stamp unset and a later
   * ladder can retry (Bugbot c7AYyI9).
   */
  sendCorrectionSms?: (toE164: string, body: string) => Promise<boolean>;
};

/**
 * What the A leg's session context says about whether a live person is on
 * the line. Mirrors the edge's own predicates (voice_amd_resolution.ts
 * already_resolved, voice_outbound.ts machineOrVoicemail): a voicemail is
 * proven by the claim, the speak start, or the spoken stamp. A script-less
 * voicemail has none of those, only the beep: sibling PR #2368 stamps
 * greeting_beep_detected_at at call end on a Telnyx greeting.ended
 * beep_detected, and a non-empty one is proof too. greeting_prompt_ended_at
 * is NOT proof: it is the first pause, not the beep. A beep also lands as
 * machine_detected (the edge stamps it on Telnyx beep_detected) and, when
 * the platform speaks the message, as voicemail_speak_started_at, so the
 * machine half of a beep is covered by the machine check as well.
 *
 * A "human" verdict needs no new stamp: call-end's clearProvisionalMachine
 * writes machine_detected: false (and ios_screening: true on the screening
 * path), so a cleared stamp IS the later human verdict.
 */
export type ALegLiveState = {
  /** A voicemail is proven on the A leg (claim, speak started, spoken). */
  voicemailProven: boolean;
  /** machine_detected is true and nothing withdrew it (no screening, not cleared). */
  machineUnwithdrawn: boolean;
  /** A person is confirmed (screening, or the machine stamp was cleared). */
  live: boolean;
};

export function assessALegLiveState(ctx: Record<string, unknown> | null): ALegLiveState {
  const c = ctx ?? {};
  const voicemailProven =
    c.voicemail_claimed === true ||
    typeof c.voicemail_speak_started_at === "string" ||
    c.voicemail_spoken === true ||
    (typeof c.greeting_beep_detected_at === "string" && c.greeting_beep_detected_at !== "");
  const live = c.ios_screening === true || c.machine_detected === false;
  const machineUnwithdrawn = c.machine_detected === true && !live;
  return { voicemailProven, machineUnwithdrawn, live };
}

/** The A leg's session context, or null when the read fails or is empty. */
export async function readALegSessionContext(
  supabase: SupabaseClient,
  aLegCallControlId: string
): Promise<Record<string, unknown> | null> {
  try {
    const { data, error } = await supabase
      .from("voice_handoff_sessions")
      .select("context")
      .eq("call_control_id", aLegCallControlId)
      .maybeSingle();
    if (error || !data) return null;
    const ctx = (data as { context?: unknown }).context;
    return ctx && typeof ctx === "object" ? (ctx as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export type ALegTransferGate = "proceed" | "voicemail" | "machine";

/**
 * The transfer gate: read the A leg's session context once and decide
 * whether a dial or a pre-SMS may go out. Fails OPEN on a missing verdict
 * or a failed read: no stamp means the AMD verdict has not landed yet, and
 * refusing would block legitimate transfers on a late verdict. The abort
 * poll inside the ladder is the backstop when voicemail proof lands after
 * the gate passes.
 */
export async function readALegTransferGate(
  supabase: SupabaseClient,
  aLegCallControlId: string
): Promise<ALegTransferGate> {
  const state = assessALegLiveState(await readALegSessionContext(supabase, aLegCallControlId));
  if (state.voicemailProven) return "voicemail";
  if (state.machineUnwithdrawn) return "machine";
  return "proceed";
}

export type ReachLadderResult =
  | { ok: true; connectedName: string; bLeg: string }
  | {
      ok: false;
      /**
       * Why the ladder failed, honestly:
       *   - "nobody_answered": at least one teammate's phone actually rang
       *     (or answered but could not be bridged) and nobody ended up
       *     connected. The caller may fairly be told nobody picked up.
       *   - "dials_refused": EVERY dial was refused before a phone rang
       *     (for example a Telnyx channel-limit 403 on each rung). Nobody
       *     was rung and no pre-alert was sent, so the model must not claim
       *     the team ignored the call (2026-08-16 incident review).
       *   - "caller_gone": the A-leg session ended (teardown or end_call)
       *     while this ladder was still ringing. Stop dialing; there is
       *     nobody left to bridge to (Amy Laidlaw, 2026-09-06: 13 team
       *     dials after the seller hung up).
       *   - "lead_voicemail": the A leg was proven a voicemail while the
       *     ladder ran (claim, speak start, or spoken stamp). The ringing
       *     B leg was hung up, nobody else was dialed, and every teammate
       *     who got a pre-SMS got the correction. Do not retry this tool
       *     on this call.
       *   - "lead_not_live": the gate refused before the first dial: the
       *     A leg is not confirmed live (unwithdrawn machine stamp or a
       *     proven voicemail). Zero dials, zero SMS. The model may retry
       *     when a person answers.
       */
      detail: "nobody_answered" | "dials_refused" | "caller_gone" | "lead_voicemail" | "lead_not_live";
    };

/**
 * Tell every teammate who got a pre-SMS that the lead's line went to
 * voicemail, so they stop picking up a phone that is ringing for a
 * recording. Returns the e164s actually corrected.
 *
 * Once per teammate per call (dedupe key: call id + attempt). The
 * in-memory set covers a redelivery inside this run; the persisted
 * reach_voicemail_correction_sent stamp on the session context covers the
 * next ladder on the same call (a model retry, a redelivered abort). Only
 * teammates with a pre-SMS on record are corrected, and only before any
 * bridge: once the ladder has returned with a bridged leg this never runs.
 * Best-effort throughout: a failed correction or stamp must not block the
 * abort itself.
 */
async function sendLeadVoicemailCorrections(
  supabase: SupabaseClient,
  telnyx: ReachTelnyxDeps,
  aLegCallControlId: string,
  preSmsSent: Array<{ attempt: number; e164: string }>,
  correctionSent: Set<number>
): Promise<string[]> {
  if (preSmsSent.length === 0 || !telnyx.sendCorrectionSms) return [];
  const ctx = await readALegSessionContext(supabase, aLegCallControlId);
  const stamped = (ctx?.reach_voicemail_correction_sent ?? {}) as Record<string, unknown>;
  const toCorrect = preSmsSent.filter(
    (r) => !correctionSent.has(r.attempt) && stamped[String(r.attempt)] !== true
  );
  if (toCorrect.length === 0) return [];
  const corrected: string[] = [];
  const newly: Record<string, boolean> = {};
  for (const r of toCorrect) {
    try {
      // Stamp only on a confirmed send: sendCorrectionSms resolves false
      // when the SMS was refused (cap, reserve, Telnyx failure), and a
      // correction that never sent must not be recorded as sent, or no
      // later ladder would ever retry it (Bugbot c7AYyI9).
      if (await telnyx.sendCorrectionSms(r.e164, REACH_CORRECTION_SMS_BODY)) {
        correctionSent.add(r.attempt);
        corrected.push(r.e164);
        newly[String(r.attempt)] = true;
      }
    } catch {
      // Best-effort: a failed correction must not block the abort.
    }
  }
  if (Object.keys(newly).length === 0) return corrected;
  try {
    await supabase.rpc("voice_session_context_merge", {
      p_call_control_id: aLegCallControlId,
      p_patch: { reach_voicemail_correction_sent: { ...stamped, ...newly } }
    });
  } catch {
    // Best-effort: the in-memory set still dedupes inside this run.
  }
  return corrected;
}

/**
 * Stamp `context.reach.status = "caller_gone"` for the attempt the caller
 * abandoned mid-ring, BEFORE the B leg is hung up. Without it, the
 * cancelled leg's hangup webhook stamps "no_answer" and a caller hangup
 * reads as a teammate who rang out for the full window (Dec 23 2026).
 * Goes through record_reach_outcome so the precedence (never downgrade an
 * answer, never let the cancelled leg rewrite this stamp) is the same
 * atomic rule the webhook side uses. Best-effort: a lost stamp only
 * re-opens the old mislabel for that call.
 */
export async function stampReachCallerGone(
  supabase: SupabaseClient,
  aLegCallControlId: string,
  attempt: number,
  bLeg: string
): Promise<void> {
  try {
    await supabase.rpc("record_reach_outcome", {
      p_a_leg: aLegCallControlId,
      p_attempt: attempt,
      p_status: "caller_gone",
      p_b_leg: bLeg
    });
  } catch {
    // Best-effort by contract.
  }
}

/**
 * Walk the ladder: for each target in order, dial a B leg tagged with the
 * reach client_state, text the pre-alert once the dial actually went out,
 * wait for the webhook-stamped outcome on the A leg's session, and either
 * bridge (done) or hang the B leg up and try the next person.
 *
 * The B leg is ALWAYS hung up before the next target is dialed: without
 * that, a teammate whose voicemail answered late holds a zombie leg while
 * the next teammate's phone is already ringing, and the caller can end up
 * bridged to two places.
 *
 * The A leg's bridge command carries park_after_unbridge, so if the teammate
 * later drops, the caller is parked rather than hung up on.
 */
export async function runReachLadder(
  supabase: SupabaseClient,
  telnyx: ReachTelnyxDeps,
  args: {
    businessId: string;
    aLegCallControlId: string;
    config: ReachLadderConfig;
    log?: (msg: string, extra?: Record<string, unknown>) => void;
    /**
     * Telemetry sink (the bridge's recordDiag). Reach B-leg dial refusals
     * were previously VISIBLE ONLY in VPS stdout: a Telnyx capacity 403 on
     * every rung read as "nobody answered" with no queryable trace anywhere
     * (2026-08-16 incident review). Optional so tests and older callers
     * need no stub; never awaited, never throws into the ladder.
     */
    telemetry?: (eventType: string, payload: Record<string, unknown>) => void;
    /**
     * Test seam: poll cadence + sleep, forwarded to pollReachOutcome AND to
     * awaitReachAmdClearance (which additionally honors capMs; the outcome
     * poll ignores it).
     */
    poll?: {
      pollMs?: number;
      sleep?: (ms: number) => Promise<void>;
      capMs?: number;
      graceMs?: number;
    };
    /**
     * Aborted when the caller is gone (bridge teardown or end_call). Checked
     * before each dial and inside both poll loops; the current B leg is hung
     * up and the ladder returns caller_gone rather than ringing the rest of
     * the team into an empty A leg.
     */
    signal?: AbortSignal;
    /**
     * The A-leg live gate, read once before the first dial. Production
     * always passes it (index.ts wires readALegTransferGate); omitting it
     * is test-only and means "proceed". A refusal returns lead_not_live
     * with zero dials and zero SMS.
     */
    gate?: (supabase: SupabaseClient, aLegCallControlId: string) => Promise<ALegTransferGate>;
  }
): Promise<ReachLadderResult> {
  const { businessId, aLegCallControlId, config } = args;
  const log = args.log ?? (() => undefined);
  const telemetry = args.telemetry ?? (() => undefined);
  const signal = args.signal;
  let anyDialSucceeded = false;
  /** Teammates who got a pre-SMS this run, keyed by attempt, for the correction. */
  const preSmsSent: Array<{ attempt: number; e164: string }> = [];
  /** Attempts already corrected this run (the in-memory half of the dedupe). */
  const correctionSent = new Set<number>();
  if (args.gate) {
    const gate = await args.gate(supabase, aLegCallControlId);
    if (gate !== "proceed") {
      log("reach: lead line not confirmed live, refusing transfer", { gate });
      telemetry("voice_reach_gate_refused", { gate });
      return { ok: false, detail: "lead_not_live" };
    }
  }
  for (let attempt = 0; attempt < config.targets.length; attempt += 1) {
    if (signal?.aborted) {
      return { ok: false, detail: "caller_gone" };
    }
    const target = config.targets[attempt]!;
    const dialRes = await telnyx.dial({
      connectionId: config.connectionId,
      to: target.e164,
      from: config.fromE164,
      // Telnyx timeout must outlive ring + poll-grace + AMD-clear + a
      // bridge margin: setting it equal to ringSeconds tore down a
      // just-answered B leg at the same second the teammate picked up
      // (Amy Laidlaw, 2026-08-20, 1-second connect then nobody_answered).
      // The poll still uses ringSeconds, so an unanswered phone is abandoned
      // at the configured ring window and the next target is dialed.
      timeoutSecs: reachDialTimeoutSecs(config.ringSeconds),
      // A teammate's voicemail ANSWERS the leg (a phone that is off reaches
      // it in a couple of seconds, inside any ring window), and an answer
      // alone would bridge the caller into the greeting. The verdict feeds
      // the clearance gate below.
      answeringMachineDetection: "premium",
      clientState: encodeReachClientState(businessId, aLegCallControlId, attempt)
    });
    if (!dialRes.ok || !dialRes.callControlId) {
      log("reach: dial refused, next target", {
        attempt,
        status: dialRes.status,
        body: dialRes.body?.slice(0, 120)
      });
      telemetry("voice_reach_dial_failed", {
        attempt,
        to: target.e164,
        http_status: dialRes.status ?? null,
        error_snippet: dialRes.body?.slice(0, 120) ?? null
      });
      continue;
    }
    anyDialSucceeded = true;
    // Pre-alert AFTER the dial went out, never before: a refused dial used
    // to leave the teammate hyped for a phone that never rings (2026-08-16
    // incident review). SMS delivery beats a 20s ring window comfortably.
    if (config.preSmsBody && telnyx.sendPreSms) {
      try {
        await telnyx.sendPreSms(target.e164, config.preSmsBody);
        preSmsSent.push({ attempt, e164: target.e164 });
      } catch {
        // Best-effort by contract.
      }
    }
    const expectedBLeg = dialRes.callControlId;
    const pollOpts = { ...(args.poll ?? {}), expectedBLeg, signal };
    const outcome = await pollReachOutcome(
      supabase,
      aLegCallControlId,
      attempt,
      config.ringSeconds,
      pollOpts
    );
    if (outcome.status === "aborted" || outcome.status === "caller_gone") {
      await stampReachCallerGone(supabase, aLegCallControlId, attempt, expectedBLeg);
      await telnyx.hangup(expectedBLeg);
      return { ok: false, detail: "caller_gone" };
    }
    if (outcome.status === "lead_voicemail") {
      // The lead's line is a recording: hang the ringing leg up, dial
      // nobody else, and correct any pre-SMS that already went out.
      await telnyx.hangup(expectedBLeg);
      const corrected = await sendLeadVoicemailCorrections(
        supabase,
        telnyx,
        aLegCallControlId,
        preSmsSent,
        correctionSent
      );
      telemetry("voice_reach_lead_voicemail", { attempt, corrected });
      return { ok: false, detail: "lead_voicemail" };
    }
    if (outcome.status === "answered") {
      const bLeg = outcome.bLeg || expectedBLeg;
      // An answer is not yet a person. A phone that is off reaches carrier
      // voicemail in a couple of seconds, inside any ring window, and the
      // voicemail ANSWERS the leg, bridging on the answer alone put the
      // caller inside a teammate's voicemail greeting. Hold the bridge until
      // AMD clears the leg: a human verdict bridges as soon as it lands
      // (typically inside a second or two), a machine verdict skips the rung
      // silently, and the cap fails open to bridging so a missing or late
      // verdict can never strand a live teammate holding a silent line.
      const clearance = await awaitReachAmdClearance(
        supabase,
        aLegCallControlId,
        attempt,
        pollOpts
      );
      if (clearance === "aborted") {
        await stampReachCallerGone(supabase, aLegCallControlId, attempt, bLeg);
        await telnyx.hangup(bLeg);
        return { ok: false, detail: "caller_gone" };
      }
      if (clearance === "lead_voicemail") {
        // The lead's line proved a voicemail after the answer: hang the
        // leg up instead of bridging it, and correct the pre-SMS.
        await telnyx.hangup(bLeg);
        const corrected = await sendLeadVoicemailCorrections(
          supabase,
          telnyx,
          aLegCallControlId,
          preSmsSent,
          correctionSent
        );
        telemetry("voice_reach_lead_voicemail", { attempt, corrected });
        return { ok: false, detail: "lead_voicemail" };
      }
      if (clearance === "machine") {
        log("reach: voicemail answered, next target", { attempt });
        telemetry("voice_reach_vm_skipped", { attempt, to: target.e164 });
        // The webhook side usually hung the leg up with the verdict; this is
        // the belt for a hangup that failed, and a double hangup is a no-op.
        await telnyx.hangup(bLeg);
        continue;
      }
      if (signal?.aborted) {
        await stampReachCallerGone(supabase, aLegCallControlId, attempt, bLeg);
        await telnyx.hangup(bLeg);
        return { ok: false, detail: "caller_gone" };
      }
      // Stamp "this attempt is being bridged" BEFORE issuing the bridge, so a
      // machine verdict landing AFTER the clearance cap failed open cannot
      // hang up a leg the caller is now connected to (the webhook checks this
      // marker before its machine hangup). A cut mid-conversation on a late,
      // possibly wrong verdict is the worse failure; a fail-open that really
      // was a voicemail costs the awkward moment the cap already priced in.
      // Best-effort: a failed stamp narrows nothing but this protection.
      try {
        await supabase.rpc("voice_session_context_merge", {
          p_call_control_id: aLegCallControlId,
          p_patch: { reach_bridged: { attempt } }
        });
      } catch {
        // The bridge proceeds regardless; only the late-verdict shield thins.
      }
      const bridgeRes = await telnyx.bridge(aLegCallControlId, {
        otherCallControlId: bLeg,
        parkAfterUnbridge: true,
        commandId: `reach-bridge-${aLegCallControlId}-${attempt}`
      });
      if (bridgeRes.ok) {
        return { ok: true, connectedName: target.name || "a teammate", bLeg };
      }
      // The teammate answered but the join failed: release them so they are
      // not left holding a silent line, then keep trying the ladder rather
      // than reporting a success the caller never experienced. The bridge
      // shield stamped above must not outlive the failed bridge, or a late
      // machine verdict for this attempt would skip its hangup on a leg that
      // was never joined, leaving cleanup to rest on the single hangup below.
      try {
        await supabase.rpc("voice_session_context_merge", {
          p_call_control_id: aLegCallControlId,
          p_patch: { reach_bridged: null }
        });
      } catch {
        // Best-effort: the hangup below still tears the leg down.
      }
      log("reach: bridge failed after answer", { attempt, status: bridgeRes.status });
      await telnyx.hangup(bLeg);
      continue;
    }
    // Rang out (or the window elapsed silently): tear the B leg down before
    // the next dial. A late voicemail answer on it after this point is
    // handled by record_reach_outcome's attempt precedence.
    await telnyx.hangup(dialRes.callControlId);
    log("reach: no answer, next target", { attempt });
  }
  const detail = anyDialSucceeded ? "nobody_answered" : "dials_refused";
  telemetry("voice_reach_exhausted", { targets: config.targets.length, detail });
  return { ok: false, detail };
}

/**
 * How long an ANSWERED reach leg may wait for an AMD verdict before the
 * ladder bridges anyway.
 *
 * Premium AMD classifies a live "Hello?" within a second or two, so a real
 * teammate is bridged about as fast as the verdict lands and only the rare
 * no-verdict case pays the full cap. Fail-open on purpose: a bridged
 * voicemail (the pre-AMD behavior) costs an awkward moment, while refusing
 * to bridge a person who actually picked up costs the caller a teammate.
 */
export const REACH_AMD_CLEAR_MS = Number(process.env.REACH_AMD_CLEAR_MS ?? 3000);

/**
 * Extra seconds Telnyx keeps an ANSWERED B leg up after the ring poll has
 * given up, so AMD-clearance and the bridge command still have a live leg.
 * Ring poll stays at ringSeconds; only the dial's timeout_secs grows.
 */
export const REACH_BRIDGE_MARGIN_SECS = 5;

/**
 * How long past the ring window `pollReachOutcome` keeps watching for a
 * late `call.answered` webhook. The previous `2 * pollMs` (2s at default
 * 1s polls) lost the race with Telnyx to the Edge function to the session row.
 */
export const REACH_OUTCOME_GRACE_MS = 6000;

/**
 * Telnyx `timeout_secs` for a reach B-leg dial. Must outlive the poll window
 * (ringSeconds + grace) PLUS AMD-clear PLUS the bridge margin: an answer
 * whose stamp lands in the grace still needs a live leg through AMD-clear
 * and the bridge command. Omitting grace left a 26s poll against a 28s
 * Telnyx timeout, so a second-26 pickup died during the 3s AMD wait
 * (Bugbot on PR #1810, same class as Amy Laidlaw 2026-08-20).
 */
export function reachDialTimeoutSecs(ringSeconds: number): number {
  return (
    ringSeconds +
    Math.ceil(REACH_OUTCOME_GRACE_MS / 1000) +
    Math.ceil(REACH_AMD_CLEAR_MS / 1000) +
    REACH_BRIDGE_MARGIN_SECS
  );
}

/** True when the caller's session has already ended. */
function reachAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

/**
 * The AMD verdict the webhook stamped for this attempt, or null while none
 * has landed. Attempt-checked like readReachOutcome, so a stale verdict from
 * a torn-down earlier leg can never gate the current one. Derived from an
 * already-read session context so one poll iteration costs one read.
 */
export function readReachAmdFromContext(
  ctx: Record<string, unknown> | null,
  attempt: number,
  expectedBLeg?: string
): "human" | "machine" | null {
  const amd = (ctx?.reach_amd ?? null) as Record<string, unknown> | null;
  if (!amd) return null;
  if (typeof amd.attempt !== "number" || amd.attempt !== attempt) return null;
  const stampedBLeg = typeof amd.b_leg === "string" ? amd.b_leg : "";
  // A non-empty b_leg from a DIFFERENT leg is a concurrent ladder's verdict
  // (same attempt number, other phone). Empty is a legacy stamp, treated as
  // matching so a box that has not yet been redeployed still clears.
  if (expectedBLeg && stampedBLeg && stampedBLeg !== expectedBLeg) return null;
  return amd.verdict === "human" ? "human" : amd.verdict === "machine" ? "machine" : null;
}

export async function readReachAmd(
  supabase: SupabaseClient,
  aLegCallControlId: string,
  attempt: number,
  expectedBLeg?: string
): Promise<"human" | "machine" | null> {
  return readReachAmdFromContext(
    await readALegSessionContext(supabase, aLegCallControlId),
    attempt,
    expectedBLeg
  );
}

/**
 * Wait briefly for the AMD verdict on an ANSWERED leg. "human" and "timeout"
 * both mean bridge (fail open); "machine" means skip the rung silently. The
 * poll runs tighter than the ring poll (250ms vs 1s) because the whole budget
 * is a few seconds and a person is waiting on both sides of it. A voicemail
 * proof landing here aborts instead of bridging: the lead's line is a
 * recording, not a person, even though the B leg answered.
 */
export async function awaitReachAmdClearance(
  supabase: SupabaseClient,
  aLegCallControlId: string,
  attempt: number,
  opts: {
    pollMs?: number;
    sleep?: (ms: number) => Promise<void>;
    capMs?: number;
    expectedBLeg?: string;
    signal?: AbortSignal;
  } = {}
): Promise<"human" | "machine" | "timeout" | "aborted" | "lead_voicemail"> {
  const pollMs = opts.pollMs ?? 250;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + (opts.capMs ?? REACH_AMD_CLEAR_MS);
  for (;;) {
    // Voicemail proof is read BEFORE the abort is honored: teardown aborts
    // when the A leg drops right after the beep, and the correction text
    // still has to go out to the teammate (Bugbot c7AYyI5).
    const ctx = await readALegSessionContext(supabase, aLegCallControlId);
    if (assessALegLiveState(ctx).voicemailProven) return "lead_voicemail";
    if (reachAborted(opts.signal)) return "aborted";
    const verdict = readReachAmdFromContext(ctx, attempt, opts.expectedBLeg);
    if (verdict) return verdict;
    if (Date.now() >= deadline) return "timeout";
    await sleep(pollMs);
  }
}

/**
 * What the webhook stamped for this attempt, or null when nothing landed
 * yet. The stamp carries the attempt number so a slow prior attempt's late
 * event can never be read as the current one's answer. Derived from an
 * already-read session context so one poll iteration costs one read.
 */
export function readReachOutcomeFromContext(
  ctx: Record<string, unknown> | null,
  attempt: number,
  expectedBLeg?: string
): { status: "answered" | "no_answer" | "caller_gone"; bLeg: string } | null {
  const reach = (ctx?.reach ?? null) as Record<string, unknown> | null;
  if (!reach) return null;
  if (typeof reach.attempt !== "number" || reach.attempt !== attempt) return null;
  const status =
    reach.status === "answered"
      ? "answered"
      : reach.status === "no_answer"
        ? "no_answer"
        : reach.status === "caller_gone"
          ? "caller_gone"
          : null;
  if (!status) return null;
  const stampedBLeg = typeof reach.b_leg === "string" ? reach.b_leg : "";
  // Same-attempt stamp from a different B leg is a concurrent ladder's
  // result (Amy Laidlaw, 2026-09-06: later ladders hung up her ringing
  // phone after reading ladder 1's attempt-2 no_answer). Empty b_leg is a
  // legacy stamp: treat as matching and fall back to the dialed id.
  if (expectedBLeg && stampedBLeg && stampedBLeg !== expectedBLeg) return null;
  return { status, bLeg: stampedBLeg || expectedBLeg || "" };
}

export async function readReachOutcome(
  supabase: SupabaseClient,
  aLegCallControlId: string,
  attempt: number,
  expectedBLeg?: string
): Promise<{ status: "answered" | "no_answer" | "caller_gone"; bLeg: string } | null> {
  return readReachOutcomeFromContext(
    await readALegSessionContext(supabase, aLegCallControlId),
    attempt,
    expectedBLeg
  );
}

/**
 * Wait for this attempt's outcome: answered, rang out, or the ring window
 * elapsing with no webhook at all (network loss), which counts as no_answer
 * so the ladder always advances and the caller is never stranded listening
 * to the assistant stall. The single context read per iteration carries the
 * voicemail proof too, so a lead whose line turns out to be a voicemail
 * aborts here instead of ringing on.
 */
export async function pollReachOutcome(
  supabase: SupabaseClient,
  aLegCallControlId: string,
  attempt: number,
  ringSeconds: number,
  opts: {
    pollMs?: number;
    sleep?: (ms: number) => Promise<void>;
    expectedBLeg?: string;
    signal?: AbortSignal;
    graceMs?: number;
  } = {}
): Promise<{
  status: "answered" | "no_answer" | "aborted" | "lead_voicemail" | "caller_gone";
  bLeg: string;
}> {
  const pollMs = opts.pollMs ?? 1000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const graceMs = opts.graceMs ?? REACH_OUTCOME_GRACE_MS;
  // The webhook that says "answered" has to travel Telnyx to the Edge
  // function to the session row.
  // Cutting the poll at exactly timeout_secs lost the race with a pickup on
  // the last second. Telnyx still enforces timeout_secs (now larger than this
  // window); this deadline is only the lost-webhook backstop.
  const deadline = Date.now() + ringSeconds * 1000 + graceMs;
  while (Date.now() < deadline) {
    // Voicemail proof is read BEFORE the abort is honored: teardown aborts
    // when the A leg drops right after the beep, and the correction text
    // still has to go out to the teammate (Bugbot c7AYyI5).
    const ctx = await readALegSessionContext(supabase, aLegCallControlId);
    if (assessALegLiveState(ctx).voicemailProven) {
      return { status: "lead_voicemail", bLeg: "" };
    }
    if (reachAborted(opts.signal)) return { status: "aborted", bLeg: "" };
    const outcome = readReachOutcomeFromContext(ctx, attempt, opts.expectedBLeg);
    if (outcome) return outcome;
    await sleep(pollMs);
  }
  const lastCtx = await readALegSessionContext(supabase, aLegCallControlId);
  if (assessALegLiveState(lastCtx).voicemailProven) {
    return { status: "lead_voicemail", bLeg: "" };
  }
  if (reachAborted(opts.signal)) return { status: "aborted", bLeg: "" };
  const last = readReachOutcomeFromContext(lastCtx, attempt, opts.expectedBLeg);
  if (last) return last;
  return { status: "no_answer", bLeg: "" };
}
