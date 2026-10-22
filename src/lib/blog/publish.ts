/**
 * Blog publish pipeline, the engine behind the 5-minute blog-publish-sweep
 * (pg_cron → Edge → /api/internal/blog-publish-sweep → here) and the admin
 * "Publish now" button.
 *
 * One publish:
 *   1. (Sweep only) promote a due `scheduled` post to `published` via a
 *      guarded transition, an admin edit racing the sweep wins cleanly.
 *   2. Fan out side effects, each independently best-effort:
 *      - Email every active blog subscriber (Resend), locale-aware copy
 *        with a tokenized one-click unsubscribe.
 *      - Cross-post to Instagram when the master switch
 *        `instagram_page_publish_enabled` is on AND the designated
 *        business's Post to Instagram setting is on: insert a post into
 *        that business's Marketing composer (`social_posts`) with the
 *        featured image and the post's EXCERPT as the caption (no link,
 *        links aren't clickable in IG captions). Draft by default; the
 *        `instagram_publish_immediately` toggle schedules it now instead,
 *        and the existing social-post-sweep publishes it. Either switch
 *        off skips the Instagram row. The draft-vs-immediate choice is
 *        unchanged when the row is queued.
 *      - Cross-post to Facebook when the master switch
 *        `facebook_page_publish_enabled` is on AND the designated
 *        business's Post to Facebook setting is on: a second social_posts
 *        row (platform facebook) whose caption is the excerpt plus the
 *        post URL. The same draft-vs-immediate switch applies. A failure
 *        here does not undo the Instagram row. Either switch off skips
 *        the Facebook row.
 *      - Ping IndexNow so Bing (and therefore ChatGPT search) can index the
 *        post today instead of on its own recrawl schedule.
 *
 * Side-effect failures never un-publish the post, they are logged and
 * reported in the sweep summary.
 */

import { logger } from "@/lib/logger";
import { sendOwnerEmail } from "@/lib/email/client";
import { buildBlogNewPostEmail } from "@/lib/email/templates/blog-new-post";
import { submitToIndexNow } from "@/lib/marketing/indexnow";
import { isFacebookPublishEnabled, isInstagramPublishEnabled } from "@/lib/db/businesses";
import { insertSocialPost, SOCIAL_CAPTION_MAX_LENGTH } from "@/lib/social/db";
import { siteUrl as canonicalSiteUrl } from "@/lib/marketing/site-url";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { buildCrossPostCaption } from "./social-backfill";
import {
  blogImagePublicUrl,
  getBlogSettings,
  listActiveBlogSubscribers,
  listDueScheduledBlogPosts,
  transitionBlogPost,
  type BlogPostRow
} from "./db";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type BlogPublishDeps = {
  client?: SupabaseClient;
  /** Injectable collaborators (tests). */
  loadSettings?: typeof getBlogSettings;
  loadSubscribers?: typeof listActiveBlogSubscribers;
  sendEmail?: typeof sendOwnerEmail;
  insertSocial?: typeof insertSocialPost;
  submitIndexNow?: typeof submitToIndexNow;
  /**
   * The designated cross-post business's Post to Instagram switch.
   * Production reads `businesses.instagram_publish_enabled` (fail closed).
   */
  instagramPublishEnabledForBusiness?: (
    businessId: string,
    client?: SupabaseClient
  ) => Promise<boolean>;
  /**
   * The designated cross-post business's Post to Facebook switch.
   * Production reads `businesses.facebook_publish_enabled` (fail closed).
   */
  facebookPublishEnabledForBusiness?: (
    businessId: string,
    client?: SupabaseClient
  ) => Promise<boolean>;
  now?: () => Date;
};

export type BlogPublishFanOut = {
  emailed: number;
  emailErrors: number;
  crossPosted: boolean;
  facebookCrossPosted: boolean;
  indexNowSubmitted: boolean;
};

