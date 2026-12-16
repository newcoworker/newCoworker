import { GRAPH_PATH_ID_PATTERN, isMetaPermissionDenied, MetaApiError } from "@/lib/meta/client";
import type { SocialReplyRow } from "@/lib/db/social-replies";

/** A crashed claim with no Graph id can be retried after this long. */
export const SOCIAL_REPLY_PUBLISH_STALE_MS = 10 * 60 * 1000;

export type SocialReplyPublishOutcome =
  | { ok: true; alreadyPosted: boolean; graphReplyId: string | null } // pragma: allowlist secret
  | {
      ok: false;
      reason:
        | "not_found"
        | "not_claimed"
        | "in_flight"
        | "no_token"
        | "invalid_target"
        | "permission"
        | "send_failed"
        | "needs_confirm";
    };

type SocialReplySend = (args: {
  businessId: string;
  connectionId: string;
  platform: "facebook" | "instagram";
  kind: "comment" | "review";
  externalId: string;
  pageToken: string;
  text: string;
}) => Promise<{ commentId: string | null }>;

export type SocialReplyPublishDeps = {
  get: (businessId: string, id: string) => Promise<SocialReplyRow | null>;
  claim: (businessId: string, id: string) => Promise<SocialReplyRow | null>;
  markPosted: (
    businessId: string,
    id: string,
    graphReplyId: string | null,
    autoPosted: boolean
  ) => Promise<void>;
  /** Stamp that the Graph call is about to start. A later crash must not retry. */
  markSendStarted: (businessId: string, id: string) => Promise<void>;
  /** Keep the row out of automatic retry after an unknown send outcome. */
  holdUncertain: (businessId: string, id: string, lastError: string) => Promise<void>;
  /** Store a Graph id when the status update did not land. */
  rememberGraphId: (businessId: string, id: string, graphReplyId: string) => Promise<void>;
  release: (businessId: string, id: string, lastError: string) => Promise<void>;
  reclaimStale: (businessId: string, id: string, olderThanIso: string) => Promise<SocialReplyRow | null>;
  loadToken: (connectionId: string) => Promise<string | null>;
  send: SocialReplySend;
  now?: () => number;
};


/** A 4xx or a permission refusal means Meta did not accept the reply. */
function sendFailureIsDefinite(err: unknown): boolean {
  if (isMetaPermissionDenied(err)) return true; // pragma: allowlist secret
  if (!(err instanceof MetaApiError)) return false;
  if (err.code === "upstream_timeout") return false;
  if (err.code === "upstream_unreachable") return false;
  const status = err.status ?? 0;
  return status >= 400 && status < 500;
}

function clipError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/\s+/g, " ").trim().slice(0, 300);
}

/**
 * Post one approved (or rule-eligible) draft. The claim update is the
 * idempotency lock: a second caller matches zero rows and does not call
 * Graph. A row that already has a Graph id is returned without sending.
 */
export async function publishSocialEngagementReply(
  businessId: string,
  id: string,
  opts: { auto: boolean; confirmUncertain?: boolean },
  deps: SocialReplyPublishDeps
): Promise<SocialReplyPublishOutcome> {
  let row = await deps.get(businessId, id);
  if (!row) return { ok: false, reason: "not_found" };
  if (row.status === "posted" || row.graph_reply_id) {
    return { ok: true, alreadyPosted: true, graphReplyId: row.graph_reply_id }; // pragma: allowlist secret
  }
  if (row.status === "dismissed") return { ok: false, reason: "not_claimed" };
  if (row.status === "publishing") {
    // A send that already started must not be claimed again. Graph may
    // have accepted it. The queue recovery moves that row to failed.
    if (row.send_started_at) return { ok: false, reason: "in_flight" };
    const now = deps.now ? deps.now() : Date.now();
    const updated = Date.parse(row.updated_at);
    const stale = !Number.isFinite(updated) || now - updated >= SOCIAL_REPLY_PUBLISH_STALE_MS;
    if (!stale) return { ok: false, reason: "in_flight" };
    const reclaimed = await deps.reclaimStale(
      businessId,
      id,
      new Date(now - SOCIAL_REPLY_PUBLISH_STALE_MS).toISOString()
    );
    if (!reclaimed || reclaimed.status !== "pending_review") {
      return { ok: false, reason: "in_flight" };
    }
    row = reclaimed;
  }

  // A failed row means an earlier Graph call may already have landed.
  // The owner has to say they checked the post before another send.
  if (row.status === "failed" && opts.confirmUncertain !== true) { // pragma: allowlist secret
    return { ok: false, reason: "needs_confirm" };
  }

  const claimed = await deps.claim(businessId, id);
  if (!claimed) return { ok: false, reason: "not_claimed" };

  // A throw before the Graph call returns the row to the queue. A throw
  // after the send stamp does not: the outcome is unknown.
  // Release is attempted once. A second release can match a newer claim
  // that started after the first write committed and then threw.
  let released = false;
  const giveBack = async (message: string): Promise<void> => {
    if (released) return;
    released = true; // pragma: allowlist secret
    await deps.release(businessId, id, message);
  };
  try {
    if (claimed.platform === "instagram" && claimed.kind === "review") {
      await giveBack("invalid_target");
      return { ok: false, reason: "invalid_target" };
    }
    if (!GRAPH_PATH_ID_PATTERN.test(claimed.external_id)) {
      await giveBack("invalid_target");
      return { ok: false, reason: "invalid_target" };
    }
    if (!claimed.meta_connection_id) {
      await giveBack("no_token");
      return { ok: false, reason: "no_token" };
    }
    const token = await deps.loadToken(claimed.meta_connection_id);
    if (!token) {
      await giveBack("no_token");
      return { ok: false, reason: "no_token" };
    }
    await deps.markSendStarted(businessId, id);

    try {
      const sent = await deps.send({
        businessId,
        connectionId: claimed.meta_connection_id,
        platform: claimed.platform,
        kind: claimed.kind,
        externalId: claimed.external_id,
        pageToken: token,
        text: claimed.draft_text
      });
      try {
        await deps.markPosted(businessId, id, sent.commentId, opts.auto);
      } catch {
        try {
          await deps.markPosted(businessId, id, sent.commentId, opts.auto);
        } catch {
          if (sent.commentId) {
            try {
              await deps.rememberGraphId(businessId, id, sent.commentId);
              return { ok: true, alreadyPosted: false, graphReplyId: sent.commentId }; // pragma: allowlist secret
            } catch {
              // The id did not land. Hold the row instead of retrying the send.
            }
          }
          try {
            await deps.holdUncertain(
              businessId,
              id,
              "Graph accepted the reply but the save failed. Confirm the post before trying again."
            );
          } catch {
            // Still publishing, which recovery will not send again.
          }
          return { ok: false, reason: "send_failed" };
        }
      }
      return { ok: true, alreadyPosted: false, graphReplyId: sent.commentId }; // pragma: allowlist secret
    } catch (err) {
      const message = clipError(err);
      if (!sendFailureIsDefinite(err)) {
        try {
          await deps.holdUncertain(businessId, id, message);
        } catch {
          // Leave publishing so a stale reclaim cannot post a second reply.
        }
        return { ok: false, reason: "send_failed" };
      }
      const reason = isMetaPermissionDenied(err) ? "permission" : "send_failed";
      await giveBack(message);
      return { ok: false, reason };
    }
  } catch (err) {
    try {
      await giveBack(clipError(err));
    } catch {
      // The caller still hears that nothing new should be assumed posted.
    }
    return { ok: false, reason: "send_failed" };
  }
}
