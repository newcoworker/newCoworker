/**
 * Pure helpers for OUTBOUND voice origination (an `outbound_call` AiFlow step).
 *
 * The origination edge function (telnyx-voice-originate) dials the callee and
 * the call.answered handler (telnyx-voice-call-end) attaches the Gemini bridge.
 * Both correlate the leg through a `client_state` we stamp on the dial. The
 * branch-free decisions, how to encode/parse that client_state and how to read
 * the single outbound_call step out of a flow definition, live here so they can
 * be unit-tested under Node/Vitest without a live call. Dependency-free
 * (btoa/atob only), mirroring voice_handoff.ts.
 *
 * client_state format: `vob:<businessId>:<sessionId>`.
 *   - `vob` prefix is deliberately distinct from the handoff chain's `hl:` so
 *     parseHandoffClientState() returns null for outbound legs and call-end's
 *     hangup path falls through to normal settlement (receptionist parity).
 *   - businessId lets the answered handler build the signed stream URL without a
 *     DB session row; sessionId makes each placed call's state unique/idempotent.
 */
import type { AiFlowDefinition, FlowStep } from "./ai_flows/types.ts";

export const OUTBOUND_CS_PREFIX = "vob";

/**
 * Authoring cap for place_ai_call.noAnswerSummaryNote. The zod schema and the
 * voice-bridge composer clip to the same 200. A rendered note past that is
 * cut rather than dropped, so a long variable still leaves the clause.
 */
export const NO_ANSWER_SUMMARY_NOTE_MAX = 200;

/** Trim a no-answer summary note and cap it at the authoring max. "" when blank. */
export function clipNoAnswerSummaryNote(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.length <= NO_ANSWER_SUMMARY_NOTE_MAX) return trimmed;
  return trimmed.slice(0, NO_ANSWER_SUMMARY_NOTE_MAX).trim();
}

/**
 * Live-transfer config carried on a per-call (place_ai_call) origination: the
 * bridge registers a transfer tool that texts `preSmsBody` to the target and
 * warm-transfers the live callee to `toE164`. Numbers are fully resolved by
 * the worker before origination (the edge never sees a ContactRef).
 */
export type OutboundCallTransfer = {
  toE164: string;
  /** Pre-rendered pre-alert SMS body ("" / absent = no pre-alert). */
  preSmsBody?: string;
  /** Display name the AI speaks ("one moment while I get Dave on the line"). */
  agentName?: string;
};

/**
 * Link back to the parked ai_flow_runs row a place_ai_call step created, so
 * the voice path (bridge transfer tool, call-end hangup handler) can resume
 * the run with the call outcome.
 */
export type OutboundFlowRunLink = {
  runId: string;
  /** context.vars key that receives the outcome. */
  saveAs: string;
  /** Per-step resolution marker stamped alongside the outcome. */
  marker: string;
  stepIndex: number;
};

/** Config resolved from a flow's single outbound_call step (or a per-call payload). */
export type OutboundCallPlan = {
  /** Default callee (may be overridden per placed call). Empty when unset. */
  toE164: string;
  /** Where the post-call summary + transcript text is sent. */
  notifyE164: string;
  /**
   * place_ai_call only: the assigned-agent copy recipient, resolved by the
   * worker from the callee's owner_employee_id. Carried into the session as
   * ai_takeover.also_notify_e164, which the bridge already appends to the
   * summary recipients (deduped against notifyE164).
   */
  copyNotifyE164?: string;
  persona: string | null;
  /** place_ai_call only: rendered known-details note for the call prompt. */
  contextNote?: string;
  captureFields: string[] | null;
  /** place_ai_call only: live-transfer config. */
  transfer?: OutboundCallTransfer;
  /**
   * place_ai_call only: the second-leg reach ladder (mutually exclusive
   * with transfer at author time). Targets are fully resolved by the worker;
   * the bridge dials them in order on a separate leg and bridges the first
   * who answers.
   */
  reach?: {
    targets: { name: string; e164: string }[];
    ringSeconds?: number;
    preSmsBody?: string;
  };
  /**
   * place_ai_call only: what to say if a machine picks up, already rendered.
   *
   * Carried on the session rather than fetched at speak time because the
   * AMD webhook has only a call_control_id to work from, and the flow's vars
   * live on a run row it would otherwise have to walk back to.
   */
  voicemailScript?: string;
  /**
   * place_ai_call only: rendered clause for the owner call summary when the
   * call reached voicemail, or rang out with nobody answering. Not shown to
   * the model. The ring-out text is sent from telnyx-voice-call-end, because
   * that call never opens the media stream the bridge summary waits on.
   */
  noAnswerSummaryNote?: string;
  /** place_ai_call only: the parked run to resume with the outcome. */
  flowRun?: OutboundFlowRunLink;
};

