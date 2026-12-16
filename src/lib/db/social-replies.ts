import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { SOCIAL_REPLY_PUBLISH_STALE_MS } from "@/lib/social/engagement-publish";
import { definitionPostsPublicCommentReply } from "@/lib/social/engagement-policy";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type SocialReplyStatus =
  | "pending_review"
  | "publishing"
  | "posted"
  | "dismissed"
  | "failed";

export type SocialReplyRow = {
  id: string;
  business_id: string;
  meta_connection_id: string | null;
  platform: "facebook" | "instagram";
  kind: "comment" | "review";
  external_id: string;
  parent_id: string | null;
  author_id: string | null;
  author_name: string | null;
  body: string;
  rating: number | null;
  recommendation: string | null;
  draft_text: string;
  classification: string;
  classification_reason: string;
  status: SocialReplyStatus;
  auto_posted: boolean;
  graph_reply_id: string | null;
  last_error: string | null;
  published_at: string | null;
  /** Null until the Graph reply call is about to start. */
  send_started_at?: string | null;
  created_at: string;
  updated_at: string;
};

export type NewSocialEngagement = {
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
};

function isUniqueViolation(error: { code?: string; message?: string }): boolean {
  return error.code === "23505" || /duplicate key/i.test(error.message ?? "");
}

/**
 * Owner switch for posting simple praise without approval.
 * Fails closed: a missing row, a read error, or any value other than
 * true stays draft-only. // pragma: allowlist secret
 */
export async function isSocialReplyAutoPositive(
  businessId: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("businesses")
    .select("social_reply_auto_positive")
    .eq("id", businessId)
    .maybeSingle();
  if (error || !data) return false;
  return (data as { social_reply_auto_positive?: unknown }).social_reply_auto_positive === true; // pragma: allowlist secret
}

export async function updateSocialReplyAutoPositive(
  businessId: string,
  enabled: boolean,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("businesses")
    .update({ social_reply_auto_positive: enabled })
    .eq("id", businessId);
  if (error) throw new Error(`updateSocialReplyAutoPositive: ${error.message}`);
}

export async function readBusinessName(
  businessId: string,
  client?: SupabaseClient
): Promise<string | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("businesses")
    .select("name")
    .eq("id", businessId)
    .maybeSingle();
  if (error || !data) return null;
  const name = (data as { name?: unknown }).name;
  return typeof name === "string" && name.trim().length > 0 ? name.trim() : null;
}

async function findByExternalId(
  db: SupabaseClient,
  input: NewSocialEngagement
): Promise<SocialReplyRow | null> {
  const { data, error } = await db
    .from("social_engagement_replies")
    .select()
    .eq("business_id", input.businessId)
    .eq("platform", input.platform)
    .eq("kind", input.kind)
    .eq("external_id", input.externalId)
    .maybeSingle();
  if (error) throw new Error(`insertSocialEngagementReply: ${error.message}`);
  return (data as SocialReplyRow | null) ?? null;
}

/**
 * Insert a draft. A unique violation reads the existing row and reports
 * duplicate so a webhook redelivery cannot post a second reply.
 */
export async function insertSocialEngagementReply(
  input: NewSocialEngagement,
  client?: SupabaseClient
): Promise<{ row: SocialReplyRow; duplicate: boolean }> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("social_engagement_replies")
    .insert({
      business_id: input.businessId,
      meta_connection_id: input.connectionId,
      platform: input.platform,
      kind: input.kind,
      external_id: input.externalId,
      parent_id: input.parentId,
      author_id: input.authorId,
      author_name: input.authorName,
      body: input.body,
      rating: input.rating,
      recommendation: input.recommendation,
      draft_text: input.draftText,
      classification: input.classification,
      classification_reason: input.classificationReason,
      status: "pending_review",
      auto_posted: false
    })
    .select()
    .single();
  if (error) {
    if (isUniqueViolation(error)) {
      const existing = await findByExternalId(db, input);
      if (!existing) {
        throw new Error("insertSocialEngagementReply: duplicate but row missing");
      }
      return { row: existing, duplicate: true }; // pragma: allowlist secret
    }
    throw new Error(`insertSocialEngagementReply: ${error.message}`);
  }
  return { row: data as SocialReplyRow, duplicate: false };
}

