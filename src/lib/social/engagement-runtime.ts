import { getBusinessConfig } from "@/lib/db/configs";
import { getMetaConnectionById, listMetaConnections } from "@/lib/db/meta-connections";
import { insertNotification } from "@/lib/db/notifications";
import {
  businessHasPublicCommentReplyFlow,
  claimSocialEngagementReply,
  dismissSocialEngagementReply,
  getSocialEngagementReply,
  holdUncertainSocialEngagement,
  insertSocialEngagementReply,
  isSocialReplyAutoPositive,
  markSocialEngagementPosted,
  markSocialEngagementSendStarted,
  readBusinessName,
  reclaimStaleSocialEngagement,
  releaseSocialEngagementClaim,
  rememberSocialEngagementGraphId,
  updateSocialEngagementDraft,
  type SocialReplyRow
} from "@/lib/db/social-replies";
import { normalizeEmojiIntensity } from "@/lib/emoji-intensity";
import { randomUUID } from "node:crypto";
import { logger } from "@/lib/logger";
import {
  graphRead,
  INSTAGRAM_COMMENT_MAX_LENGTH,
  replyToFacebookComment,
  replyToInstagramComment
} from "@/lib/meta/client";
import { reportMetaCallFailure } from "@/lib/meta/token-health";
import {
  ingestSocialEngagement,
  type InboundEngagement,
  type IngestResult
} from "@/lib/social/engagement-pipeline";
import { collectConnectionEngagements } from "@/lib/social/engagement-poll";
import {
  publishSocialEngagementReply,
  type SocialReplyPublishDeps,
  type SocialReplyPublishOutcome
} from "@/lib/social/engagement-publish";
import {
  socialReplyQueueSummary,
  type SocialReplyVoice
} from "@/lib/social/engagement-policy";

export type SocialCommentDraftInput = {
  platform: "facebook" | "instagram";
  externalId: string;
  parentId: string;
  body: string;
  authorId: string;
  authorName: string;
};

export type SocialReviewDraftInput = {
  externalId: string;
  body: string;
  authorId: string;
  authorName: string;
  rating: number | null;
  recommendation: string | null;
};

async function loadVoice(businessId: string): Promise<SocialReplyVoice> {
  const [config, businessName] = await Promise.all([
    getBusinessConfig(businessId),
    readBusinessName(businessId)
  ]);
  return {
    businessName: businessName ?? "",
    soulMd: config?.soul_md ?? "",
    identityMd: config?.identity_md ?? "",
    profileMd: config?.profile_md ?? "",
    emojiIntensity: normalizeEmojiIntensity(config?.emoji_intensity)
  };
}

async function notifyDraft(row: SocialReplyRow): Promise<void> {
  await insertNotification({
    id: randomUUID(),
    business_id: row.business_id,
    delivery_channel: "dashboard",
    status: "sent",
    kind: "social_reply_draft",
    summary: socialReplyQueueSummary(row.platform, row.kind),
    payload: {
      thread_href: "/dashboard/marketing#social-replies",
      draftId: row.id,
      platform: row.platform,
      kind: row.kind
    }
  });
}

async function defaultSend(args: {
  businessId: string;
  connectionId: string;
  platform: "facebook" | "instagram";
  kind: "comment" | "review";
  externalId: string;
  pageToken: string;
  text: string;
}): Promise<{ commentId: string | null }> {
  try {
    if (args.platform === "instagram") {
      return await replyToInstagramComment(args.externalId, args.pageToken, args.text);
    }
    return await replyToFacebookComment(args.externalId, args.pageToken, args.text);
  } catch (err) {
    try {
      await reportMetaCallFailure(args.businessId, err, {
        surface: "social_reply",
        connectionId: args.connectionId
      });
    } catch (reportErr) {
      logger.warn("social reply token report failed", {
        businessId: args.businessId,
        error: reportErr instanceof Error ? reportErr.message : String(reportErr)
      });
    }
    throw err;
  }
}

async function loadToken(connectionId: string): Promise<string | null> {
  const row = await getMetaConnectionById(connectionId);
  if (!row || row.is_active !== true || row.status !== "active") return null; // pragma: allowlist secret
  return row.pageToken;
}

function publishDeps(): SocialReplyPublishDeps {
  return {
    get: getSocialEngagementReply,
    claim: claimSocialEngagementReply,
    markPosted: markSocialEngagementPosted,
    markSendStarted: markSocialEngagementSendStarted,
    holdUncertain: holdUncertainSocialEngagement,
    rememberGraphId: rememberSocialEngagementGraphId,
    release: releaseSocialEngagementClaim,
    reclaimStale: reclaimStaleSocialEngagement,
    loadToken,
    send: defaultSend
  };
}