/** Plain-text client_state stamped on the dial: `vob:<businessId>:<sessionId>`. */
export function encodeOutboundClientState(businessId: string, sessionId: string): string {
  return `${OUTBOUND_CS_PREFIX}:${businessId}:${sessionId}`;
}

/**
 * Parse the client_state echoed on an outbound leg's webhook. Telnyx returns
 * client_state base64-encoded, so decode first when it isn't already the plain
 * `vob:...` form (covers both real webhooks and direct unit tests). Returns null
 * for anything that is not a well-formed outbound state (e.g. a handoff `hl:`
 * leg or an inbound answer with no client_state).
 */
export function parseOutboundClientState(
  raw: string | null | undefined
): { businessId: string; sessionId: string } | null {
  if (!raw) return null;
  let text = raw;
  if (!text.startsWith(`${OUTBOUND_CS_PREFIX}:`)) {
    try {
      text = atob(raw);
    } catch {
      return null;
    }
  }
  // businessId + sessionId are uuids (no colon), so a strict 3-part match is
  // unambiguous. Reject empty segments.
  const m = /^vob:([^:]+):([^:]+)$/.exec(text);
  if (!m) return null;
  return { businessId: m[1]!, sessionId: m[2]! };
}

/**
 * Read the single outbound_call step out of an outbound voice flow definition.
 * Returns null when the definition is not an outbound voice flow or has no
 * usable outbound_call step (notifyE164 is required for the summary text).
 */
export function resolveOutboundCallPlan(def: AiFlowDefinition): OutboundCallPlan | null {
  if (!def || def.trigger?.channel !== "voice" || def.trigger?.direction !== "outbound") {
    return null;
  }
  const steps: FlowStep[] = Array.isArray(def.steps) ? def.steps : [];
  const step = steps.find(
    (s): s is Extract<FlowStep, { type: "outbound_call" }> => s.type === "outbound_call"
  );
  if (!step) return null;
  const notify = typeof step.notifyE164 === "string" ? step.notifyE164.trim() : "";
  if (!notify) return null;
  const to = typeof step.toE164 === "string" ? step.toE164.trim() : "";
  const persona = typeof step.persona === "string" && step.persona.trim() ? step.persona.trim() : null;
  const captureFields =
    Array.isArray(step.captureFields) && step.captureFields.length > 0
      ? step.captureFields.map((f) => String(f)).filter((f) => f.trim().length > 0)
      : null;
  return {
    toE164: to,
    notifyE164: notify,
    persona,
    captureFields: captureFields && captureFields.length > 0 ? captureFields : null
  };
}

