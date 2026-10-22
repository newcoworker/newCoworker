/**
 * Plan and apply a one-time stagger of published blog posts onto Instagram
 * and Facebook. The CLI is scripts/oneshot/stagger-hq-blog-social.ts.
 *
 * Idempotent. A row already keyed by blog slug + platform is left alone.
 * Legacy Instagram rows (inserted before blog_slug existed) match the
 * featured-image URL, then the excerpt caption the old cross-post wrote.
 */

import { SOCIAL_CAPTION_MAX_LENGTH } from "@/lib/social/db";
import { siteUrl } from "@/lib/marketing/site-url";
import { blogImagePublicUrl } from "./shared";

const BLOG_SOCIAL_PLATFORMS = ["instagram", "facebook"] as const;
type BlogSocialPlatform = (typeof BLOG_SOCIAL_PLATFORMS)[number];

/**
 * First slot: 10:00 America/Phoenix. Phoenix is UTC-7 all year, so the
 * instant is 17:00 UTC. Instagram and Facebook for the same post share it.
 * The next post is one day later.
 */
const BLOG_SOCIAL_STAGGER_START_ISO = "2026-10-14T17:00:00.000Z";

const DAY_MS = 24 * 60 * 60 * 1000;

function staggerPublishAt(dayIndex: number): string {
  return new Date(Date.parse(BLOG_SOCIAL_STAGGER_START_ISO) + dayIndex * DAY_MS).toISOString();
}

function blogSocialPostUrl(slug: string): string {
  return siteUrl(`/blog/${slug}`);
}

/**
 * Excerpt, a blank line, then the post URL, cut to the caption ceiling.
 * The URL is kept whole when it fits. A URL that is itself over the ceiling
 * is cut, because the column cannot hold more than that.
 */
export function buildCrossPostCaption(excerpt: string, postUrl: string): string {
  const url = postUrl.trim();
  const joiner = "\n\n";
  const room = SOCIAL_CAPTION_MAX_LENGTH - url.length - joiner.length;
  if (room < 1) return url.slice(0, SOCIAL_CAPTION_MAX_LENGTH);
  const body = excerpt.trim().slice(0, room).trimEnd();
  if (!body) return url;
  return `${body}${joiner}${url}`;
}

type BackfillBlogPost = {
  id: string;
  slug: string;
  title: string;
  excerpt: string;
  featured_image_path: string | null;
  featured_image_alt: string | null;
  published_at: string | null;
};

type BackfillSocialRow = {
  id: string;
  platform: BlogSocialPlatform;
  blog_slug: string | null;
  caption: string;
  media_url: string;
};

type PlannedSocialInsert = {
  platform: BlogSocialPlatform;
  blog_slug: string;
  caption: string;
  media_url: string;
  status: "scheduled";
  publish_at: string;
};

type PlannedSlugStamp = {
  socialPostId: string;
  blog_slug: string;
};

type ReservedSlot = {
  slug: string;
  publish_at: string;
};

type BlogSocialPlan = {
  missingImages: string[];
  reservedSlots: ReservedSlot[];
  stamps: PlannedSlugStamp[];
  inserts: PlannedSocialInsert[];
};

function publishMs(publishedAt: string | null): number {
  return publishedAt ? Date.parse(publishedAt) : Number.POSITIVE_INFINITY;
}

function byPublishOrder(a: BackfillBlogPost, b: BackfillBlogPost): number {
  const aMs = publishMs(a.published_at);
  const bMs = publishMs(b.published_at);
  if (aMs !== bMs) return aMs - bMs;
  return a.slug.localeCompare(b.slug);
}

function captionMatches(caption: string, excerpt: string): boolean {
  if (caption === excerpt) return true;
  return (
    excerpt.length > SOCIAL_CAPTION_MAX_LENGTH &&
    caption === excerpt.slice(0, SOCIAL_CAPTION_MAX_LENGTH)
  );
}

function findExisting(
  platform: BlogSocialPlatform,
  post: BackfillBlogPost & { featured_image_path: string },
  rows: BackfillSocialRow[],
  claimed: Set<string>
): BackfillSocialRow | undefined {
  const keyed = rows.find(
    (row) => !claimed.has(row.id) && row.platform === platform && row.blog_slug === post.slug
  );
  if (keyed) return keyed;
  // Facebook has no legacy rows. Only Instagram cross-posts predate blog_slug.
  if (platform !== "instagram") return undefined;
  const legacy = rows.filter(
    (row) => !claimed.has(row.id) && row.platform === "instagram" && row.blog_slug === null
  );
  const needle = `/${post.featured_image_path}`;
  const byMedia = legacy.find((row) => row.media_url.includes(needle));
  if (byMedia) return byMedia;
  return legacy.find((row) => captionMatches(row.caption, post.excerpt));
}