export async function getSocialEngagementReply(
  businessId: string,
  id: string,
  client?: SupabaseClient
): Promise<SocialReplyRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("social_engagement_replies")
    .select()
    .eq("id", id)
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(`getSocialEngagementReply: ${error.message}`);
  return (data as SocialReplyRow | null) ?? null;
}

export async function listPendingSocialReplies(
  businessId: string,
  client?: SupabaseClient
): Promise<SocialReplyRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("social_engagement_replies")
    .select()
    .eq("business_id", businessId)
    .in("status", ["pending_review", "failed"])
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) throw new Error(`listPendingSocialReplies: ${error.message}`);
  return (data ?? []) as SocialReplyRow[];
}

/** Claim a pending row. Zero rows means someone else already claimed it. */
export async function claimSocialEngagementReply(
  businessId: string,
  id: string,
  client?: SupabaseClient
): Promise<SocialReplyRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("social_engagement_replies")
    .update({ status: "publishing", send_started_at: null })
    .eq("id", id)
    .eq("business_id", businessId)
    .in("status", ["pending_review", "failed"])
    .is("graph_reply_id", null)
    .select()
    .maybeSingle();
  if (error) throw new Error(`claimSocialEngagementReply: ${error.message}`);
  return (data as SocialReplyRow | null) ?? null;
}

export async function markSocialEngagementPosted(
  businessId: string,
  id: string,
  graphReplyId: string | null,
  autoPosted: boolean,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("social_engagement_replies")
    .update({
      status: "posted",
      graph_reply_id: graphReplyId,
      auto_posted: autoPosted,
      published_at: new Date().toISOString(),
      last_error: null
    })
    .eq("id", id)
    .eq("business_id", businessId)
    .eq("status", "publishing")
    .select()
    .maybeSingle();
  if (error) throw new Error(`markSocialEngagementPosted: ${error.message}`);
  if (!data) throw new Error("markSocialEngagementPosted: not claimed");
}

export async function releaseSocialEngagementClaim(
  businessId: string,
  id: string,
  lastError: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("social_engagement_replies")
    .update({
      status: "pending_review",
      last_error: lastError,
      auto_posted: false,
      send_started_at: null
    })
    .eq("id", id)
    .eq("business_id", businessId)
    .eq("status", "publishing")
    .select()
    .maybeSingle();
  if (error) throw new Error(`releaseSocialEngagementClaim: ${error.message}`);
  if (!data) throw new Error("releaseSocialEngagementClaim: not publishing");
}

/**
 * A publish that crashed after the claim, and never stored a Graph id,
 * can be returned to the queue once it is old enough to retry.
 */
export async function reclaimStaleSocialEngagement(
  businessId: string,
  id: string,
  olderThanIso: string,
  client?: SupabaseClient
): Promise<SocialReplyRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("social_engagement_replies")
    .update({ status: "pending_review" })
    .eq("id", id)
    .eq("business_id", businessId)
    .eq("status", "publishing")
    .is("graph_reply_id", null)
    .is("send_started_at", null)
    .lt("updated_at", olderThanIso)
    .select()
    .maybeSingle();
  if (error) throw new Error(`reclaimStaleSocialEngagement: ${error.message}`);
  return (data as SocialReplyRow | null) ?? null;
}

export async function dismissSocialEngagementReply(
  businessId: string,
  id: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("social_engagement_replies")
    .update({ status: "dismissed" })
    .eq("id", id)
    .eq("business_id", businessId)
    .in("status", ["pending_review", "failed"])
    .select()
    .maybeSingle();
  if (error) throw new Error(`dismissSocialEngagementReply: ${error.message}`);
  return data !== null;
}

export async function updateSocialEngagementDraft(
  businessId: string,
  id: string,
  draftText: string,
  client?: SupabaseClient
): Promise<SocialReplyRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("social_engagement_replies")
    .update({ draft_text: draftText })
    .eq("id", id)
    .eq("business_id", businessId)
    .in("status", ["pending_review", "failed"])
    .select()
    .maybeSingle();
  if (error) throw new Error(`updateSocialEngagementDraft: ${error.message}`);
  return (data as SocialReplyRow | null) ?? null;
}

export const UNCERTAIN_SOCIAL_SEND_ERROR =
  "The send may have reached Meta. Confirm the reply is not already on the post before trying again.";

