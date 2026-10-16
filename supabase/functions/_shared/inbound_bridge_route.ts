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
