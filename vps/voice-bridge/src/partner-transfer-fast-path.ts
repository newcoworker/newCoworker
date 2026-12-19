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
 * immediate-transfer instruction). Callback and email capture opens only
 * after a transfer has actually failed, where the existing failed-transfer
 * capture in transfer-live-lead.ts owns it. Caller ID stays the fallback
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
