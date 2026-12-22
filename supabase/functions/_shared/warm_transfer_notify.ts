/**
 * Pure helpers for warm-transfer SMS notifications.
 *
 * On every voice warm transfer we text the recipient (and, when the recipient
 * isn't the tenant owner, the owner too) with the outcome + caller identity.
 * Detection happens on the Telnyx webhook side: `call.bridged` on a transfer
 * leg = a human answered (success); `call.hangup` with no prior bridge =
 * no-answer (failure).
 *
 * These branch-free helpers (client_state encode/parse, label + message
 * builders, owner comparisons) are isolated here so the Vitest suite can import
 * them directly. The impure sender (Supabase name resolution + Telnyx send)
 * lives in telnyx-voice-call-end, which owns the webhook lifecycle. This file
 * must stay dependency-free (btoa/atob only).
 */

export type WtOutcome = "success" | "failed";

export const WT_CS_PREFIX = "wt";

export type WtClientState = {
  businessId: string;
  /** Caller's E.164 (may be empty for an anonymous / withheld inbound number). */
  callerE164: string;
  /** Transfer target's E.164. */
  recipientE164: string;
  // Present only for AI receptionist transfer legs. A machine verdict on a
  // bridge leg (voice-bridge transfer_to_owner) or a caller_rule leg
  // (caller-rule transfer from the inbound edge) records the failure but
  // leaves the leg up so the caller can leave a voicemail; every other leg
  // is hung up. A Clever cue claim transfer leg carries kind "cue": when it
  // ends with no human answer, the hangup path ends the already-answered
  // inbound A-leg too, so the caller is never left on dead air. Ladder and
  // ring_handoff legs never carry a wt: client_state (they use handoff:).
  kind?: "bridge" | "caller_rule" | "cue";
  /**
   * Inbound A-leg call_control_id, carried on cue legs and bridge legs.
   * The cue hangup path needs it to end the A-leg when the cue leg ends
   * unanswered. The bridge hangup path needs it to end the single-leg
   * transfer marker and settle the A-leg reservation, because the wt:
   * leg id on the webhook is the B leg, not the reservation id. Bridge
   * legs tagged by an older bridge carry no A-leg id and parse without
   * one. Encoded only alongside a kind: a bare fifth segment would be
   * ambiguous with the kind, so an A-leg id without a kind is not encoded.
   */
  aLegCallControlId?: string;
  /**
   * The dialed business number (called DID), when the transfer site
   * knows it. The hangup path passes it to the missed-call auto-text
   * so a forwarded miss resolves the called brand even though it
   * never reached the bridge and has no session stamp. Encoded as a
   * trailing `:bn:<number>` segment so every legacy shape still
   * parses; absent on legs tagged by an older bridge or edge.
   */
  businessNumberE164?: string;
};

/**
 * Plain-text client_state we attach to a warm-transfer leg:
 * `wt:<businessId>:<callerE164>:<recipientE164>` (plus
 * `:bridge:<aLegCallControlId>` for a voice bridge receptionist leg,
 * `:caller_rule` for a caller-rule transfer leg,
 * `:cue:<aLegCallControlId>` for a Clever cue claim transfer leg, and a
 * trailing `:bn:<businessNumberE164>` when the called DID is known).
 * Telnyx requires client_state to be base64; the transfer helpers
 * base64-encode it, so this returns plain text (mirrors
 * `encodeHandoffClientState`).
 */
export function encodeWtClientState(state: WtClientState): string {
  const base = `${WT_CS_PREFIX}:${state.businessId}:${state.callerE164}:${state.recipientE164}`;
  const withKind = state.kind ? `${base}:${state.kind}` : base;
  const withALeg =
    state.aLegCallControlId && state.kind
      ? `${withKind}:${state.aLegCallControlId}`
      : withKind;
  return state.businessNumberE164
    ? `${withALeg}:bn:${state.businessNumberE164}`
    : withALeg;
}

/**
 * Parse the client_state echoed on a transfer leg's webhook. Telnyx returns it
 * base64-encoded, so we decode first when it isn't already the plain `wt:...`
 * form (covers both real webhooks and direct unit tests).
 */
