import { describe, expect, it, vi } from "vitest";
import {
  collectConnectionEngagements,
  engagementsFromFacebookFeed,
  engagementsFromFacebookRatings,
  engagementsFromInstagramMedia,
  FACEBOOK_FEED_FIELDS,
  FACEBOOK_RATINGS_FIELDS,
  INSTAGRAM_MEDIA_FIELDS
} from "@/lib/social/engagement-poll";

describe("engagement poll parsers", () => {
  it("reads Facebook comments and skips the Page's own replies", () => {
    expect(engagementsFromFacebookFeed(null, "10")).toEqual([]);
    expect(engagementsFromFacebookFeed({ data: "nope" }, "10")).toEqual([]);
    const items = engagementsFromFacebookFeed(
      {
        data: [
          {
            id: "post-1",
            comments: {
              data: [
                { id: "55", message: " Thanks ", from: { id: "9", name: "Jane" } },
                { id: "56", message: "ours", from: { id: "10", name: "Page" } },
                { message: "no id" },
                "nope",
                { id: 57, message: "", from: { username: "sam" } }
              ]
            }
          },
          { id: "post-2" },
          null
        ]
      },
      "10"
    );
    expect(items).toEqual([
      {
        platform: "facebook",
        kind: "comment",
        externalId: "55",
        parentId: "post-1",
        authorId: "9",
        authorName: "Jane",
        body: "Thanks",
        rating: null,
        recommendation: null
      },
      {
        platform: "facebook",
        kind: "comment",
        externalId: "57",
        parentId: "post-1",
        authorId: null,
        authorName: "sam",
        body: "",
        rating: null,
        recommendation: null
      }
    ]);
  });

  it("reads Instagram comments and Facebook reviews", () => {
    expect(
      engagementsFromInstagramMedia(
        {
          data: [
            {
              id: 77,
              comments: {
                data: [
                  { id: "88", text: "wow", username: "jane", from: { id: "3" } },
                  { id: "89", text: "self", from: { id: "ig-1", username: "oak" } }
                ]
              }
            }
          ]
        },
        "ig-1"
      )
    ).toEqual([
      {
        platform: "instagram",
        kind: "comment",
        externalId: "88",
        parentId: "77",
        authorId: "3",
        authorName: "jane",
        body: "wow",
        rating: null,
        recommendation: null
      }
    ]);

    expect(engagementsFromFacebookRatings({ data: [null, { review_text: "no id" }] })).toEqual([]);
    expect(
      engagementsFromFacebookRatings({
        data: [
          {
            open_graph_story_id: 900,
            review_text: " Loved ",
            recommendation_type: "POSITIVE",
            rating: "5",
            reviewer: { id: 4, name: "Sam" }
          },
          { open_graph_story_id: "901", rating: "nope", recommendation_type: "  " }
        ]
      })
    ).toEqual([
      {
        platform: "facebook",
        kind: "review",
        externalId: "900",
        parentId: null,
        authorId: "4",
        authorName: "Sam",
        body: "Loved",
        rating: 5,
        recommendation: "POSITIVE"
      },
      {
        platform: "facebook",
        kind: "review",
        externalId: "901",
        parentId: null,
        authorId: null,
        authorName: null,
        body: "",
        rating: null,
        recommendation: null
      }
    ]);
  });

  it("collects every edge and keeps going when one Graph call fails", async () => {
    const graphGet = vi.fn(async (path: string) => {
      if (path.endsWith("/feed")) {
        return { data: [{ id: "p", comments: { data: [{ id: "1", message: "hi", from: { id: "2", name: "A" } }] } }] };
      }
      if (path.endsWith("/media")) {
        return { data: [{ id: "m", comments: { data: [{ id: "3", text: "yo", username: "b" }] } }] };
      }
      return { data: [{ open_graph_story_id: "9", review_text: "nice", rating: 5 }] };
    });
    const collected = await collectConnectionEngagements({
      pageId: "100",
      pageToken: "tok",
      instagramAccountId: "200",
      graphGet
    });
    expect(collected.errors).toEqual([]);
    expect(collected.items.map((item) => item.externalId)).toEqual(["1", "3", "9"]);
    expect(graphGet).toHaveBeenCalledWith(
      "/100/feed",
      expect.objectContaining({ fields: FACEBOOK_FEED_FIELDS, access_token: "tok" })
    );
    expect(graphGet).toHaveBeenCalledWith(
      "/200/media",
      expect.objectContaining({ fields: INSTAGRAM_MEDIA_FIELDS })
    );
    expect(graphGet).toHaveBeenCalledWith(
      "/100/ratings",
      expect.objectContaining({ fields: FACEBOOK_RATINGS_FIELDS })
    );

    const failing = vi.fn(async (path: string) => {
      if (path.endsWith("/feed")) throw new Error("feed down");
      if (path.endsWith("/media")) throw "media down";
      throw new Error("ratings down");
    });
    const errors = await collectConnectionEngagements({
      pageId: "100",
      pageToken: "tok",
      instagramAccountId: "200",
      graphGet: failing
    });
    expect(errors.items).toEqual([]);
    expect(errors.errors).toEqual(["feed down", "media down", "ratings down"]);

    const noIg = await collectConnectionEngagements({
      pageId: "nope",
      pageToken: "tok",
      instagramAccountId: null,
      graphGet: vi.fn(async () => ({ data: [] }))
    });
    expect(noIg.errors.length).toBeGreaterThan(0);
    expect(noIg.items).toEqual([]);

    const stringErrors = await collectConnectionEngagements({
      pageId: "100",
      pageToken: "tok",
      instagramAccountId: "200",
      graphGet: async (path: string) => {
        if (path.endsWith("/media")) throw new Error("media down");
        throw "edge down";
      }
    });
    expect(stringErrors.errors).toEqual(["edge down", "media down", "edge down"]);

    expect(
      engagementsFromFacebookFeed(
        { data: [{ comments: { data: [{ id: "70", message: "hi" }, { id: "71", message: "yo", username: "solo", from: { id: "2" } }] } }] },
        ""
      ).map((item) => ({ id: item.externalId, parent: item.parentId, name: item.authorName }))
    ).toEqual([
      { id: "70", parent: null, name: null },
      { id: "71", parent: null, name: "solo" }
    ]);
    expect(engagementsFromFacebookRatings({ data: [{ open_graph_story_id: "1", rating: true }] })[0]?.rating).toBeNull(); // pragma: allowlist secret

    expect(
      engagementsFromFacebookFeed(
        {
          data: [
            {
              id: "post",
              comments: {
                data: [
                  {
                    id: "80",
                    message: "Thanks",
                    from: { id: "9", name: "Jane" },
                    comments: { data: [{ from: { id: "10" } }] }
                  }
                ]
              }
            }
          ]
        },
        "10"
      )
    ).toEqual([]);

    expect(
      engagementsFromFacebookFeed(
        {
          data: [
            {
              id: "post",
              comments: {
                data: [
                  {
                    id: "82",
                    message: "hi",
                    from: { id: "9" },
                    comments: { data: [{ from: { id: "other" } }, {}] }
                  }
                ]
              }
            }
          ]
        },
        "10"
      ).map((item) => item.externalId)
    ).toEqual(["82"]);

    const many = Array.from({ length: 5 }, (_, index) => ({ from: { id: `v${index}` } }));
    expect(
      engagementsFromFacebookFeed(
        {
          data: [
            {
              id: "post",
              comments: { data: [{ id: "83", message: "hello", from: { id: "9" }, comments: { data: many } }] }
            }
          ]
        },
        "10"
      )
    ).toEqual([]);

    expect(
      engagementsFromInstagramMedia(
        {
          data: [
            {
              id: "m2",
              comments: {
                data: [
                  {
                    id: "84",
                    text: "nice",
                    from: { id: "4" },
                    replies: { data: [{ from: { id: "visitor" } }], summary: { total_count: 4 } }
                  },
                  {
                    id: "85",
                    text: "ok",
                    from: { id: "5" },
                    replies: { data: [{ from: { id: "visitor" } }], summary: { total_count: 1 } }
                  },
                  {
                    id: "86",
                    text: "yo",
                    from: { id: "6" },
                    replies: { summary: { total_count: "nope" } }
                  }
                ]
              }
            }
          ]
        },
        "ig"
      ).map((item) => item.externalId)
    ).toEqual(["85", "86"]);

    expect(
      engagementsFromInstagramMedia(
        {
          data: [
            {
              id: "m",
              comments: {
                data: [
                  {
                    id: "81",
                    text: "wow",
                    from: { id: "3" },
                    replies: { data: [{ from: { id: "ig" } }] }
                  }
                ]
              }
            }
          ]
        },
        "ig"
      )
    ).toEqual([]);

    expect(
      engagementsFromFacebookRatings({
        data: [
          { comment_id: "c-1", open_graph_story: { id: "story" }, review_text: "hi" },
          { open_graph_story: { id: 900 }, review_text: "Loved", rating: 5, recommendation_type: "POSITIVE" },
          { open_graph_story: { id: "" }, review_text: "no id" }
        ]
      }).map((item) => item.externalId)
    ).toEqual(["900"]);
  });
});
