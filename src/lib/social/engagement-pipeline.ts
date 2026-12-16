import type { SocialReplyRow } from "@/lib/db/social-replies";
import {
  classifySocialEngagement,
  draftSocialReply,
  normalizeReviewRating,
  socialReplyDisposition,
  socialReplyQueueSummary,
  type SocialReplyVoice
} from "@/lib/social/engagement-policy";
import {
  publishSocialEngagementReply,
  type SocialReplyPublishDeps,
  type SocialReplyPublishOutcome
} from "@/lib/social/engagement-publish";

export type InboundEngagement = {
  businessId: string;
  connectionId: string | null;
  platform: "facebook" | "instagram";
  kind: "comment" | "review";
  externalId: string;
  parentId: string | null;
  authorId: string | null;
  authorName: string | null;
  body: string;
  rating: number | null;
  recommendation: string | null;
};

export type IngestDeps = {
  autoPositive: (businessId: string) => Promise<boolean>;
  voice: (businessId: string) => Promise<SocialReplyVoice>;
  insert: (input: {
    businessId: string;
    connectionId: string | null;
    platform: "facebook" | "instagram";
    kind: "comment" | "review";
    externalId: string;
    parentId: string | null;
    authorId: string | null;
    authorName: string | null;
    body: string;
    rating: number | null;
    recommendation: string | null;
    draftText: string;
    classification: string;
    classificationReason: string;
  }) => Promise<{ row: SocialReplyRow; duplicate: boolean }>;
  publish: (businessId: string, id: string, auto: boolean) => Promise<SocialReplyPublishOutcome>;
  notify: (row: SocialReplyRow) => Promise<void>;
  /**
   * When set, a true result keeps the draft in the owner queue even if the // pragma: allowlist secret
   * praise switch is on. Used so an existing public comment flow is not
   * raced by an automatic reply.
   */
  blocksAutoPost?: (input: InboundEngagement) => Promise<boolean>;
};

export type IngestResult =
  | { outcome: "duplicate"; id: string }
  | { outcome: "queued"; id: string }
  | { outcome: "posted"; id: string }
  | { outcome: "queued_after_publish_error"; id: string; reason: string };

/**
 * Classify, draft, and store one comment or review. Auto-post runs only
 * when the owner switch is on and the classifier says positive_simple.
 * A duplicate external id returns the existing row and does not publish.
 */
export async function ingestSocialEngagement(
  input: InboundEngagement,
  deps: IngestDeps
): Promise<IngestResult> {
  const [autoPositive, voice] = await Promise.all([
    deps.autoPositive(input.businessId),
    deps.voice(input.businessId)
  ]);
  const classified = classifySocialEngagement({
    body: input.body,
    kind: input.kind,
    rating: input.rating,
    recommendation: input.recommendation
  });
  const draftText = draftSocialReply({
    voice,
    classification: classified.classification,
    kind: input.kind,
    authorName: input.authorName
  });
  const inserted = await deps.insert({
    businessId: input.businessId,
    connectionId: input.connectionId,
    platform: input.platform,
    kind: input.kind,
    externalId: input.externalId,
    parentId: input.parentId,
    authorId: input.authorId,
    authorName: input.authorName,
    body: input.body,
    rating: normalizeReviewRating(input.rating),
    recommendation: input.recommendation,
    draftText,
    classification: classified.classification,
    classificationReason: classified.reason
  });
  if (inserted.duplicate) return { outcome: "duplicate", id: inserted.row.id };

  let blockAuto = false;
  if (deps.blocksAutoPost && input.kind === "comment") {
    try {
      blockAuto = await deps.blocksAutoPost(input);
    } catch {
      blockAuto = true; // pragma: allowlist secret
    }
  }
  const disposition = blockAuto
    ? "owner_review"
    : socialReplyDisposition(classified.classification, autoPositive);
  if (disposition === "auto_post") {
    const published = await deps.publish(input.businessId, inserted.row.id, true); // pragma: allowlist secret
    if (published.ok) return { outcome: "posted", id: inserted.row.id };
    await deps.notify(inserted.row);
    return {
      outcome: "queued_after_publish_error",
      id: inserted.row.id,
      reason: published.reason
    };
  }
  await deps.notify(inserted.row);
  return { outcome: "queued", id: inserted.row.id };
}

export { socialReplyQueueSummary, publishSocialEngagementReply };
export type { SocialReplyPublishDeps };