/** voice_handoff_sessions.context for an outbound AI call (intake mode). */
export type OutboundSessionContext = {
  /** Distinguishes an outbound-placed session from a HomeLight inbound takeover. */
  outbound: true;
  /** Same shape the VPS bridge reads for HomeLight intake mode. */
  ai_takeover: {
    notify_e164: string;
    /**
     * Second recipient of the same summary (place_ai_call's assigned-agent
     * copy). The bridge appends it to the recipients, deduped against
     * notify_e164; the ring-out send does the same.
     */
    also_notify_e164?: string;
    persona?: string;
    capture_fields?: string[];
    /** Known details about the callee, injected with a never-re-ask rule. */
    context_note?: string;
  };
  /** place_ai_call only: the bridge registers a live-transfer tool from this. */
  transfer?: {
    to_e164: string;
    pre_sms_body?: string;
    agent_name?: string;
  };
  /**
   * place_ai_call only: what to speak when answering-machine detection says a
   * machine picked up. Read by the AMD webhook, never by the bridge: the AI
   * conversation never starts on a machine-answered leg.
   *
   * Its ABSENCE is the off switch, and is the historical behavior: hang up on
   * the verdict and resolve the run with `voicemail_no_message`.
   */
  voicemail?: { script: string };
  /**
   * place_ai_call only: owner-summary clause for a voicemail / no-live-answer,
   * including a ring-out. Top-level, not under ai_takeover, so the bridge
   * never copies it into the model prompt the way it copies context_note.
   */
  no_answer_summary_note?: string;
  /** place_ai_call only: the parked run the voice path resumes with the outcome. */
  flow_run?: {
    run_id: string;
    save_as: string;
    marker: string;
    step_index: number;
  };
  /**
   * The reach ladder the bridge's reach_teammate tool walks: resolved
   * names + numbers, in order. Written by originate, read by the VPS
   * bridge on connect; the B legs' outcomes land in `context.reach` (see
   * voice_reach.ts), which the bridge polls.
   */
  reach_targets?: {
    targets: { name: string; e164: string }[];
    ring_seconds?: number;
    pre_sms_body?: string;
    /**
     * Stamped by ORIGINATE (not the plan): the Telnyx connection and the
     * tenant DID it already resolved for the A leg, so the bridge can dial
     * the B legs without re-reading tenant settings mid-call.
     */
    connection_id?: string;
    from_e164?: string;
  };
};

/**
 * Build the `voice_handoff_sessions.context` for an outbound AI call so the VPS
 * bridge switches into intake mode exactly like a HomeLight `ai_takeover`: it
 * runs the configured persona, captures the configured fields, and texts the
 * post-call summary + transcript to `notify_e164`. Without this the bridge finds
 * no `ai_takeover` context and falls back to the default receptionist persona
 * (and never sends the summary), so the outbound flow's whole purpose is lost.
 * A place_ai_call plan additionally carries the transfer config and the parked
 * run link so the voice path can transfer + resume.
 */
export function outboundSessionContext(plan: OutboundCallPlan): OutboundSessionContext {
  const ai_takeover: OutboundSessionContext["ai_takeover"] = { notify_e164: plan.notifyE164 };
  if (plan.copyNotifyE164) ai_takeover.also_notify_e164 = plan.copyNotifyE164;
  if (plan.persona) ai_takeover.persona = plan.persona;
  if (plan.captureFields && plan.captureFields.length > 0) {
    ai_takeover.capture_fields = plan.captureFields;
  }
  if (plan.contextNote) ai_takeover.context_note = plan.contextNote;
  const ctx: OutboundSessionContext = { outbound: true, ai_takeover };
  if (plan.transfer) {
    ctx.transfer = {
      to_e164: plan.transfer.toE164,
      ...(plan.transfer.preSmsBody ? { pre_sms_body: plan.transfer.preSmsBody } : {}),
      ...(plan.transfer.agentName ? { agent_name: plan.transfer.agentName } : {})
    };
  }
  if (plan.reach) {
    ctx.reach_targets = {
      targets: plan.reach.targets.map((t) => ({ name: t.name, e164: t.e164 })),
      ...(typeof plan.reach.ringSeconds === "number"
        ? { ring_seconds: plan.reach.ringSeconds }
        : {}),
      ...(plan.reach.preSmsBody ? { pre_sms_body: plan.reach.preSmsBody } : {})
    };
  }
  // Trimmed, and empty-after-trim is treated as absent: an all-whitespace
  // render (every var in the template came back empty) must fall back to
  // hanging up, not speak silence at a recording.
  const voicemailScript = plan.voicemailScript?.trim();
  if (voicemailScript) ctx.voicemail = { script: voicemailScript };
  const noAnswerSummaryNote = clipNoAnswerSummaryNote(plan.noAnswerSummaryNote);
  if (noAnswerSummaryNote) ctx.no_answer_summary_note = noAnswerSummaryNote;
  if (plan.flowRun) {
    ctx.flow_run = {
      run_id: plan.flowRun.runId,
      save_as: plan.flowRun.saveAs,
      marker: plan.flowRun.marker,
      step_index: plan.flowRun.stepIndex
    };
  }
  return ctx;
}

