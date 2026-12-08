/**
 * Tests for the Messenger channel data layer (src/lib/messenger/db.ts):
 * conversation upsert (race-safe), mid-deduped message appends, the job
 * lifecycle RPC wrappers, the 24h-window predicate, and list projections.
 */
import { describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));

import {
  appendMessengerMessage,
  applyMessengerDeliveryStatus,
  deliveryStatusOutranks,
  claimMessengerJob,
  completeMessengerJob,
  deleteMessengerMessage,
  failMessengerJob,
  getMessengerConversationById,
  getMessengerConversationByIdentityPublic,
  insertMessengerJob,
  insertOutboundMessengerConversation,
  listMessengerConversationPage,
  listMessengerMessages,
  MESSENGER_WINDOW_MS,
  messengerWindowOpen,
  reclaimStaleMessengerJobs,
  requeueMessengerJob,
  setMessengerConversationLanguage,
  updateMessengerConversationBrand,
  updateMessengerConversationContact,
  upsertMessengerConversation,
  findMessengerConversation,
  setMessengerConversationReferral
} from "@/lib/messenger/db";

type Chain = {
  select: ReturnType<typeof vi.fn>;
  insert: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  eq: ReturnType<typeof vi.fn>;
  is: ReturnType<typeof vi.fn>;
  or: ReturnType<typeof vi.fn>;
  order: ReturnType<typeof vi.fn>;
  limit: ReturnType<typeof vi.fn>;
  single: ReturnType<typeof vi.fn>;
  maybeSingle: ReturnType<typeof vi.fn>;
};

function chain(terminal?: unknown): Chain & PromiseLike<unknown> {
  const c = {
    select: vi.fn(() => c),
    insert: vi.fn(() => c),
    update: vi.fn(() => c),
    eq: vi.fn(() => c),
    is: vi.fn(() => c),
    or: vi.fn(() => c),
    order: vi.fn(() => c),
    limit: vi.fn(() => c),
    single: vi.fn(),
    maybeSingle: vi.fn(),
    then: (resolve: (v: unknown) => unknown) => Promise.resolve(terminal).then(resolve)
  };
  return c as never;
}

function makeDb(c: unknown, rpc?: ReturnType<typeof vi.fn>) {
  return { from: vi.fn(() => c), rpc: rpc ?? vi.fn() } as never;
}

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONV_ID = "22222222-2222-4222-8222-222222222222";

const IDENTITY = {
  businessId: BIZ,
  pageId: "p1",
  platform: "messenger" as const,
  psid: "psid-1"
};

const CONVERSATION = {
  id: CONV_ID,
  business_id: BIZ,
  page_id: "p1",
  platform: "messenger",
  psid: "psid-1",
  display_name: null,
  contact_phone: null,
  status: "active",
  last_user_message_at: "2026-07-15T20:00:00Z",
  created_at: "2026-07-15T19:00:00Z",
  updated_at: "2026-07-15T20:00:00Z"
};

describe("messengerWindowOpen", () => {
  it("is open inside 24h, closed after, and closed on garbage timestamps", () => {
    const now = new Date("2026-07-15T20:00:00Z");
    expect(
      messengerWindowOpen({ last_user_message_at: "2026-07-15T19:00:00Z" }, now)
    ).toBe(true);
    expect(
      messengerWindowOpen(
        {
          last_user_message_at: new Date(
            now.getTime() - MESSENGER_WINDOW_MS - 1
          ).toISOString()
        },
        now
      )
    ).toBe(false);
    expect(messengerWindowOpen({ last_user_message_at: "not-a-date" }, now)).toBe(false);
  });
});

