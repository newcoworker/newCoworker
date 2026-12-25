/**
 * Partner live-transfer fast path, enforced in code.
 *
 * On a partner live-transfer inbound session the caller (the referral
 * partner's concierge, or the seller on the partner line) has already been
 * identified by the partner. The old script still collected a callback
 * number (misheard it, read it back) and an email before transferring, and
 * the transfer the caller was waiting for came last. The prompt now says
 * transfer first; this module is the deterministic half the bridge checks
 * when the model reaches for capture_lead anyway: before any transfer
 * attempt on such a session, capture does not proceed as intake, the
 * transfer starts (the bridge cues it and answers the tool call with an
 * immediate-transfer instruction). Once the ladder is ringing in the
 * background, name/callback capture opens DURING the ring (the caller is
 * engaged instead of sitting in dead air), and the existing failed-transfer
 * capture in transfer-live-lead.ts owns it after an exhausted ring. Caller ID stays the fallback
 * callback number for the team alert either way.
 */

export type PartnerCaptureDecision =
  | { action: "transfer_first"; detail: string }
  | { action: "capture" };

export function decidePartnerCapture(input: {
  /** Inbound AI-first warm forward (reachTeammate on an inbound call). */
  inboundForward: boolean;
  /** A transfer ladder has been started at least once this call. */
  transferAttempted: boolean;
  /** A transfer was tried and did not connect (capture is now allowed). */
  transferFailed: boolean;
}): PartnerCaptureDecision {
  if (!input.inboundForward) return { action: "capture" };
  if (input.transferFailed) return { action: "capture" };
  if (input.transferAttempted) return { action: "capture" };
  return {
    action: "transfer_first",
    detail:
      "transfer first: do not collect a callback number or email before the transfer. " +
      "Tell the caller one moment while you get the agent on the line, then call " +
      "transfer_to_owner now. Details can be captured after a failed transfer."
  };
}

/** Coordinator cue sent when capture_lead is intercepted pre-transfer. */
export const PARTNER_TRANSFER_FIRST_CUE =
  "[Coordinator, do NOT speak yet] This is a partner live transfer: connecting the caller " +
  "is the first action, before any callback number or email collection. Tell them one " +
  "moment while you get the agent on the line, then call transfer_to_owner immediately.";

/**
 * Immediate tool answer for an inbound warm forward: the reach ladder runs
 * in the background, so Gemini must NOT wait in dead air for the ring to
 * finish (Dec 18-23 2026: callers hung up 7-12s into silent rings). The
 * detail keeps the caller engaged and opens name/callback capture during
 * the ring; `decidePartnerCapture` already allows `capture_lead` once a
 * transfer attempt has started. It must never claim a connection that has
 * not happened yet.
 */
export function partnerRingingDetail(agentName?: string): string {
  const agent = agentName?.trim() || "the team";
  return (
    `ringing: ${agent}'s phone is ringing now, but you are NOT connected yet. ` +
    `Keep the caller on the line and warmly ask for their name and best callback ` +
    `number in case ${agent} cannot pick up right away, recording what they give ` +
    `you with capture_lead. Do not say ${agent} has picked up, do not ask about ` +
    `anything else yet, and do not call transfer_to_owner again: you will be ` +
    `told here if nobody answers.`
  );
}

export interface PartnerRingCompletion {
  /** Inject a coordinator cue carrying the failure detail to Gemini. */
  cue: boolean;
  /** Stamp `transfer_failed: true` on the session (genuine exhaustion). */
  stampTransferFailed: boolean;
  /** Open the callback booking tools (`forwardTried`). */
  unlockBooking: boolean;
  /** Arm the live-lead voicemail refusal. */
  armLiveLead: boolean;
}

/**
 * What the bridge does when a background partner ring finishes. The tool
 * call was already answered with `partnerRingingDetail`, so a failure can
 * only reach the model as a coordinator cue; a success detaches the AI
 * through the existing transfer path and needs no cue. A caller who hung
 * up mid-ring (`caller_gone`) is silent and stamps nothing: the transfer
 * did not fail, the caller left. Gate refusals (`skipLiveLead`: lead
 * voicemail / not confirmed live) cue the model with their detail but
 * stamp nothing and keep booking locked, so a later retry stays possible.
 * A proven machine greeting gets no cue and no stamp: there is no live
 * caller to collect from.
 */
export function decidePartnerRingCompletion(input: {
  ok: boolean;
  detail?: string;
  skipLiveLead?: boolean;
  machineDetected: boolean;
}): PartnerRingCompletion {
  const silent: PartnerRingCompletion = {
    cue: false,
    stampTransferFailed: false,
    unlockBooking: false,
    armLiveLead: false
  };
  if (input.ok) return silent;
  if (input.detail === "caller_gone") return silent;
  if (input.skipLiveLead) return { ...silent, cue: !input.machineDetected };
  return {
    cue: !input.machineDetected,
    stampTransferFailed: !input.machineDetected,
    unlockBooking: true,
    armLiveLead: !input.machineDetected
  };
}

/**
 * Coordinator cue carrying a finished ring's failure detail to Gemini.
 * Only a detail the executor explicitly flagged `speakableDetail` (an
 * authored model-facing collect-and-book script) is carried through.
 * Anything else (a config code, a thrown execute's error message, however
 * long) is internal text the caller must never hear, so it is replaced
 * with the same honest script rather than spoken raw. Length is not
 * evidence of speakability: a thrown error message is routinely longer
 * than any script threshold.
 */
export function partnerRingExhaustedCue(detail: string, speakableDetail = false): string {
  const script =
    speakableDetail && detail.trim().length > 0
      ? detail.trim()
      : "The team could not pick up right now. The caller is live on the line: " +
        "do not read the voicemail script. Apologize briefly, finish collecting " +
        "their name and best callback number (read it back digit by digit) with " +
        "capture_lead, then offer a phone call back and book the time they " +
        "confirm. Do not call transfer_to_owner again on this call.";
  return `[Coordinator, speak aloud now] ${script}`;
}
