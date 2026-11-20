/**
 * Dashboard-chat turn routing: central Gemini is the PRIMARY engine, the
 * per-tenant VPS chat-worker is the FALLBACK.
 *
 * Historically every owner turn was enqueued to the VPS worker (which
 * itself ran Gemini-under-cap via Rowboat, local model over cap). That made
 * the tenant's box a hard dependency of every dashboard reply. Now the
 * platform answers directly with Gemini when it can, and the worker queue
 * remains for: a missing platform API key, and inline-call failures (the
 * caller enqueues after a failed inline attempt).
 *
 * Budget-exhausted turns NEVER reach the worker: the worker used to degrade
 * them to the tenant's local model, which answered owners with nonsense
 * (BA Fitness, Nov 13-14 2026). Over cap the turn is refused here with the
 * flat budget message, and the worker refuses the same way as a backstop
 * for jobs queued before the fuse tripped.
 *
 * Attachment turns can never fall back, the local model cannot read PDFs
 * and the worker input protocol is text-only, so over-budget/unconfigured
 * attachment turns are refused with an honest message instead.
 */

import type { ChatSpendSnapshot } from "@/lib/db/chat-usage";

export type ChatTurnRoute =
  | { kind: "inline" }
  | { kind: "worker" }
  | { kind: "refuse"; message: string };

/**
 * The flat reply for every budget-exhausted dashboard turn, text or
 * attachment. Brian's exact words. Kept in lockstep with the same string in
 * vps/chat-worker/worker.mjs (OWNER_CHAT_OVER_CAP_MESSAGE) and
 * supabase/functions/_shared/owner_sms_fallback.ts
 * (OWNER_SMS_OVER_CAP_MESSAGE): the three runtimes cannot import each other,
 * so the copies must match verbatim.
 */
export const AI_BUDGET_EXHAUSTED_MESSAGE = "Usage reached, please buy more in billing.";

export const ATTACHMENT_NOT_CONFIGURED_MESSAGE =
  "Attachment understanding isn't available right now, send the message without the attachment, or try again later.";

export function resolveChatTurnRoute(args: {
  hasAttachment: boolean;
  apiKeyPresent: boolean;
  /** Null when the spend read failed, fail OPEN to inline (quality over fuse on a transient DB blip, same posture as the worker). */
  spend: ChatSpendSnapshot | null;
}): ChatTurnRoute {
  const overCap = args.spend !== null && args.spend.spendMicros >= args.spend.effectiveCapMicros;
  if (overCap) {
    // Checked before the API key: a budget-exhausted turn must never reach
    // the worker, where it used to degrade to the tenant's local model.
    // The flat message is the whole reply, for text and attachment turns.
    return { kind: "refuse", message: AI_BUDGET_EXHAUSTED_MESSAGE };
  }
  if (!args.apiKeyPresent) {
    if (args.hasAttachment) {
      return { kind: "refuse", message: ATTACHMENT_NOT_CONFIGURED_MESSAGE };
    }
    return { kind: "worker" };
  }
  return { kind: "inline" };
}