function planBlogSocialBackfill(
  posts: BackfillBlogPost[],
  existing: BackfillSocialRow[]
): BlogSocialPlan {
  const missingImages: string[] = [];
  const reservedSlots: ReservedSlot[] = [];
  const stamps: PlannedSlugStamp[] = [];
  const inserts: PlannedSocialInsert[] = [];
  const claimed = new Set<string>();
  let day = 0;
  for (const post of [...posts].sort(byPublishOrder)) {
    const path = post.featured_image_path;
    // Apply generates an image for a post that has none, then plans again.
    // Reserving the day here keeps later publish_at values identical in the
    // dry-run and in that second plan. A path whose public URL cannot be
    // built is not generated, so it does not take a slot.
    if (!path) {
      missingImages.push(post.slug);
      reservedSlots.push({ slug: post.slug, publish_at: staggerPublishAt(day) });
      day += 1;
      continue;
    }
    const mediaUrl = blogImagePublicUrl(path);
    if (!mediaUrl) {
      missingImages.push(post.slug);
      continue;
    }
    const publishAt = staggerPublishAt(day);
    day += 1;
    const caption = buildCrossPostCaption(post.excerpt, blogSocialPostUrl(post.slug));
    for (const platform of BLOG_SOCIAL_PLATFORMS) {
      const found = findExisting(platform, { ...post, featured_image_path: path }, existing, claimed);
      if (found) {
        claimed.add(found.id);
        if (found.blog_slug === null) {
          stamps.push({ socialPostId: found.id, blog_slug: post.slug });
        }
        continue;
      }
      inserts.push({
        platform,
        blog_slug: post.slug,
        caption,
        media_url: mediaUrl,
        status: "scheduled",
        publish_at: publishAt
      });
    }
  }
  return { missingImages, reservedSlots, stamps, inserts };
}

type BlogSocialBackfillDeps = {
  loadSettings: () => Promise<{
    instagram_business_id: string | null;
    facebook_page_publish_enabled: boolean;
  }>;
  /**
   * The target business's Post to Instagram switch. Off: plan and apply
   * skip new Instagram inserts. Existing rows are not updated or deleted.
   * The global master switch does not block these inserts: a scheduled
   * row waits until that switch is on, matching Facebook.
   */
  instagramPublishEnabled: (businessId: string) => Promise<boolean>;
  /**
   * The target business's Post to Facebook switch. Off: plan and apply
   * skip new Facebook inserts. Existing rows are not updated or deleted.
   */
  facebookPublishEnabled: (businessId: string) => Promise<boolean>;
  listPosts: () => Promise<BackfillBlogPost[]>;
  listSocial: (businessId: string) => Promise<BackfillSocialRow[]>;
  generateImage: (post: { title: string; excerpt: string }) => Promise<string>;
  saveImage: (postId: string, path: string, alt: string) => Promise<void>;
  stampSlug: (businessId: string, socialPostId: string, blogSlug: string) => Promise<void>;
  insertSocial: (businessId: string, row: PlannedSocialInsert) => Promise<void>;
};

type BlogSocialBackfillResult = BlogSocialPlan & {
  businessId: string;
  facebookGateEnabled: boolean;
  /** The target business's Post to Instagram switch. */
  instagramPublishEnabled: boolean;
  /** The target business's Post to Facebook switch. */
  facebookPublishEnabled: boolean;
  imagesGenerated: string[];
  wrote: boolean;
};

function requirePublicImageOrigin(): void {
  const base = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").trim().replace(/\/$/, "");
  if (!base.startsWith("https://")) {
    throw new Error(
      "NEXT_PUBLIC_SUPABASE_URL must be an https origin so featured images are public URLs Meta can download."
    );
  }
}

function imageAlt(post: BackfillBlogPost): string {
  const existing = post.featured_image_alt?.trim();
  return existing ? existing : post.title;
}

/**
 * Dry-run by default (`apply` false): no image generation and no writes.
 * Apply generates a featured image for each published post that lacks one,
 * stamps blog_slug onto matched legacy rows, then inserts the missing
 * slug+platform pairs.
 */
export async function runBlogSocialBackfill(
  apply: boolean,
  deps: BlogSocialBackfillDeps
): Promise<BlogSocialBackfillResult> {
  requirePublicImageOrigin();
  const settings = await deps.loadSettings();
  if (!settings.instagram_business_id) {
    throw new Error(
      "blog_settings.instagram_business_id is not set, so there is no business to schedule."
    );
  }
  const businessId = settings.instagram_business_id;
  const businessInstagram = await deps.instagramPublishEnabled(businessId);
  const businessFacebook = await deps.facebookPublishEnabled(businessId);
  let posts = await deps.listPosts();
  const imagesGenerated: string[] = [];
  const needsImage = posts.filter((post) => !post.featured_image_path);
  if (apply) {
    for (const post of needsImage) {
      const path = await deps.generateImage({ title: post.title, excerpt: post.excerpt });
      await deps.saveImage(post.id, path, imageAlt(post));
      imagesGenerated.push(post.slug);
    }
    if (needsImage.length > 0) posts = await deps.listPosts();
  }
  const existing = await deps.listSocial(businessId);
  const plan = planBlogSocialBackfill(posts, existing);
  // Off does not touch rows already stored. It only withholds new inserts
  // for the network whose switch is off, the same way a later sweep would
  // leave those rows scheduled.
  const inserts = plan.inserts.filter((row) =>
    row.platform === "instagram" ? businessInstagram : businessFacebook
  );
  if (apply) {
    for (const stamp of plan.stamps) {
      await deps.stampSlug(businessId, stamp.socialPostId, stamp.blog_slug);
    }
    for (const row of inserts) {
      await deps.insertSocial(businessId, row);
    }
  }
  const wrote =
    apply && (imagesGenerated.length > 0 || plan.stamps.length > 0 || inserts.length > 0);
  return {
    ...plan,
    inserts,
    businessId,
    facebookGateEnabled: settings.facebook_page_publish_enabled,
    instagramPublishEnabled: businessInstagram,
    facebookPublishEnabled: businessFacebook,
    imagesGenerated,
    wrote
  };
}