function appBaseUrl(): string {
  return (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
}

/**
 * The subscriber-facing copy for a locale: Spanish subscribers get the
 * translated fields when the post carries them, English otherwise.
 */
export function postCopyForLocale(
  post: Pick<
    BlogPostRow,
    "title" | "excerpt" | "content" | "title_es" | "excerpt_es" | "content_es"
  >,
  locale: "en" | "es"
): { title: string; excerpt: string; content: string; locale: "en" | "es" } {
  if (locale === "es" && post.title_es) {
    return {
      title: post.title_es,
      excerpt: post.excerpt_es ?? post.excerpt,
      content: post.content_es ?? post.content,
      locale: "es"
    };
  }
  return { title: post.title, excerpt: post.excerpt, content: post.content, locale: "en" };
}

/**
 * Run the on-publish side effects for a post that JUST became published.
 * Never throws: each channel degrades independently with a logged warning.
 */
export async function runBlogPublishSideEffects(
  post: BlogPostRow,
  deps: BlogPublishDeps = {}
): Promise<BlogPublishFanOut> {
  /* c8 ignore start -- production defaults; tests inject */
  const db = deps.client ?? (await createSupabaseServiceClient());
  const loadSettings = deps.loadSettings ?? getBlogSettings;
  const loadSubscribers = deps.loadSubscribers ?? listActiveBlogSubscribers;
  const sendEmail = deps.sendEmail ?? sendOwnerEmail;
  const insertSocial = deps.insertSocial ?? insertSocialPost;
  const submitIndexNow = deps.submitIndexNow ?? submitToIndexNow;
  const instagramPublishEnabledForBusiness =
    deps.instagramPublishEnabledForBusiness ?? isInstagramPublishEnabled;
  const facebookPublishEnabledForBusiness =
    deps.facebookPublishEnabledForBusiness ?? isFacebookPublishEnabled;
  const now = deps.now ?? (() => new Date());
  /* c8 ignore stop */

  const result: BlogPublishFanOut = {
    emailed: 0,
    emailErrors: 0,
    crossPosted: false,
    facebookCrossPosted: false,
    indexNowSubmitted: false
  };
  const siteUrl = appBaseUrl();

  // --- Subscriber email fan-out -------------------------------------------
  const resendKey = (process.env.RESEND_API_KEY ?? "").trim();
  if (!resendKey) {
    logger.warn("blog-publish: RESEND_API_KEY unset, skipping subscriber email", {
      postId: post.id
    });
  } else {
    let subscribers: Awaited<ReturnType<typeof loadSubscribers>> = [];
    try {
      subscribers = await loadSubscribers(db);
    } catch (err) {
      result.emailErrors += 1;
      logger.warn("blog-publish: loading subscribers failed", {
        postId: post.id,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    for (const subscriber of subscribers) {
      try {
        const copy = postCopyForLocale(post, subscriber.locale);
        // Carry the subscriber's locale so the unsubscribe result page can
        // land on the /es mirror for Spanish readers.
        const unsubscribeUrl =
          `${siteUrl}/api/blog/unsubscribe?token=${encodeURIComponent(
            subscriber.unsubscribe_token
          )}` + (copy.locale === "es" ? "&locale=es" : "");
        const email = buildBlogNewPostEmail({
          title: copy.title,
          excerpt: copy.excerpt,
          content: copy.content,
          slug: post.slug,
          recipientEmail: subscriber.email,
          siteUrl,
          locale: copy.locale,
          unsubscribeUrl
        });
        await sendEmail(resendKey, subscriber.email, email.subject, {
          text: email.text,
          html: email.html,
          unsubscribeUrl
        });
        result.emailed += 1;
      } catch (err) {
        result.emailErrors += 1;
        logger.warn("blog-publish: subscriber email failed", {
          postId: post.id,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
  }

  // --- Instagram and Facebook cross-post -----------------------------------
  // Each insert is its own try: a Facebook failure must not drop the
  // Instagram row, and the other way around.
  try {
    const settings = await loadSettings(db);
    const mediaUrl = blogImagePublicUrl(post.featured_image_path);
    if (!settings.instagram_business_id) {
      logger.info("blog-publish: no Instagram cross-post business designated", {
        postId: post.id
      });
    } else if (!mediaUrl) {
      // Feed posts require an image. A post without one skips both networks.
      logger.info("blog-publish: post has no featured image, skipping cross-post", {
        postId: post.id
      });
    } else {
      const timing = settings.instagram_publish_immediately
        ? { status: "scheduled" as const, publish_at: now().toISOString() }
        : { status: "draft" as const };
      const igCaption = post.excerpt.slice(0, SOCIAL_CAPTION_MAX_LENGTH);
      if (settings.instagram_page_publish_enabled) {
        let businessAllowsInstagram = false;
        try {
          businessAllowsInstagram = await instagramPublishEnabledForBusiness(
            settings.instagram_business_id,
            db
          );
        } catch (err) {
          logger.warn(
            "blog-publish: Instagram publish setting unreadable, skipping Instagram cross-post",
            {
              postId: post.id,
              businessId: settings.instagram_business_id,
              error: err instanceof Error ? err.message : String(err)
            }
          );
        }
        if (businessAllowsInstagram) {
          try {
            await insertSocial(
              {
                business_id: settings.instagram_business_id,
                caption: igCaption,
                media_url: mediaUrl,
                platform: "instagram",
                blog_slug: post.slug,
                ...timing
              },
              db
            );
            result.crossPosted = true;
          } catch (err) {
            logger.warn("blog-publish: Instagram cross-post failed", {
              postId: post.id,
              error: err instanceof Error ? err.message : String(err)
            });
          }
        }
      }
      if (settings.facebook_page_publish_enabled) {
        let businessAllowsFacebook = false;
        try {
          businessAllowsFacebook = await facebookPublishEnabledForBusiness(
            settings.instagram_business_id,
            db
          );
        } catch (err) {
          logger.warn(
            "blog-publish: Facebook publish setting unreadable, skipping Facebook cross-post",
            {
              postId: post.id,
              businessId: settings.instagram_business_id,
              error: err instanceof Error ? err.message : String(err)
            }
          );
        }
        if (businessAllowsFacebook) {
          try {
            await insertSocial(
              {
                business_id: settings.instagram_business_id,
                caption: buildCrossPostCaption(post.excerpt, canonicalSiteUrl(`/blog/${post.slug}`)),
                media_url: mediaUrl,
                platform: "facebook",
                blog_slug: post.slug,
                ...timing
              },
              db
            );
            result.facebookCrossPosted = true;
          } catch (err) {
            logger.warn("blog-publish: Facebook cross-post failed", {
              postId: post.id,
              error: err instanceof Error ? err.message : String(err)
            });
          }
        }
      }
    }
  } catch (err) {
    logger.warn("blog-publish: cross-post settings load failed", {
      postId: post.id,
      error: err instanceof Error ? err.message : String(err)
    });
  }

  // --- IndexNow ping --------------------------------------------------------
  // The post itself plus the index and sitemap, which both just changed.
  // submitToIndexNow swallows its own failures; the try/catch is belt and
  // braces so no future throw can un-report a publish that already happened.
  try {
    const outcome = await submitIndexNow([
      `${siteUrl}/blog/${post.slug}`,
      `${siteUrl}/blog`,
      `${siteUrl}/sitemap.xml`
    ]);
    result.indexNowSubmitted = outcome.status === "sent";
  } catch (err) {
    logger.warn("blog-publish: IndexNow ping failed", {
      postId: post.id,
      error: err instanceof Error ? err.message : String(err)
    });
  }

  return result;
}

export type BlogSweepResult = {
  published: number;
  emailed: number;
  emailErrors: number;
  crossPosted: number;
  facebookCrossPosted: number;
  indexNowSubmitted: number;
  errors: Array<{ postId: string; message: string }>;
};

/**
 * One sweep pass: flip due scheduled posts to published (guarded, a racing
 * admin edit wins) and fan out the side effects for each winner.
 */
export async function processBlogPublishSweep(
  deps: BlogPublishDeps = {}
): Promise<BlogSweepResult> {
  /* c8 ignore start -- production defaults; tests inject */
  const db = deps.client ?? (await createSupabaseServiceClient());
  const now = deps.now ?? (() => new Date());
  /* c8 ignore stop */

  const result: BlogSweepResult = {
    published: 0,
    emailed: 0,
    emailErrors: 0,
    crossPosted: 0,
    facebookCrossPosted: 0,
    indexNowSubmitted: 0,
    errors: []
  };
  const nowIso = now().toISOString();

  for (const post of await listDueScheduledBlogPosts(nowIso, db)) {
    try {
      const claimed = await transitionBlogPost(
        post.id,
        "scheduled",
        { status: "published", published_at: nowIso },
        db
      );
      if (!claimed) continue;
      result.published += 1;

      const fanOut = await runBlogPublishSideEffects(
        { ...post, status: "published", published_at: nowIso },
        { ...deps, client: db, now }
      );
      result.emailed += fanOut.emailed;
      result.emailErrors += fanOut.emailErrors;
      if (fanOut.crossPosted) result.crossPosted += 1;
      if (fanOut.facebookCrossPosted) result.facebookCrossPosted += 1;
      if (fanOut.indexNowSubmitted) result.indexNowSubmitted += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error("blog-publish-sweep: post pass failed", { postId: post.id, message });
      result.errors.push({ postId: post.id, message });
    }
  }

  return result;
}
