/**
 * Where an inbound call goes when the tenant's voice bridge is not up.
 *
 * A fresh heartbeat (and a media origin) keeps the AI path. While the
 * bridge is stale or has no origin, the call goes to the business's
 * configured forward-to number, or to carrier voicemail when there isn't
 * one. The next call reads the heartbeat again, so a recovered bridge
 * returns to the AI path with no sticky failover flag.
 */

export type InboundBridgeRoute =
  | { kind: "ai" }
  | { kind: "forward"; toE164: string }
  | { kind: "voicemail" };

export function inboundBridgeRoute(args: {
  /** Heartbeat is inside the TTL and a media origin is configured. */
  bridgeUp: boolean;
  forwardToE164: string | null | undefined;
}): InboundBridgeRoute {
  if (args.bridgeUp) return { kind: "ai" };
  const forward = (args.forwardToE164 ?? "").trim();
  if (forward) return { kind: "forward", toE164: forward };
  return { kind: "voicemail" };
}

/**
 * Wait after Telnyx accepts the forward-failed apology before hanging up.
 * Speak returns when TTS is queued, not when the caller has heard it. The
 * apology is about 17 words (about 6 seconds of Polly), so 7000ms lets it
 * finish. If VOICE_MSG_SAFE_MODE_FORWARD_FAILED changes, update this constant
 * in the same commit. VOICE_SAFE_MODE_TRANSFER_DELAY_MS overrides it: tests
 * set that to 0 to skip the wait. A blank override keeps 7000. A non-numeric
 * or non-positive override skips the wait.
 */
export const FORWARD_FAILED_HANGUP_DELAY_MS = 7000;

export function forwardFailedHangupDelayMs(rawOverride: string | undefined | null): number {
  const ms = rawOverride ? Number(rawOverride) : FORWARD_FAILED_HANGUP_DELAY_MS;
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}
