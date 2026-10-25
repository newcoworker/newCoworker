/**
 * What to do with an owner SMS turn that was still running when the HTTP
 * handler had to answer. The worker has been told `accepted` and will not
 * send, and will not fall back to Rowboat, so this is the only place the
 * reply, the fallback, or the spend-cap handoff can happen.
 */

import type { OwnerSurfaceTurnOutcome } from "@/lib/owner-surfaces/run-turn";

export type OwnerSmsTurnResult = {
  outcome: OwnerSurfaceTurnOutcome;
  /** The owner's text, used when the turn has to be queued. */
  askText: string;
  /** Open asks injected into this turn. Consumed only when it replies. */
  deferredAskIds: readonly string[];
  /** This turn asked for a standing lead-alert preference. */
  alertApplicable?: boolean;
  /** A standing lead-alert preference was saved before this reply. */
  alertSaved?: boolean;
};

type DetachedOwnerSmsDeps = {
  /** Cache the reply and release the job so the worker sends it. */
  requeueReply: (reply: string, askIds: readonly string[]) => Promise<boolean>;
  /** Hand the job to the Rowboat fallback and queue the text. */
  requeueFallback: (askText: string) => Promise<boolean>;
  /** Spend cap: the worker's local model answers, and the text is not queued. */
  requeueOverCap: () => Promise<boolean>;
  /** Staff mode off: close the job with no reply and no fallback. */
  completeSilent: () => Promise<boolean>;
};

type DetachedOwnerSmsResult = "reply" | "fallback" | "over_cap" | "silent" | "lost";

/**
 * `lost` means the job was no longer `processing` (the worker already
 * finished it). Do not queue or send on top of that.
 */
export async function applyDetachedOwnerSmsTurn(
  turn: OwnerSmsTurnResult,
  deps: DetachedOwnerSmsDeps
): Promise<DetachedOwnerSmsResult> {
  if (turn.outcome.kind === "reply") {
    const wrote = await deps.requeueReply(turn.outcome.reply, turn.deferredAskIds);
    return wrote ? "reply" : "lost";
  }
  if (turn.outcome.kind === "over_cap") {
    const wrote = await deps.requeueOverCap();
    return wrote ? "over_cap" : "lost";
  }
  if (turn.outcome.kind === "silent") {
    const wrote = await deps.completeSilent();
    return wrote ? "silent" : "lost";
  }
  const wrote = await deps.requeueFallback(turn.askText);
  return wrote ? "fallback" : "lost";
}
