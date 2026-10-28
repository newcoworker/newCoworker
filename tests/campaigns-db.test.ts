/**
 * Email campaigns DB access (src/lib/campaigns/db.ts): success + error
 * paths for every helper, guarded transitions, and the idempotent
 * recipient-snapshot insert.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));

import {
  claimRecipient,
  countRecipientsByStatus,
  deleteEmailCampaign,
  deletePendingRecipients,
  getEmailCampaign,
  insertCampaignRecipients,
  insertEmailCampaign,
  listDueScheduledCampaigns,
  listCampaignEngagementCounts,
  listEmailCampaigns,
  listPendingRecipients,
  listSendingCampaigns,
  markRecipient,
  patchEmailCampaign,
  skipAllPendingRecipients,
  stampRecipientProviderMessageId,
  transitionEmailCampaign,
  listCampaignAudienceBoards
} from "@/lib/campaigns/db";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CAMPAIGN = "22222222-2222-4222-8222-222222222222";

type Chain = Record<string, ReturnType<typeof vi.fn>> & PromiseLike<unknown>;

function chain(terminal?: unknown): Chain {
  const c: Record<string, unknown> = {};
  for (const m of ["select", "insert", "update", "delete", "upsert", "eq", "neq", "lte", "is", "not", "order", "limit", "contains"]) {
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

describe("listEmailCampaigns / getEmailCampaign", () => {
  it("lists (explicit client) and gets (default client)", async () => {
    const c = chain({ data: [{ id: CAMPAIGN }], error: null });
    expect(await listEmailCampaigns(BIZ, makeDb(c))).toEqual([{ id: CAMPAIGN }]);

    const g = chain();
    g.maybeSingle.mockResolvedValue({ data: { id: CAMPAIGN }, error: null });
    defaultClientSpy.mockReturnValue(makeDb(g));
    expect(await getEmailCampaign(BIZ, CAMPAIGN)).toEqual({ id: CAMPAIGN });
  });

  it("null payloads coerce and errors throw", async () => {
    const empty = chain({ data: null, error: null });
    expect(await listEmailCampaigns(BIZ, makeDb(empty))).toEqual([]);
    const g = chain();
    g.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(await getEmailCampaign(BIZ, CAMPAIGN, makeDb(g))).toBeNull();

    await expect(
      listEmailCampaigns(BIZ, makeDb(chain({ data: null, error: { message: "l" } })))
    ).rejects.toThrow(/l/);
    const ge = chain();
    ge.maybeSingle.mockResolvedValue({ data: null, error: { message: "g" } });
    await expect(getEmailCampaign(BIZ, CAMPAIGN, makeDb(ge))).rejects.toThrow(/g/);
  });
});

describe("insert / patch / delete", () => {
  const row = { business_id: BIZ, subject: "s", body_md: "b", audience_tag: "" };

  it("inserts and returns the row; throws on error", async () => {
    const c = chain();
    c.single.mockResolvedValue({ data: { id: CAMPAIGN, ...row }, error: null });
    expect(await insertEmailCampaign(row, makeDb(c))).toMatchObject({ id: CAMPAIGN });

    const e = chain();
    e.single.mockResolvedValue({ data: null, error: { message: "ins" } });
    await expect(insertEmailCampaign(row, makeDb(e))).rejects.toThrow(/ins/);
  });

  it("patches with updated_at and deletes; throws on errors", async () => {
    const c = chain({ error: null });
    await patchEmailCampaign(BIZ, CAMPAIGN, { subject: "t" }, makeDb(c));
    expect(c.update).toHaveBeenCalledWith(
      expect.objectContaining({ subject: "t", updated_at: expect.any(String) })
    );
    await expect(
      patchEmailCampaign(BIZ, CAMPAIGN, {}, makeDb(chain({ error: { message: "p" } })))
    ).rejects.toThrow(/p/);

    const del = chain({ data: [{ id: CAMPAIGN }], error: null });
    expect(await deleteEmailCampaign(BIZ, CAMPAIGN, makeDb(del))).toBe(true);
    // The delete is status-guarded: a mid-send campaign survives.
    expect(del.neq).toHaveBeenCalledWith("status", "sending");
    const guarded = chain({ data: [], error: null });
    expect(await deleteEmailCampaign(BIZ, CAMPAIGN, makeDb(guarded))).toBe(false);
    await expect(
      deleteEmailCampaign(BIZ, CAMPAIGN, makeDb(chain({ data: null, error: { message: "d" } })))
    ).rejects.toThrow(/d/);
  });
});

describe("transitionEmailCampaign", () => {
  it("reports whether the guarded transition moved a row", async () => {
    const moved = chain({ data: [{ id: CAMPAIGN }], error: null });
    expect(
      await transitionEmailCampaign(BIZ, CAMPAIGN, "scheduled", { status: "sending" }, makeDb(moved))
    ).toBe(true);
    expect(moved.eq).toHaveBeenCalledWith("status", "scheduled");

    const lost = chain({ data: [], error: null });
    expect(
      await transitionEmailCampaign(BIZ, CAMPAIGN, "scheduled", { status: "sending" }, makeDb(lost))
    ).toBe(false);

    await expect(
      transitionEmailCampaign(
        BIZ,
        CAMPAIGN,
        "scheduled",
        { status: "sending" },
        makeDb(chain({ data: null, error: { message: "t" } }))
      )
    ).rejects.toThrow(/t/);
  });
});

describe("due/sending scans", () => {
  it("filters by status and coerces null data", async () => {
    const due = chain({ data: [{ id: CAMPAIGN }], error: null });
    expect(await listDueScheduledCampaigns("2026-07-16T00:00:00Z", makeDb(due))).toHaveLength(1);
    expect(due.eq).toHaveBeenCalledWith("status", "scheduled");
    expect(due.lte).toHaveBeenCalledWith("send_at", "2026-07-16T00:00:00Z");

    const sending = chain({ data: null, error: null });
    expect(await listSendingCampaigns(makeDb(sending))).toEqual([]);
    expect(sending.eq).toHaveBeenCalledWith("status", "sending");

    const dueNull = chain({ data: null, error: null });
    expect(await listDueScheduledCampaigns("2026-07-16T00:00:00Z", makeDb(dueNull))).toEqual([]);
    const pendingNull = chain({ data: null, error: null });
    expect(await listPendingRecipients(CAMPAIGN, 10, makeDb(pendingNull))).toEqual([]);

    await expect(
      listDueScheduledCampaigns("x", makeDb(chain({ data: null, error: { message: "due" } })))
    ).rejects.toThrow(/due/);
    await expect(
      listSendingCampaigns(makeDb(chain({ data: null, error: { message: "send" } })))
    ).rejects.toThrow(/send/);
  });

  it("scopes both scans to one business when businessId is passed", async () => {
    const due = chain({ data: [], error: null });
    await listDueScheduledCampaigns("2026-07-16T00:00:00Z", makeDb(due), BIZ);
    expect(due.eq).toHaveBeenCalledWith("business_id", BIZ);

    const sending = chain({ data: [], error: null });
    await listSendingCampaigns(makeDb(sending), BIZ);
    expect(sending.eq).toHaveBeenCalledWith("business_id", BIZ);
  });

  it("omits the business filter when businessId is null or undefined", async () => {
    const due = chain({ data: [], error: null });
    await listDueScheduledCampaigns("2026-07-16T00:00:00Z", makeDb(due), null);
    expect(due.eq).not.toHaveBeenCalledWith("business_id", expect.anything());

    const sending = chain({ data: [], error: null });
    await listSendingCampaigns(makeDb(sending), undefined);
    expect(sending.eq).not.toHaveBeenCalledWith("business_id", expect.anything());
  });
});

describe("default-client paths", () => {
  it("every helper resolves the service client when none is injected", async () => {
    const listChain = chain({ data: [], error: null });
    defaultClientSpy.mockReturnValue(makeDb(listChain));
    await listEmailCampaigns(BIZ);
    await listDueScheduledCampaigns("2026-07-16T00:00:00Z");
    await listSendingCampaigns();
    await listPendingRecipients(CAMPAIGN, 10);
    await insertCampaignRecipients([
      { campaign_id: CAMPAIGN, business_id: BIZ, contact_id: "x", email: "a@b.c" }
    ]);
    await markRecipient("r1", "sent", null);
    await claimRecipient("r1");
    const stampChain = chain({ data: [{ id: "r1" }], error: null });
    defaultClientSpy.mockReturnValue(makeDb(stampChain));
    await stampRecipientProviderMessageId("r1", "re_msg_1");
    await countRecipientsByStatus(CAMPAIGN, "sent");
    await deletePendingRecipients(CAMPAIGN);
    await patchEmailCampaign(BIZ, CAMPAIGN, { subject: "t" });
    await transitionEmailCampaign(BIZ, CAMPAIGN, "draft", { status: "cancelled" });
    await deleteEmailCampaign(BIZ, CAMPAIGN);

    const insChain = chain();
    insChain.single.mockResolvedValue({ data: { id: CAMPAIGN }, error: null });
    defaultClientSpy.mockReturnValue(makeDb(insChain));
    await insertEmailCampaign({ business_id: BIZ, subject: "s", body_md: "b", audience_tag: "" });
    expect(defaultClientSpy).toHaveBeenCalled();
  });
});

describe("recipients", () => {
  it("snapshot insert is a no-op for empty rows and upserts ignoring duplicates", async () => {
    const c = chain({ error: null });
    await insertCampaignRecipients([], makeDb(c));
    expect(c.upsert).not.toHaveBeenCalled();

    const rows = [{ campaign_id: CAMPAIGN, business_id: BIZ, contact_id: "x", email: "a@b.c" }];
    await insertCampaignRecipients(rows, makeDb(c));
    expect(c.upsert).toHaveBeenCalledWith(rows, {
      onConflict: "campaign_id,contact_id",
      ignoreDuplicates: true
    });
    await expect(
      insertCampaignRecipients(rows, makeDb(chain({ error: { message: "snap" } })))
    ).rejects.toThrow(/snap/);
  });

  it("clears only PENDING rows before a re-snapshot", async () => {
    const c = chain({ error: null });
    await deletePendingRecipients(CAMPAIGN, makeDb(c));
    expect(c.delete).toHaveBeenCalled();
    expect(c.eq).toHaveBeenCalledWith("status", "pending");
    await expect(
      deletePendingRecipients(CAMPAIGN, makeDb(chain({ error: { message: "dp" } })))
    ).rejects.toThrow(/dp/);
  });

  it("claims atomically (pending → sent) and reports lost claims", async () => {
    const won = chain({ data: [{ id: "r1" }], error: null });
    expect(await claimRecipient("r1", makeDb(won))).toBe(true);
    expect(won.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: "sent", sent_at: expect.any(String) })
    );
    expect(won.eq).toHaveBeenCalledWith("status", "pending");

    const lost = chain({ data: [], error: null });
    expect(await claimRecipient("r1", makeDb(lost))).toBe(false);
    await expect(
      claimRecipient("r1", makeDb(chain({ data: null, error: { message: "cl" } })))
    ).rejects.toThrow(/cl/);
  });

  it("counts recipients by status (null count coerces to 0)", async () => {
    const c = chain();
    (c as unknown as { then: unknown }).then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve({ count: 7, error: null }).then(resolve);
    expect(await countRecipientsByStatus("c-1", "sent", makeDb(c))).toBe(7);

    const nullCount = chain();
    (nullCount as unknown as { then: unknown }).then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve({ count: null, error: null }).then(resolve);
    expect(await countRecipientsByStatus("c-1", "failed", makeDb(nullCount))).toBe(0);

    const err = chain();
    (err as unknown as { then: unknown }).then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve({ count: null, error: { message: "cnt" } }).then(resolve);
    await expect(countRecipientsByStatus("c-1", "sent", makeDb(err))).rejects.toThrow(/cnt/);
  });

  it("lists pending batches and stamps outcomes", async () => {
    const c = chain({ data: [{ id: "r1" }], error: null });
    expect(await listPendingRecipients(CAMPAIGN, 50, makeDb(c))).toEqual([{ id: "r1" }]);
    expect(c.limit).toHaveBeenCalledWith(50);
    await expect(
      listPendingRecipients(CAMPAIGN, 50, makeDb(chain({ data: null, error: { message: "lp" } })))
    ).rejects.toThrow(/lp/);

    const sent = chain({ error: null });
    await markRecipient("r1", "sent", null, makeDb(sent));
    expect(sent.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: "sent", sent_at: expect.any(String) })
    );
    const failed = chain({ error: null });
    await markRecipient("r1", "failed", "boom", makeDb(failed));
    expect(failed.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", error_detail: "boom", sent_at: null })
    );
    await expect(
      markRecipient("r1", "sent", null, makeDb(chain({ error: { message: "mr" } })))
    ).rejects.toThrow(/mr/);

    const skipped = chain({ data: [{ id: "r1" }, { id: "r2" }], error: null });
    expect(await skipAllPendingRecipients(CAMPAIGN, "tier blocked", makeDb(skipped))).toBe(2);
    expect(skipped.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: "skipped", error_detail: "tier blocked", sent_at: null })
    );
    expect(skipped.eq).toHaveBeenCalledWith("status", "pending");
    expect(await skipAllPendingRecipients(CAMPAIGN, "x", makeDb(chain({ data: null, error: null })))).toBe(
      0
    );
    const viaDefault = chain({ data: [{ id: "r3" }], error: null });
    defaultClientSpy.mockReturnValue(makeDb(viaDefault));
    expect(await skipAllPendingRecipients(CAMPAIGN, "default")).toBe(1);
    expect(defaultClientSpy).toHaveBeenCalled();
    await expect(
      skipAllPendingRecipients(CAMPAIGN, "x", makeDb(chain({ error: { message: "sp" } })))
    ).rejects.toThrow(/sp/);
  });

  it("stamps the Resend message id and refuses a write that matches no row", async () => {
    const stamped = chain({ data: [{ id: "r1" }], error: null });
    await stampRecipientProviderMessageId("r1", "re_msg_1", makeDb(stamped));
    expect(stamped.update).toHaveBeenCalledWith({ provider_message_id: "re_msg_1" });
    expect(stamped.eq).toHaveBeenCalledWith("id", "r1");
    expect(stamped.select).toHaveBeenCalledWith("id");

    await expect(
      stampRecipientProviderMessageId(
        "r1",
        "re_msg_1",
        makeDb(chain({ error: { message: "stamp" } }))
      )
    ).rejects.toThrow(/stamp/);

    await expect(
      stampRecipientProviderMessageId("missing", "re_msg_1", makeDb(chain({ data: [], error: null })))
    ).rejects.toThrow(/no row/);
    await expect(
      stampRecipientProviderMessageId(
        "missing",
        "re_msg_1",
        makeDb(chain({ data: null, error: null }))
      )
    ).rejects.toThrow(/no row/);
  });
});

describe("listCampaignAudienceBoards", () => {
  it("groups the tenant's stages into boards", async () => {
    const chain: Record<string, unknown> = {};
    for (const m of ["select", "eq"]) chain[m] = () => chain;
    chain.order = async () => ({
      data: [
        { id: "a", pipeline_id: "p1", name: "New Lead", position: 0 },
        { id: "b", pipeline_id: "p1", name: "Won", position: 4 }
      ],
      error: null
    });
    const db = { from: () => chain } as never;
    const boards = await listCampaignAudienceBoards(BIZ, db);
    expect(boards).toHaveLength(1);
    expect(boards[0].map((s) => s.name)).toEqual(["New Lead", "Won"]);
  });

  it("answers no boards on a read error, so the closed rule cannot apply", async () => {
    // Fail-OPEN on purpose, the opposite of the outreach nudge: an owner
    // approved a recipient count, so mailing fewer than promised is worse
    // than mailing the count they saw.
    const chain: Record<string, unknown> = {};
    for (const m of ["select", "eq"]) chain[m] = () => chain;
    chain.order = async () => ({ data: null, error: { message: "boom" } });
    expect(await listCampaignAudienceBoards(BIZ, { from: () => chain } as never)).toEqual([]);
  });

  it("uses the default service client when none is provided", async () => {
    const chain: Record<string, unknown> = {};
    for (const m of ["select", "eq"]) chain[m] = () => chain;
    chain.order = async () => ({ data: [], error: null });
    defaultClientSpy.mockReturnValue({ from: () => chain });
    expect(await listCampaignAudienceBoards(BIZ)).toEqual([]);
    expect(defaultClientSpy).toHaveBeenCalled();
  });

  it("answers no boards for a tenant who never made one", async () => {
    const chain: Record<string, unknown> = {};
    for (const m of ["select", "eq"]) chain[m] = () => chain;
    chain.order = async () => ({ data: null, error: null });
    expect(await listCampaignAudienceBoards(BIZ, { from: () => chain } as never)).toEqual([]);
  });
});

describe("listCampaignEngagementCounts", () => {
  it("maps opened and clicked totals, including numeric strings", async () => {
    const rpc = vi.fn(async () => ({
      data: [
        { campaign_id: CAMPAIGN, opened: "4", clicked: 1 },
        { campaign_id: "33333333-3333-4333-8333-333333333333", opened: 0, clicked: 0 }
      ],
      error: null
    }));
    const counts = await listCampaignEngagementCounts(BIZ, { rpc } as never);
    expect(rpc).toHaveBeenCalledWith("campaign_engagement_counts", { p_business_id: BIZ });
    expect(counts.get(CAMPAIGN)).toEqual({ opened: 4, clicked: 1 });
    expect(counts.get("33333333-3333-4333-8333-333333333333")).toEqual({ opened: 0, clicked: 0 });
  });

  it("returns an empty map when the call has no rows", async () => {
    const rpc = vi.fn(async () => ({ data: null, error: null }));
    expect(await listCampaignEngagementCounts(BIZ, { rpc } as never)).toEqual(new Map());
  });

  it("throws the database error", async () => {
    const rpc = vi.fn(async () => ({ data: null, error: { message: "counts down" } }));
    await expect(listCampaignEngagementCounts(BIZ, { rpc } as never)).rejects.toThrow(/counts down/);
  });

  it("uses the default service client when none is provided", async () => {
    const rpc = vi.fn(async () => ({ data: [], error: null }));
    defaultClientSpy.mockReturnValue({ rpc });
    expect(await listCampaignEngagementCounts(BIZ)).toEqual(new Map());
    expect(defaultClientSpy).toHaveBeenCalled();
  });
});
