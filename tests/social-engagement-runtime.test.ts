import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock("@/lib/db/configs", () => ({ getBusinessConfig: vi.fn() }));
vi.mock("@/lib/db/notifications", () => ({ insertNotification: vi.fn() }));
vi.mock("@/lib/db/meta-connections", () => ({
  getMetaConnectionById: vi.fn(),
  listMetaConnections: vi.fn()
}));
vi.mock("@/lib/meta/client", () => ({
  graphRead: vi.fn(),
  graphPathId: (id: string) => {
    if (!/^[0-9]+(_[0-9]+)*$/.test(id)) {
      throw new Error("Invalid Meta Graph object id");
    }
    return encodeURIComponent(id);
  },
  replyToFacebookComment: vi.fn(),
  replyToInstagramComment: vi.fn(),
  INSTAGRAM_COMMENT_MAX_LENGTH: 2200,
  GRAPH_PATH_ID_PATTERN: /^[0-9]+(_[0-9]+)*$/,
  isMetaPermissionDenied: (err: unknown) =>
    Boolean(err && typeof err === "object" && (err as { metaCode?: number }).metaCode === 10)
}));
vi.mock("@/lib/meta/token-health", () => ({ reportMetaCallFailure: vi.fn(async () => false) }));
vi.mock("@/lib/db/social-replies", () => ({
  isSocialReplyAutoPositive: vi.fn(),
  readBusinessName: vi.fn(),
  insertSocialEngagementReply: vi.fn(),
  getSocialEngagementReply: vi.fn(),
  claimSocialEngagementReply: vi.fn(),
  markSocialEngagementPosted: vi.fn(),
  markSocialEngagementSendStarted: vi.fn(async () => undefined),
  holdUncertainSocialEngagement: vi.fn(async () => undefined),
  rememberSocialEngagementGraphId: vi.fn(async () => undefined),
  releaseSocialEngagementClaim: vi.fn(),
  reclaimStaleSocialEngagement: vi.fn(),
  updateSocialEngagementDraft: vi.fn(),
  dismissSocialEngagementReply: vi.fn(),
  businessHasPublicCommentReplyFlow: vi.fn(async () => false)
}));

import { logger } from "@/lib/logger";
import { getBusinessConfig } from "@/lib/db/configs";
import { insertNotification } from "@/lib/db/notifications";
import { getMetaConnectionById, listMetaConnections } from "@/lib/db/meta-connections";
import { graphRead, replyToFacebookComment, replyToInstagramComment } from "@/lib/meta/client";
import { reportMetaCallFailure } from "@/lib/meta/token-health";
import type { SocialReplyRow } from "@/lib/db/social-replies";
import {
  claimSocialEngagementReply,
  dismissSocialEngagementReply,
  getSocialEngagementReply,
  insertSocialEngagementReply,
  isSocialReplyAutoPositive,
  businessHasPublicCommentReplyFlow,
  markSocialEngagementPosted,
  readBusinessName,
  releaseSocialEngagementClaim,
  updateSocialEngagementDraft
} from "@/lib/db/social-replies";
import {
  approveSocialReply,
  dismissSocialReply,
  pollBusinessSocialEngagement,
  recordSocialCommentDraft,
  recordSocialReviewDraft
} from "@/lib/social/engagement-runtime";

const BIZ = "11111111-1111-4111-8111-111111111111";
const ROW_ID = "22222222-2222-4222-8222-222222222222";

function pendingRow(over: Partial<SocialReplyRow> = {}): SocialReplyRow {
  return {
    id: ROW_ID,
    business_id: BIZ,
    meta_connection_id: "33333333-3333-4333-8333-333333333333",
    platform: "facebook",
    kind: "comment",
    external_id: "12345",
    parent_id: null,
    author_id: null,
    author_name: "Jane",
    body: "Thank you!",
    rating: null,
    recommendation: null,
    draft_text: "Thank you, Jane!",
    classification: "positive_simple",
    classification_reason: "positive_simple",
    status: "pending_review",
    auto_posted: false,
    graph_reply_id: null,
    last_error: null,
    published_at: null,
    created_at: "2026-12-16T00:00:00.000Z",
    updated_at: "2026-12-16T00:00:00.000Z",
    ...over
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getBusinessConfig).mockResolvedValue(null);
  vi.mocked(readBusinessName).mockResolvedValue("Oak Dental");
  vi.mocked(isSocialReplyAutoPositive).mockResolvedValue(false);
  vi.mocked(insertSocialEngagementReply).mockResolvedValue({
    row: pendingRow() as never,
    duplicate: false
  });
  vi.mocked(insertNotification).mockResolvedValue({} as never);
  vi.mocked(getSocialEngagementReply).mockResolvedValue(pendingRow() as never);
  vi.mocked(claimSocialEngagementReply).mockResolvedValue(pendingRow({ status: "publishing" }) as never);
  vi.mocked(markSocialEngagementPosted).mockResolvedValue(undefined);
  vi.mocked(releaseSocialEngagementClaim).mockResolvedValue(undefined);
  vi.mocked(getMetaConnectionById).mockResolvedValue({
    id: "33333333-3333-4333-8333-333333333333",
    is_active: true, // pragma: allowlist secret
    status: "active",
    pageToken: "page-token"
  } as never);
  vi.mocked(replyToFacebookComment).mockResolvedValue({ commentId: "fb-1" });
  vi.mocked(replyToInstagramComment).mockResolvedValue({ commentId: "ig-1" });
});

