/**
 * Instagram posts DB access (src/lib/social/db.ts): success + error paths
 * for every helper and the guarded lifecycle transitions, mirrors the
 * email-campaigns db suite.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));

import {
  deleteSocialPost,
  getSocialPost,
  insertSocialPost,
  listDueScheduledPosts,
  listPublishedPostsToRecheck,
  listPublishingPosts,
  listSocialPosts,
  patchSocialPost,
  transitionSocialPost
} from "@/lib/social/db";

const BIZ = "11111111-1111-4111-8111-111111111111";
const POST = "33333333-3333-4333-8333-333333333333";

type Chain = Record<string, ReturnType<typeof vi.fn>> & PromiseLike<unknown>;

function chain(terminal?: unknown): Chain {
  const c: Record<string, unknown> = {};
  const methods = ["select", "insert", "update", "delete", "eq", "neq", "lte", "gte", "is", "not", "or", "in", "order", "limit"];
  for (const m of methods) {
    c[m] = vi.fn(() => c);
  }
  c.single = vi.fn();
  c.maybeSingle = vi.fn();
  c.then = (resolve: (v: unknown) => unknown) => Promise.resolve(terminal).then(resolve);
  return c as Chain;
}

function makeDb(c: unknown) {
  return { from: vi.fn(() => c) } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("listSocialPosts / getSocialPost", () => {
  it("lists (explicit client) and gets (default client)", async () => {
    const c = chain({ data: [{ id: POST }], error: null });
    expect(await listSocialPosts(BIZ, makeDb(c))).toEqual([{ id: POST }]);

    const g = chain();
    g.maybeSingle.mockResolvedValue({ data: { id: POST }, error: null });
    defaultClientSpy.mockReturnValue(makeDb(g));
    expect(await getSocialPost(BIZ, POST)).toEqual({ id: POST });
  });

  it("null payloads coerce and errors throw", async () => {
    const empty = chain({ data: null, error: null });
    expect(await listSocialPosts(BIZ, makeDb(empty))).toEqual([]);
    const g = chain();
    g.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(await getSocialPost(BIZ, POST, makeDb(g))).toBeNull();

    await expect(
      listSocialPosts(BIZ, makeDb(chain({ data: null, error: { message: "l" } })))
    ).rejects.toThrow(/l/);
    const ge = chain();
    ge.maybeSingle.mockResolvedValue({ data: null, error: { message: "g" } });
    await expect(getSocialPost(BIZ, POST, makeDb(ge))).rejects.toThrow(/g/);
  });
});

describe("insert / patch / delete", () => {
  const row = { business_id: BIZ, caption: "c", media_url: "https://x.test/a.jpg" };

  it("inserts and returns the row; throws on error", async () => {
    const c = chain();
    c.single.mockResolvedValue({ data: { id: POST, ...row }, error: null });
    expect(await insertSocialPost(row, makeDb(c))).toMatchObject({ id: POST });

    const e = chain();
    e.single.mockResolvedValue({ data: null, error: { message: "ins" } });
    await expect(insertSocialPost(row, makeDb(e))).rejects.toThrow(/ins/);
  });

  it("patches with updated_at and deletes; throws on errors", async () => {
    const c = chain({ error: null });
    await patchSocialPost(BIZ, POST, { caption: "t" }, makeDb(c));
    expect(c.update).toHaveBeenCalledWith(
      expect.objectContaining({ caption: "t", updated_at: expect.any(String) })
    );
    await expect(
      patchSocialPost(BIZ, POST, {}, makeDb(chain({ error: { message: "p" } })))
    ).rejects.toThrow(/p/);

    const del = chain({ data: [{ id: POST }], error: null });
    expect(await deleteSocialPost(BIZ, POST, makeDb(del))).toBe(true);
    // The delete is status-guarded: a mid-publish post survives.
    expect(del.neq).toHaveBeenCalledWith("status", "publishing");
    const guarded = chain({ data: [], error: null });
    expect(await deleteSocialPost(BIZ, POST, makeDb(guarded))).toBe(false);
    await expect(
      deleteSocialPost(BIZ, POST, makeDb(chain({ data: null, error: { message: "d" } })))
    ).rejects.toThrow(/d/);
  });

  it("inserts and patches the picked Page connection (PR 6)", async () => {
    const picked = "44444444-4444-4444-8444-444444444444";
    const c = chain();
    c.single.mockResolvedValue({ data: { id: POST, ...row, meta_connection_id: picked }, error: null });
    expect(
      await insertSocialPost({ ...row, meta_connection_id: picked }, makeDb(c))
    ).toMatchObject({ id: POST, meta_connection_id: picked });
    expect(c.insert).toHaveBeenCalledWith(
      expect.objectContaining({ meta_connection_id: picked })
    );

    const p = chain({ error: null });
    await patchSocialPost(BIZ, POST, { meta_connection_id: picked }, makeDb(p));
    expect(p.update).toHaveBeenCalledWith(
      expect.objectContaining({ meta_connection_id: picked })
    );
  });
});

describe("transitionSocialPost", () => {
  it("reports whether the guarded transition moved a row", async () => {
    const moved = chain({ data: [{ id: POST }], error: null });
    expect(
      await transitionSocialPost(BIZ, POST, "scheduled", { status: "publishing" }, makeDb(moved))
    ).toBe(true);
    expect(moved.eq).toHaveBeenCalledWith("status", "scheduled");

    const lost = chain({ data: [], error: null });
    expect(
      await transitionSocialPost(BIZ, POST, "scheduled", { status: "publishing" }, makeDb(lost))
    ).toBe(false);

    await expect(
      transitionSocialPost(
        BIZ,
        POST,
        "scheduled",
        { status: "publishing" },
        makeDb(chain({ data: null, error: { message: "t" } }))
      )
    ).rejects.toThrow(/t/);
  });
});

describe("due / in-flight scans", () => {
  it("filters by status (+ time for due) and coerces null data", async () => {
    const due = chain({ data: [{ id: POST }], error: null });
    expect(await listDueScheduledPosts("2026-07-18T00:00:00Z", makeDb(due))).toHaveLength(1);
    expect(due.eq).toHaveBeenCalledWith("status", "scheduled");
    expect(due.lte).toHaveBeenCalledWith("publish_at", "2026-07-18T00:00:00Z");
    expect(due.in).not.toHaveBeenCalled();

    const filtered = chain({ data: [{ id: POST }], error: null });
    await listDueScheduledPosts("2026-07-18T00:00:00Z", makeDb(filtered), {
      platforms: ["instagram", "facebook"]
    });
    expect(filtered.in).toHaveBeenCalledWith("platform", ["instagram", "facebook"]);
    expect(filtered.not).not.toHaveBeenCalled();

    const inFlight = chain({ data: null, error: null });
    expect(await listPublishingPosts(makeDb(inFlight))).toEqual([]);
    expect(inFlight.eq).toHaveBeenCalledWith("status", "publishing");

    const dueNull = chain({ data: null, error: null });
    expect(await listDueScheduledPosts("2026-07-18T00:00:00Z", makeDb(dueNull))).toEqual([]);

    await expect(
      listDueScheduledPosts("x", makeDb(chain({ data: null, error: { message: "due" } })))
    ).rejects.toThrow(/due/);
    await expect(
      listPublishingPosts(makeDb(chain({ data: null, error: { message: "st" } })))
    ).rejects.toThrow(/st/);
  });

  it("scopes every scan to one business when businessId is given, fleet-wide otherwise", async () => {
    const due = chain({ data: [{ id: POST }], error: null });
    await listDueScheduledPosts("2026-07-18T00:00:00Z", makeDb(due), {
      platforms: ["instagram"],
      businessId: BIZ
    });
    expect(due.eq).toHaveBeenCalledWith("business_id", BIZ);

    const dueFleet = chain({ data: [{ id: POST }], error: null });
    await listDueScheduledPosts("2026-07-18T00:00:00Z", makeDb(dueFleet), {
      platforms: ["instagram"]
    });
    expect(dueFleet.eq).not.toHaveBeenCalledWith("business_id", expect.anything());

    const inFlight = chain({ data: [], error: null });
    await listPublishingPosts(makeDb(inFlight), BIZ);
    expect(inFlight.eq).toHaveBeenCalledWith("business_id", BIZ);

    const inFlightFleet = chain({ data: [], error: null });
    await listPublishingPosts(makeDb(inFlightFleet));
    expect(inFlightFleet.eq).not.toHaveBeenCalledWith("business_id", expect.anything());

    const recheck = chain({ data: [], error: null });
    await listPublishedPostsToRecheck(
      "2026-07-01T00:00:00Z",
      "2026-07-18T00:00:00Z",
      20,
      makeDb(recheck),
      BIZ
    );
    expect(recheck.eq).toHaveBeenCalledWith("business_id", BIZ);

    const recheckFleet = chain({ data: [], error: null });
    await listPublishedPostsToRecheck(
      "2026-07-01T00:00:00Z",
      "2026-07-18T00:00:00Z",
      20,
      makeDb(recheckFleet)
    );
    expect(recheckFleet.eq).not.toHaveBeenCalledWith("business_id", expect.anything());
  });
});

describe("listDueScheduledPosts publish switches", () => {
  function dbFor(businessesResult: { data: unknown; error: unknown }, postsResult: unknown) {
    const businesses = chain(businessesResult);
    const posts = chain(postsResult);
    const db = {
      from: vi.fn((table: string) => (table === "businesses" ? businesses : posts))
    } as never;
    return { db, businesses, posts };
  }

  it("leaves businesses that turned Post to Facebook off out of the page", async () => {
    const { db, businesses, posts } = dbFor(
      { data: [{ id: BIZ }], error: null },
      { data: [{ id: POST }], error: null }
    );
    expect(
      await listDueScheduledPosts("2026-07-18T00:00:00Z", db, {
        platforms: ["facebook"],
        requireFacebookPublishEnabled: true
      })
    ).toEqual([{ id: POST }]);
    expect(businesses.select).toHaveBeenCalledWith("id");
    expect(businesses.eq).toHaveBeenCalledWith("facebook_publish_enabled", false);
    expect(businesses.limit).toHaveBeenCalledWith(1000);
    expect(posts.not).toHaveBeenCalledWith("business_id", "in", `(${BIZ})`);
    expect(posts.in).toHaveBeenCalledWith("platform", ["facebook"]);
  });

  it("does not add an exclusion when every business is on, including a null payload", async () => {
    const empty = dbFor({ data: [], error: null }, { data: [{ id: POST }], error: null });
    await listDueScheduledPosts("2026-07-18T00:00:00Z", empty.db, {
      platforms: ["facebook"],
      requireFacebookPublishEnabled: true
    });
    expect(empty.posts.not).not.toHaveBeenCalled();

    const nulled = dbFor({ data: null, error: null }, { data: null, error: null });
    expect(
      await listDueScheduledPosts("2026-07-18T00:00:00Z", nulled.db, {
        platforms: ["facebook"],
        requireFacebookPublishEnabled: true
      })
    ).toEqual([]);
    expect(nulled.posts.not).not.toHaveBeenCalled();
  });

  it("still lists due rows when the switch read fails", async () => {
    const { db, posts } = dbFor(
      { data: null, error: { message: "missing column" } },
      { data: [{ id: POST }], error: null }
    );
    expect(
      await listDueScheduledPosts("2026-07-18T00:00:00Z", db, {
        platforms: ["facebook"],
        requireFacebookPublishEnabled: true
      })
    ).toEqual([{ id: POST }]);
    expect(posts.not).not.toHaveBeenCalled();
  });

  it("leaves businesses that turned Post to Instagram off out of that page", async () => {
    const { db, businesses, posts } = dbFor(
      { data: [{ id: BIZ }], error: null },
      { data: [{ id: POST }], error: null }
    );
    expect(
      await listDueScheduledPosts("2026-07-18T00:00:00Z", db, {
        platforms: ["instagram"],
        requireInstagramPublishEnabled: true
      })
    ).toEqual([{ id: POST }]);
    expect(businesses.eq).toHaveBeenCalledWith("instagram_publish_enabled", false);
    expect(posts.not).toHaveBeenCalledWith("business_id", "in", `(${BIZ})`);
  });

  it("excludes a business that turned either switch off when both pages ask", async () => {
    const { db, businesses, posts } = dbFor(
      { data: [{ id: BIZ }], error: null },
      { data: [{ id: POST }], error: null }
    );
    await listDueScheduledPosts("2026-07-18T00:00:00Z", db, {
      platforms: ["instagram", "facebook"],
      requireFacebookPublishEnabled: true,
      requireInstagramPublishEnabled: true
    });
    expect(businesses.eq).toHaveBeenCalledWith("facebook_publish_enabled", false);
    expect(businesses.eq).toHaveBeenCalledWith("instagram_publish_enabled", false);
    expect(posts.not).toHaveBeenCalledWith("business_id", "in", `(${BIZ})`);
  });
});

describe("listPublishedPostsToRecheck", () => {
  it("scans only live published posts that carry a media id, newest first, bounded", async () => {
    const c = chain({ data: [{ id: POST }], error: null });
    expect(
      await listPublishedPostsToRecheck(
        "2026-07-01T00:00:00Z",
        "2026-07-18T11:00:00Z",
        15,
        makeDb(c)
      )
    ).toHaveLength(1);
    expect(c.eq).toHaveBeenCalledWith("status", "published");
    // Already-removed rows must not be re-checked forever.
    expect(c.is).toHaveBeenCalledWith("removed_at", null);
    // No media id means there is nothing to ask Meta about.
    expect(c.not).toHaveBeenCalledWith("ig_media_id", "is", null);
    expect(c.gte).toHaveBeenCalledWith("published_at", "2026-07-01T00:00:00Z");
    // Rested long enough since the last look, stalest first: this rotation
    // is what stops one tenant's backlog from filling every batch.
    expect(c.or).toHaveBeenCalledWith(
      'removed_check_at.is.null,removed_check_at.lt."2026-07-18T11:00:00Z"'
    );
    expect(c.order).toHaveBeenCalledWith("removed_check_at", {
      ascending: true,
      nullsFirst: true
    });
    // Bounded: an unlimited select silently truncates at PostgREST's 1000 rows.
    expect(c.limit).toHaveBeenCalledWith(15);
  });

  it("coerces null data and throws on error", async () => {
    expect(
      await listPublishedPostsToRecheck("x", "y", 5, makeDb(chain({ data: null, error: null })))
    ).toEqual([]);
    await expect(
      listPublishedPostsToRecheck(
        "x",
        "y",
        5,
        makeDb(chain({ data: null, error: { message: "rc" } }))
      )
    ).rejects.toThrow(/rc/);
  });
});

describe("default-client paths", () => {
  it("every helper resolves the service client when none is injected", async () => {
    const listChain = chain({ data: [], error: null });
    defaultClientSpy.mockReturnValue(makeDb(listChain));
    await listSocialPosts(BIZ);
    await listDueScheduledPosts("2026-07-18T00:00:00Z");
    await listPublishingPosts();
    await listPublishedPostsToRecheck("2026-07-18T00:00:00Z", "2026-07-18T11:00:00Z", 15);
    await patchSocialPost(BIZ, POST, { caption: "t" });
    await transitionSocialPost(BIZ, POST, "draft", { status: "cancelled" });
    await deleteSocialPost(BIZ, POST);

    const insChain = chain();
    insChain.single.mockResolvedValue({ data: { id: POST }, error: null });
    defaultClientSpy.mockReturnValue(makeDb(insChain));
    await insertSocialPost({ business_id: BIZ, caption: "", media_url: "https://x.test/a.jpg" });
    expect(defaultClientSpy).toHaveBeenCalled();
  });
});
