import { describe, expect, it, vi } from "vitest";
import type { SocialReplyRow } from "@/lib/db/social-replies";
import { ingestSocialEngagement, type InboundEngagement, type IngestDeps } from "@/lib/social/engagement-pipeline";

const BIZ = "11111111-1111-4111-8111-111111111111";

function inbound(over: Partial<InboundEngagement> = {}): InboundEngagement {
  return {
    businessId: BIZ,
    connectionId: "conn",
    platform: "instagram",
    kind: "comment",
    externalId: "55",
    parentId: "media",
    authorId: "user",
    authorName: "Jane",
    body: "Thank you!",
    rating: null,
    recommendation: null,
    ...over
  };
}

function stored(over: Partial<SocialReplyRow> = {}): SocialReplyRow {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    business_id: BIZ,
    meta_connection_id: "conn",
    platform: "instagram",
    kind: "comment",
    external_id: "55",
    parent_id: "media",
    author_id: "user",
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

function harness(over: Partial<IngestDeps> = {}) {
  const insert = vi.fn(async () => ({ row: stored(), duplicate: false }));
  const publish = vi.fn(async () => ({ ok: true as const, alreadyPosted: false, graphReplyId: "g" })); // pragma: allowlist secret
  const notify = vi.fn(async () => undefined);
  const deps: IngestDeps = {
    autoPositive: vi.fn(async () => false),
    voice: vi.fn(async () => ({
      businessName: "Oak",
      soulMd: "Be warm.",
      identityMd: "",
      profileMd: "",
      emojiIntensity: 0
    })),
    insert,
    publish,
    notify,
    ...over
  };
  return { deps, insert, publish, notify };
}

describe("ingestSocialEngagement", () => {
  it("queues a draft and notifies the owner when auto-post is off", async () => {
    const { deps, publish, notify, insert } = harness();
    await expect(ingestSocialEngagement(inbound(), deps)).resolves.toEqual({
      outcome: "queued",
      id: stored().id
    });
    expect(publish).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledOnce();
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        draftText: expect.stringContaining("Thank you"),
        classification: "positive_simple"
      })
    );
  });

  it("posts simple praise when the switch is on, and queues again if the send fails", async () => {
    const posted = harness({ autoPositive: vi.fn(async () => true) }); // pragma: allowlist secret
    await expect(ingestSocialEngagement(inbound(), posted.deps)).resolves.toEqual({
      outcome: "posted",
      id: stored().id
    });
    expect(posted.publish).toHaveBeenCalledWith(BIZ, stored().id, true); // pragma: allowlist secret
    expect(posted.notify).not.toHaveBeenCalled();

    const failed = harness({
      autoPositive: vi.fn(async () => true), // pragma: allowlist secret
      publish: vi.fn(async () => ({ ok: false as const, reason: "permission" as const }))
    });
    await expect(ingestSocialEngagement(inbound(), failed.deps)).resolves.toEqual({
      outcome: "queued_after_publish_error",
      id: stored().id,
      reason: "permission"
    });
    expect(failed.notify).toHaveBeenCalledOnce();
  });

  it("does not auto-post a question even when the switch is on", async () => {
    const { deps, publish, notify } = harness({ autoPositive: vi.fn(async () => true) }); // pragma: allowlist secret
    const result = await ingestSocialEngagement(inbound({ body: "how much?" }), deps);
    expect(result.outcome).toBe("queued");
    expect(publish).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledOnce();
  });

  it("returns a duplicate without publishing or notifying", async () => {
    const { deps, publish, notify } = harness({
      insert: vi.fn(async () => ({ row: stored(), duplicate: true })) // pragma: allowlist secret
    });
    await expect(ingestSocialEngagement(inbound(), deps)).resolves.toEqual({
      outcome: "duplicate",
      id: stored().id
    });
    expect(publish).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("does not auto-post when a public comment flow would also reply", async () => {
    const blocked = harness({
      autoPositive: vi.fn(async () => true), // pragma: allowlist secret
      blocksAutoPost: vi.fn(async () => true) // pragma: allowlist secret
    });
    await expect(ingestSocialEngagement(inbound(), blocked.deps)).resolves.toMatchObject({
      outcome: "queued"
    });
    expect(blocked.publish).not.toHaveBeenCalled();

    const broken = harness({
      autoPositive: vi.fn(async () => true), // pragma: allowlist secret
      blocksAutoPost: vi.fn(async () => {
        throw new Error("flows down");
      })
    });
    await expect(ingestSocialEngagement(inbound(), broken.deps)).resolves.toMatchObject({
      outcome: "queued"
    });
    expect(broken.publish).not.toHaveBeenCalled();

    const review = harness({
      autoPositive: vi.fn(async () => true), // pragma: allowlist secret
      blocksAutoPost: vi.fn(async () => true) // pragma: allowlist secret
    });
    await expect(
      ingestSocialEngagement(inbound({ kind: "review", platform: "facebook", body: "", rating: 5 }), review.deps)
    ).resolves.toMatchObject({ outcome: "posted" });
    expect(review.deps.blocksAutoPost).not.toHaveBeenCalled();
  });

  it("stores a null rating when the review stars are not 1 through 5", async () => {
    const { deps, insert } = harness();
    await ingestSocialEngagement(inbound({ kind: "review", platform: "facebook", rating: 9, body: "" }), deps);
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ rating: null }));
  });
});