async function ingest(input: InboundEngagement): Promise<IngestResult> {
  return ingestSocialEngagement(input, {
    autoPositive: isSocialReplyAutoPositive,
    voice: loadVoice,
    insert: insertSocialEngagementReply,
    publish: (businessId, id, auto) => publishSocialEngagementReply(businessId, id, { auto }, publishDeps()),
    notify: notifyDraft,
    blocksAutoPost: async (item) => businessHasPublicCommentReplyFlow(item.businessId, item.platform)
  });
}

function blankToNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Store a drafted reply for one webhook comment. Never throws: the
 * comment flow trigger has its own success bit, and a draft failure must
 * not fail that delivery. A later poll can pick the comment up.
 */
export async function recordSocialCommentDraft(
  event: SocialCommentDraftInput,
  connection: { id?: string | null; business_id: string }
): Promise<void> {
  try {
    await ingest({
      businessId: connection.business_id,
      connectionId: connection.id ?? null,
      platform: event.platform,
      kind: "comment",
      externalId: event.externalId,
      parentId: blankToNull(event.parentId),
      authorId: blankToNull(event.authorId),
      authorName: blankToNull(event.authorName),
      body: event.body,
      rating: null,
      recommendation: null
    });
  } catch (err) {
    logger.warn("social comment draft failed", {
      businessId: connection.business_id,
      platform: event.platform,
      externalId: event.externalId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/** Store a drafted reply for one Facebook Page review webhook. Never throws. */
export async function recordSocialReviewDraft(
  event: SocialReviewDraftInput,
  connection: { id?: string | null; business_id: string }
): Promise<void> {
  try {
    await ingest({
      businessId: connection.business_id,
      connectionId: connection.id ?? null,
      platform: "facebook",
      kind: "review",
      externalId: event.externalId,
      parentId: null,
      authorId: blankToNull(event.authorId),
      authorName: blankToNull(event.authorName),
      body: event.body,
      rating: event.rating,
      recommendation: event.recommendation
    });
  } catch (err) {
    logger.warn("social review draft failed", {
      businessId: connection.business_id,
      externalId: event.externalId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

export type SocialPollSummary = {
  seen: number;
  queued: number;
  posted: number;
  duplicates: number;
  errors: number;
};

/**
 * Backfill recent comments and Page reviews for one business. Webhooks
 * are the live path. This reads the same Graph edges and runs each item
 * through the same idempotent ingest.
 */
export async function pollBusinessSocialEngagement(businessId: string): Promise<SocialPollSummary> {
  const summary: SocialPollSummary = {
    seen: 0,
    queued: 0,
    posted: 0,
    duplicates: 0,
    errors: 0
  };
  const connections = await listMetaConnections(businessId);
  for (const connection of connections) {
    if (connection.is_active !== true || connection.status !== "active") continue; // pragma: allowlist secret
    if (!connection.page_id || !connection.pageToken) continue;
    const collected = await collectConnectionEngagements({
      pageId: connection.page_id,
      pageToken: connection.pageToken,
      instagramAccountId: connection.instagram_account_id,
      graphGet: graphRead
    });
    summary.errors += collected.errors.length;
    for (const item of collected.items) {
      summary.seen += 1;
      try {
        const result = await ingest({
          businessId,
          connectionId: connection.id,
          platform: item.platform,
          kind: item.kind,
          externalId: item.externalId,
          parentId: item.parentId,
          authorId: item.authorId,
          authorName: item.authorName,
          body: item.body,
          rating: item.rating,
          recommendation: item.recommendation
        });
        if (result.outcome === "duplicate") summary.duplicates += 1;
        else if (result.outcome === "posted") summary.posted += 1;
        else summary.queued += 1;
      } catch (err) {
        summary.errors += 1;
        logger.warn("social engagement poll item failed", {
          businessId,
          externalId: item.externalId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
  }
  return summary;
}

export async function approveSocialReply(
  businessId: string,
  id: string,
  text?: string,
  opts?: { confirmUncertain?: boolean }
): Promise<SocialReplyPublishOutcome> {
  if (text !== undefined) {
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > INSTAGRAM_COMMENT_MAX_LENGTH) {
      return { ok: false, reason: "not_claimed" };
    }
    const updated = await updateSocialEngagementDraft(businessId, id, trimmed);
    if (!updated) return { ok: false, reason: "not_claimed" };
  }
  return publishSocialEngagementReply(
    businessId,
    id,
    { auto: false, confirmUncertain: opts?.confirmUncertain === true }, // pragma: allowlist secret
    publishDeps()
  );
}

export async function dismissSocialReply(businessId: string, id: string): Promise<boolean> {
  return dismissSocialEngagementReply(businessId, id);
}

