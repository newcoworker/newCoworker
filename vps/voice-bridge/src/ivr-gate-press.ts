/**
 * IVR accept-digit press policy for partner live-transfer gates (HomeLight etc.).
 *
 * Telnyx `send_dtmf` returning HTTP OK is NOT proof the partner accepted. An
 * early blind fallback can land during the lead announcement, before the menu
 * is listening; the partner then keeps looping "press 1" while a latch that
 * trusted the API would refuse every later press. This module decides when a
 * first press or a re-press is allowed.
 */

export type IvrPressSource = "model" | "fallback" | "refallback";

export type IvrPressDenyReason =
  | "ended"
  | "no_dtmf"
  | "in_flight"
  | "max_presses"
  | "cooldown"
  | "fallback_already_pressed";

export type IvrPressDecision =
  | { action: "press"; repress: boolean }
  | { action: "deny"; reason: IvrPressDenyReason };

/** Minimum gap between a successful model re-press and another. */
export const IVR_REPRESS_COOLDOWN_MS = 2500;

/**
 * After the first Telnyx-OK press, blind-press once more if still pre-human.
 * Covers an early fallback the model never retries.
 */
export const IVR_REFALLBACK_MS = 9000;

/**
 * Hard cap on accept-press ATTEMPTS per call. Counting attempts, not
 * Telnyx-OK presses: with a partner endpoint rejecting every send_dtmf the
 * OK count stays zero and a success-keyed cap never binds, so the failing
 * path retried without bound. Does NOT use assistant downlink as a proxy
 * for "human heard" (the model can emit accidental audio while still on
 * IVR).
 */
export const IVR_MAX_ACCEPT_PRESSES = 5;

/**
 * Snapshot the caller-turn count at the moment an accept press lands, so
 * the owner summary can later tell whether the partner kept talking after
 * the press (the only observable sign it accepted the claim).
 *
 * Two rules, both load-bearing:
 *
 * 1) Count a non-empty pending turn as pre-press speech. The model usually
 * presses while the partner's claim prompt ("press 1 to accept") is still
 * being transcribed, and completedTurns() excludes the in-flight turn. A
 * snapshot of the completed count alone would let that prompt turn closing
 * pass the snapshot though the partner said nothing more, and the summary
 * would claim "Claim confirmed: yes" when the outcome is unknown.
 *
 * 2) Read the MONOTONIC completed count, never the kept array's length.
 * The log caps what it keeps at 20 turns, so with 20 or more stored at
 * press time a length could never exceed the snapshot, and a partner who
 * did continue would read as "unclear" forever.
 */
export function snapshotCallerTurnsAtPress(args: {
  /** Monotonic completed-turn count, never the capped array length. */
  completedCount: number;
  /** The utterance still being transcribed, or "" when none is in flight. */
  pendingTurn: string;
}): number {
  return args.completedCount + (args.pendingTurn.trim() ? 1 : 0);
}

/**
 * The snapshot taken when an accept press lands. Only the FIRST accepted
 * press snapshots: the blind 9 s refallback re-press must not move it.
 * Confirmation speech between the first press and the re-press is
 * post-press speech, and re-snapshotting at the re-press would fold it
 * into the pre-press count, so at hangup the completed count would only
 * meet the snapshot and the summary would say "Claim confirmed: unclear"
 * instead of yes.
 */
export function turnsAtPressAfterAccept(args: {
  /** Telnyx-OK accept presses already landed BEFORE this one. */
  priorAcceptPressCount: number;
  /** Monotonic completed-turn count, never the capped array length. */
  completedCount: number;
  /** The utterance still being transcribed, or "" when none is in flight. */
  pendingTurn: string;
  /** The snapshot from the first press, or 0 when no press has landed. */
  previousTurnsAtLastPress: number;
}): number {
  if (args.priorAcceptPressCount > 0) return args.previousTurnsAtLastPress;
  return snapshotCallerTurnsAtPress({
    completedCount: args.completedCount,
    pendingTurn: args.pendingTurn
  });
}

/**
 * Whether the partner kept talking after the accept press: true only when
 * a turn that began after the press completes. A pending turn that was
 * already in flight at press time closing does not count (the snapshot
 * already includes it); neither does speech with no press behind it.
 */
export function partnerContinuedAfterPress(args: {
  /** How many Telnyx-OK accept presses have landed this call. */
  acceptPressCount: number;
  /** Monotonic completed-turn count, never the capped array length. */
  completedCount: number;
  /** The snapshot taken at the most recent successful accept press. */
  turnsAtLastPress: number;
}): boolean {
  return args.acceptPressCount > 0 && args.completedCount > args.turnsAtLastPress;
}

export function decideIvrPress(args: {
  ended: boolean;
  hasDtmf: boolean;
  inFlight: boolean;
  /** True after at least one Telnyx-OK accept press this call. */
  acceptPressed: boolean;
  /** How many Telnyx-OK accept presses have already landed. */
  acceptPressCount: number;
  /** How many accept presses have been ATTEMPTED (execute called), OK or not. */
  attemptCount: number;
  lastPressAtMs: number;
  nowMs: number;
  cooldownMs?: number;
  maxPresses?: number;
  source: IvrPressSource;
}): IvrPressDecision {
  if (args.ended) return { action: "deny", reason: "ended" };
  if (!args.hasDtmf) return { action: "deny", reason: "no_dtmf" };
  if (args.inFlight) return { action: "deny", reason: "in_flight" };

  const max = args.maxPresses ?? IVR_MAX_ACCEPT_PRESSES;
  if (args.attemptCount >= max) {
    return { action: "deny", reason: "max_presses" };
  }

  if (!args.acceptPressed) {
    return { action: "press", repress: false };
  }

  // First blind fallback already ran (or the model beat it). A second "fallback"
  // timer tick must not fire; re-presses are model-on-cue or the one refallback.
  if (args.source === "fallback") {
    return { action: "deny", reason: "fallback_already_pressed" };
  }

  // The scheduled refallback is already spaced IVR_REFALLBACK_MS after the first
  // OK press. Do not let a recent model re-press eat it via the spam cooldown.
  if (args.source !== "refallback") {
    const cooldown = args.cooldownMs ?? IVR_REPRESS_COOLDOWN_MS;
    if (args.nowMs - args.lastPressAtMs < cooldown) {
      return { action: "deny", reason: "cooldown" };
    }
  }
  return { action: "press", repress: true };
}