export function parseWtClientState(raw: string | null | undefined): WtClientState | null {
  if (!raw) return null;
  let text = raw;
  if (!text.startsWith(`${WT_CS_PREFIX}:`)) {
    try {
      text = atob(raw);
    } catch {
      return null;
    }
  }
  if (!text.startsWith(`${WT_CS_PREFIX}:`)) return null;
  // Trailing `:bn:<businessNumberE164>` (the called DID). Stripped
  // before segment parsing so the legacy shapes below are unchanged;
  // a malformed tail is left in place and fails those checks.
  let businessNumberE164: string | undefined;
  const bnMatch = /:bn:(\+[1-9]\d{7,14})$/.exec(text);
  if (bnMatch) {
    businessNumberE164 = bnMatch[1];
    text = text.slice(0, bnMatch.index);
  }
  const withBn = (state: WtClientState): WtClientState =>
    businessNumberE164 ? { ...state, businessNumberE164 } : state;
  // businessId is a uuid and both numbers are E.164, so the first four
  // segments never contain ':'. The kind segment is one of bridge,
  // caller_rule, or cue. The A-leg id (cue and bridge legs) is a Telnyx
  // call_control_id and CAN contain ':' (real ids start with "v3:"), so
  // it is everything after the kind segment. Caller_rule legs never
  // carry an A-leg id, so any extra segment on them is rejected.
  const parts = text.split(":");
  if (parts.length < 4) return null;
  const [, businessId, callerE164, recipientE164] = parts;
  if (!businessId || !recipientE164) return null;
  if (parts.length === 4) return withBn({ businessId, callerE164, recipientE164 });
  if (parts[4] !== "bridge" && parts[4] !== "caller_rule" && parts[4] !== "cue") return null;
  if (parts.length === 5) {
    return withBn({
      businessId,
      callerE164,
      recipientE164,
      kind: parts[4] as "bridge" | "caller_rule" | "cue"
    });
  }
  if (parts[4] !== "cue" && parts[4] !== "bridge") return null;
  const aLegCallControlId = parts.slice(5).join(":");
  if (!aLegCallControlId) return null;
  return withBn({
    businessId,
    callerE164,
    recipientE164,
    kind: parts[4] as "bridge" | "cue",
    aLegCallControlId
  });
}

/** Trim to a comparable E.164 (nullish → ""). */
export function normE164(e164: string | null | undefined): string {
  return (e164 ?? "").trim();
}

/** "Brian Lane +1602…" when both known, else name, else number, else fallback. */
export function labelFor(
  name: string | null | undefined,
  e164: string | null | undefined,
  fallback = "the caller"
): string {
  const n = (name ?? "").trim();
  const num = normE164(e164);
  if (n && num) return `${n} ${num}`;
  if (n) return n;
  if (num) return num;
  return fallback;
}

/** Notify the owner only when an owner number exists and differs from the recipient. */
export function shouldNotifyOwner(
  recipientE164: string | null | undefined,
  ownerE164: string | null | undefined
): boolean {
  const owner = normE164(ownerE164);
  if (!owner) return false;
  return owner !== normE164(recipientE164);
}

/** True when the transfer recipient IS the tenant owner. */
export function recipientIsOwner(
  recipientE164: string | null | undefined,
  ownerE164: string | null | undefined
): boolean {
  const owner = normE164(ownerE164);
  return owner !== "" && owner === normE164(recipientE164);
}

export function buildRecipientMessage(outcome: WtOutcome, callerLabel: string): string {
  return outcome === "success"
    ? `Warm transfer successful for ${callerLabel}.`
    : `Missed warm transfer for ${callerLabel}, please follow up.`;
}

/**
 * The AMD yank window: how long after a transfer Telnyx's premium AMD can
 * still yank the leg with a machine verdict. The delayed "success" text must
 * wait at least this long, or a verdict landing between the success text and
 * the yank sends "success" then "missed" for the same leg. This constant
 * used to live as a local in telnyx-voice-call-end; it moved here so the edge
 * and this module share one value and the two can never drift apart again.
 */
export const HANDOFF_AMD_YANK_WINDOW_MS = 15_000;

