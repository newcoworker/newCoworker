import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  claimSocialEngagementReply,
  dismissSocialEngagementReply,
  getSocialEngagementReply,
  insertSocialEngagementReply,
  isSocialReplyAutoPositive,
  listPendingSocialReplies,
  markSocialEngagementPosted,
  readBusinessName,
  reclaimStaleSocialEngagement,
  releaseSocialEngagementClaim,
  updateSocialEngagementDraft,
  updateSocialReplyAutoPositive
} from "@/lib/db/social-replies";

const BIZ = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";

function client() {
  const queue: Array<{ data: unknown; error: unknown }> = [];
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const exec = () => Promise.resolve(queue.shift() ?? { data: null, error: null });
  const self: Record<string, unknown> = {};
  for (const name of ["select", "eq", "is", "lt", "order", "limit", "update", "insert"]) {
    self[name] = vi.fn((...args: unknown[]) => {
      calls.push({ name, args });
      return self;
    });
  }
  self.maybeSingle = vi.fn(exec);
  self.single = vi.fn(exec);
  self.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
    exec().then(resolve, reject);
  const from = vi.fn(() => self);
  return { db: { from } as never, from, calls, queue };
}

const baseInput = {
  businessId: BIZ,
  connectionId: ID,
  platform: "facebook" as const,
  kind: "comment" as const,
  externalId: "c-1",
  parentId: "p-1",
  authorId: "u-1",
  authorName: "Jane",
  body: "Thanks!",
  rating: null,
  recommendation: null,
  draftText: "Thank you!",
  classification: "positive_simple",
  classificationReason: "positive_simple"
};