describe("upsertMessengerConversation", () => {
  it("bumps the window clock on an existing conversation (no display-name overwrite)", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({
      data: { ...CONVERSATION, display_name: "Jane" },
      error: null
    });
    c.single.mockResolvedValue({
      data: { ...CONVERSATION, display_name: "Jane" },
      error: null
    });
    const { conversation, isNew } = await upsertMessengerConversation(
      { ...IDENTITY, displayName: "Other Name" },
      makeDb(c)
    );
    expect(isNew).toBe(false);
    expect(conversation.display_name).toBe("Jane");
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.last_user_message_at).toBeTruthy();
    expect(patch.status).toBe("active");
    expect(patch).not.toHaveProperty("display_name");
  });

  it("fills a missing display name on update", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: CONVERSATION, error: null });
    c.single.mockResolvedValue({
      data: { ...CONVERSATION, display_name: "Jane" },
      error: null
    });
    await upsertMessengerConversation({ ...IDENTITY, displayName: "Jane" }, makeDb(c));
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.display_name).toBe("Jane");
  });

  it("surfaces an update error", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: CONVERSATION, error: null });
    c.single.mockResolvedValue({ data: null, error: { message: "bump fail" } });
    await expect(upsertMessengerConversation(IDENTITY, makeDb(c))).rejects.toThrow(
      /bump fail/
    );
  });

  it("inserts a new conversation (isNew) when none exists", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: null });
    c.single.mockResolvedValue({ data: CONVERSATION, error: null });
    const { conversation, isNew } = await upsertMessengerConversation(
      IDENTITY,
      makeDb(c)
    );
    expect(isNew).toBe(true);
    expect(conversation.id).toBe(CONV_ID);
    const inserted = c.insert.mock.calls[0][0] as Record<string, unknown>;
    expect(inserted.business_id).toBe(BIZ);
    expect(inserted.platform).toBe("messenger");
    expect(inserted.display_name).toBeNull();
  });

  it("re-reads the winner when the insert loses the identity race", async () => {
    const c = chain();
    c.maybeSingle
      .mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: CONVERSATION, error: null });
    c.single.mockResolvedValue({ data: null, error: { message: "duplicate key 23505" } });
    const { conversation, isNew } = await upsertMessengerConversation(
      IDENTITY,
      makeDb(c)
    );
    expect(isNew).toBe(false);
    expect(conversation.id).toBe(CONV_ID);
  });

  it("throws when both the insert and the winner re-read fail", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: null });
    c.single.mockResolvedValue({ data: null, error: { message: "insert fail" } });
    await expect(upsertMessengerConversation(IDENTITY, makeDb(c))).rejects.toThrow(
      /insert fail/
    );
  });

  it("throws on an identity-read error", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: { message: "read fail" } });
    await expect(upsertMessengerConversation(IDENTITY, makeDb(c))).rejects.toThrow(
      /read fail/
    );
  });
});

describe("getMessengerConversationByIdentityPublic", () => {
  it("looks up by identity without side effects; null when absent; throws on error", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: CONVERSATION, error: null });
    const row = await getMessengerConversationByIdentityPublic(
      BIZ,
      "p1",
      "messenger",
      "psid-1",
      makeDb(c)
    );
    expect(row?.id).toBe(CONV_ID);
    expect(c.update).not.toHaveBeenCalled();
    expect(c.insert).not.toHaveBeenCalled();

    const c2 = chain();
    c2.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(
      await getMessengerConversationByIdentityPublic(BIZ, "p1", "messenger", "x", makeDb(c2))
    ).toBeNull();

    const c3 = chain();
    c3.maybeSingle.mockResolvedValue({ data: null, error: { message: "identity fail" } });
    await expect(
      getMessengerConversationByIdentityPublic(BIZ, "p1", "messenger", "x", makeDb(c3))
    ).rejects.toThrow(/identity fail/);
  });
});

describe("insertOutboundMessengerConversation", () => {
  const INPUT = {
    businessId: BIZ,
    pageId: "pn-9",
    platform: "whatsapp" as const,
    psid: "15551234567"
  };

  it("inserts with a backdated window clock (outbound rows read closed)", async () => {
    const c = chain();
    c.single.mockResolvedValue({ data: CONVERSATION, error: null });
    const row = await insertOutboundMessengerConversation(INPUT, makeDb(c));
    expect(row?.id).toBe(CONV_ID);
    const inserted = c.insert.mock.calls[0][0] as Record<string, unknown>;
    expect(inserted.last_user_message_at).toBe(new Date(0).toISOString());
    expect(
      messengerWindowOpen({ last_user_message_at: inserted.last_user_message_at as string })
    ).toBe(false);
  });

  it("re-reads the winner on an identity race; throws when both fail", async () => {
    const c = chain();
    c.single.mockResolvedValue({ data: null, error: { message: "duplicate key 23505" } });
    c.maybeSingle.mockResolvedValue({ data: CONVERSATION, error: null });
    const row = await insertOutboundMessengerConversation(INPUT, makeDb(c));
    expect(row?.id).toBe(CONV_ID);

    const c2 = chain();
    c2.single.mockResolvedValue({ data: null, error: { message: "insert fail" } });
    c2.maybeSingle.mockResolvedValue({ data: null, error: null });
    await expect(insertOutboundMessengerConversation(INPUT, makeDb(c2))).rejects.toThrow(
      /insert fail/
    );
  });
});

