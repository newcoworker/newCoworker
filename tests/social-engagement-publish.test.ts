import { describe, expect, it, vi } from "vitest";
import { MetaApiError } from "@/lib/meta/client";
import type { SocialReplyRow } from "@/lib/db/social-replies";
import {
  publishSocialEngagementReply,
  SOCIAL_REPLY_PUBLISH_STALE_MS,
  type SocialReplyPublishDeps
} from "@/lib/social/engagement-publish";

const BIZ = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";
const NOW = Date.parse("2026-12-16T12:00:00.000Z");

function row(over: Partial<SocialReplyRow> = {}): SocialReplyRow {
  return {
    id: ID,
    business_id: BIZ,
    meta_connection_id: "33333333-3333-4333-8333-333333333333",
    platform: "facebook",
    kind: "comment",
    external_id: "12345",
    parent_id: null,
    author_id: null,
    author_name: null,
    body: "Thanks!",
    rating: null,
    recommendation: null,
    draft_text: "Thank you!",
    classification: "positive_simple",
    classification_reason: "positive_simple",
    status: "pending_review",
    auto_posted: false,
    graph_reply_id: null,
    last_error: null,
    published_at: null,
    created_at: "2026-12-16T11:00:00.000Z",
    updated_at: "2026-12-16T11:00:00.000Z",
    ...over
  };
}

function deps(over: Partial<SocialReplyPublishDeps> = {}) {
  const send = vi.fn(async () => ({ commentId: "reply-1" }));
  const release = vi.fn(async () => undefined);
  const markPosted = vi.fn(async () => undefined);
  const markSendStarted = vi.fn(async () => undefined);
  const holdUncertain = vi.fn(async () => undefined);
  const rememberGraphId = vi.fn(async () => undefined);
  return {
    get: vi.fn(async () => row()),
    claim: vi.fn(async () => row({ status: "publishing" })),
    markPosted,
    markSendStarted,
    holdUncertain,
    rememberGraphId,
    release,
    reclaimStale: vi.fn(async () => null),
    loadToken: vi.fn(async () => "page-token"),
    send,
    now: () => NOW,
    ...over
  } as SocialReplyPublishDeps & {
    send: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
    markPosted: ReturnType<typeof vi.fn>;
    markSendStarted: ReturnType<typeof vi.fn>;
    holdUncertain: ReturnType<typeof vi.fn>;
    rememberGraphId: ReturnType<typeof vi.fn>;
  };
}