describe("social reply settings and names", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reads the auto switch and fails closed", async () => {
    const on = client();
    on.queue.push({ data: { social_reply_auto_positive: true }, error: null }); // pragma: allowlist secret
    await expect(isSocialReplyAutoPositive(BIZ, on.db)).resolves.toBe(true); // pragma: allowlist secret
    expect(on.from).toHaveBeenCalledWith("businesses");
    expect(on.calls.some((call) => call.name === "select" && call.args[0] === "social_reply_auto_positive")).toBe(
      true // pragma: allowlist secret
    );

    const off = client();
    off.queue.push({ data: { social_reply_auto_positive: false }, error: null });
    await expect(isSocialReplyAutoPositive(BIZ, off.db)).resolves.toBe(false);

    const missing = client();
    missing.queue.push({ data: null, error: null });
    await expect(isSocialReplyAutoPositive(BIZ, missing.db)).resolves.toBe(false);

    const errored = client();
    errored.queue.push({ data: null, error: { message: "down" } });
    await expect(isSocialReplyAutoPositive(BIZ, errored.db)).resolves.toBe(false);

    const nulled = client();
    nulled.queue.push({ data: { social_reply_auto_positive: null }, error: null });
    await expect(isSocialReplyAutoPositive(BIZ, nulled.db)).resolves.toBe(false);

    const m = client();
    m.queue.push({ data: { social_reply_auto_positive: true }, error: null }); // pragma: allowlist secret
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(m.db);
    await expect(isSocialReplyAutoPositive(BIZ)).resolves.toBe(true); // pragma: allowlist secret
  });

  it("writes the auto switch and throws on a write error", async () => {
    const ok = client();
    ok.queue.push({ data: null, error: null });
    await updateSocialReplyAutoPositive(BIZ, true, ok.db); // pragma: allowlist secret
    expect(ok.calls.find((call) => call.name === "update")?.args[0]).toEqual({
      social_reply_auto_positive: true // pragma: allowlist secret
    });

    const bad = client();
    bad.queue.push({ data: null, error: { message: "denied" } });
    await expect(updateSocialReplyAutoPositive(BIZ, false, bad.db)).rejects.toThrow(
      "updateSocialReplyAutoPositive: denied"
    );

    const fallback = client();
    fallback.queue.push({ data: null, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(fallback.db);
    await updateSocialReplyAutoPositive(BIZ, false);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });

  it("reads a trimmed business name and fails closed", async () => {
    const named = client();
    named.queue.push({ data: { name: "  Oak  " }, error: null });
    await expect(readBusinessName(BIZ, named.db)).resolves.toBe("Oak");

    const blank = client();
    blank.queue.push({ data: { name: "  " }, error: null });
    await expect(readBusinessName(BIZ, blank.db)).resolves.toBeNull();

    const missing = client();
    missing.queue.push({ data: null, error: { message: "down" } });
    await expect(readBusinessName(BIZ, missing.db)).resolves.toBeNull();

    const fallback = client();
    fallback.queue.push({ data: { name: "Oak" }, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(fallback.db);
    await expect(readBusinessName(BIZ)).resolves.toBe("Oak");
  });
});

describe("social engagement reply rows", () => {
  beforeEach(() => vi.clearAllMocks());

  it("inserts a pending draft and returns a duplicate without a second row", async () => {
    const created = client();
    created.queue.push({ data: { id: ID, status: "pending_review" }, error: null });
    const inserted = await insertSocialEngagementReply(baseInput, created.db);
    expect(inserted.duplicate).toBe(false);
    expect(created.calls.find((call) => call.name === "insert")?.args[0]).toMatchObject({
      business_id: BIZ,
      external_id: "c-1",
      status: "pending_review",
      auto_posted: false
    });

    const dup = client();
    dup.queue.push(
      { data: null, error: { code: "23505", message: "duplicate key value" } },
      { data: { id: ID }, error: null }
    );
    const again = await insertSocialEngagementReply(baseInput, dup.db);
    expect(again).toEqual({ row: { id: ID }, duplicate: true }); // pragma: allowlist secret

    const messageDup = client();
    messageDup.queue.push(
      { data: null, error: { message: "duplicate key value" } },
      { data: null, error: null }
    );
    await expect(insertSocialEngagementReply(baseInput, messageDup.db)).rejects.toThrow(
      "duplicate but row missing"
    );

    const bare = client();
    bare.queue.push({ data: null, error: { code: "XX" } });
    await expect(insertSocialEngagementReply(baseInput, bare.db)).rejects.toThrow(
      "insertSocialEngagementReply"
    );

    const other = client();
    other.queue.push({ data: null, error: { code: "XX", message: "boom" } });
    await expect(insertSocialEngagementReply(baseInput, other.db)).rejects.toThrow(
      "insertSocialEngagementReply: boom"
    );

    const lookupFail = client();
    lookupFail.queue.push(
      { data: null, error: { code: "23505", message: "duplicate key" } },
      { data: null, error: { message: "lookup down" } }
    );
    await expect(insertSocialEngagementReply(baseInput, lookupFail.db)).rejects.toThrow(
      "insertSocialEngagementReply: lookup down"
    );

    const fallback = client();
    fallback.queue.push({ data: { id: ID }, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(fallback.db);
    await insertSocialEngagementReply(baseInput);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });

  it("gets, lists, claims, posts, releases, reclaims, dismisses, and edits", async () => {
    const got = client();
    got.queue.push({ data: { id: ID }, error: null });
    await expect(getSocialEngagementReply(BIZ, ID, got.db)).resolves.toEqual({ id: ID });
    const missing = client();
    missing.queue.push({ data: null, error: { message: "nope" } });
    await expect(getSocialEngagementReply(BIZ, ID, missing.db)).rejects.toThrow("getSocialEngagementReply: nope");
    const none = client();
    none.queue.push({ data: null, error: null });
    await expect(getSocialEngagementReply(BIZ, ID, none.db)).resolves.toBeNull();
    const getFallback = client();
    getFallback.queue.push({ data: { id: ID }, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(getFallback.db);
    await getSocialEngagementReply(BIZ, ID);

    const listed = client();
    listed.queue.push({ data: [{ id: ID }], error: null });
    await expect(listPendingSocialReplies(BIZ, listed.db)).resolves.toEqual([{ id: ID }]);
    expect(listed.calls.find((call) => call.name === "eq" && call.args[0] === "status")?.args[1]).toBe(
      "pending_review"
    );
    const listFail = client();
    listFail.queue.push({ data: null, error: { message: "list down" } });
    await expect(listPendingSocialReplies(BIZ, listFail.db)).rejects.toThrow("listPendingSocialReplies: list down");
    const listEmpty = client();
    listEmpty.queue.push({ data: null, error: null });
    await expect(listPendingSocialReplies(BIZ, listEmpty.db)).resolves.toEqual([]);
    const listFallback = client();
    listFallback.queue.push({ data: [], error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(listFallback.db);
    await listPendingSocialReplies(BIZ);

    const claimed = client();
    claimed.queue.push({ data: { id: ID, status: "publishing" }, error: null });
    await expect(claimSocialEngagementReply(BIZ, ID, claimed.db)).resolves.toMatchObject({ status: "publishing" });
    expect(claimed.calls.find((call) => call.name === "is")?.args).toEqual(["graph_reply_id", null]);
    const claimMiss = client();
    claimMiss.queue.push({ data: null, error: null });
    await expect(claimSocialEngagementReply(BIZ, ID, claimMiss.db)).resolves.toBeNull();
    const claimFail = client();
    claimFail.queue.push({ data: null, error: { message: "claim down" } });
    await expect(claimSocialEngagementReply(BIZ, ID, claimFail.db)).rejects.toThrow("claimSocialEngagementReply: claim down");
    const claimFallback = client();
    claimFallback.queue.push({ data: { id: ID }, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(claimFallback.db);
    await claimSocialEngagementReply(BIZ, ID);

    const posted = client();
    posted.queue.push({ data: { id: ID }, error: null });
    await markSocialEngagementPosted(BIZ, ID, "g-1", true, posted.db); // pragma: allowlist secret
    expect(posted.calls.find((call) => call.name === "update")?.args[0]).toMatchObject({
      status: "posted",
      graph_reply_id: "g-1",
      auto_posted: true, // pragma: allowlist secret
      last_error: null
    });
    const postMiss = client();
    postMiss.queue.push({ data: null, error: null });
    await expect(markSocialEngagementPosted(BIZ, ID, null, false, postMiss.db)).rejects.toThrow("not claimed");
    const postFail = client();
    postFail.queue.push({ data: null, error: { message: "post down" } });
    await expect(markSocialEngagementPosted(BIZ, ID, null, false, postFail.db)).rejects.toThrow(
      "markSocialEngagementPosted: post down"
    );
    const postFallback = client();
    postFallback.queue.push({ data: { id: ID }, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(postFallback.db);
    await markSocialEngagementPosted(BIZ, ID, "g-2", false);

    const released = client();
    released.queue.push({ data: { id: ID }, error: null });
    await releaseSocialEngagementClaim(BIZ, ID, "permission", released.db);
    const releaseMiss = client();
    releaseMiss.queue.push({ data: null, error: null });
    await expect(releaseSocialEngagementClaim(BIZ, ID, "x", releaseMiss.db)).rejects.toThrow("not publishing");
    const releaseFail = client();
    releaseFail.queue.push({ data: null, error: { message: "rel down" } });
    await expect(releaseSocialEngagementClaim(BIZ, ID, "x", releaseFail.db)).rejects.toThrow(
      "releaseSocialEngagementClaim: rel down"
    );
    const releaseFallback = client();
    releaseFallback.queue.push({ data: { id: ID }, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(releaseFallback.db);
    await releaseSocialEngagementClaim(BIZ, ID, "x");

    const reclaimed = client();
    reclaimed.queue.push({ data: { id: ID, status: "pending_review" }, error: null });
    await expect(reclaimStaleSocialEngagement(BIZ, ID, "2020-01-01T00:00:00.000Z", reclaimed.db)).resolves.toMatchObject({
      id: ID
    });
    expect(reclaimed.calls.find((call) => call.name === "lt")?.args[0]).toBe("updated_at");
    const reclaimMiss = client();
    reclaimMiss.queue.push({ data: null, error: null });
    await expect(reclaimStaleSocialEngagement(BIZ, ID, "2020-01-01T00:00:00.000Z", reclaimMiss.db)).resolves.toBeNull();
    const reclaimFail = client();
    reclaimFail.queue.push({ data: null, error: { message: "old" } });
    await expect(reclaimStaleSocialEngagement(BIZ, ID, "2020-01-01T00:00:00.000Z", reclaimFail.db)).rejects.toThrow(
      "reclaimStaleSocialEngagement: old"
    );
    const reclaimFallback = client();
    reclaimFallback.queue.push({ data: null, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(reclaimFallback.db);
    await reclaimStaleSocialEngagement(BIZ, ID, "2020-01-01T00:00:00.000Z");

    const dismissed = client();
    dismissed.queue.push({ data: { id: ID }, error: null });
    await expect(dismissSocialEngagementReply(BIZ, ID, dismissed.db)).resolves.toBe(true); // pragma: allowlist secret
    const dismissMiss = client();
    dismissMiss.queue.push({ data: null, error: null });
    await expect(dismissSocialEngagementReply(BIZ, ID, dismissMiss.db)).resolves.toBe(false);
    const dismissFail = client();
    dismissFail.queue.push({ data: null, error: { message: "no" } });
    await expect(dismissSocialEngagementReply(BIZ, ID, dismissFail.db)).rejects.toThrow(
      "dismissSocialEngagementReply: no"
    );
    const dismissFallback = client();
    dismissFallback.queue.push({ data: { id: ID }, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(dismissFallback.db);
    await dismissSocialEngagementReply(BIZ, ID);

    const edited = client();
    edited.queue.push({ data: { id: ID, draft_text: "Hi" }, error: null });
    await expect(updateSocialEngagementDraft(BIZ, ID, "Hi", edited.db)).resolves.toMatchObject({ draft_text: "Hi" });
    const editMiss = client();
    editMiss.queue.push({ data: null, error: null });
    await expect(updateSocialEngagementDraft(BIZ, ID, "Hi", editMiss.db)).resolves.toBeNull();
    const editFail = client();
    editFail.queue.push({ data: null, error: { message: "edit" } });
    await expect(updateSocialEngagementDraft(BIZ, ID, "Hi", editFail.db)).rejects.toThrow(
      "updateSocialEngagementDraft: edit"
    );
    const editFallback = client();
    editFallback.queue.push({ data: { id: ID }, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(editFallback.db);
    await updateSocialEngagementDraft(BIZ, ID, "Hi");
  });
});