describe("getMessengerConversationById", () => {
  it("returns the row / null / throws on error", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: CONVERSATION, error: null });
    expect((await getMessengerConversationById(CONV_ID, makeDb(c)))?.id).toBe(CONV_ID);

    const c2 = chain();
    c2.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(await getMessengerConversationById(CONV_ID, makeDb(c2))).toBeNull();

    const c3 = chain();
    c3.maybeSingle.mockResolvedValue({ data: null, error: { message: "boom" } });
    await expect(getMessengerConversationById(CONV_ID, makeDb(c3))).rejects.toThrow(/boom/);
  });
});

describe("updateMessengerConversationContact", () => {
  it("merges non-empty values only; empty patch is a no-op", async () => {
    const c = chain();
    const terminal = chain({ error: null });
    void terminal;
    const cc = chain();
    (cc as unknown as { then: unknown }).then = undefined;
    const db = makeDb(c);
    c.eq.mockReturnValue(Promise.resolve({ error: null }));
    await updateMessengerConversationContact(CONV_ID, { name: "Jane", phone: " " }, db);
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.display_name).toBe("Jane");
    expect(patch).not.toHaveProperty("contact_phone");
    expect(patch.updated_at).toBeTruthy();

    const c2 = chain();
    await updateMessengerConversationContact(CONV_ID, { name: "  " }, makeDb(c2));
    expect(c2.update).not.toHaveBeenCalled();
  });

  it("throws on an update error", async () => {
    const c = chain();
    c.eq.mockReturnValue(Promise.resolve({ error: { message: "merge fail" } }));
    await expect(
      updateMessengerConversationContact(CONV_ID, { phone: "+15551234567" }, makeDb(c))
    ).rejects.toThrow(/merge fail/);
  });
});

describe("updateMessengerConversationBrand", () => {
  it("writes the resolved brand so later turns stay on the same brand", async () => {
    const c = chain();
    c.eq.mockReturnValue(Promise.resolve({ error: null }));
    await updateMessengerConversationBrand(CONV_ID, "fillrate", makeDb(c));
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.brand).toBe("fillrate");
    expect(patch.updated_at).toBeTruthy();
    expect(c.eq).toHaveBeenCalledWith("id", CONV_ID);
  });

  it("writes null to clear the brand back to the primary brand", async () => {
    const c = chain();
    c.eq.mockReturnValue(Promise.resolve({ error: null }));
    await updateMessengerConversationBrand(CONV_ID, null, makeDb(c));
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.brand).toBeNull();
  });

  it("throws on an update error", async () => {
    const c = chain();
    c.eq.mockReturnValue(Promise.resolve({ error: { message: "brand fail" } }));
    await expect(
      updateMessengerConversationBrand(CONV_ID, "fillrate", makeDb(c))
    ).rejects.toThrow(/brand fail/);
  });
});

describe("setMessengerConversationLanguage", () => {
  it("writes the detected language", async () => {
    const c = chain();
    c.eq.mockReturnValue(Promise.resolve({ error: null }));
    await setMessengerConversationLanguage(CONV_ID, "es", makeDb(c));
    expect(c.update).toHaveBeenCalledWith({ preferred_language: "es" });
    expect(c.eq).toHaveBeenCalledWith("id", CONV_ID);
  });

  it("throws on an update error", async () => {
    const c = chain();
    c.eq.mockReturnValue(Promise.resolve({ error: { message: "lang fail" } }));
    await expect(setMessengerConversationLanguage(CONV_ID, "en", makeDb(c))).rejects.toThrow(
      /lang fail/
    );
  });
});

describe("listMessengerConversationPage", () => {
  it("maps embedded message counts and tolerates malformed embeds", async () => {
    const c = chain({
      data: [
        { ...CONVERSATION, messenger_messages: [{ count: 4 }] },
        { ...CONVERSATION, id: "x", messenger_messages: null },
        { ...CONVERSATION, id: "y", messenger_messages: [{ count: Number.NaN }] },
        { ...CONVERSATION, id: "z", messenger_messages: [] }
      ],
      error: null
    });
    const page = await listMessengerConversationPage(BIZ, {}, makeDb(c));
    expect(page.rows.map((r) => r.message_count)).toEqual([4, 0, 0, 0]);
    expect(page.rows[0]).not.toHaveProperty("messenger_messages");
  });

  it("returns no rows when the read produces no data at all", async () => {
    const c = chain({ data: null, error: null });
    expect(await listMessengerConversationPage(BIZ, {}, makeDb(c))).toEqual({
      rows: [],
      nextCursor: null
    });
  });

  it("filters by platform when requested", async () => {
    const c = chain({ data: [], error: null });
    await listMessengerConversationPage(BIZ, { platform: "whatsapp" }, makeDb(c));
    expect(c.eq).toHaveBeenCalledWith("platform", "whatsapp");

    const c2 = chain({ data: [], error: null });
    await listMessengerConversationPage(BIZ, {}, makeDb(c2));
    expect(c2.eq).not.toHaveBeenCalledWith("platform", expect.anything());
  });

  it("filters by Page when requested (PR 6 inbox filter)", async () => {
    const c = chain({ data: [], error: null });
    await listMessengerConversationPage(BIZ, { pageId: "p1" }, makeDb(c));
    expect(c.eq).toHaveBeenCalledWith("page_id", "p1");

    const c2 = chain({ data: [], error: null });
    await listMessengerConversationPage(BIZ, {}, makeDb(c2));
    expect(c2.eq).not.toHaveBeenCalledWith("page_id", expect.anything());
  });

  it("honors the limit and throws on error", async () => {
    const c = chain({ data: [], error: null });
    await listMessengerConversationPage(BIZ, { limit: 5 }, makeDb(c));
    expect(c.limit).toHaveBeenCalledWith(6);

    const c2 = chain({ data: null, error: { message: "list fail" } });
    await expect(listMessengerConversationPage(BIZ, {}, makeDb(c2))).rejects.toThrow(/list fail/);
  });
});

