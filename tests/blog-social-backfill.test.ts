/**
 * One-time stagger of published blog posts onto Instagram and Facebook
 * (src/lib/blog/social-backfill.ts). The CLI is a thin wrapper.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/blog/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/blog/shared")>();
  return { ...actual, blogImagePublicUrl: vi.fn(actual.blogImagePublicUrl) };
});

import { buildCrossPostCaption, runBlogSocialBackfill } from "@/lib/blog/social-backfill";
import { BLOG_IMAGES_BUCKET, blogImagePublicUrl } from "@/lib/blog/shared";
import { SITE_URL } from "@/lib/marketing/site-url";
import { SOCIAL_CAPTION_MAX_LENGTH } from "@/lib/social/db";

const START = "2026-10-14T17:00:00.000Z";
const NEXT_DAY = "2026-10-15T17:00:00.000Z";
const ORIGIN = "https://proj.supabase.co";

type Post = {
  id: string;
  slug: string;
  title: string;
  excerpt: string;
  featured_image_path: string | null;
  featured_image_alt: string | null;
  published_at: string | null;
};

type Social = {
  id: string;
  platform: "instagram" | "facebook";
  blog_slug: string | null;
  caption: string;
  media_url: string;
};

function post(overrides: Partial<Post> = {}): Post {
  return {
    id: "post-1",
    slug: "hello-world",
    title: "Hello World",
    excerpt: "A short excerpt.",
    featured_image_path: "cover.png",
    featured_image_alt: "Hero",
    published_at: "2026-09-01T12:00:00.000Z",
    ...overrides
  };
}

function social(overrides: Partial<Social> = {}): Social {
  return {
    id: "sp-1",
    platform: "instagram",
    blog_slug: null,
    caption: "A short excerpt.",
    media_url: "https://cdn.example/other.png",
    ...overrides
  };
}

function publicImage(path: string): string {
  return `${ORIGIN}/storage/v1/object/public/${BLOG_IMAGES_BUCKET}/${path}`;
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", ORIGIN);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("buildCrossPostCaption", () => {
  it("keeps a short excerpt, a blank line, and the whole URL", () => {
    const url = `${SITE_URL}/blog/hello-world`;
    expect(buildCrossPostCaption("  A short excerpt.  ", url)).toBe(`A short excerpt.\n\n${url}`);
  });

  it("drops a blank excerpt and returns the URL alone", () => {
    const url = `${SITE_URL}/blog/hello-world`;
    expect(buildCrossPostCaption("   ", url)).toBe(url);
    expect(buildCrossPostCaption("", url)).toBe(url);
  });

  it("cuts a long excerpt but keeps the URL whole inside 2200 characters", () => {
    const url = `${SITE_URL}/blog/hello-world`;
    const caption = buildCrossPostCaption(`${"word ".repeat(800)}`, url);
    expect(caption.length).toBeLessThanOrEqual(SOCIAL_CAPTION_MAX_LENGTH);
    expect(caption.endsWith(url)).toBe(true);
    expect(caption.includes("\n\n")).toBe(true);
  });

  it("cuts a URL that is itself over the caption ceiling", () => {
    const url = "u".repeat(SOCIAL_CAPTION_MAX_LENGTH + 1);
    expect(buildCrossPostCaption("hello", url)).toBe("u".repeat(SOCIAL_CAPTION_MAX_LENGTH));
  });
});

describe("runBlogSocialBackfill", () => {
  function harness(posts: Post[], existing: Social[] = []) {
    const generateImage = vi.fn(async () => "generated.png");
    const saveImage = vi.fn(async () => undefined);
    const stampSlug = vi.fn(async () => undefined);
    const insertSocial = vi.fn(
      async (_businessId: string, _row: { platform: string }) => undefined
    );
    let listings = 0;
    const listPosts = vi.fn(async () => {
      listings += 1;
      return posts;
    });
    const listSocial = vi.fn(async () => existing);
    return { generateImage, saveImage, stampSlug, insertSocial, listPosts, listSocial, listings: () => listings };
  }

  async function run(
    apply: boolean,
    posts: Post[],
    existing: Social[] = [],
    settings: {
      instagram_business_id: string | null;
      facebook_page_publish_enabled: boolean;
      facebookPublishEnabled?: boolean;
      instagramPublishEnabled?: boolean;
    } = { instagram_business_id: "biz-hq", facebook_page_publish_enabled: false }
  ) {
    const h = harness(posts, existing);
    const result = await runBlogSocialBackfill(apply, {
      loadSettings: async () => ({
        instagram_business_id: settings.instagram_business_id,
        facebook_page_publish_enabled: settings.facebook_page_publish_enabled
      }),
      instagramPublishEnabled: async () => settings.instagramPublishEnabled !== false,
      facebookPublishEnabled: async () => settings.facebookPublishEnabled !== false,
      listPosts: h.listPosts,
      listSocial: h.listSocial,
      generateImage: h.generateImage,
      saveImage: h.saveImage,
      stampSlug: h.stampSlug,
      insertSocial: h.insertSocial
    });
    return { ...h, result };
  }

  it("refuses a non-https image origin and a missing business id", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://insecure.example");
    await expect(run(false, [post()])).rejects.toThrow(/https origin/);

    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    await expect(run(false, [post()])).rejects.toThrow(/https origin/);

    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    await expect(run(false, [post()])).rejects.toThrow(/https origin/);

    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", `${ORIGIN}/`);
    await expect(
      run(false, [post()], [], {
        instagram_business_id: null,
        facebook_page_publish_enabled: false
      })
    ).rejects.toThrow(/instagram_business_id/);
  });

  it("dry-run reports the plan and does not generate images or write", async () => {
    const { result, generateImage, saveImage, stampSlug, insertSocial, listPosts } = await run(
      false,
      [post({ featured_image_path: null, slug: "needs-art" }), post()]
    );
    expect(generateImage).not.toHaveBeenCalled();
    expect(saveImage).not.toHaveBeenCalled();
    expect(stampSlug).not.toHaveBeenCalled();
    expect(insertSocial).not.toHaveBeenCalled();
    expect(listPosts).toHaveBeenCalledTimes(1);
    expect(result.wrote).toBe(false);
    expect(result.businessId).toBe("biz-hq");
    expect(result.facebookGateEnabled).toBe(false);
    expect(result.facebookPublishEnabled).toBe(true);
    expect(result.instagramPublishEnabled).toBe(true);
    expect(result.imagesGenerated).toEqual([]);
    expect(result.missingImages).toEqual(["needs-art"]);
    expect(result.reservedSlots).toEqual([{ slug: "needs-art", publish_at: NEXT_DAY }]);
    expect(result.inserts).toHaveLength(2);
    expect(result.inserts.map((row) => row.platform)).toEqual(["instagram", "facebook"]);
    expect(result.inserts[0]).toMatchObject({
      blog_slug: "hello-world",
      status: "scheduled",
      publish_at: START,
      media_url: publicImage("cover.png"),
      caption: `A short excerpt.\n\n${SITE_URL}/blog/hello-world`
    });
    expect(result.inserts[1].publish_at).toBe(START);
  });

  it("does not consume a day when the public image URL cannot be built", async () => {
    vi.mocked(blogImagePublicUrl).mockReturnValueOnce(null);
    const { result } = await run(false, [
      post({
        slug: "no-url",
        featured_image_path: "skip.png",
        published_at: "2026-01-01T00:00:00.000Z"
      }),
      post({
        slug: "kept",
        featured_image_path: "keep.png",
        published_at: "2026-02-01T00:00:00.000Z"
      })
    ]);
    expect(result.missingImages).toEqual(["no-url"]);
    expect(result.reservedSlots).toEqual([]);
    const instagram = result.inserts.filter((row) => row.platform === "instagram");
    expect(instagram.map((row) => row.blog_slug)).toEqual(["kept"]);
    expect(instagram[0].publish_at).toBe(START);
  });

  it("schedules one post per day from 10:00 Phoenix, oldest first, and a missing image reserves its day", async () => {
    const phoenixHour = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Phoenix",
      hour: "numeric",
      hourCycle: "h23"
    }).format(new Date(START));
    expect(phoenixHour).toBe("10");

    const { result } = await run(false, [
      post({
        id: "late",
        slug: "zeta",
        published_at: null,
        featured_image_path: "zeta.png"
      }),
      post({
        id: "same-b",
        slug: "beta",
        published_at: "2026-08-02T00:00:00.000Z",
        featured_image_path: "beta.png",
        excerpt: "Beta"
      }),
      post({
        id: "bare",
        slug: "needs-art",
        published_at: "2026-01-01T00:00:00.000Z",
        featured_image_path: null
      }),
      post({
        id: "same-a",
        slug: "alpha",
        published_at: "2026-08-02T00:00:00.000Z",
        featured_image_path: "alpha.png",
        excerpt: "Alpha"
      }),
      post({
        id: "early",
        slug: "early",
        published_at: "2026-07-01T00:00:00.000Z",
        featured_image_path: "early.png"
      }),
      post({
        id: "tie",
        slug: "alpha",
        published_at: "2026-08-02T00:00:00.000Z",
        featured_image_path: "alpha-tie.png",
        excerpt: "Tie"
      })
    ]);

    const days = result.inserts
      .filter((row) => row.platform === "instagram")
      .map((row) => ({ slug: row.blog_slug, at: row.publish_at }));
    expect(result.missingImages).toEqual(["needs-art"]);
    expect(result.reservedSlots).toEqual([{ slug: "needs-art", publish_at: START }]);
    expect(days.map((row) => row.slug)).toEqual(["early", "alpha", "alpha", "beta", "zeta"]);
    expect(days[0].at).toBe(NEXT_DAY);
    expect(days[1].at).toBe("2026-10-16T17:00:00.000Z");
    expect(days[4].at).toBe("2026-10-19T17:00:00.000Z");
    const facebook = result.inserts.filter((row) => row.platform === "facebook");
    expect(facebook.map((row) => row.publish_at)).toEqual(days.map((row) => row.at));
  });

  it("stamps a legacy Instagram row matched by image or caption and still inserts Facebook", async () => {
    const legacyMedia = social({
      id: "legacy-media",
      media_url: "https://cdn.example/storage/cover.png",
      caption: "unrelated"
    });
    const legacyCaption = social({
      id: "legacy-caption",
      media_url: "https://cdn.example/nope.png",
      caption: "Caption only."
    });
    const longExcerpt = "L".repeat(SOCIAL_CAPTION_MAX_LENGTH + 40);
    const legacySliced = social({
      id: "legacy-sliced",
      media_url: "https://cdn.example/nope2.png",
      caption: longExcerpt.slice(0, SOCIAL_CAPTION_MAX_LENGTH)
    });
    const { result, stampSlug, insertSocial } = await run(
      true,
      [
        post({ id: "p-media", slug: "by-media", excerpt: "Media post." }),
        post({
          id: "p-caption",
          slug: "by-caption",
          excerpt: "Caption only.",
          featured_image_path: "cap.png",
          published_at: "2026-09-02T00:00:00.000Z"
        }),
        post({
          id: "p-long",
          slug: "by-slice",
          excerpt: longExcerpt,
          featured_image_path: "long.png",
          published_at: "2026-09-03T00:00:00.000Z"
        })
      ],
      [legacyMedia, legacyCaption, legacySliced]
    );

    expect(result.stamps).toEqual([
      { socialPostId: "legacy-media", blog_slug: "by-media" },
      { socialPostId: "legacy-caption", blog_slug: "by-caption" },
      { socialPostId: "legacy-sliced", blog_slug: "by-slice" }
    ]);
    expect(stampSlug).toHaveBeenCalledTimes(3);
    const inserted = result.inserts.map((row) => `${row.platform}:${row.blog_slug}`);
    expect(inserted).toEqual([
      "facebook:by-media",
      "facebook:by-caption",
      "facebook:by-slice"
    ]);
    expect(insertSocial).toHaveBeenCalledTimes(3);
    expect(result.wrote).toBe(true);
  });

  it("does not reuse a keyed row, a Facebook legacy row, or one Instagram legacy row twice", async () => {
    const keyedIg = social({
      id: "keyed-ig",
      blog_slug: "already",
      caption: "different",
      media_url: "https://cdn.example/cover.png"
    });
    const keyedFb = social({
      id: "keyed-fb",
      platform: "facebook",
      blog_slug: "already",
      media_url: publicImage("cover.png")
    });
    const sharedLegacy = social({
      id: "shared",
      caption: "Same excerpt.",
      media_url: "https://cdn.example/not-the-image.png"
    });
    const fbLegacy = social({
      id: "fb-legacy",
      platform: "facebook",
      blog_slug: null,
      caption: "Fresh.",
      media_url: publicImage("fresh.png")
    });
    const fullExcerpt = "F".repeat(SOCIAL_CAPTION_MAX_LENGTH + 5);
    const notASlice = social({
      id: "not-slice",
      caption: "nope",
      media_url: "https://cdn.example/miss.png"
    });

    const { result } = await run(false, [
      post({ id: "p-keyed", slug: "already", excerpt: "Same excerpt." }),
      post({
        id: "p-second",
        slug: "second",
        excerpt: "Same excerpt.",
        featured_image_path: "second.png",
        published_at: "2026-09-02T00:00:00.000Z"
      }),
      post({
        id: "p-fresh",
        slug: "fresh",
        excerpt: "Fresh.",
        featured_image_path: "fresh.png",
        published_at: "2026-09-03T00:00:00.000Z"
      }),
      post({
        id: "p-long",
        slug: "long-miss",
        excerpt: fullExcerpt,
        featured_image_path: "long.png",
        published_at: "2026-09-04T00:00:00.000Z"
      })
    ], [keyedIg, keyedFb, sharedLegacy, fbLegacy, notASlice]);

    expect(result.stamps).toEqual([{ socialPostId: "shared", blog_slug: "second" }]);
    const inserted = result.inserts.map((row) => `${row.platform}:${row.blog_slug}`);
    expect(inserted).toEqual([
      "facebook:second",
      "instagram:fresh",
      "facebook:fresh",
      "instagram:long-miss",
      "facebook:long-miss"
    ]);
  });

  it("counts a write when apply only inserts rows that were missing", async () => {
    const { result, generateImage, listPosts, stampSlug } = await run(true, [post()]);
    expect(generateImage).not.toHaveBeenCalled();
    expect(stampSlug).not.toHaveBeenCalled();
    expect(listPosts).toHaveBeenCalledTimes(1);
    expect(result.stamps).toEqual([]);
    expect(result.imagesGenerated).toEqual([]);
    expect(result.inserts).toHaveLength(2);
    expect(result.wrote).toBe(true);
  });

  it("skips new Facebook inserts when Post to Facebook is off and leaves existing rows alone", async () => {
    const existingFacebook = social({
      id: "fb-kept",
      platform: "facebook",
      blog_slug: "hello-world",
      caption: "already there"
    });
    const { result, insertSocial, stampSlug } = await run(
      true,
      [post(), post({ id: "post-2", slug: "second", published_at: "2026-09-02T00:00:00.000Z" })],
      [existingFacebook],
      {
        instagram_business_id: "biz-hq",
        facebook_page_publish_enabled: true,
        facebookPublishEnabled: false
      }
    );
    expect(result.facebookPublishEnabled).toBe(false);
    expect(result.facebookGateEnabled).toBe(true);
    expect(result.inserts.map((row) => row.platform)).toEqual(["instagram", "instagram"]);
    expect(result.inserts.map((row) => row.blog_slug)).toEqual(["hello-world", "second"]);
    expect(insertSocial).toHaveBeenCalledTimes(2);
    expect(insertSocial.mock.calls.map((call) => call[1].platform)).toEqual([
      "instagram",
      "instagram"
    ]);
    expect(stampSlug).not.toHaveBeenCalled();
  });

  it("skips new Instagram inserts when Post to Instagram is off and leaves existing rows alone", async () => {
    const existingInstagram = social({
      id: "ig-kept",
      platform: "instagram",
      blog_slug: "hello-world",
      caption: "already there"
    });
    const { result, insertSocial, stampSlug } = await run(
      true,
      [post(), post({ id: "post-2", slug: "second", published_at: "2026-09-02T00:00:00.000Z" })],
      [existingInstagram],
      {
        instagram_business_id: "biz-hq",
        facebook_page_publish_enabled: false,
        instagramPublishEnabled: false,
        facebookPublishEnabled: true
      }
    );
    expect(result.instagramPublishEnabled).toBe(false);
    expect(result.facebookPublishEnabled).toBe(true);
    expect(result.inserts.map((row) => row.platform)).toEqual(["facebook", "facebook"]);
    expect(result.inserts.map((row) => row.blog_slug)).toEqual(["hello-world", "second"]);
    expect(insertSocial).toHaveBeenCalledTimes(2);
    expect(insertSocial.mock.calls.map((call) => call[1].platform)).toEqual([
      "facebook",
      "facebook"
    ]);
    expect(stampSlug).not.toHaveBeenCalled();
  });

  it("passes the Facebook gate through and reports nothing to do", async () => {
    const { result, listPosts } = await run(
      true,
      [],
      [],
      { instagram_business_id: "biz-hq", facebook_page_publish_enabled: true }
    );
    expect(result.facebookGateEnabled).toBe(true);
    expect(result.wrote).toBe(false);
    expect(result.inserts).toEqual([]);
    expect(listPosts).toHaveBeenCalledTimes(1);
  });

  it("generates missing images on apply, reloads, and uses the alt or the title", async () => {
    const first = post({
      id: "p1",
      slug: "one",
      featured_image_path: null,
      featured_image_alt: "  Trim me  "
    });
    const second = post({
      id: "p2",
      slug: "two",
      featured_image_path: null,
      featured_image_alt: "   ",
      title: "Second title",
      published_at: "2026-09-02T00:00:00.000Z"
    });
    const third = post({
      id: "p3",
      slug: "three",
      featured_image_path: null,
      featured_image_alt: null,
      title: "Third title",
      published_at: "2026-09-03T00:00:00.000Z"
    });
    let pass = 0;
    const listPosts = vi.fn(async () => {
      pass += 1;
      if (pass === 1) return [first, second, third];
      return [
        post({ ...first, featured_image_path: "one.png" }),
        post({ ...second, featured_image_path: "two.png" }),
        post({ ...third, featured_image_path: null })
      ];
    });
    const generateImage = vi.fn(async () => "generated.png");
    const saveImage = vi.fn(async () => undefined);
    const insertSocial = vi.fn(async () => undefined);
    const result = await runBlogSocialBackfill(true, {
      loadSettings: async () => ({
        instagram_business_id: "biz-hq",
        facebook_page_publish_enabled: false
      }),
      instagramPublishEnabled: async () => true,
      facebookPublishEnabled: async () => true,
      listPosts,
      listSocial: async () => [],
      generateImage,
      saveImage,
      stampSlug: vi.fn(async () => undefined),
      insertSocial
    });

    expect(listPosts).toHaveBeenCalledTimes(2);
    expect(generateImage).toHaveBeenCalledTimes(3);
    expect(saveImage).toHaveBeenNthCalledWith(1, "p1", "generated.png", "Trim me");
    expect(saveImage).toHaveBeenNthCalledWith(2, "p2", "generated.png", "Second title");
    expect(saveImage).toHaveBeenNthCalledWith(3, "p3", "generated.png", "Third title");
    expect(result.imagesGenerated).toEqual(["one", "two", "three"]);
    expect(result.missingImages).toEqual(["three"]);
    expect(result.reservedSlots).toEqual([
      { slug: "three", publish_at: "2026-10-16T17:00:00.000Z" }
    ]);
    expect(result.inserts.map((row) => row.blog_slug)).toEqual(["one", "one", "two", "two"]);
    expect(result.wrote).toBe(true);
    expect(insertSocial).toHaveBeenCalledTimes(4);
  });

  it("does not insert when image generation throws", async () => {
    const insertSocial = vi.fn(async () => undefined);
    const generateImage = vi
      .fn()
      .mockResolvedValueOnce("ok.png")
      .mockRejectedValueOnce(new Error("gemini down"));
    await expect(
      runBlogSocialBackfill(true, {
        loadSettings: async () => ({
          instagram_business_id: "biz-hq",
          facebook_page_publish_enabled: false
        }),
        instagramPublishEnabled: async () => true,
        facebookPublishEnabled: async () => true,
        listPosts: async () => [
          post({ id: "p1", slug: "one", featured_image_path: null }),
          post({
            id: "p2",
            slug: "two",
            featured_image_path: null,
            published_at: "2026-09-02T00:00:00.000Z"
          })
        ],
        listSocial: async () => [],
        generateImage,
        saveImage: vi.fn(async () => undefined),
        stampSlug: vi.fn(async () => undefined),
        insertSocial
      })
    ).rejects.toThrow(/gemini down/);
    expect(insertSocial).not.toHaveBeenCalled();
  });
});
