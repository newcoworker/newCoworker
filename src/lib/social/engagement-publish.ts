import { GRAPH_PATH_ID_PATTERN, isMetaPermissionDenied } from "@/lib/meta/client";
import type { SocialReplyRow } from "@/lib/db/social-replies";

/** A crashed claim with no Graph id can be retried after this long. */
export const SOCIAL_REPLY_PUBLISH_STALE_MS = 10 * 60 * 1000;

export type SocialReplyPublishOutcome =
  | { ok: true; alreadyPosted: boolean; graphReplyId: string | null } // pragma: allowlist secret
  | {
      ok: false;
      reason: "not_found" | "not_claimed" | "in_flight" | "no_token" | "invalid_target" | "permission" | "send_failed";
    };

export type SocialReplySend = (args: {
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
  release: (businessId: string, id: string, lastError: string) => Promise<void>;
  reclaimStale: (businessId: string, id: string, olderThanIso: string) => Promise<SocialReplyRow | null>;
  loadToken: (connectionId: string) => Promise<string | null>;
  send: SocialReplySend;
  now?: () => number;
};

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
  opts: { auto: boolean },
  deps: SocialReplyPublishDeps
): Promise<SocialReplyPublishOutcome> {
  let row = await deps.get(businessId, id);
  if (!row) return { ok: false, reason: "not_found" };
  if (row.status === "posted" || row.graph_reply_id) {
    return { ok: true, alreadyPosted: true, graphReplyId: row.graph_reply_id }; // pragma: allowlist secret
  }
  if (row.status === "dismissed") return { ok: false, reason: "not_claimed" };
  if (row.status === "publishing") {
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
  if (row.status !== "pending_review") return { ok: false, reason: "not_claimed" };

  const claimed = await deps.claim(businessId, id);
  if (!claimed) return { ok: false, reason: "not_claimed" };

  // Everything after the claim must put the row back to pending_review if
  // it throws. A token read that throws used to leave the row in
  // publishing, which the owner queue does not list, and a webhook
  // redelivery is a duplicate so it never calls publish again.
  try {
    if (claimed.platform === "instagram" && claimed.kind === "review") {
      await deps.release(businessId, id, "invalid_target");
      return { ok: false, reason: "invalid_target" };
    }
    if (!GRAPH_PATH_ID_PATTERN.test(claimed.external_id)) {
      await deps.release(businessId, id, "invalid_target");
      return { ok: false, reason: "invalid_target" };
    }
    if (!claimed.meta_connection_id) {
      await deps.release(businessId, id, "no_token");
      return { ok: false, reason: "no_token" };
    }
    const token = await deps.loadToken(claimed.meta_connection_id);
    if (!token) {
      await deps.release(businessId, id, "no_token");
      return { ok: false, reason: "no_token" };
    }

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
        // Graph accepted the reply. Leave the row in publishing so a second
        // claim does not fire another comment while the id is still unstored.
        return { ok: false, reason: "send_failed" };
      }
      return { ok: true, alreadyPosted: false, graphReplyId: sent.commentId }; // pragma: allowlist secret
    } catch (err) {
      const reason = isMetaPermissionDenied(err) ? "permission" : "send_failed";
      await deps.release(businessId, id, clipError(err));
      return { ok: false, reason };
    }
  } catch (err) {
    try {
      await deps.release(businessId, id, clipError(err));
    } catch {
      // The row stays publishing only when the database will not take the
      // release either. The caller still hears that nothing was posted.
    }
    return { ok: false, reason: "send_failed" };
  }
}