describe("appendMessengerMessage", () => {
  const INPUT = {
    conversationId: CONV_ID,
    businessId: BIZ,
    role: "user" as const,
    content: "Hi",
    mid: "m1"
  };

  it("inserts and returns the row", async () => {
    const c = chain();
    c.single.mockResolvedValue({ data: { id: 7, ...INPUT }, error: null });
    const row = await appendMessengerMessage(INPUT, makeDb(c));
    expect(row?.id).toBe(7);
    const inserted = c.insert.mock.calls[0][0] as Record<string, unknown>;
    expect(inserted.mid).toBe("m1");
  });

  it("returns null on the mid unique violation (duplicate redelivery)", async () => {
    const c = chain();
    c.single.mockResolvedValue({
      data: null,
      error: { message: 'duplicate key value violates unique constraint (23505)' }
    });
    expect(await appendMessengerMessage(INPUT, makeDb(c))).toBeNull();
  });

  it("null mid default for assistant sends; other errors throw", async () => {
    const c = chain();
    c.single.mockResolvedValue({ data: { id: 8 }, error: null });
    await appendMessengerMessage(
      { conversationId: CONV_ID, businessId: BIZ, role: "assistant", content: "Hello" },
      makeDb(c)
    );
    expect((c.insert.mock.calls[0][0] as Record<string, unknown>).mid).toBeNull();

    const c2 = chain();
    c2.single.mockResolvedValue({ data: null, error: { message: "insert fail" } });
    await expect(appendMessengerMessage(INPUT, makeDb(c2))).rejects.toThrow(/insert fail/);

    // A message-less error object still throws (not treated as a dup).
    const c3 = chain();
    c3.single.mockResolvedValue({ data: null, error: {} });
    await expect(appendMessengerMessage(INPUT, makeDb(c3))).rejects.toThrow(
      /appendMessengerMessage/
    );
  });
});

describe("deleteMessengerMessage", () => {
  it("deletes by id and throws on error", async () => {
    const c = chain({ error: null });
    (c as unknown as { delete: unknown }).delete = vi.fn(() => c);
    await deleteMessengerMessage(3, makeDb(c));
    expect(c.eq).toHaveBeenCalledWith("id", 3);

    const c2 = chain({ error: { message: "del fail" } });
    (c2 as unknown as { delete: unknown }).delete = vi.fn(() => c2);
    await expect(deleteMessengerMessage(3, makeDb(c2))).rejects.toThrow(/del fail/);
  });
});