describe("recordSocialCommentDraft", () => {
  it("stores a draft and notifies without posting when auto-post is off", async () => {
    await recordSocialCommentDraft(
      {
        platform: "facebook",
        externalId: "12345",
        parentId: "post",
        body: "Thank you!",
        authorId: "9",
        authorName: "Jane"
      },
      { id: "33333333-3333-4333-8333-333333333333", business_id: BIZ }
    );
    expect(insertSocialEngagementReply).toHaveBeenCalledWith(
      expect.objectContaining({ classification: "positive_simple", body: "Thank you!" })
    );
    expect(insertNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "social_reply_draft",
        summary: "Facebook comment is waiting for your reply",
        payload: expect.objectContaining({ thread_href: "/dashboard/marketing#social-replies" })
      })
    );
    expect(replyToFacebookComment).not.toHaveBeenCalled();
  });

  it("posts simple praise when the switch is on", async () => {
    vi.mocked(isSocialReplyAutoPositive).mockResolvedValue(true); // pragma: allowlist secret
    vi.mocked(insertSocialEngagementReply).mockResolvedValue({
      row: pendingRow({ platform: "instagram" }) as never,
      duplicate: false
    });
    vi.mocked(getSocialEngagementReply).mockResolvedValue(pendingRow({ platform: "instagram" }) as never);
    vi.mocked(claimSocialEngagementReply).mockResolvedValue(
      pendingRow({ platform: "instagram", status: "publishing" }) as never
    );
    vi.mocked(getBusinessConfig).mockResolvedValue({
      soul_md: "Stay professional.",
      identity_md: "",
      profile_md: "",
      emoji_intensity: 0
    } as never);
    await recordSocialCommentDraft(
      {
        platform: "instagram",
        externalId: "12345",
        parentId: "",
        body: "Thank you!",
        authorId: "",
        authorName: ""
      },
      { business_id: BIZ }
    );
    expect(replyToInstagramComment).toHaveBeenCalledWith("12345", "page-token", expect.any(String));
    expect(markSocialEngagementPosted).toHaveBeenCalledWith(BIZ, ROW_ID, "ig-1", true); // pragma: allowlist secret
    expect(insertNotification).not.toHaveBeenCalled();
  });

  it("logs and does not throw when the insert fails", async () => {
    vi.mocked(readBusinessName).mockResolvedValueOnce(null);
    vi.mocked(insertSocialEngagementReply).mockRejectedValueOnce("comment down");
    await expect(
      recordSocialCommentDraft(
        {
          platform: "facebook",
          externalId: "12345",
          parentId: "p",
          body: "Thanks",
          authorId: "1",
          authorName: "A"
        },
        { business_id: BIZ }
      )
    ).resolves.toBeUndefined();
    vi.mocked(insertSocialEngagementReply).mockRejectedValueOnce(new Error("comment down"));
    await recordSocialCommentDraft(
      {
        platform: "facebook",
        externalId: "12345",
        parentId: "p",
        body: "Thanks",
        authorId: "1",
        authorName: "A"
      },
      { business_id: BIZ }
    );
    vi.mocked(insertSocialEngagementReply).mockRejectedValueOnce(new Error("review down"));
    await recordSocialReviewDraft(
      {
        externalId: "99",
        body: "",
        authorId: "1",
        authorName: "A",
        rating: 5,
        recommendation: "POSITIVE"
      },
      { id: null, business_id: BIZ }
    );
    vi.mocked(insertSocialEngagementReply).mockRejectedValueOnce("review string");
    await recordSocialReviewDraft(
      {
        externalId: "98",
        body: "",
        authorId: "1",
        authorName: "A",
        rating: 5,
        recommendation: "POSITIVE"
      },
      { id: null, business_id: BIZ }
    );
    expect(logger.warn).toHaveBeenCalled();
  });

  it("notifies with the review summary and reports a dead send", async () => {
    vi.mocked(isSocialReplyAutoPositive).mockResolvedValue(true); // pragma: allowlist secret
    vi.mocked(insertSocialEngagementReply).mockResolvedValue({
      row: pendingRow({ kind: "review" }) as never,
      duplicate: false
    });
    vi.mocked(replyToFacebookComment).mockRejectedValueOnce(
      Object.assign(new Error("no permission"), { metaCode: 10 })
    );
    await recordSocialReviewDraft(
      {
        externalId: "12345",
        body: "",
        authorId: "1",
        authorName: "A",
        rating: 5,
        recommendation: "POSITIVE"
      },
      { id: "33333333-3333-4333-8333-333333333333", business_id: BIZ }
    );
    expect(insertNotification).toHaveBeenCalledWith(
      expect.objectContaining({ summary: "Facebook review is waiting for your reply" })
    );
    expect(reportMetaCallFailure).toHaveBeenCalledWith(
      BIZ,
      expect.anything(),
      expect.objectContaining({ surface: "social_reply" })
    );
    expect(releaseSocialEngagementClaim).toHaveBeenCalled();
  });

  it("still releases the claim when the token report itself throws", async () => {
    vi.mocked(isSocialReplyAutoPositive).mockResolvedValue(true); // pragma: allowlist secret
    vi.mocked(replyToFacebookComment).mockRejectedValueOnce(new Error("boom"));
    vi.mocked(reportMetaCallFailure).mockRejectedValueOnce("report down");
    await recordSocialCommentDraft(
      {
        platform: "facebook",
        externalId: "12345",
        parentId: "p",
        body: "Thank you!",
        authorId: "1",
        authorName: "A"
      },
      { business_id: BIZ }
    );
    expect(releaseSocialEngagementClaim).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "social reply token report failed",
      expect.objectContaining({ businessId: BIZ })
    );
    vi.mocked(replyToFacebookComment).mockRejectedValueOnce(new Error("boom again"));
    vi.mocked(reportMetaCallFailure).mockRejectedValueOnce(new Error("report down"));
    await recordSocialCommentDraft(
      {
        platform: "facebook",
        externalId: "12345",
        parentId: "p",
        body: "Thank you!",
        authorId: "1",
        authorName: "A"
      },
      { business_id: BIZ }
    );
  });
});