describe("publishSocialEngagementReply", () => {
  it("does not call Graph when the row is missing, posted, or already has a reply id", async () => {
    const missing = deps({ get: vi.fn(async () => null) });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, missing)).resolves.toEqual({
      ok: false,
      reason: "not_found"
    });
    expect(missing.send).not.toHaveBeenCalled();

    const posted = deps({ get: vi.fn(async () => row({ status: "posted", graph_reply_id: "g-1" })) });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, posted)).resolves.toEqual({
      ok: true, // pragma: allowlist secret
      alreadyPosted: true, // pragma: allowlist secret
      graphReplyId: "g-1"
    });
    expect(posted.send).not.toHaveBeenCalled();

    const hasId = deps({ get: vi.fn(async () => row({ graph_reply_id: "g-2" })) });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: true }, hasId)).resolves.toMatchObject({ // pragma: allowlist secret
      alreadyPosted: true, // pragma: allowlist secret
      graphReplyId: "g-2"
    });
  });

  it("refuses a dismissed row and a fresh publishing claim", async () => {
    const dismissed = deps({ get: vi.fn(async () => row({ status: "dismissed" })) });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, dismissed)).resolves.toEqual({
      ok: false,
      reason: "not_claimed"
    });

    const fresh = deps({
      get: vi.fn(async () => row({ status: "publishing", updated_at: new Date(NOW).toISOString() }))
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, fresh)).resolves.toEqual({
      ok: false,
      reason: "in_flight"
    });
    expect(fresh.reclaimStale).not.toHaveBeenCalled();
  });

  it("reclaims a stale publishing row, and stops when reclaim does not return it to the queue", async () => {
    const staleAt = new Date(NOW - SOCIAL_REPLY_PUBLISH_STALE_MS - 1000).toISOString();
    const stuck = deps({
      get: vi.fn(async () => row({ status: "publishing", updated_at: staleAt })),
      reclaimStale: vi.fn(async () => null)
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, stuck)).resolves.toEqual({
      ok: false,
      reason: "in_flight"
    });

    const stillPublishing = deps({
      get: vi.fn(async () => row({ status: "publishing", updated_at: "not-a-date" })),
      reclaimStale: vi.fn(async () => row({ status: "publishing" }))
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, stillPublishing)).resolves.toEqual({
      ok: false,
      reason: "in_flight"
    });

    const reclaimed = deps({
      get: vi.fn(async () => row({ status: "publishing", updated_at: staleAt })),
      reclaimStale: vi.fn(async () => row({ status: "pending_review" }))
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: true }, reclaimed)).resolves.toMatchObject({ // pragma: allowlist secret
      ok: true, // pragma: allowlist secret
      alreadyPosted: false,
      graphReplyId: "reply-1"
    });
    expect(reclaimed.markPosted).toHaveBeenCalledWith(BIZ, ID, "reply-1", true); // pragma: allowlist secret
  });

  it("uses Date.now when no clock is injected", async () => {
    const fresh = deps({
      now: undefined,
      get: vi.fn(async () =>
        row({ status: "publishing", updated_at: new Date().toISOString() })
      )
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, fresh)).resolves.toEqual({
      ok: false,
      reason: "in_flight"
    });
  });

  it("releases the claim when the target, token, or send cannot proceed", async () => {
    const lostClaim = deps({ claim: vi.fn(async () => null) });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, lostClaim)).resolves.toEqual({
      ok: false,
      reason: "not_claimed"
    });
    expect(lostClaim.send).not.toHaveBeenCalled();

    const igReview = deps({
      claim: vi.fn(async () => row({ status: "publishing", platform: "instagram", kind: "review" }))
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, igReview)).resolves.toEqual({
      ok: false,
      reason: "invalid_target"
    });
    expect(igReview.release).toHaveBeenCalledWith(BIZ, ID, "invalid_target");

    const badId = deps({
      claim: vi.fn(async () => row({ status: "publishing", external_id: "not an id" }))
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, badId)).resolves.toEqual({
      ok: false,
      reason: "invalid_target"
    });

    const noConn = deps({
      claim: vi.fn(async () => row({ status: "publishing", meta_connection_id: null }))
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, noConn)).resolves.toEqual({
      ok: false,
      reason: "no_token"
    });

    const noToken = deps({ loadToken: vi.fn(async () => null) });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, noToken)).resolves.toEqual({
      ok: false,
      reason: "no_token"
    });

    const permission = deps({
      send: vi.fn(async () => {
        throw new MetaApiError("request_failed", "permission denied for this call", 400, 10);
      })
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, permission)).resolves.toEqual({
      ok: false,
      reason: "permission"
    });
    expect(permission.release).toHaveBeenCalledWith(BIZ, ID, "permission denied for this call");

    const generic = deps({
      send: vi.fn(async () => {
        throw "nope";
      })
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, generic)).resolves.toEqual({
      ok: false,
      reason: "send_failed"
    });
    expect(generic.holdUncertain).toHaveBeenCalledWith(BIZ, ID, "nope");
    expect(generic.release).not.toHaveBeenCalled();

    const definite = deps({
      send: vi.fn(async () => {
        throw new MetaApiError("request_failed", "rejected", 400, 100);
      })
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, definite)).resolves.toEqual({
      ok: false,
      reason: "send_failed"
    });
    expect(definite.release).toHaveBeenCalledWith(BIZ, ID, "rejected");
    expect(definite.holdUncertain).not.toHaveBeenCalled();

    const timeout = deps({
      send: vi.fn(async () => {
        throw new MetaApiError("upstream_timeout", "timed out");
      })
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, timeout)).resolves.toEqual({
      ok: false,
      reason: "send_failed"
    });
    expect(timeout.holdUncertain).toHaveBeenCalledWith(BIZ, ID, "timed out");
    expect(timeout.release).not.toHaveBeenCalled();

    const odd = deps({
      send: vi.fn(async () => {
        throw new MetaApiError("request_failed", "no status");
      })
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, odd)).resolves.toEqual({
      ok: false,
      reason: "send_failed"
    });
    expect(odd.holdUncertain).toHaveBeenCalledWith(BIZ, ID, "no status");

    const unreachable = deps({
      send: vi.fn(async () => {
        throw new MetaApiError("upstream_unreachable", "no route");
      })
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, unreachable)).resolves.toEqual({
      ok: false,
      reason: "send_failed"
    });
    expect(unreachable.holdUncertain).toHaveBeenCalled();

    const markFail = deps({
      markPosted: vi.fn(async () => {
        throw new Error("mark down");
      }),
      rememberGraphId: vi.fn(async () => {
        throw new Error("remember down");
      })
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, markFail)).resolves.toEqual({
      ok: false,
      reason: "send_failed"
    });
    expect(markFail.release).not.toHaveBeenCalled();
    expect(markFail.holdUncertain).toHaveBeenCalled();
    expect(markFail.markPosted).toHaveBeenCalledTimes(2);
  });

  it("does not reclaim a publish whose Graph call already started", async () => {
    const started = deps({
      get: vi.fn(async () =>
        row({
          status: "publishing",
          send_started_at: "2020-01-01T00:00:00.000Z",
          updated_at: "2020-01-01T00:00:00.000Z"
        })
      )
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, started)).resolves.toEqual({
      ok: false,
      reason: "in_flight"
    });
    expect(started.reclaimStale).not.toHaveBeenCalled();
    expect(started.send).not.toHaveBeenCalled();
  });

  it("returns the claim to the queue when loading the token throws", async () => {
    const thrown = deps({
      loadToken: vi.fn(async () => {
        throw new Error("token read down");
      })
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, thrown)).resolves.toEqual({
      ok: false,
      reason: "send_failed"
    });
    expect(thrown.send).not.toHaveBeenCalled();
    expect(thrown.release).toHaveBeenCalledWith(BIZ, ID, "token read down");

    const releaseDown = deps({
      loadToken: vi.fn(async () => null),
      release: vi
        .fn()
        .mockRejectedValueOnce(new Error("release down"))
        .mockRejectedValueOnce("release down")
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, releaseDown)).resolves.toEqual({
      ok: false,
      reason: "send_failed"
    });
    expect(releaseDown.send).not.toHaveBeenCalled();
    expect(releaseDown.release).toHaveBeenCalledTimes(1);

    const definiteRelease = deps({
      send: vi.fn(async () => {
        throw new MetaApiError("request_failed", "rejected", 400, 100);
      }),
      release: vi.fn(async () => {
        throw new Error("release down");
      })
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, definiteRelease)).resolves.toEqual({
      ok: false,
      reason: "send_failed"
    });
    expect(definiteRelease.release).toHaveBeenCalledTimes(1);
  });

  it("stores the Graph id when the status write fails, and holds the row if that also fails", async () => {
    const saved = deps({
      markPosted: vi.fn(async () => {
        throw new Error("mark down");
      })
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, saved)).resolves.toMatchObject({
      ok: true, // pragma: allowlist secret
      graphReplyId: "reply-1"
    });
    expect(saved.rememberGraphId).toHaveBeenCalledWith(BIZ, ID, "reply-1");
    expect(saved.holdUncertain).not.toHaveBeenCalled();

    const blankId = deps({
      send: vi.fn(async () => ({ commentId: null })),
      markPosted: vi.fn(async () => {
        throw new Error("mark down");
      })
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, blankId)).resolves.toEqual({
      ok: false,
      reason: "send_failed"
    });
    expect(blankId.rememberGraphId).not.toHaveBeenCalled();
    expect(blankId.holdUncertain).toHaveBeenCalled();

    const holdDown = deps({
      send: vi.fn(async () => {
        throw new Error("network");
      }),
      holdUncertain: vi.fn(async () => {
        throw new Error("hold down");
      })
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, holdDown)).resolves.toEqual({
      ok: false,
      reason: "send_failed"
    });
    expect(holdDown.release).not.toHaveBeenCalled();

    const stamp = deps({
      markSendStarted: vi.fn(async () => {
        throw new Error("stamp down");
      })
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, stamp)).resolves.toEqual({
      ok: false,
      reason: "send_failed"
    });
    expect(stamp.send).not.toHaveBeenCalled();
    expect(stamp.release).toHaveBeenCalledWith(BIZ, ID, "stamp down");
  });

  it("posts a failed row only after the owner confirms the post is clear", async () => {
    const blocked = deps({
      get: vi.fn(async () => row({ status: "failed", send_started_at: "2026-01-01T00:00:00.000Z" }))
    });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, blocked)).resolves.toEqual({
      ok: false,
      reason: "needs_confirm"
    });
    expect(blocked.claim).not.toHaveBeenCalled();
    expect(blocked.send).not.toHaveBeenCalled();

    const again = deps({
      get: vi.fn(async () => row({ status: "failed" }))
    });
    await expect(
      publishSocialEngagementReply(BIZ, ID, { auto: false, confirmUncertain: true }, again) // pragma: allowlist secret
    ).resolves.toMatchObject({
      ok: true, // pragma: allowlist secret
      graphReplyId: "reply-1"
    });
  });

  it("stores a null Graph id when Meta omits one", async () => {
    const sent = deps({ send: vi.fn(async () => ({ commentId: null })) });
    await expect(publishSocialEngagementReply(BIZ, ID, { auto: false }, sent)).resolves.toEqual({
      ok: true, // pragma: allowlist secret
      alreadyPosted: false,
      graphReplyId: null
    });
    expect(sent.markPosted).toHaveBeenCalledWith(BIZ, ID, null, false);
  });
});