describe("listMessengerMessages", () => {
  it("fetches newest-first bounded, presents oldest-first; throws on error", async () => {
    const c = chain({ data: [{ id: 3 }, { id: 2 }, { id: 1 }], error: null });
    const rows = await listMessengerMessages(CONV_ID, {}, makeDb(c));
    expect(rows.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(c.order).toHaveBeenCalledWith("id", { ascending: false });
    expect(c.limit).toHaveBeenCalledWith(200);

    const empty = chain({ data: null, error: null });
    expect(await listMessengerMessages(CONV_ID, {}, makeDb(empty))).toEqual([]);

    const c2 = chain({ data: null, error: { message: "msg fail" } });
    await expect(listMessengerMessages(CONV_ID, {}, makeDb(c2))).rejects.toThrow(
      /msg fail/
    );
  });
});

describe("insertMessengerJob", () => {
  it("inserts and returns the job; throws on error", async () => {
    const c = chain();
    c.single.mockResolvedValue({ data: { id: "job-1" }, error: null });
    const job = await insertMessengerJob(
      { businessId: BIZ, conversationId: CONV_ID, userMessageId: 7 },
      makeDb(c)
    );
    expect(job.id).toBe("job-1");

    const c2 = chain();
    c2.single.mockResolvedValue({ data: null, error: { message: "job fail" } });
    await expect(
      insertMessengerJob(
        { businessId: BIZ, conversationId: CONV_ID, userMessageId: 7 },
        makeDb(c2)
      )
    ).rejects.toThrow(/job fail/);
  });
});

describe("job lifecycle RPC wrappers", () => {
  it("claims via claim_messenger_job (row / empty / error)", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ id: "job-1" }], error: null });
    expect((await claimMessengerJob("w1", makeDb(chain(), rpc)))?.id).toBe("job-1");
    expect(rpc).toHaveBeenCalledWith("claim_messenger_job", {
      p_worker_id: "w1",
      p_business_id: null
    });

    const rpcEmpty = vi.fn().mockResolvedValue({ data: [], error: null });
    expect(await claimMessengerJob("w1", makeDb(chain(), rpcEmpty))).toBeNull();

    const rpcNull = vi.fn().mockResolvedValue({ data: null, error: null });
    expect(await claimMessengerJob("w1", makeDb(chain(), rpcNull))).toBeNull();

    const rpcErr = vi.fn().mockResolvedValue({ data: null, error: { message: "rpc down" } });
    await expect(claimMessengerJob("w1", makeDb(chain(), rpcErr))).rejects.toThrow(
      /rpc down/
    );
  });

  it("passes businessId through as p_business_id (null when unset)", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ id: "job-1" }], error: null });
    expect(
      (await claimMessengerJob("w1", makeDb(chain(), rpc), "biz-123"))?.id
    ).toBe("job-1");
    expect(rpc).toHaveBeenCalledWith("claim_messenger_job", {
      p_worker_id: "w1",
      p_business_id: "biz-123"
    });

    const rpcNull = vi.fn().mockResolvedValue({ data: [], error: null });
    expect(await claimMessengerJob("w1", makeDb(chain(), rpcNull), null)).toBeNull();
    expect(rpcNull).toHaveBeenCalledWith("claim_messenger_job", {
      p_worker_id: "w1",
      p_business_id: null
    });

    const rpcUnset = vi.fn().mockResolvedValue({ data: [], error: null });
    expect(await claimMessengerJob("w1", makeDb(chain(), rpcUnset))).toBeNull();
    expect(rpcUnset).toHaveBeenCalledWith("claim_messenger_job", {
      p_worker_id: "w1",
      p_business_id: null
    });
  });

  it("completes via messenger_job_complete and validates the returned id", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: 42, error: null });
    expect(await completeMessengerJob("job-1", "Reply!", 7, makeDb(chain(), rpc))).toBe(42);
    expect(rpc).toHaveBeenCalledWith("messenger_job_complete", {
      p_job_id: "job-1",
      p_content: "Reply!",
      p_history_max_message_id: 7
    });

    const rpcBad = vi.fn().mockResolvedValue({ data: "not-a-number", error: null });
    await expect(
      completeMessengerJob("job-1", "Reply!", 7, makeDb(chain(), rpcBad))
    ).rejects.toThrow(/non-numeric/);

    const rpcErr = vi.fn().mockResolvedValue({ data: null, error: { message: "commit fail" } });
    await expect(
      completeMessengerJob("job-1", "Reply!", 7, makeDb(chain(), rpcErr))
    ).rejects.toThrow(/commit fail/);
  });

  it("fails a job guarded to its claim generation", async () => {
    const c = chain();
    c.eq.mockImplementation(() => c);
    // The final eq in the chain resolves the promise.
    let resolved = false;
    (c as unknown as { then: unknown }).then = (resolve: (v: unknown) => unknown) => {
      resolved = true;
      return Promise.resolve({ error: null }).then(resolve);
    };
    await failMessengerJob("job-1", "turn_failed", "boom", "2026-07-15T20:00:00Z", makeDb(c));
    expect(resolved).toBe(true);
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.status).toBe("error");
    expect(c.eq).toHaveBeenCalledWith("claimed_at", "2026-07-15T20:00:00Z");

    const c2 = chain({ error: { message: "flip fail" } });
    await expect(
      failMessengerJob("job-1", "x", "y", "2026-07-15T20:00:00Z", makeDb(c2))
    ).rejects.toThrow(/flip fail/);
  });

  it("requeues a claimed job (same guard) and surfaces errors", async () => {
    const c = chain({ error: null });
    await requeueMessengerJob("job-1", "2026-07-15T20:00:00Z", makeDb(c));
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.status).toBe("queued");
    expect(patch.claimed_by).toBeNull();

    const c2 = chain({ error: { message: "requeue fail" } });
    await expect(
      requeueMessengerJob("job-1", "2026-07-15T20:00:00Z", makeDb(c2))
    ).rejects.toThrow(/requeue fail/);
  });

  it("reclaims stale jobs and coerces the count", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: 3, error: null });
    expect(await reclaimStaleMessengerJobs(makeDb(chain(), rpc))).toBe(3);

    const rpcNaN = vi.fn().mockResolvedValue({ data: "weird", error: null });
    expect(await reclaimStaleMessengerJobs(makeDb(chain(), rpcNaN))).toBe(0);

    const rpcErr = vi.fn().mockResolvedValue({ data: null, error: { message: "sweep fail" } });
    await expect(reclaimStaleMessengerJobs(makeDb(chain(), rpcErr))).rejects.toThrow(
      /sweep fail/
    );
  });
});