/**
 * Telnyx 10010. D50: a US/CA number with no valid LRN. The number cannot be
 * reached. Retrying the same dial cannot change that.
 */
export const TELNYX_UNREACHABLE_NUMBER_CODE = "10010";

/**
 * Machine error originate returns for {@link TELNYX_UNREACHABLE_NUMBER_CODE}.
 * The worker must not retry it, and the flow continues so a later step
 * (route to team, for example) still runs.
 */
export const NUMBER_NOT_REACHABLE_ERROR = "number_not_reachable";

/** Owner-facing phrase for that outcome. Same words on the dashboard notice. */
export const NUMBER_NOT_REACHABLE_PHRASE = "number not reachable";

/**
 * Owner-facing phrase for a wrong number: a live person answered and said
 * the call reached the wrong household. Same words on the dashboard notice
 * and in the call-end system log.
 */
export const WRONG_NUMBER_PHRASE = "reached the wrong person";

/** Logged/telemetry snippet length. Applied AFTER the body is parsed. */
export const TELNYX_DIAL_ERROR_SNIPPET_MAX = 300;

/** What a failed POST /v2/calls response means for the caller. */
export type TelnyxDialFailure = {
  /**
   * True when Telnyx rejected the dial for CONCURRENT-CHANNEL capacity (the
   * account/profile/connection channel limit). These rejections are transient
   * by nature: a channel frees within seconds to minutes, so the caller
   * should defer and retry rather than record a terminal outcome. Everything
   * else (auth, validation, unknown) stays non-capacity and keeps today's
   * no-retry semantics, which is right for permanent config errors.
   */
  capacity: boolean;
  /**
   * True for Telnyx 10010 (no valid LRN). Permanent: do not retry, and do
   * not record it as a red dial failure. The flow's fallback still runs.
   */
  badNumber: boolean;
  /** Telnyx errors[0].code when the body parsed, else null. */
  code: string | null;
  /** Telnyx errors[0].title when the body parsed, else null. */
  title: string | null;
};

/**
 * Classify a non-2xx POST /v2/calls response (telnyx-voice-originate's dial
 * branch). Conservative on purpose: capacity requires BOTH the 403 status and
 * channel-limit wording in the raw body, so an auth 403 ("invalid API key")
 * or a destination 403 can never be classified as retryable capacity.
 * Matches the two shapes Telnyx documents for channel-limit rejections: the
 * REST error title ("Channel limit exceeded") and the SIP-derived text
 * ("User channel limit exceeded"). Tolerates a non-JSON body: the wording
 * match runs on the raw text either way.
 */
