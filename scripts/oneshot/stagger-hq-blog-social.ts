#!/usr/bin/env tsx
/**
 * One-shot: stagger published platform blog posts onto Instagram and Facebook
 * for the business named by blog_settings.instagram_business_id.
 *
 * Dry-run by default. --apply generates a featured image for each published
 * post that lacks one, stamps blog_slug on matched legacy Instagram rows,
 * and inserts one scheduled Instagram row and one scheduled Facebook row
 * per post that does not already have that slug+platform pair.
 *
 * Captions are the excerpt, a blank line, and the public post URL.
 * publish_at is one post per day starting 2026-10-14 17:00 UTC (10:00
 * America/Phoenix). Instagram and Facebook for the same post share the slot.
 * A post with no featured image reserves that day in the dry-run. --apply
 * generates the image and writes the pair into the same slot.
 *
 * Does not flip facebook_page_publish_enabled,
 * instagram_page_publish_enabled, businesses.facebook_publish_enabled, or
 * businesses.instagram_publish_enabled, and does not update or delete
 * existing social_posts. A new Facebook row is inserted only when this
 * business's Post to Facebook setting is on. A new Instagram row is
 * inserted only when this business's Post to Instagram setting is on.
 * Existing Facebook rows stay scheduled until the Facebook master switch
 * is on, this business's Facebook setting is on, and the Page token grants
 * pages_manage_posts. Existing Instagram rows stay scheduled until the
 * Instagram master switch is on, this business's Instagram setting is on,
 * and the Page token grants instagram_content_publish.
 *
 * The runner lives in src/lib/blog/social-backfill.ts. Knip's production
 * graph does not follow scripts/, so that export is in the dead-export baseline.
 *
 * Usage (after this change is on main):
 *   set -a && source .env && set +a
 *   npx tsx scripts/oneshot/stagger-hq-blog-social.ts
 *   npx tsx scripts/oneshot/stagger-hq-blog-social.ts --apply
 */
import { loadEnv } from "../../debug/_shared.ts";
import { runBlogSocialBackfill } from "../../src/lib/blog/social-backfill.ts";
import { generateBlogImageWithAi } from "../../src/lib/blog/ai.ts";
import { getBlogSettings, patchBlogPost } from "../../src/lib/blog/db.ts";
import {
  isFacebookPublishEnabled,
  isInstagramPublishEnabled
} from "../../src/lib/db/businesses.ts";
import { insertSocialPost, patchSocialPost } from "../../src/lib/social/db.ts";
import { createSupabaseServiceClient } from "../../src/lib/supabase/server.ts";
import { recordOneshotApplied } from "./_ledger.ts";

loadEnv();

const APPLY = process.argv.includes("--apply");
const PAGE = 200;

type PublishedPost = {
  id: string;
  slug: string;
  title: string;
  excerpt: string;
  featured_image_path: string | null;
  featured_image_alt: string | null;
  published_at: string | null;
};

type SocialRow = {
  id: string;
  platform: string;
  blog_slug: string | null;
  caption: string;
  media_url: string;
};

function assertPage<T>(rows: T[] | null, label: string): T[] {
  const list = rows ?? [];
  if (list.length >= PAGE) {
    throw new Error(
      `${label} returned ${list.length} rows, which is the page cap. Raise the limit before applying.`
    );
  }
  return list;
}

const db = await createSupabaseServiceClient();

try {
  const result = await runBlogSocialBackfill(APPLY, {
    loadSettings: () => getBlogSettings(db),
    facebookPublishEnabled: (businessId) => isFacebookPublishEnabled(businessId, db),
    instagramPublishEnabled: (businessId) => isInstagramPublishEnabled(businessId, db),
    listPosts: async () => {
      const { data, error } = await db
        .from("blog_posts")
        .select(
          "id, slug, title, excerpt, featured_image_path, featured_image_alt, published_at"
        )
        .eq("status", "published")
        .order("published_at", { ascending: true })
        .limit(PAGE);
      if (error) throw new Error(`list published posts: ${error.message}`);
      return assertPage(data as PublishedPost[] | null, "published blog posts");
    },
    listSocial: async (businessId) => {
      const { data, error } = await db
        .from("social_posts")
        .select("id, platform, blog_slug, caption, media_url")
        .eq("business_id", businessId)
        .limit(PAGE);
      if (error) throw new Error(`list social posts: ${error.message}`);
      return assertPage(data as SocialRow[] | null, "social posts").flatMap((row) => {
        if (row.platform !== "instagram" && row.platform !== "facebook") {
          throw new Error(`social post ${row.id} has unexpected platform ${row.platform}`);
        }
        return [
          {
            id: row.id,
            platform: row.platform,
            blog_slug: row.blog_slug,
            caption: row.caption,
            media_url: row.media_url
          }
        ];
      });
    },
    generateImage: (post) => generateBlogImageWithAi(post, db),
    saveImage: (postId, path, alt) =>
      patchBlogPost(postId, { featured_image_path: path, featured_image_alt: alt }, db),
    stampSlug: (businessId, socialPostId, blogSlug) =>
      patchSocialPost(businessId, socialPostId, { blog_slug: blogSlug }, db),
    insertSocial: async (businessId, row) => {
      await insertSocialPost({ business_id: businessId, ...row }, db);
    }
  });

  console.log("[stagger-hq-blog-social] business", result.businessId);
  console.log("[stagger-hq-blog-social] facebook gate", result.facebookGateEnabled);
  console.log("[stagger-hq-blog-social] business facebook publish", result.facebookPublishEnabled);
  console.log(
    "[stagger-hq-blog-social] business instagram publish",
    result.instagramPublishEnabled
  );
  console.log("[stagger-hq-blog-social] missing images", result.missingImages);
  for (const slot of result.reservedSlots) {
    console.log(
      `[stagger-hq-blog-social] reserved ${slot.slug} at ${slot.publish_at} (image generated on --apply)`
    );
  }
  console.log("[stagger-hq-blog-social] images generated", result.imagesGenerated);
  console.log("[stagger-hq-blog-social] stamps", result.stamps.length);
  for (const row of result.inserts) {
    console.log(
      `[stagger-hq-blog-social] insert ${row.platform} ${row.blog_slug} at ${row.publish_at}`
    );
  }

  if (!APPLY) {
    console.log("[stagger-hq-blog-social] dry run. Re-run with --apply to write.");
    process.exit(0);
  }
  if (result.wrote) {
    await recordOneshotApplied(db, {
      scriptPath: process.argv[1] ?? "stagger-hq-blog-social.ts",
      businessId: result.businessId,
      details: {
        imagesGenerated: result.imagesGenerated.length,
        stamps: result.stamps.length,
        inserts: result.inserts.length
      }
    });
  }
  console.log("[stagger-hq-blog-social] apply complete. wrote", result.wrote);
} catch (err) {
  console.error(
    "[stagger-hq-blog-social]",
    err instanceof Error ? err.message : String(err)
  );
  process.exit(1);
}