describe("default service client", () => {
  it("falls back to createSupabaseServiceClient when no client is passed", async () => {
    const c = chain({ data: [], error: null });
    c.maybeSingle.mockResolvedValue({ data: null, error: null });
    c.single.mockResolvedValue({ data: CONVERSATION, error: null });
    const rpc = vi.fn(async (name: string) => {
      if (name === "messenger_job_complete") return { data: 5, error: null };
      if (name === "messenger_jobs_reclaim_stale") return { data: 2, error: null };
      return { data: [], error: null };
    });
    defaultClientSpy.mockReturnValue(makeDb(c, rpc));

    expect(await getMessengerConversationById(CONV_ID)).toBeNull();
    expect(
      await getMessengerConversationByIdentityPublic(BIZ, "p1", "messenger", "psid-1")
    ).toBeNull();
    await insertOutboundMessengerConversation({
      businessId: BIZ,
      pageId: "p1",
      platform: "messenger",
      psid: "psid-1"
    });
    await upsertMessengerConversation(IDENTITY);
    await updateMessengerConversationContact(CONV_ID, {});
    await updateMessengerConversationBrand(CONV_ID, "fillrate");
    await listMessengerConversationPage(BIZ);
    await listMessengerMessages(CONV_ID);
    await appendMessengerMessage({
      conversationId: CONV_ID,
      businessId: BIZ,
      role: "user",
      content: "hi"
    });
    await insertMessengerJob({ businessId: BIZ, conversationId: CONV_ID, userMessageId: 1 });
    await claimMessengerJob("w1");
    expect(await completeMessengerJob("job-1", "Reply", 5)).toBe(5);
    await failMessengerJob("job-1", "x", "y", "2026-07-15T20:00:00Z");
    await requeueMessengerJob("job-1", "2026-07-15T20:00:00Z");
    expect(await reclaimStaleMessengerJobs()).toBe(2);
    (c as unknown as { delete: unknown }).delete = vi.fn(() => c);
    await deleteMessengerMessage(1);
    expect(defaultClientSpy).toHaveBeenCalled();
  });

  it("setMessengerConversationLanguage falls back to the default client", async () => {
    const c = chain();
    c.eq.mockReturnValue(Promise.resolve({ error: null }));
    defaultClientSpy.mockReturnValue(makeDb(c));
    await setMessengerConversationLanguage(CONV_ID, "es");
    expect(defaultClientSpy).toHaveBeenCalled();
  });
});

describe("findMessengerConversation / setMessengerConversationReferral", () => {
  it("finds a thread by platform + psid, without needing the page id", async () => {
    // A Page-side echo names the account and the recipient but not the page
    // the conversation was filed under.
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: { id: "conv-1" }, error: null });
    expect(await findMessengerConversation(BIZ, "messenger", "psid-1", makeDb(c))).toEqual({
      id: "conv-1"
    });
    expect(c.eq).toHaveBeenCalledWith("business_id", BIZ);
    expect(c.eq).toHaveBeenCalledWith("platform", "messenger");
    expect(c.eq).toHaveBeenCalledWith("psid", "psid-1");
  });

  it("returns null for no thread and throws on error", async () => {
    const miss = chain();
    miss.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(await findMessengerConversation(BIZ, "messenger", "x", makeDb(miss))).toBeNull();

    const err = chain();
    err.maybeSingle.mockResolvedValue({ data: null, error: { message: "boom" } });
    await expect(
      findMessengerConversation(BIZ, "messenger", "x", makeDb(err))
    ).rejects.toThrow(/boom/);
  });

  it("stamps attribution ONCE, guarded on the column being null", async () => {
    // The referral that started the conversation must win over any later
    // re-entry from a different ad.
    const c = chain({ data: [{ id: "conv-1" }], error: null });
    expect(await setMessengerConversationReferral("conv-1", { ad_id: "1" }, makeDb(c))).toBe(true);
    expect(c.is).toHaveBeenCalledWith("referral", null);
    expect(c.update.mock.calls[0][0]).toMatchObject({ referral: { ad_id: "1" } });

    expect(
      await setMessengerConversationReferral("conv-1", { ad_id: "1" }, makeDb(chain({ data: [], error: null })))
    ).toBe(false);
    await expect(
      setMessengerConversationReferral("conv-1", {}, makeDb(chain({ data: null, error: { message: "r" } })))
    ).rejects.toThrow(/r/);
  });

  it("resolves the service client when none is injected", async () => {
    const c = chain({ data: [], error: null });
    c.maybeSingle.mockResolvedValue({ data: null, error: null });
    defaultClientSpy.mockReturnValue(makeDb(c));
    await findMessengerConversation(BIZ, "messenger", "x");
    await setMessengerConversationReferral("conv-1", {});
    expect(defaultClientSpy).toHaveBeenCalled();
  });
});