/** Telnyx sends error codes as strings. A numeric code is the same fact. */
function telnyxErrorText(value: unknown): string | null {
  if (typeof value === "number") return String(value);
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

export function classifyTelnyxDialFailure(
  httpStatus: number,
  bodyText: string
): TelnyxDialFailure {
  let code: string | null = null;
  let title: string | null = null;
  try {
    const parsed = JSON.parse(bodyText) as {
      errors?: { code?: unknown; title?: unknown }[];
    } | null;
    const first = Array.isArray(parsed?.errors) ? parsed?.errors[0] : undefined;
    if (first) {
      code = telnyxErrorText(first.code);
      title = telnyxErrorText(first.title);
    }
  } catch {
    // Non-JSON body (HTML error page, plain text): classify on the raw text.
  }
  const capacity = httpStatus === 403 && /channel limit exceeded/i.test(bodyText);
  const badNumber = code === TELNYX_UNREACHABLE_NUMBER_CODE;
  return { capacity, badNumber, code, title };
}

/**
 * Classify the FULL Telnyx error body, then cut a snippet for logs.
 *
 * Slicing first drops `code` and `title` whenever the JSON runs past 300
 * characters before those fields (a long `detail` does that), so a real
 * 10010 was stored as null and retried like a generic dial failure.
 */
export function ingestTelnyxDialError(
  httpStatus: number,
  fullBody: string
): { failure: TelnyxDialFailure; snippet: string } {
  return {
    failure: classifyTelnyxDialFailure(httpStatus, fullBody),
    snippet: fullBody.slice(0, TELNYX_DIAL_ERROR_SNIPPET_MAX)
  };
}

/**
 * Whether this occurrence may be dialed again.
 *
 * `dialed: false` means no leg was created, so a budget or capacity refusal
 * is safe to retry. A 10010 is also `dialed: false` and must NOT be retried:
 * the number will not become reachable.
 */
export function originateAttemptRetryable(
  out: { dialed?: boolean; error?: string } | null
): boolean {
  if (!out) return false;
  if (out.error === NUMBER_NOT_REACHABLE_ERROR) return false;
  return out.dialed === false;
}

/**
 * Parse + validate a per-call origination payload (the `call` object a
 * place_ai_call worker step POSTs to telnyx-voice-originate) into an
 * OutboundCallPlan. Returns null when the payload is not usable, a
 * malformed internal call is a caller bug, and dialing with a half-read
 * config (e.g. a dropped transfer) would silently run the wrong call.
 */
export function parsePlaceCallPayload(raw: unknown): OutboundCallPlan | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  const toE164 = typeof c.toE164 === "string" ? c.toE164.trim() : "";
  const notifyE164 = typeof c.notifyE164 === "string" ? c.notifyE164.trim() : "";
  if (!toE164 || !notifyE164) return null;
  const persona = typeof c.persona === "string" && c.persona.trim() ? c.persona.trim() : null;
  const captureFields = Array.isArray(c.captureFields)
    ? c.captureFields.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
    : null;
  const plan: OutboundCallPlan = {
    toE164,
    notifyE164,
    persona,
    captureFields: captureFields && captureFields.length > 0 ? captureFields : null
  };
  if (typeof c.copyNotifyE164 === "string" && c.copyNotifyE164.trim()) {
    plan.copyNotifyE164 = c.copyNotifyE164.trim();
  }
  if (typeof c.contextNote === "string" && c.contextNote.trim()) {
    plan.contextNote = c.contextNote.trim();
  }
  if (typeof c.voicemailScript === "string" && c.voicemailScript.trim()) {
    plan.voicemailScript = c.voicemailScript.trim();
  }
  if (typeof c.noAnswerSummaryNote === "string") {
    const note = clipNoAnswerSummaryNote(c.noAnswerSummaryNote);
    if (note) plan.noAnswerSummaryNote = note;
  }
  if (c.transfer !== undefined) {
    const t = c.transfer as Record<string, unknown> | null;
    const transferTo = t && typeof t.toE164 === "string" ? t.toE164.trim() : "";
    if (!transferTo) return null;
    plan.transfer = {
      toE164: transferTo,
      ...(typeof t!.preSmsBody === "string" && t!.preSmsBody.trim()
        ? { preSmsBody: t!.preSmsBody.trim() }
        : {}),
      ...(typeof t!.agentName === "string" && t!.agentName.trim()
        ? { agentName: t!.agentName.trim() }
        : {})
    };
  }
  if (c.reach !== undefined) {
    const r = c.reach as Record<string, unknown> | null;
    const rawTargets = Array.isArray(r?.targets) ? (r!.targets as unknown[]) : [];
    const targets: { name: string; e164: string }[] = [];
    for (const rt of rawTargets) {
      const t = rt as Record<string, unknown> | null;
      const e164 = t && typeof t.e164 === "string" ? t.e164.trim() : "";
      // A ladder with a broken rung is a config error, not something to
      // silently shorten: the ORDER is the feature.
      if (!e164) return null;
      targets.push({ name: typeof t!.name === "string" ? t!.name.trim() : "", e164 });
    }
    if (targets.length === 0) return null;
    plan.reach = {
      targets,
      ...(typeof r!.ringSeconds === "number" ? { ringSeconds: r!.ringSeconds } : {}),
      ...(typeof r!.preSmsBody === "string" && r!.preSmsBody.trim()
        ? { preSmsBody: r!.preSmsBody.trim() }
        : {})
    };
  }
  if (c.flowRun !== undefined) {
    const f = c.flowRun as Record<string, unknown> | null;
    const runId = f && typeof f.runId === "string" ? f.runId.trim() : "";
    const saveAs = f && typeof f.saveAs === "string" ? f.saveAs.trim() : "";
    const marker = f && typeof f.marker === "string" ? f.marker.trim() : "";
    const stepIndex = f && typeof f.stepIndex === "number" ? f.stepIndex : NaN;
    if (!runId || !saveAs || !marker || !Number.isInteger(stepIndex) || stepIndex < 0) {
      return null;
    }
    plan.flowRun = { runId, saveAs, marker, stepIndex };
  }
  return plan;
}

