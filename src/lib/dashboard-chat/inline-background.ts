/**
 * Dashboard chat turns that are still running when the HTTP handler has
 * to answer. Cloudflare in front of production returns 524 after
 * about 100s of silence. Fast turns still finish inside the request. A
 * turn that is still going is detached: the handler returns a job id, and
 * `after()` keeps the invocation alive until the turn ends.
 *
 * Streaming was rejected. An investigating turn spends its time in hidden
 * thinking and tool calls, so a stream can sit with no bytes for longer
 * than Cloudflare's window, and this route already left streaming behind
 * (PR #79) because a dropped connection used to throw the reply away.
 */

import type { InlineChatDraft, InlineTurnResult } from "@/lib/dashboard-chat/inline-turn";
import { logger } from "@/lib/logger";

/**
 * Whole-turn wall clock for a dashboard inline turn. The route's
 * maxDuration is 300s. Stopping at 240s leaves time to persist an honest
 * reply before Vercel kills the function.
 */
export const DASHBOARD_CHAT_TURN_BUDGET_MS = 240_000;

/**
 * How long POST /api/dashboard/chat waits for an inline turn before
 * returning. Well under Cloudflare's ~100s 524, including the database
 * work that happens before the race starts.
 */
export const DASHBOARD_CHAT_INLINE_SYNC_MS = 45_000;

/** Stored when the 240s budget runs out before an answer. No em dash. */
const DASHBOARD_CHAT_BUDGET_REPLY =
  "I couldn't finish that in time. Please send it again and I'll continue from here.";

/** Stored when an attachment turn cannot run. Same sentence the route has always used. */
const DASHBOARD_CHAT_ATTACHMENT_FAILURE =
  "I couldn't read that attachment right now, please try again in a moment.";

export type InlineSettlement =
  | {
      kind: "reply";
      content: string;
      drafts: InlineChatDraft[];
      captureMemory: boolean;
    }
  | { kind: "worker" };

/**
 * What the route should do with a finished inline turn.
 *
 * A budget miss is an honest stored reply, not a worker retry: the turn
 * already spent its time, and a second run would be another long wait.
 * Any other text failure still falls through to the worker. Attachment
 * turns have no worker path.
 */
export function settlementForInlineResult(
  inline: InlineTurnResult,
  hasAttachment: boolean
): InlineSettlement {
  if (inline.ok) {
    return {
      kind: "reply",
      content: inline.content,
      drafts: inline.drafts,
      captureMemory: true
    };
  }
  if (inline.detail === "budget_exhausted") {
    return {
      kind: "reply",
      content: DASHBOARD_CHAT_BUDGET_REPLY,
      drafts: [],
      captureMemory: false
    };
  }
  if (hasAttachment) {
    return {
      kind: "reply",
      content: DASHBOARD_CHAT_ATTACHMENT_FAILURE,
      drafts: [],
      captureMemory: false
    };
  }
  return { kind: "worker" };
}

/**
 * Release the thread turn lease after a background runner finishes the
 * turn itself (stored reply, budget miss, attachment failure, or a thrown
 * turn). Pass null when this branch has no lease to release. Do not call
 * this when the job was handed to the VPS worker: that job keeps the
 * lease until its finish trigger, and `claim_chat_job` extends it.
 *
 * A failed release must not fail the turn. The lease expires on its own
 * (360s) if the holder never releases. A false return is logged at info:
 * the job-finish trigger often deletes the same token first when the row
 * carries it, and that is a successful release, not a failure.
 */
export async function releaseBackgroundTurnLease(
  release: (() => Promise<boolean>) | null
): Promise<void> {
  if (!release) return;
  try {
    const released = await release();
    if (!released) {
      logger.info("dashboard chat: background turn lease was already released");
    }
  } catch (err) {
    logger.warn("dashboard chat: background turn lease release failed", {
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

export type InlineRace<T> =
  | { status: "ready"; result: T }
  | { status: "background" };

/**
 * Resolve when the turn finishes, or when `syncMs` elapses, whichever
 * comes first. The timer is cleared when the turn wins so a finished
 * request does not keep the function alive for the rest of the window.
 * A rejection inside the window rejects this race. A rejection after the
 * window is ignored here: the caller still holds `turn` and handles it.
 */
export function raceInlineTurn<T>(
  turn: Promise<T>,
  syncMs: number = DASHBOARD_CHAT_INLINE_SYNC_MS
): Promise<InlineRace<T>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ status: "background" });
    }, syncMs);
    turn.then(
      (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: "ready", result });
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}