/**
 * Delay before a bridged transfer's success text goes out. It waits the full
 * yank window (see HANDOFF_AMD_YANK_WINDOW_MS): a carrier voicemail pickup
 * bridges the leg, and the AMD verdict lands seconds after the bridge, so the
 * text must not go out while a verdict can still cancel it. The text waits
 * this long in a background task, and a machine verdict inside the window
 * claims the leg's dedup key with a failure notice, so the delayed send finds
 * it taken and stays silent. A verdict after the window is the known residual:
 * the text already went out and cannot be recalled.
 */
export const WT_SUCCESS_DELAY_MS = HANDOFF_AMD_YANK_WINDOW_MS;

/** Should a delayed success text go out? A marked machine cancels it. */
export function shouldSendDelayedSuccess(machineMarked: boolean): boolean {
  return !machineMarked;
}

/** The session row the delayed handoff-chain success send re-reads. */
export type DelayedHlSession = {
  status?: string;
  current_step?: number;
  context?: {
    amd_machine_steps?: Record<string, boolean>;
    /** The ladder targets; the bridged step's target is the success text's recipient. */
    steps?: { to_e164?: string }[];
  } | null;
};

/**
 * Should the delayed handoff-chain success text go out for the step that
 * bridged? Decided from facts, not from the session still being bridged:
 * a real connect that ends before the delay flips the session "done", and
 * the old status check dropped its success text. Send unless this step was
 * machine-marked, or the session went back to "ringing" for a later step
 * (the machine yank advanced the chain). A missing session sends nothing.
 */
export function shouldSendDelayedHlSuccess(
  sess: DelayedHlSession | null,
  step: number
): boolean {
  if (!sess) return false;
  if (sess.context?.amd_machine_steps?.[String(step)] === true) return false;
  if (sess.status === "ringing" && sess.current_step !== step) return false;
  return true;
}

/**
 * The dedup key for a handoff-chain success text, shared by the delayed
 * send and the hangup branch so a redelivered webhook texts once: the
 * claim admits only the first writer.
 */
export function hlSuccessDedupeKey(aLegCallId: string): string {
  return `hl:success:${aLegCallId}`;
}

/** The dedup key for a single-leg transfer, shared by its success/failure claims. */
export function wtMachineDedupeKey(legCallControlId: string): string {
  return `${WT_CS_PREFIX}:${legCallControlId}`;
}

/**
 * The dedup key for a wt: leg's machine-verdict marker row. It is a separate
 * row from the SMS claim (wt:<leg>): the failure notice's claim is written
 * only when SMS can send, and the send path deletes it on a send failure, so
 * the marker is what the hangup reads when no claim exists. Same table, same
 * unique-key claim pattern, a different key so the two can never collide.
 */
export function wtMachineMarkerKey(legCallControlId: string): string {
  return `${WT_CS_PREFIX}-machine:${legCallControlId}`;
}

/**
 * Which A-leg to end when a wt: leg hangs up, or null when no A-leg hangup
 * applies: only a Clever cue leg that ended with no human answer ends its
 * A-leg. A human-answered leg never does (the caller is talking to the
 * person who picked up), and bridge / caller_rule legs never do (the
 * receptionist legs stay up for voicemail). A cue leg whose client_state
 * predates the A-leg id has nothing to hang up.
 */
export function cueALegHangupTarget(
  wt: WtClientState,
  recordOutcome: "answered" | "missed"
): string | null {
  if (wt.kind !== "cue") return null;
  if (recordOutcome === "answered") return null;
  return wt.aLegCallControlId ? wt.aLegCallControlId : null;
}

/**
 * What a wt: leg's hangup means, decided from the notification already
 * claimed for the leg rather than from the hangup cause alone:
 *   - a "failed" claim means the machine handler proved a voicemail
 *     answered, so even a normal_clearing hangup (an API hangup on an
 *     answered leg) stays missed and unmetered;
 *   - a "success" claim means the delayed success already proved a human
 *     answered, so the leg is answered and metered whatever the cause;
 *   - no claim yet means neither fired (a short bridge that ends before the
 *     delayed send), so the hangup cause decides, as before.
 */
export type WtHangupDecision = {
  notifyOutcome: WtOutcome;
  recordOutcome: "answered" | "missed";
  /** Meter the leg's carrier time: only a human answer bills. */
  meter: boolean;
};