/**
 * The `call` object a place_ai_call step POSTs to telnyx-voice-originate.
 *
 * Built in one place because the worker used to assemble this field by field,
 * and a new optional field (this note) is the kind that gets dropped with no
 * type error. Empty optionals are omitted so a step that did not set them
 * posts the same object it did before the field existed.
 */
export function buildPlaceCallOriginatePayload(input: {
  toE164: string;
  persona?: string;
  contextNote?: string;
  voicemailScript?: string;
  noAnswerSummaryNote?: string;
  captureFields?: string[];
  notifyE164: string;
  /** Assigned-agent copy number, resolved by the worker. Omitted when unset. */
  copyNotifyE164?: string;
  transfer?: OutboundCallTransfer;
  reach?: OutboundCallPlan["reach"];
  flowRun: OutboundFlowRunLink;
}): {
  toE164: string;
  persona?: string;
  contextNote?: string;
  voicemailScript?: string;
  noAnswerSummaryNote?: string;
  captureFields?: string[];
  notifyE164: string;
  copyNotifyE164?: string;
  transfer?: OutboundCallTransfer;
  reach?: OutboundCallPlan["reach"];
  flowRun: OutboundFlowRunLink;
} {
  const note = clipNoAnswerSummaryNote(input.noAnswerSummaryNote);
  return {
    toE164: input.toE164,
    ...(input.persona ? { persona: input.persona } : {}),
    ...(input.contextNote ? { contextNote: input.contextNote } : {}),
    ...(input.voicemailScript ? { voicemailScript: input.voicemailScript } : {}),
    ...(note ? { noAnswerSummaryNote: note } : {}),
    ...(input.captureFields && input.captureFields.length > 0
      ? { captureFields: input.captureFields }
      : {}),
    notifyE164: input.notifyE164,
    ...(input.copyNotifyE164 ? { copyNotifyE164: input.copyNotifyE164 } : {}),
    ...(input.transfer ? { transfer: input.transfer } : {}),
    ...(input.reach ? { reach: input.reach } : {}),
    flowRun: input.flowRun
  };
}

/**
 * What the ring-out owner text needs off a saved outbound session.
 *
 * `notify_e164` is already the resolved summary recipient. place_ai_call
 * accepts notifyOwner, notifyE164, or notifyRef (exactly one) and the worker
 * turns whichever was set into this number before telnyx-voice-originate
 * writes the session. The edge function does not resolve them again.
 */