describe("approve and dismiss", () => {
  it("saves an edited draft and posts it", async () => {
    vi.mocked(updateSocialEngagementDraft).mockResolvedValue(pendingRow({ draft_text: "Edited" }) as never);
    const result = await approveSocialReply(BIZ, ROW_ID, "  Edited reply  ");
    expect(updateSocialEngagementDraft).toHaveBeenCalledWith(BIZ, ROW_ID, "Edited reply");
    expect(result).toMatchObject({ ok: true, graphReplyId: "fb-1" }); // pragma: allowlist secret
    expect(markSocialEngagementPosted).toHaveBeenCalledWith(BIZ, ROW_ID, "fb-1", false);
  });

  it("refuses an empty edit, an over-long edit, and a draft that is no longer pending", async () => {
    await expect(approveSocialReply(BIZ, ROW_ID, "   ")).resolves.toEqual({
      ok: false,
      reason: "not_claimed"
    });
    await expect(approveSocialReply(BIZ, ROW_ID, "x".repeat(2201))).resolves.toEqual({
      ok: false,
      reason: "not_claimed"
    });
    expect(updateSocialEngagementDraft).not.toHaveBeenCalled();
    vi.mocked(updateSocialEngagementDraft).mockResolvedValue(null);
    await expect(approveSocialReply(BIZ, ROW_ID, "Hello")).resolves.toEqual({
      ok: false,
      reason: "not_claimed"
    });
  });

  it("posts the stored draft when no replacement text is sent", async () => {
    await expect(approveSocialReply(BIZ, ROW_ID)).resolves.toMatchObject({ ok: true }); // pragma: allowlist secret
    expect(updateSocialEngagementDraft).not.toHaveBeenCalled();
  });

  it("dismisses a pending draft", async () => {
    vi.mocked(dismissSocialEngagementReply).mockResolvedValue(true); // pragma: allowlist secret
    await expect(dismissSocialReply(BIZ, ROW_ID)).resolves.toBe(true); // pragma: allowlist secret
    vi.mocked(getMetaConnectionById).mockResolvedValueOnce(null);
    vi.mocked(getSocialEngagementReply).mockResolvedValueOnce(pendingRow() as never);
    await expect(approveSocialReply(BIZ, ROW_ID)).resolves.toEqual({ ok: false, reason: "no_token" });
  });

  it("refuses a token on an inactive or pending connection", async () => {
    vi.mocked(getMetaConnectionById).mockResolvedValueOnce({
      is_active: false,
      status: "active",
      pageToken: "tok"
    } as never);
    await expect(approveSocialReply(BIZ, ROW_ID)).resolves.toEqual({ ok: false, reason: "no_token" });
    vi.mocked(getMetaConnectionById).mockResolvedValueOnce({
      is_active: true, // pragma: allowlist secret
      status: "pending",
      pageToken: "tok"
    } as never);
    await expect(approveSocialReply(BIZ, ROW_ID)).resolves.toEqual({ ok: false, reason: "no_token" });
    vi.mocked(getMetaConnectionById).mockResolvedValueOnce({
      is_active: true, // pragma: allowlist secret
      status: "active",
      pageToken: null
    } as never);
    await expect(approveSocialReply(BIZ, ROW_ID)).resolves.toEqual({ ok: false, reason: "no_token" });
  });
});