async function throwOnUpdateError(
  result: PromiseLike<{ error: { message: string } | null }>,
  label: string
): Promise<void> {
  const { error } = await result;
  if (error) throw new Error(`${label}: ${error.message}`);
}

/**
 * Bring crashed publishes back into the owner queue. A send that never
 * started can be tried again. A send that started, with no stored Graph
 * id, becomes failed so a person confirms before another post.
 */
export async function recoverStuckSocialReplies(
  businessId: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const olderThan = new Date(Date.now() - SOCIAL_REPLY_PUBLISH_STALE_MS).toISOString();
  await throwOnUpdateError(
    db
      .from("social_engagement_replies")
      .update({ status: "posted" })
      .eq("business_id", businessId)
      .eq("status", "publishing")
      .not("graph_reply_id", "is", null),
    "recoverStuckSocialReplies(posted)"
  );
  await throwOnUpdateError(
    db
      .from("social_engagement_replies")
      .update({ status: "failed", last_error: UNCERTAIN_SOCIAL_SEND_ERROR })
      .eq("business_id", businessId)
      .eq("status", "publishing")
      .not("send_started_at", "is", null)
      .is("graph_reply_id", null)
      .lt("updated_at", olderThan),
    "recoverStuckSocialReplies(uncertain)"
  );
  await throwOnUpdateError(
    db
      .from("social_engagement_replies")
      .update({ status: "pending_review" })
      .eq("business_id", businessId)
      .eq("status", "publishing")
      .is("send_started_at", null)
      .is("graph_reply_id", null)
      .lt("updated_at", olderThan),
    "recoverStuckSocialReplies(retry)"
  );
}

/** Pending drafts plus failed sends the owner still has to decide. */
export async function listSocialReplyQueue(
  businessId: string,
  client?: SupabaseClient
): Promise<SocialReplyRow[]> {
  await recoverStuckSocialReplies(businessId, client);
  return listPendingSocialReplies(businessId, client);
}

export async function markSocialEngagementSendStarted(
  businessId: string,
  id: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("social_engagement_replies")
    .update({ send_started_at: new Date().toISOString() })
    .eq("id", id)
    .eq("business_id", businessId)
    .eq("status", "publishing")
    .is("send_started_at", null)
    .select()
    .maybeSingle();
  if (error) throw new Error(`markSocialEngagementSendStarted: ${error.message}`);
  if (!data) throw new Error("markSocialEngagementSendStarted: not claimed");
}

export async function holdUncertainSocialEngagement(
  businessId: string,
  id: string,
  lastError: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("social_engagement_replies")
    .update({ status: "failed", last_error: lastError })
    .eq("id", id)
    .eq("business_id", businessId)
    .eq("status", "publishing")
    .select()
    .maybeSingle();
  if (error) throw new Error(`holdUncertainSocialEngagement: ${error.message}`);
  if (!data) throw new Error("holdUncertainSocialEngagement: not publishing");
}

export async function rememberSocialEngagementGraphId(
  businessId: string,
  id: string,
  graphReplyId: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("social_engagement_replies")
    .update({
      status: "posted",
      graph_reply_id: graphReplyId,
      published_at: new Date().toISOString(),
      last_error: null
    })
    .eq("id", id)
    .eq("business_id", businessId)
    .select()
    .maybeSingle();
  if (error) throw new Error(`rememberSocialEngagementGraphId: ${error.message}`);
  if (!data) throw new Error("rememberSocialEngagementGraphId: missing");
}

/**
 * Whether an enabled flow will post a public reply on this comment surface.
 * A read error answers yes, so auto-post does not race that flow.
 */
export async function businessHasPublicCommentReplyFlow(
  businessId: string,
  platform: "facebook" | "instagram",
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const source = platform === "instagram" ? "instagram_comment" : "facebook_comment";
  const { data, error } = await db
    .from("ai_flows")
    .select("definition")
    .eq("business_id", businessId)
    .eq("enabled", true); // pragma: allowlist secret
  if (error || !data) return true; // pragma: allowlist secret
  for (const row of data as { definition?: unknown }[]) {
    if (definitionPostsPublicCommentReply(row.definition, source)) return true; // pragma: allowlist secret
  }
  return false;
}