export function decideWtHangup(args: {
  notifiedOutcome: "success" | "failed" | null;
  hangupCause: string;
}): WtHangupDecision {
  if (args.notifiedOutcome === "failed") {
    return { notifyOutcome: "failed", recordOutcome: "missed", meter: false };
  }
  if (args.notifiedOutcome === "success") {
    return { notifyOutcome: "success", recordOutcome: "answered", meter: true };
  }
  const answered = args.hangupCause.trim().toLowerCase() === "normal_clearing";
  return answered
    ? { notifyOutcome: "success", recordOutcome: "answered", meter: true }
    : { notifyOutcome: "failed", recordOutcome: "missed", meter: false };
}

/** Short callback spoken to the caller when no ladder target answers. */
export const MISSED_CALLBACK_MESSAGE = "Sorry we missed you. We will call you right back.";

/** Wait after speaking the callback message before hanging up, so it plays out. */
export const MISSED_CALLBACK_WAIT_MS = 5000;

/** Terminal missed-transfer text to a ladder target: caller + business-local time. */
export function buildMissedTransferMessage(callerLabel: string, timeLabel: string): string {
  return `Missed live transfer for ${callerLabel} at ${timeLabel}. Please call back.`;
}

export type MissedCallbackText = {
  toE164: string;
  dedupeKey: string;
};

// The terminal missed-callback broadcast: one text per ladder target, in
// ladder order, plus one copy to the tenant owner when the owner is not
// already a target. Each text carries its own dedup key so a redelivered
// hangup webhook can never re-send one: step targets key by their original
// step index, the owner copy by the literal "owner".
export function planMissedCallbackTexts(args: {
  steps: Array<{ to_e164: string }>;
  ownerE164?: string | null;
  aLeg: string;
}): MissedCallbackText[] {
  const owner = normE164(args.ownerE164);
  const seen = new Set<string>();
  const plan: MissedCallbackText[] = [];
  args.steps.forEach((step, i) => {
    const to = normE164(step.to_e164);
    if (!to || seen.has(to)) return;
    seen.add(to);
    plan.push({ toE164: to, dedupeKey: `hl:missed:${args.aLeg}:${i}` });
  });
  if (owner && !seen.has(owner)) {
    plan.push({ toE164: owner, dedupeKey: `hl:missed:${args.aLeg}:owner` });
  }
  return plan;
}

// The mid-ladder missed-callback plan: when the caller hangs up while a
// missed_callback ladder is still in progress, the terminal missed text goes
// to the rungs reached so far (steps 0..currentStep) plus the owner, deduped,
// exactly as a full ring-out would have texted them. Rungs past the current
// step never rang, so they get no text. Slicing first, then delegating to
// planMissedCallbackTexts, keeps the step indices (and therefore the dedup
// keys) identical to the full ring-out plan, so a hangup text and a terminal
// broadcast for the same step can never both go out: the claim admits only
// one, and the dedup key is the same either way.
export function planMidLadderMissedTexts(args: {
  steps: Array<{ to_e164: string }>;
  currentStep: number;
  ownerE164?: string | null;
  aLeg: string;
}): MissedCallbackText[] {
  return planMissedCallbackTexts({
    steps: args.steps.slice(0, args.currentStep + 1),
    ownerE164: args.ownerE164,
    aLeg: args.aLeg
  });
}

/**
 * Format a moment in the business timezone (e.g. "6:42 PM MST"). An unknown
 * zone falls back to UTC rather than lying about the time.
 */
export function formatBusinessTime(date: Date, timeZone: string): string {
  const options: Intl.DateTimeFormatOptions = {
    hour: "numeric",
    minute: "2-digit",
    timeZone,
    timeZoneName: "short"
  };
  try {
    return new Intl.DateTimeFormat("en-US", options).format(date);
  } catch {
    return new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(date);
  }
}

export function buildOwnerMessage(
  outcome: WtOutcome,
  recipientLabel: string,
  callerLabel: string
): string {
  return outcome === "success"
    ? `${recipientLabel} received a successful warm transfer for ${callerLabel}.`
    : `${recipientLabel} missed a warm transfer for ${callerLabel}.`;
}