export type RingoutOwnerContextRead = {
  notifyE164: string;
  /**
   * Assigned-agent copy recipient (ai_takeover.also_notify_e164), "" when
   * none or when it is the primary recipient: one text, not two.
   */
  copyE164: string;
  noAnswerSummaryNote: string;
  transferred: boolean;
  /** Machine verdict, a voicemail speak, or a held voicemail claim. */
  machineOrVoicemail: boolean;
};

export function readRingoutOwnerContext(ctx: unknown): RingoutOwnerContextRead {
  const c = ctx && typeof ctx === "object" ? (ctx as Record<string, unknown>) : {};
  const aiRaw = c.ai_takeover;
  const ai = aiRaw && typeof aiRaw === "object" ? (aiRaw as Record<string, unknown>) : {};
  const notifyRaw = ai.notify_e164;
  const copyRaw = ai.also_notify_e164;
  const noteRaw = c.no_answer_summary_note;
  const started = c.voicemail_speak_started_at;
  const speakStarted = typeof started === "string" && started.trim().length > 0;
  const notifyE164 = typeof notifyRaw === "string" ? notifyRaw.trim() : "";
  const copyE164 = typeof copyRaw === "string" ? copyRaw.trim() : "";
  return {
    notifyE164,
    copyE164: copyE164 && copyE164 !== notifyE164 ? copyE164 : "",
    noAnswerSummaryNote: typeof noteRaw === "string" ? noteRaw.trim() : "",
    transferred: c.transfer_initiated === true,
    machineOrVoicemail:
      c.machine_detected === true ||
      c.voicemail_spoken === true ||
      c.voicemail_claimed === true ||
      speakStarted
  };
}

/**
 * True only for a never-answered, non-machine, non-transferred outbound leg
 * that has a summary recipient. Answered calls (including voicemail, which
 * answers the leg) get the voice-bridge summary instead. A transfer already
 * told the owner something else happened.
 */
export function ringoutOwnerSmsApplies(input: {
  answered: boolean;
  machineOrVoicemail: boolean;
  transferred: boolean;
  notifyE164: string;
}): boolean {
  if (input.answered || input.machineOrVoicemail || input.transferred) return false;
  return input.notifyE164.trim().length > 0;
}

/**
 * Clause that continues the ring-out sentence, or "" when there is nothing
 * to add. Same join as the voice bridge's no-answer outcome line
 * (`noAnswerSummaryClause` in vps/voice-bridge/src/intake.ts): a leading
 * comma and a trailing period are stripped so "and sent text" and
 * "and sent text." both produce one comma and one period.
 */
function ringoutNoAnswerClause(note: string | undefined): string {
  const trimmed = (note ?? "").trim().replace(/^[,.\s]+/, "").replace(/[.!?]+\s*$/, "");
  if (!trimmed) return "";
  const clipped =
    trimmed.length > NO_ANSWER_SUMMARY_NOTE_MAX
      ? trimmed.slice(0, NO_ANSWER_SUMMARY_NOTE_MAX).trim().replace(/[.!?]+\s*$/, "")
      : trimmed;
  return clipped;
}

/**
 * One-line owner text for an outbound AI call that rang out.
 *
 * "AI follow-up call to Thuy Le (+14805551212): rang out, no answer."
 * With a note: "... rang out, no answer, and sent text."
 * Name and phone render like the bridge's Lead line: "Name (phone)", phone
 * alone when the contact has no display name, name alone when there is no
 * number.
 */
export function composeRingoutOwnerSms(input: {
  leadName?: string | null;
  leadE164?: string | null;
  noAnswerSummaryNote?: string | null;
}): string {
  const name = (input.leadName ?? "").trim();
  const phone = (input.leadE164 ?? "").trim();
  const who = name && phone ? `${name} (${phone})` : name || phone;
  const base = who
    ? `AI follow-up call to ${who}: rang out, no answer`
    : "AI follow-up call: rang out, no answer";
  const clause = ringoutNoAnswerClause(input.noAnswerSummaryNote ?? undefined);
  return clause ? `${base}, ${clause}.` : `${base}.`;
}