describe("deliveryStatusOutranks", () => {
  it("advances through the progression and never walks backwards", () => {
    // Meta's receipts arrive out of order, so a raw last-write-wins update
    // would report a delivered message as merely sent.
    expect(deliveryStatusOutranks("sent", null)).toBe(true);
    expect(deliveryStatusOutranks("delivered", "sent")).toBe(true);
    expect(deliveryStatusOutranks("read", "delivered")).toBe(true);
    expect(deliveryStatusOutranks("sent", "delivered")).toBe(false);
    expect(deliveryStatusOutranks("delivered", "read")).toBe(false);
    expect(deliveryStatusOutranks("read", "read")).toBe(false);
  });

  it("lets failed win over every non-terminal state and stick", () => {
    // A send can fail with a `sent` receipt already in flight. If that
    // receipt could overwrite the failure, the one state worth surfacing
    // would be the one we lose.
    expect(deliveryStatusOutranks("failed", "sent")).toBe(true);
    expect(deliveryStatusOutranks("failed", "delivered")).toBe(true);
    expect(deliveryStatusOutranks("failed", "read")).toBe(true);
    expect(deliveryStatusOutranks("sent", "failed")).toBe(false);
    expect(deliveryStatusOutranks("read", "failed")).toBe(false);
  });
});

describe("applyMessengerDeliveryStatus", () => {
  const base = { businessId: BIZ, mid: "wamid.ABC", status: "delivered" as const };

  it("writes the receipt onto the row the wamid names", async () => {
    const c = chain({ data: [{ id: 7 }], error: null });
    c.maybeSingle.mockResolvedValue({ data: { id: 7, delivery_status: "sent" }, error: null });
    const db = makeDb(c);
    expect(await applyMessengerDeliveryStatus({ ...base, timestamp: "2026-08-25T06:00:00Z" }, db)).toBe(
      "applied"
    );
    expect(c.update).toHaveBeenCalledWith({
      delivery_status: "delivered",
      delivery_error_code: null,
      delivery_error_title: null,
      delivery_updated_at: "2026-08-25T06:00:00Z"
    });
    expect(c.eq).toHaveBeenCalledWith("id", 7);
  });

  it("keeps the error code only on a failure", async () => {
    const c = chain({ data: [{ id: 7 }], error: null });
    c.maybeSingle.mockResolvedValue({ data: { id: 7, delivery_status: null }, error: null });
    await applyMessengerDeliveryStatus(
      { ...base, status: "failed", errorCode: "131049", errorTitle: "Undeliverable" },
      makeDb(c)
    );
    expect(c.update.mock.calls[0][0]).toMatchObject({
      delivery_status: "failed",
      delivery_error_code: "131049",
      delivery_error_title: "Undeliverable"
    });

    // A later non-failure must CLEAR the code rather than leave a stale one
    // attached to a row that is no longer failed.
    const c2 = chain({ data: [{ id: 8 }], error: null });
    c2.maybeSingle.mockResolvedValue({ data: { id: 8, delivery_status: null }, error: null });
    await applyMessengerDeliveryStatus({ ...base, errorCode: "131049" }, makeDb(c2));
    expect(c2.update.mock.calls[0][0]).toMatchObject({
      delivery_error_code: null,
      delivery_error_title: null
    });
  });

  it("stores nulls for a failure Meta did not explain", async () => {
    // errorCode/errorTitle are optional on the input, and a failed receipt
    // with neither must still write a clean row rather than undefined.
    const c = chain({ data: [{ id: 7 }], error: null });
    c.maybeSingle.mockResolvedValue({ data: { id: 7, delivery_status: null }, error: null });
    await applyMessengerDeliveryStatus({ ...base, status: "failed" }, makeDb(c));
    expect(c.update.mock.calls[0][0]).toMatchObject({
      delivery_status: "failed",
      delivery_error_code: null,
      delivery_error_title: null
    });
  });

  it("stamps its own time when Meta sends none", async () => {
    const c = chain({ data: [{ id: 7 }], error: null });
    c.maybeSingle.mockResolvedValue({ data: { id: 7, delivery_status: null }, error: null });
    await applyMessengerDeliveryStatus({ ...base, timestamp: null }, makeDb(c));
    expect(
      typeof (c.update.mock.calls[0][0] as { delivery_updated_at: string }).delivery_updated_at
    ).toBe("string");
  });

  it("reports not_found for a message this system never wrote", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: null });
    const db = makeDb(c);
    expect(await applyMessengerDeliveryStatus(base, db)).toBe("not_found");
    expect(c.update).not.toHaveBeenCalled();
  });

  it("refuses to downgrade an already-advanced row", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: { id: 7, delivery_status: "read" }, error: null });
    const db = makeDb(c);
    expect(await applyMessengerDeliveryStatus({ ...base, status: "sent" }, db)).toBe("stale");
    expect(c.update).not.toHaveBeenCalled();
  });

  it("throws on a read or write error rather than reporting success", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: { message: "boom" } });
    await expect(applyMessengerDeliveryStatus(base, makeDb(c))).rejects.toThrow("boom");

    const c2 = chain({ data: null, error: { message: "write boom" } });
    c2.maybeSingle.mockResolvedValue({ data: { id: 7, delivery_status: null }, error: null });
    await expect(applyMessengerDeliveryStatus(base, makeDb(c2))).rejects.toThrow("write boom");
  });

  it("falls back to the default client when none is injected", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: null });
    defaultClientSpy.mockReturnValue(makeDb(c));
    expect(await applyMessengerDeliveryStatus(base)).toBe("not_found");
  });
});