describe("pollBusinessSocialEngagement", () => {
  it("skips inactive connections and counts each ingest outcome", async () => {
    vi.mocked(listMetaConnections).mockResolvedValue([
      { id: "a", is_active: false, status: "active", page_id: "1", pageToken: "t", instagram_account_id: null },
      { id: "b", is_active: true, status: "pending", page_id: "1", pageToken: "t", instagram_account_id: null }, // pragma: allowlist secret
      { id: "c", is_active: true, status: "active", page_id: null, pageToken: "t", instagram_account_id: null }, // pragma: allowlist secret
      { id: "d", is_active: true, status: "active", page_id: "100", pageToken: null, instagram_account_id: null }, // pragma: allowlist secret
      {
        id: "e",
        is_active: true, // pragma: allowlist secret
        status: "active",
        page_id: "100",
        pageToken: "tok",
        instagram_account_id: "200"
      }
    ] as never);
    vi.mocked(graphRead).mockImplementation(async (path: string) => {
      if (String(path).endsWith("/feed")) {
        return { data: [{ id: "p", comments: { data: [{ id: "11", message: "Thank you!", from: { id: "9", name: "J" } }] } }] };
      }
      if (String(path).endsWith("/media")) {
        return { data: [{ id: "m", comments: { data: [{ id: "12", text: "how much?", username: "k" }] } }] };
      }
      if (String(path).endsWith("/ratings")) throw new Error("ratings down");
      return { data: [] };
    });
    vi.mocked(insertSocialEngagementReply)
      .mockResolvedValueOnce({ row: pendingRow(), duplicate: true }) // pragma: allowlist secret
      .mockResolvedValueOnce({ row: pendingRow({ id: "other", kind: "comment", platform: "instagram" }), duplicate: false });
    const summary = await pollBusinessSocialEngagement(BIZ);
    expect(summary.seen).toBe(2);
    expect(summary.duplicates).toBe(1);
    expect(summary.queued).toBe(1);
    expect(summary.errors).toBe(1);
  });

  it("counts an item whose ingest throws, and a posted auto reply", async () => {
    vi.mocked(listMetaConnections).mockResolvedValue([
      {
        id: "e",
        is_active: true, // pragma: allowlist secret
        status: "active",
        page_id: "100",
        pageToken: "tok",
        instagram_account_id: null
      }
    ] as never);
    vi.mocked(graphRead).mockImplementation(async (path: string) => {
      if (String(path).endsWith("/feed")) {
        return {
          data: [
            {
              id: "p",
              comments: {
                data: [
                  { id: "11", message: "Thank you!", from: { id: "9", name: "J" } },
                  { id: "13", message: "Thank you!", from: { id: "8", name: "K" } },
                  { id: "14", message: "Thank you!", from: { id: "7", name: "L" } }
                ]
              }
            }
          ]
        };
      }
      return { data: [] };
    });
    vi.mocked(isSocialReplyAutoPositive).mockResolvedValue(true); // pragma: allowlist secret
    vi.mocked(insertSocialEngagementReply)
      .mockRejectedValueOnce("item down")
      .mockRejectedValueOnce(new Error("item down"))
      .mockResolvedValueOnce({ row: pendingRow(), duplicate: false });
    const summary = await pollBusinessSocialEngagement(BIZ);
    expect(summary.errors).toBe(2);
    expect(summary.posted).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "social engagement poll item failed",
      expect.objectContaining({ externalId: "11" })
    );
  });
});
