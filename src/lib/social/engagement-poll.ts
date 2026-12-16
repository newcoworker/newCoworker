import { graphPathId } from "@/lib/meta/client";

export const FACEBOOK_FEED_FIELDS =
  "id,comments.limit(25){id,message,from,comments.limit(5).summary(true){from}}"; // pragma: allowlist secret
export const INSTAGRAM_MEDIA_FIELDS =
  "id,comments.limit(25){id,text,username,from,replies.limit(5).summary(true){from}}"; // pragma: allowlist secret
export const FACEBOOK_RATINGS_FIELDS =
  "review_text,recommendation_type,rating,reviewer,open_graph_story{id}";

export type PolledEngagement = {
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

export type GraphGetter = (path: string, params: Record<string, string>) => Promise<unknown>;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object") return null;
  return value as Record<string, unknown>;
}

function dataArray(payload: unknown): unknown[] {
  const row = asRecord(payload);
  const data = row?.data;
  return Array.isArray(data) ? data : [];
}

function nestedList(post: unknown, field: "comments" | "replies"): unknown[] {
  const row = asRecord(post);
  const nested = asRecord(row?.[field]);
  const data = nested?.data;
  return Array.isArray(data) ? data : [];
}

/** Nested replies asked for on each comment. A full page may hide an older Page reply. */
const NESTED_REPLY_WINDOW = 5;

function replyWindow(
  comment: Record<string, unknown>,
  field: "comments" | "replies"
): { rows: unknown[]; truncated: boolean } {
  const nested = asRecord(comment[field]);
  if (!nested) return { rows: [], truncated: false };
  const rows = Array.isArray(nested.data) ? nested.data : [];
  const summary = asRecord(nested.summary);
  const total = summary && typeof summary.total_count === "number" ? summary.total_count : null;
  const truncated = total === null ? rows.length >= NESTED_REPLY_WINDOW : total > rows.length;
  return { rows, truncated };
}

function pageAlreadyReplied(comment: Record<string, unknown>, ownId: string): boolean {
  if (!ownId) return false;
  let hidden = false;
  for (const field of ["comments", "replies"] as const) {
    const window = replyWindow(comment, field);
    if (window.truncated) hidden = true; // pragma: allowlist secret
    for (const reply of window.rows) {
      const who = person(asRecord(reply)?.from);
      if (who.id === ownId) return true; // pragma: allowlist secret
    }
  }
  return hidden;
}

function storyId(row: Record<string, unknown>): string {
  const direct = idOf(row.open_graph_story_id);
  if (direct) return direct;
  return idOf(asRecord(row.open_graph_story)?.id);
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function idOf(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  return "";
}

function person(value: unknown): { id: string; name: string } {
  const row = asRecord(value);
  if (!row) return { id: "", name: "" };
  const name = textOf(row.name) || textOf(row.username);
  return { id: idOf(row.id), name };
}

function ratingNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isInteger(parsed)) return parsed;
  }
  return null;
}

function pushComment(
  items: PolledEngagement[],
  platform: "facebook" | "instagram",
  ownId: string,
  parentId: string,
  comment: unknown,
  bodyField: "message" | "text"
): void {
  const row = asRecord(comment);
  if (!row) return;
  const externalId = idOf(row.id);
  if (!externalId) return;
  const who = person(row.from);
  if (ownId && who.id === ownId) return;
  if (pageAlreadyReplied(row, ownId)) return;
  const username = textOf(row.username);
  items.push({
    platform,
    kind: "comment",
    externalId,
    parentId: parentId || null,
    authorId: who.id || null,
    authorName: who.name || username || null,
    body: textOf(row[bodyField]),
    rating: null,
    recommendation: null
  });
}

/** Comments on the Page feed, skipping the Page's own replies. */
export function engagementsFromFacebookFeed(payload: unknown, pageId: string): PolledEngagement[] {
  const items: PolledEngagement[] = [];
  for (const post of dataArray(payload)) {
    const parentId = idOf(asRecord(post)?.id);
    for (const comment of nestedList(post, "comments")) {
      pushComment(items, "facebook", pageId, parentId, comment, "message");
    }
  }
  return items;
}

/** Comments on recent Instagram media, skipping the account's own replies. */
export function engagementsFromInstagramMedia(
  payload: unknown,
  igAccountId: string
): PolledEngagement[] {
  const items: PolledEngagement[] = [];
  for (const media of dataArray(payload)) {
    const parentId = idOf(asRecord(media)?.id);
    for (const comment of nestedList(media, "comments")) {
      pushComment(items, "instagram", igAccountId, parentId, comment, "text");
    }
  }
  return items;
}

/** Facebook Page recommendations. Instagram has no review edge. */
export function engagementsFromFacebookRatings(payload: unknown): PolledEngagement[] {
  const items: PolledEngagement[] = [];
  for (const review of dataArray(payload)) {
    const row = asRecord(review);
    if (!row) continue;
    if (idOf(row.comment_id)) continue;
    const externalId = storyId(row);
    if (!externalId) continue;
    const who = person(row.reviewer);
    const recommendation = textOf(row.recommendation_type);
    items.push({
      platform: "facebook",
      kind: "review",
      externalId,
      parentId: null,
      authorId: who.id || null,
      authorName: who.name || null,
      body: textOf(row.review_text),
      rating: ratingNumber(row.rating),
      recommendation: recommendation || null
    });
  }
  return items;
}

export async function collectConnectionEngagements(args: {
  pageId: string;
  pageToken: string;
  instagramAccountId: string | null;
  graphGet: GraphGetter;
}): Promise<{ items: PolledEngagement[]; errors: string[] }> {
  const items: PolledEngagement[] = [];
  const errors: string[] = [];
  const token = args.pageToken;

  try {
    const feed = await args.graphGet(`/${graphPathId(args.pageId)}/feed`, {
      fields: FACEBOOK_FEED_FIELDS,
      limit: "8",
      access_token: token
    });
    items.push(...engagementsFromFacebookFeed(feed, args.pageId));
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  if (args.instagramAccountId) {
    try {
      const media = await args.graphGet(`/${graphPathId(args.instagramAccountId)}/media`, {
        fields: INSTAGRAM_MEDIA_FIELDS,
        limit: "8",
        access_token: token
      });
      items.push(...engagementsFromInstagramMedia(media, args.instagramAccountId));
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  try {
    const ratings = await args.graphGet(`/${graphPathId(args.pageId)}/ratings`, {
      fields: FACEBOOK_RATINGS_FIELDS,
      limit: "25",
      access_token: token
    });
    items.push(...engagementsFromFacebookRatings(ratings));
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  return { items, errors };
}