describe("applyMessengerDeliveryStatus: the rank is enforced by the database", () => {
  const base = { businessId: BIZ, mid: "wamid.ABC" };

  it("guards the update so a concurrent receipt cannot invert the order", async () => {
    // The pre-read is a fast path only. Two webhook invocations can both
    // read the same snapshot and both pass it, so the UPDATE carries the
    // rank check in its own WHERE clause, evaluated under the row lock.
    const c = chain({ data: [{ id: 7 }], error: null });
    c.maybeSingle.mockResolvedValue({ data: { id: 7, delivery_status: "sent" }, error: null });
    await applyMessengerDeliveryStatus({ ...base, status: "read" }, makeDb(c));
    expect(c.or).toHaveBeenCalledWith("delivery_status.is.null,delivery_status.in.(sent,delivered)");
  });

  it("lets a failure overwrite every non-terminal state", async () => {
    const c = chain({ data: [{ id: 7 }], error: null });
    c.maybeSingle.mockResolvedValue({ data: { id: 7, delivery_status: null }, error: null });
    await applyMessengerDeliveryStatus({ ...base, status: "failed" }, makeDb(c));
    expect(c.or).toHaveBeenCalledWith(
      "delivery_status.is.null,delivery_status.in.(sent,delivered,read)"
    );
  });

  it("guards the lowest state against null only, never an empty IN list", async () => {
    // `sent` outranks nothing, so an `in.()` here would be invalid syntax
    // and would fail every first receipt.
    const c = chain({ data: [{ id: 7 }], error: null });
    c.maybeSingle.mockResolvedValue({ data: { id: 7, delivery_status: null }, error: null });
    await applyMessengerDeliveryStatus({ ...base, status: "sent" }, makeDb(c));
    expect(c.or).toHaveBeenCalledWith("delivery_status.is.null");
  });

  it("reports stale when the guard matches zero rows", async () => {
    // Losing the race is not an error in PostgREST: it returns no rows and
    // no error, so the row count is the only signal that the write missed.
    const c = chain({ data: [], error: null });
    c.maybeSingle.mockResolvedValue({ data: { id: 7, delivery_status: "sent" }, error: null });
    expect(
      await applyMessengerDeliveryStatus({ ...base, status: "delivered" }, makeDb(c))
    ).toBe("stale");
  });

  it("treats a null payload from the update as a miss, not a success", async () => {
    const c = chain({ data: null, error: null });
    c.maybeSingle.mockResolvedValue({ data: { id: 7, delivery_status: null }, error: null });
    expect(await applyMessengerDeliveryStatus({ ...base, status: "sent" }, makeDb(c))).toBe(
      "stale"
    );
  });
});
