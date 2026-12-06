import { describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));
// Deterministic envelope so assertions don't depend on env keys.
vi.mock("@/lib/integrations/secrets", () => ({
  encryptIntegrationSecret: vi.fn((v: string | null | undefined) =>
    v ? `enc(${v})` : null
  ),
  decryptIntegrationSecret: vi.fn((v: string | null | undefined) => {
    if (!v) return null;
    const m = /^enc\((.*)\)$/.exec(v);
    return m ? m[1] : v;
  })
}));

import {
  MetaConnectionValidationError,
  activateMetaConnection,
  deleteMetaConnection,
  getActiveMetaConnectionByInstagramId,
  getActiveMetaConnectionByPageId,
  getMetaConnection,
  getMetaConnectionById,
  getMetaConnectionByInstagramId,
  getMetaConnectionByPageId,
  getMetaPageClaim,
  getPublicMetaConnection,
  getPublicMetaConnectionById,
  insertPendingMetaConnection,
  listMetaConnections,
  listMetaConnectionsByMetaUserId,
  listPublicMetaConnections,
  savePendingMetaConnection,
  setMetaConnectionActive,
  setMetaConnectionActiveById,
  setMetaConnectionDataset,
  setMetaConnectionDatasetById,
  setMetaConnectionDmAutoReply,
  setMetaConnectionDmAutoReplyById,
  setMetaConnectionLabel,
  setMetaConnectionLabelById,
  toPublicMetaConnection,
  deleteMetaConnectionById,
  setMetaConnectionUserId,
  setMetaTokenInvalid,
  setMetaTokenInvalidById
} from "@/lib/db/meta-connections";

type Chain = {
  select: ReturnType<typeof vi.fn>;
  insert: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  eq: ReturnType<typeof vi.fn>;
  is: ReturnType<typeof vi.fn>;
  limit: ReturnType<typeof vi.fn>;
  order: ReturnType<typeof vi.fn>;
  single: ReturnType<typeof vi.fn>;
  maybeSingle: ReturnType<typeof vi.fn>;
};

function chain(terminal?: unknown): Chain & PromiseLike<unknown> {
  const c = {
    select: vi.fn(() => c),
    insert: vi.fn(() => c),
    update: vi.fn(() => c),
    delete: vi.fn(() => c),
    eq: vi.fn(() => c),
    is: vi.fn(() => c),
    limit: vi.fn(() => c),
    order: vi.fn(() => c),
    single: vi.fn(),
    maybeSingle: vi.fn(),
    then: (resolve: (v: unknown) => unknown) => Promise.resolve(terminal).then(resolve)
  };
  return c as never;
}

function makeDb(c: unknown) {
  return { from: vi.fn(() => c) } as never;
}

const BIZ = "11111111-1111-4111-8111-111111111111";

const PENDING = {
  id: "mc-1",
  business_id: BIZ,
  status: "pending" as const,
  user_token_encrypted: "enc(user-token)",
  page_id: null,
  page_name: null,
  page_token_encrypted: null,
  account_name: "Brian Lane",
  meta_user_id: null,
  token_invalid_at: null,
  instagram_account_id: null,
  instagram_username: null,
  is_active: true,
  created_at: "2026-07-14T00:00:00Z",
  updated_at: "2026-07-14T00:00:00Z"
};

const ACTIVE = {
  ...PENDING,
  status: "active" as const,
  user_token_encrypted: null,
  page_id: "page-9",
  page_name: "Truly Insurance",
  page_token_encrypted: "enc(page-token)",
  instagram_account_id: "ig-9",
  instagram_username: "trulyinsurance"
};

describe("toPublicMetaConnection", () => {
  it("drops all token material and reports has_page_token", () => {
    const pub = toPublicMetaConnection(ACTIVE as never);
    expect(pub).not.toHaveProperty("user_token_encrypted");
    expect(pub).not.toHaveProperty("page_token_encrypted");
    expect(pub.has_page_token).toBe(true);

    expect(toPublicMetaConnection(PENDING as never).has_page_token).toBe(false);
    // Missing column stays ON. An explicit false stays off.
    expect(toPublicMetaConnection(ACTIVE as never).dm_auto_reply_enabled).toBe(true);
    expect(
      toPublicMetaConnection({ ...ACTIVE, dm_auto_reply_enabled: false } as never)
        .dm_auto_reply_enabled
    ).toBe(false);
  });
});

describe("getMetaConnection", () => {
  it("returns null when no row exists", async () => {
    const c = chain({ data: [], error: null });
    expect(await getMetaConnection(BIZ, makeDb(c))).toBeNull();
  });

  it("returns null when the read returns no data", async () => {
    const c = chain({ data: null, error: null });
    expect(await getMetaConnection(BIZ, makeDb(c))).toBeNull();
  });

  it("decrypts stored tokens (null-safe)", async () => {
    const c = chain({ data: [PENDING], error: null });
    const row = await getMetaConnection(BIZ, makeDb(c));
    expect(row?.userToken).toBe("user-token");
    expect(row?.pageToken).toBeNull();
    expect(row).not.toHaveProperty("user_token_encrypted");

    const c2 = chain({ data: [ACTIVE], error: null });
    const row2 = await getMetaConnection(BIZ, makeDb(c2));
    expect(row2?.userToken).toBeNull();
    expect(row2?.pageToken).toBe("page-token");
  });

  it("throws on a query error", async () => {
    const c = chain({ data: null, error: { message: "boom" } });
    await expect(getMetaConnection(BIZ, makeDb(c))).rejects.toThrow(/boom/);
  });

  it("returns the FIRST row (oldest created_at, then id), never maybeSingle", async () => {
    // Two rows for one business: maybeSingle would throw in production
    // (PostgREST PGRST116). The reader must take the first row instead.
    const older = { ...ACTIVE, id: "mc-old", created_at: "2026-07-01T00:00:00Z" };
    const newer = { ...ACTIVE, id: "mc-new", created_at: "2026-08-01T00:00:00Z" };
    const c = chain({ data: [older, newer], error: null });
    // The old maybeSingle path, scripted to fail exactly as PostgREST does
    // with two rows, so this test fails on the pre-fix code.
    c.maybeSingle.mockResolvedValue({
      data: null,
      error: { message: "JSON object requested, multiple (or no) rows returned" }
    });
    const row = await getMetaConnection(BIZ, makeDb(c));
    expect(row?.id).toBe("mc-old");
    expect(c.maybeSingle).not.toHaveBeenCalled();
    expect(c.order).toHaveBeenCalledWith("created_at", { ascending: true });
    expect(c.order).toHaveBeenCalledWith("id", { ascending: true });
    expect(c.limit).toHaveBeenCalledWith(1);
  });
});

describe("listMetaConnections", () => {
  it("returns every row for the business, oldest first, decrypted", async () => {
    const older = { ...ACTIVE, id: "mc-old", created_at: "2026-07-01T00:00:00Z" };
    const newer = { ...ACTIVE, id: "mc-new", created_at: "2026-08-01T00:00:00Z" };
    const c = chain({ data: [older, newer], error: null });
    const rows = await listMetaConnections(BIZ, makeDb(c));
    expect(rows.map((r) => r.id)).toEqual(["mc-old", "mc-new"]);
    expect(rows[0]?.pageToken).toBe("page-token");
    expect(c.order).toHaveBeenCalledWith("created_at", { ascending: true });
    expect(c.order).toHaveBeenCalledWith("id", { ascending: true });
    expect(c.limit).not.toHaveBeenCalled();
  });

  it("returns [] when there are no rows, and throws on error", async () => {
    expect(await listMetaConnections(BIZ, makeDb(chain({ data: [], error: null })))).toEqual(
      []
    );
    expect(
      await listMetaConnections(BIZ, makeDb(chain({ data: null, error: null })))
    ).toEqual([]);
    await expect(
      listMetaConnections(BIZ, makeDb(chain({ data: null, error: { message: "list fail" } })))
    ).rejects.toThrow(/list fail/);
  });
});

describe("listPublicMetaConnections", () => {
  it("returns every public row for the business, oldest first", async () => {
    const older = { ...ACTIVE, id: "mc-old", created_at: "2026-07-01T00:00:00Z" };
    const newer = { ...ACTIVE, id: "mc-new", created_at: "2026-08-01T00:00:00Z" };
    const c = chain({ data: [older, newer], error: null });
    const rows = await listPublicMetaConnections(BIZ, makeDb(c));
    expect(rows.map((r) => r.id)).toEqual(["mc-old", "mc-new"]);
    expect(rows[0]).not.toHaveProperty("page_token_encrypted");
    expect(c.order).toHaveBeenCalledWith("created_at", { ascending: true });
  });

  it("returns [] when there are no rows, and throws on error", async () => {
    expect(
      await listPublicMetaConnections(BIZ, makeDb(chain({ data: [], error: null })))
    ).toEqual([]);
    // A read that returns no data at all is an empty list, not a crash.
    expect(
      await listPublicMetaConnections(BIZ, makeDb(chain({ data: null, error: null })))
    ).toEqual([]);
    await expect(
      listPublicMetaConnections(
        BIZ,
        makeDb(chain({ data: null, error: { message: "list fail" } }))
      )
    ).rejects.toThrow(/list fail/);
  });
});

describe("getMetaConnectionById", () => {
  it("returns the row by id, decrypted, or null", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: ACTIVE, error: null });
    const row = await getMetaConnectionById("mc-1", makeDb(c));
    expect(row?.pageToken).toBe("page-token");
    expect(c.eq).toHaveBeenCalledWith("id", "mc-1");

    const c2 = chain();
    c2.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(await getMetaConnectionById("gone", makeDb(c2))).toBeNull();
  });

  it("throws on a query error", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: { message: "by-id fail" } });
    await expect(getMetaConnectionById("mc-1", makeDb(c))).rejects.toThrow(/by-id fail/);
  });
});

describe("getPublicMetaConnectionById", () => {
  it("returns the masked row by id, or null", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: ACTIVE, error: null });
    const pub = await getPublicMetaConnectionById("mc-1", makeDb(c));
    expect(pub?.has_page_token).toBe(true);
    expect(c.eq).toHaveBeenCalledWith("id", "mc-1");

    const c2 = chain();
    c2.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(await getPublicMetaConnectionById("gone", makeDb(c2))).toBeNull();
  });

  it("throws on a query error", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: { message: "by-id fail" } });
    await expect(getPublicMetaConnectionById("mc-1", makeDb(c))).rejects.toThrow(
      /by-id fail/
    );
  });
});

describe("getPublicMetaConnection", () => {
  it("returns the masked row / null / throws on error", async () => {
    const c = chain({ data: [ACTIVE], error: null });
    const pub = await getPublicMetaConnection(BIZ, makeDb(c));
    expect(pub?.has_page_token).toBe(true);

    const c2 = chain({ data: [], error: null });
    expect(await getPublicMetaConnection(BIZ, makeDb(c2))).toBeNull();

    // A read that returns no data at all (not even an empty array) is also
    // null, not a crash on the first-row lookup.
    const c2b = chain({ data: null, error: null });
    expect(await getPublicMetaConnection(BIZ, makeDb(c2b))).toBeNull();

    const c3 = chain({ data: null, error: { message: "err" } });
    await expect(getPublicMetaConnection(BIZ, makeDb(c3))).rejects.toThrow(/err/);
  });

  it("returns the FIRST row (oldest created_at, then id), never maybeSingle", async () => {
    const older = { ...ACTIVE, id: "mc-old", created_at: "2026-07-01T00:00:00Z" };
    const newer = { ...ACTIVE, id: "mc-new", created_at: "2026-08-01T00:00:00Z" };
    const c = chain({ data: [older, newer], error: null });
    c.maybeSingle.mockResolvedValue({
      data: null,
      error: { message: "JSON object requested, multiple (or no) rows returned" }
    });
    const pub = await getPublicMetaConnection(BIZ, makeDb(c));
    expect(pub?.id).toBe("mc-old");
    expect(c.maybeSingle).not.toHaveBeenCalled();
    expect(c.order).toHaveBeenCalledWith("created_at", { ascending: true });
    expect(c.order).toHaveBeenCalledWith("id", { ascending: true });
    expect(c.limit).toHaveBeenCalledWith(1);
  });
});

describe("getActiveMetaConnectionByPageId", () => {
  it("filters to the active connected page and decrypts", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: ACTIVE, error: null });
    const row = await getActiveMetaConnectionByPageId("page-9", makeDb(c));
    expect(row?.pageToken).toBe("page-token");
    expect(c.eq).toHaveBeenCalledWith("page_id", "page-9");
    expect(c.eq).toHaveBeenCalledWith("status", "active");
    expect(c.eq).toHaveBeenCalledWith("is_active", true);
  });

  it("returns null when absent and throws on error", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(await getActiveMetaConnectionByPageId("page-9", makeDb(c))).toBeNull();

    const c2 = chain();
    c2.maybeSingle.mockResolvedValue({ data: null, error: { message: "down" } });
    await expect(getActiveMetaConnectionByPageId("page-9", makeDb(c2))).rejects.toThrow(
      /down/
    );
  });
});

describe("getMetaConnectionByPageId", () => {
  it("returns the page's connection even when it needs reconnect", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({
      data: { ...ACTIVE, needs_reauth: true },
      error: null
    });
    const row = await getMetaConnectionByPageId("page-9", makeDb(c));
    expect(row?.pageToken).toBe("page-token");
    expect(row?.needs_reauth).toBe(true);
    expect(c.eq).toHaveBeenCalledTimes(1);
    expect(c.eq).toHaveBeenCalledWith("page_id", "page-9");
  });

  it("returns null when absent and throws on error", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(await getMetaConnectionByPageId("page-9", makeDb(c))).toBeNull();

    const c2 = chain();
    c2.maybeSingle.mockResolvedValue({ data: null, error: { message: "down" } });
    await expect(getMetaConnectionByPageId("page-9", makeDb(c2))).rejects.toThrow(/down/);
  });
});

describe("getActiveMetaConnectionByInstagramId", () => {
  it("filters to the active connection holding the IG account and decrypts", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: ACTIVE, error: null });
    const row = await getActiveMetaConnectionByInstagramId("ig-9", makeDb(c));
    expect(row?.pageToken).toBe("page-token");
    expect(row?.instagram_account_id).toBe("ig-9");
    expect(c.eq).toHaveBeenCalledWith("instagram_account_id", "ig-9");
    expect(c.eq).toHaveBeenCalledWith("status", "active");
    expect(c.eq).toHaveBeenCalledWith("is_active", true);
  });

  it("returns null when absent and throws on error", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(await getActiveMetaConnectionByInstagramId("ig-9", makeDb(c))).toBeNull();

    const c2 = chain();
    c2.maybeSingle.mockResolvedValue({ data: null, error: { message: "ig down" } });
    await expect(
      getActiveMetaConnectionByInstagramId("ig-9", makeDb(c2))
    ).rejects.toThrow(/ig down/);
  });
});

describe("getMetaConnectionByInstagramId", () => {
  it("returns the IG account's connection even when it needs reconnect", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({
      data: { ...ACTIVE, needs_reauth: true },
      error: null
    });
    const row = await getMetaConnectionByInstagramId("ig-9", makeDb(c));
    expect(row?.pageToken).toBe("page-token");
    expect(row?.needs_reauth).toBe(true);
    expect(c.eq).toHaveBeenCalledTimes(1);
    expect(c.eq).toHaveBeenCalledWith("instagram_account_id", "ig-9");
  });

  it("returns null when absent and throws on error", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(await getMetaConnectionByInstagramId("ig-9", makeDb(c))).toBeNull();

    const c2 = chain();
    c2.maybeSingle.mockResolvedValue({ data: null, error: { message: "ig down" } });
    await expect(getMetaConnectionByInstagramId("ig-9", makeDb(c2))).rejects.toThrow(
      /ig down/
    );
  });
});

describe("getMetaPageClaim", () => {
  it("returns whoever holds the page (active or paused), null when unclaimed", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({
      data: { id: "mc-1", business_id: BIZ },
      error: null
    });
    // The connection id rides along so the route can tell "this row already
    // holds the Page" apart from "another row holds it".
    expect(await getMetaPageClaim("page-9", makeDb(c))).toEqual({
      id: "mc-1",
      business_id: BIZ
    });
    expect(c.select).toHaveBeenCalledWith("id,business_id");
    // No status/is_active filters: paused rows keep their claim.
    expect(c.eq).toHaveBeenCalledTimes(1);
    expect(c.eq).toHaveBeenCalledWith("page_id", "page-9");

    const c2 = chain();
    c2.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(await getMetaPageClaim("page-9", makeDb(c2))).toBeNull();
  });

  it("throws on a query error", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: null, error: { message: "claim fail" } });
    await expect(getMetaPageClaim("page-9", makeDb(c))).rejects.toThrow(/claim fail/);
  });
});

describe("savePendingMetaConnection", () => {
  it("rejects an empty or oversized token", async () => {
    await expect(
      savePendingMetaConnection(
        { businessId: BIZ, userToken: "  ", accountName: null },
        makeDb(chain())
      )
    ).rejects.toThrow(MetaConnectionValidationError);
    await expect(
      savePendingMetaConnection(
        { businessId: BIZ, userToken: "x".repeat(4097), accountName: null },
        makeDb(chain())
      )
    ).rejects.toThrow(/1-4096/);
  });

  it("throws on an existence-check error", async () => {
    const c = chain({ data: null, error: { message: "read fail" } });
    await expect(
      savePendingMetaConnection(
        { businessId: BIZ, userToken: "tok", accountName: null },
        makeDb(c)
      )
    ).rejects.toThrow(/read fail/);
  });

  it("inserts a pending row with the encrypted user token", async () => {
    const c = chain({ data: [], error: null });
    c.single.mockResolvedValue({ data: PENDING, error: null });
    const pub = await savePendingMetaConnection(
      { businessId: BIZ, userToken: " user-token ", accountName: "Brian Lane" },
      makeDb(c)
    );
    expect(pub.status).toBe("pending");
    const inserted = c.insert.mock.calls[0][0] as Record<string, unknown>;
    expect(inserted.user_token_encrypted).toBe("enc(user-token)");
    expect(inserted.status).toBe("pending");
    // page_id / page_name / dataset_id are deliberately untouched by the
    // pending reset (a fresh insert simply has none), the page token is
    // always cleared so a pending row can never send.
    expect(inserted).not.toHaveProperty("page_id");
    expect(inserted).not.toHaveProperty("dataset_id");
    expect(inserted.page_token_encrypted).toBeNull();
    expect(inserted.account_name).toBe("Brian Lane");
    expect(inserted.is_active).toBe(true);

    // A first-row read that returns no data at all still inserts, it does
    // not crash the nullish lookup.
    const cNull = chain({ data: null, error: null });
    cNull.single.mockResolvedValue({ data: PENDING, error: null });
    const pubNull = await savePendingMetaConnection(
      { businessId: BIZ, userToken: "tok", accountName: null },
      makeDb(cNull)
    );
    expect(pubNull.status).toBe("pending");
    expect(cNull.insert).toHaveBeenCalled();
  });

  it("surfaces an insert error", async () => {
    const c = chain({ data: [], error: null });
    c.single.mockResolvedValue({ data: null, error: { message: "insert fail" } });
    await expect(
      savePendingMetaConnection(
        { businessId: BIZ, userToken: "tok", accountName: null },
        makeDb(c)
      )
    ).rejects.toThrow(/insert fail/);
  });

  it("resets an existing row back to pending (reconnect)", async () => {
    const c = chain({ data: [{ id: "mc-1" }], error: null });
    c.single.mockResolvedValue({ data: PENDING, error: null });
    await savePendingMetaConnection(
      { businessId: BIZ, userToken: "fresh", accountName: null },
      makeDb(c)
    );
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.status).toBe("pending");
    expect(patch.user_token_encrypted).toBe("enc(fresh)");
    // The reset targets the business's FIRST row by id, never every row
    // the business holds: a second row must keep its own tokens. The
    // business_id filter belongs to the first-row read, not the update.
    expect(c.eq).toHaveBeenCalledWith("business_id", BIZ);
    expect(c.eq).toHaveBeenCalledWith("id", "mc-1");
    expect(c.eq).toHaveBeenCalledTimes(2);
    // Last-known Page identity + dataset survive the reconnect reset so a
    // same-Page re-pick can reuse the dataset if discovery hiccups.
    expect(patch).not.toHaveProperty("page_id");
    expect(patch).not.toHaveProperty("page_name");
    expect(patch).not.toHaveProperty("dataset_id");
    expect(patch.page_token_encrypted).toBeNull();
    expect(patch.account_name).toBeNull();
    expect(patch.updated_at).toBeTruthy();
  });

  it("surfaces an update error", async () => {
    const c = chain({ data: [{ id: "mc-1" }], error: null });
    c.single.mockResolvedValue({ data: null, error: { message: "update fail" } });
    await expect(
      savePendingMetaConnection(
        { businessId: BIZ, userToken: "tok", accountName: null },
        makeDb(c)
      )
    ).rejects.toThrow(/update fail/);
  });

  it("targets the given connection id, scoped to this business", async () => {
    const c = chain({ data: [], error: null });
    c.single.mockResolvedValue({ data: PENDING, error: null });
    await savePendingMetaConnection(
      { businessId: BIZ, userToken: "fresh", accountName: null, connectionId: "mc-2" },
      makeDb(c)
    );
    // No existence read, no insert: the caller named the row.
    expect(c.insert).not.toHaveBeenCalled();
    expect(c.eq).toHaveBeenCalledWith("id", "mc-2");
    expect(c.eq).toHaveBeenCalledWith("business_id", BIZ);
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.status).toBe("pending");
    expect(patch.user_token_encrypted).toBe("enc(fresh)");
  });

  it("throws when the named connection id matches no row for this business", async () => {
    const c = chain({ data: [], error: null });
    c.single.mockResolvedValue({ data: null, error: { message: "no rows" } });
    await expect(
      savePendingMetaConnection(
        { businessId: BIZ, userToken: "tok", accountName: null, connectionId: "gone" },
        makeDb(c)
      )
    ).rejects.toThrow(/no rows/);
    expect(c.insert).not.toHaveBeenCalled();
  });
});

describe("insertPendingMetaConnection", () => {
  it("inserts a fresh pending row and never touches an existing row", async () => {
    const c = chain();
    c.single.mockResolvedValue({ data: PENDING, error: null });
    const pub = await insertPendingMetaConnection(
      {
        businessId: BIZ,
        userToken: " user-token ",
        accountName: "Brian Lane",
        metaUserId: "fb-user-1"
      },
      makeDb(c)
    );
    expect(pub.status).toBe("pending");
    expect(c.update).not.toHaveBeenCalled();
    expect(c.select).toHaveBeenCalledWith(expect.stringContaining("id,business_id"));
    const inserted = c.insert.mock.calls[0][0] as Record<string, unknown>;
    expect(inserted.business_id).toBe(BIZ);
    expect(inserted.status).toBe("pending");
    expect(inserted.user_token_encrypted).toBe("enc(user-token)");
    expect(inserted.account_name).toBe("Brian Lane");
    expect(inserted.meta_user_id).toBe("fb-user-1");
    expect(inserted.page_token_encrypted).toBeNull();
    expect(inserted.is_active).toBe(true);
    expect(inserted).not.toHaveProperty("page_id");
    expect(inserted).not.toHaveProperty("dataset_id");
  });

  it("omits meta_user_id when none is provided", async () => {
    const c = chain();
    c.single.mockResolvedValue({ data: PENDING, error: null });
    await insertPendingMetaConnection(
      { businessId: BIZ, userToken: "tok", accountName: null },
      makeDb(c)
    );
    const inserted = c.insert.mock.calls[0][0] as Record<string, unknown>;
    expect(inserted).not.toHaveProperty("meta_user_id");
  });

  it("falls back to the service client when no client is passed", async () => {
    const c = chain();
    c.single.mockResolvedValue({ data: PENDING, error: null });
    defaultClientSpy.mockReturnValueOnce(makeDb(c));
    const pub = await insertPendingMetaConnection({
      businessId: BIZ,
      userToken: "tok",
      accountName: null
    });
    expect(pub.status).toBe("pending");
    expect(c.insert).toHaveBeenCalled();
  });

  it("turns a 23505 into the clear unfinished-add message", async () => {
    const c = chain();
    c.single.mockResolvedValue({
      data: null,
      error: { code: "23505", message: "duplicate key value violates unique constraint" }
    });
    await expect(
      insertPendingMetaConnection(
        { businessId: BIZ, userToken: "tok", accountName: null },
        makeDb(c)
      )
    ).rejects.toThrow(MetaConnectionValidationError);
    await expect(
      insertPendingMetaConnection(
        { businessId: BIZ, userToken: "tok", accountName: null },
        makeDb(c)
      )
    ).rejects.toThrow(
      /Another Facebook add is still unfinished for this business\. Finish picking its Page first, then add another\./
    );
  });

  it("surfaces other insert errors with the function name", async () => {
    const c = chain();
    c.single.mockResolvedValue({ data: null, error: { message: "insert fail" } });
    await expect(
      insertPendingMetaConnection(
        { businessId: BIZ, userToken: "tok", accountName: null },
        makeDb(c)
      )
    ).rejects.toThrow(/insertPendingMetaConnection: insert fail/);
  });
});

describe("activateMetaConnection", () => {
  it("rejects an empty or oversized page token", async () => {
    await expect(
      activateMetaConnection(
        { businessId: BIZ, pageId: "p", pageName: null, pageToken: " " },
        makeDb(chain())
      )
    ).rejects.toThrow(MetaConnectionValidationError);
    await expect(
      activateMetaConnection(
        { businessId: BIZ, pageId: "p", pageName: null, pageToken: "x".repeat(4097) },
        makeDb(chain())
      )
    ).rejects.toThrow(/1-4096/);
  });

  it("activates: page fields set, user token cleared, guarded on pending", async () => {
    const c = chain({ data: [PENDING], error: null });
    c.single.mockResolvedValue({ data: ACTIVE, error: null });
    const pub = await activateMetaConnection(
      {
        businessId: BIZ,
        pageId: "page-9",
        pageName: "Truly Insurance",
        pageToken: " page-token ",
        instagramAccountId: "ig-9",
        instagramUsername: "trulyinsurance",
        datasetId: "ds-9"
      },
      makeDb(c)
    );
    expect(pub.has_page_token).toBe(true);
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.status).toBe("active");
    expect(patch.user_token_encrypted).toBeNull();
    expect(patch.page_id).toBe("page-9");
    expect(patch.page_name).toBe("Truly Insurance");
    expect(patch.page_token_encrypted).toBe("enc(page-token)");
    expect(patch.instagram_account_id).toBe("ig-9");
    expect(patch.instagram_username).toBe("trulyinsurance");
    expect(patch.dataset_id).toBe("ds-9");
    expect(patch.is_active).toBe(true);
    // Concurrency guard: only a still-pending row can be activated, and
    // the activation targets the business's FIRST row by id.
    expect(c.eq).toHaveBeenCalledWith("id", "mc-1");
    expect(c.eq).toHaveBeenCalledWith("status", "pending");
  });

  it("defaults the IG columns to null when the Page has no linked account", async () => {
    const c = chain({ data: [PENDING], error: null });
    c.single.mockResolvedValue({ data: { ...ACTIVE, instagram_account_id: null }, error: null });
    await activateMetaConnection(
      { businessId: BIZ, pageId: "page-9", pageName: null, pageToken: "t" },
      makeDb(c)
    );
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.instagram_account_id).toBeNull();
    expect(patch.instagram_username).toBeNull();
    // No dataset discovered (pre-App-Review scopes) → column stays null.
    expect(patch.dataset_id).toBeNull();
  });

  it("surfaces an update error", async () => {
    const c = chain({ data: [PENDING], error: null });
    c.single.mockResolvedValue({ data: null, error: { message: "act fail" } });
    await expect(
      activateMetaConnection(
        { businessId: BIZ, pageId: "p", pageName: null, pageToken: "t" },
        makeDb(c)
      )
    ).rejects.toThrow(/act fail/);
  });

  it("throws when there is no row to activate", async () => {
    const c = chain({ data: [], error: null });
    c.single.mockResolvedValue({ data: ACTIVE, error: null });
    await expect(
      activateMetaConnection(
        { businessId: BIZ, pageId: "p", pageName: null, pageToken: "t" },
        makeDb(c)
      )
    ).rejects.toThrow(/no Meta connection/);
    expect(c.update).not.toHaveBeenCalled();
  });

  it("targets the given connection id, still guarded on pending", async () => {
    const c = chain({ data: [], error: null });
    c.single.mockResolvedValue({ data: ACTIVE, error: null });
    await activateMetaConnection(
      {
        businessId: BIZ,
        pageId: "page-9",
        pageName: "Truly Insurance",
        pageToken: "t",
        connectionId: "mc-2"
      },
      makeDb(c)
    );
    // No first-row read: the caller named the row.
    expect(c.order).not.toHaveBeenCalled();
    expect(c.eq).toHaveBeenCalledWith("id", "mc-2");
    expect(c.eq).toHaveBeenCalledWith("business_id", BIZ);
    expect(c.eq).toHaveBeenCalledWith("status", "pending");
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.status).toBe("active");
    expect(patch.page_id).toBe("page-9");

    // The named-row update surfacing its own error, same as the first-row
    // path above.
    const c2 = chain({ data: [], error: null });
    c2.single.mockResolvedValue({ data: null, error: { message: "act fail" } });
    await expect(
      activateMetaConnection(
        {
          businessId: BIZ,
          pageId: "page-9",
          pageName: null,
          pageToken: "t",
          connectionId: "mc-2"
        },
        makeDb(c2)
      )
    ).rejects.toThrow(/act fail/);
  });
});

describe("setMetaConnectionActive", () => {
  it("updates the flag and throws on error", async () => {
    const c = chain({ data: [ACTIVE], error: null });
    c.single.mockResolvedValue({ data: { ...ACTIVE, is_active: false }, error: null });
    const pub = await setMetaConnectionActive(BIZ, false, makeDb(c));
    expect(pub.is_active).toBe(false);
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.is_active).toBe(false);
    // Delegates to the first row by id.
    expect(c.eq).toHaveBeenCalledWith("id", "mc-1");

    const c2 = chain({ data: [ACTIVE], error: null });
    c2.single.mockResolvedValue({ data: null, error: { message: "toggle fail" } });
    await expect(setMetaConnectionActive(BIZ, true, makeDb(c2))).rejects.toThrow(
      /toggle fail/
    );
  });

  it("throws when there is no row to toggle", async () => {
    const c = chain({ data: [], error: null });
    c.single.mockResolvedValue({ data: ACTIVE, error: null });
    await expect(setMetaConnectionActive(BIZ, false, makeDb(c))).rejects.toThrow(
      /no Meta connection/
    );
    expect(c.update).not.toHaveBeenCalled();
  });
});

describe("setMetaConnectionActiveById", () => {
  it("toggles the named row and throws on error", async () => {
    const c = chain({ data: [ACTIVE], error: null });
    c.single.mockResolvedValue({ data: { ...ACTIVE, is_active: false }, error: null });
    const pub = await setMetaConnectionActiveById("mc-2", false, makeDb(c));
    expect(pub.is_active).toBe(false);
    expect(c.eq).toHaveBeenCalledWith("id", "mc-2");
    expect(c.eq).not.toHaveBeenCalledWith("business_id", BIZ);

    const c2 = chain({ data: [ACTIVE], error: null });
    c2.single.mockResolvedValue({ data: null, error: { message: "toggle fail" } });
    await expect(setMetaConnectionActiveById("mc-2", true, makeDb(c2))).rejects.toThrow(
      /toggle fail/
    );
  });
});

describe("setMetaConnectionDmAutoReply", () => {
  it("writes the switch and returns the masked row", async () => {
    const c = chain({ data: [ACTIVE], error: null });
    c.single.mockResolvedValue({
      data: { ...ACTIVE, dm_auto_reply_enabled: false },
      error: null
    });
    const pub = await setMetaConnectionDmAutoReply(BIZ, false, makeDb(c));
    expect(pub.dm_auto_reply_enabled).toBe(false);
    expect(pub).not.toHaveProperty("page_token_encrypted");
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.dm_auto_reply_enabled).toBe(false);
    expect(patch.updated_at).toEqual(expect.any(String));
    // Delegates to the first row by id.
    expect(c.eq).toHaveBeenCalledWith("id", "mc-1");

    const c2 = chain({ data: [ACTIVE], error: null });
    c2.single.mockResolvedValue({ data: null, error: { message: "auto-reply toggle fail" } });
    await expect(setMetaConnectionDmAutoReply(BIZ, true, makeDb(c2))).rejects.toThrow(
      /auto-reply toggle fail/
    );
  });

  it("throws when there is no row to switch", async () => {
    const c = chain({ data: [], error: null });
    c.single.mockResolvedValue({ data: ACTIVE, error: null });
    await expect(setMetaConnectionDmAutoReply(BIZ, false, makeDb(c))).rejects.toThrow(
      /no Meta connection/
    );
    expect(c.update).not.toHaveBeenCalled();
  });
});

describe("setMetaConnectionDmAutoReplyById", () => {
  it("writes the switch on the named row", async () => {
    const c = chain({ data: [ACTIVE], error: null });
    c.single.mockResolvedValue({
      data: { ...ACTIVE, dm_auto_reply_enabled: false },
      error: null
    });
    const pub = await setMetaConnectionDmAutoReplyById("mc-2", false, makeDb(c));
    expect(pub.dm_auto_reply_enabled).toBe(false);
    expect(c.eq).toHaveBeenCalledWith("id", "mc-2");
    expect(c.eq).not.toHaveBeenCalledWith("business_id", BIZ);
  });
});

describe("setMetaConnectionDataset", () => {
  it("writes the owner-entered dataset on an ACTIVE row and returns the masked row", async () => {
    const c = chain({ data: [ACTIVE], error: null });
    c.maybeSingle.mockResolvedValue({ data: { ...ACTIVE, dataset_id: "ds-new" }, error: null });
    const row = await setMetaConnectionDataset(BIZ, "ds-new", makeDb(c));
    expect(row?.dataset_id).toBe("ds-new");
    expect(row).not.toHaveProperty("page_token_encrypted");
    const patch = c.update.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.dataset_id).toBe("ds-new");
    expect(patch.updated_at).toEqual(expect.any(String));
    // Scoped to an ACTIVE row: a pending row has no Page to attach it to.
    // Delegates to the first row by id, still guarded on active.
    expect(c.eq).toHaveBeenCalledWith("id", "mc-1");
    expect(c.eq).toHaveBeenCalledWith("status", "active");
  });

  it("clears the dataset when passed null (owner turning the loop off)", async () => {
    const c = chain({ data: [ACTIVE], error: null });
    c.maybeSingle.mockResolvedValue({ data: { ...ACTIVE, dataset_id: null }, error: null });
    const row = await setMetaConnectionDataset(BIZ, null, makeDb(c));
    expect(row?.dataset_id).toBeNull();
    expect((c.update.mock.calls[0][0] as Record<string, unknown>).dataset_id).toBeNull();
  });

  it("returns null when no ACTIVE row matched, so a save is never reported that did not land", async () => {
    // First row is pending, so there is no ACTIVE row to attach to.
    const c = chain({ data: [PENDING], error: null });
    c.maybeSingle.mockResolvedValue({ data: { ...ACTIVE, dataset_id: "ds-new" }, error: null });
    expect(await setMetaConnectionDataset(BIZ, "ds-new", makeDb(c))).toBeNull();
    expect(c.update).not.toHaveBeenCalled();

    const c2 = chain({ data: [], error: null });
    expect(await setMetaConnectionDataset(BIZ, "ds-new", makeDb(c2))).toBeNull();
    expect(c2.update).not.toHaveBeenCalled();
  });

  it("throws on a write error", async () => {
    const c = chain({ data: [ACTIVE], error: null });
    c.maybeSingle.mockResolvedValue({ data: null, error: { message: "dataset write fail" } });
    await expect(setMetaConnectionDataset(BIZ, "ds-new", makeDb(c))).rejects.toThrow(
      /dataset write fail/
    );
  });
});

describe("setMetaConnectionDatasetById", () => {
  it("writes the dataset on the named ACTIVE row, null when it is not active", async () => {
    const c = chain();
    c.maybeSingle.mockResolvedValue({ data: { ...ACTIVE, dataset_id: "ds-new" }, error: null });
    const row = await setMetaConnectionDatasetById("mc-2", "ds-new", makeDb(c));
    expect(row?.dataset_id).toBe("ds-new");
    expect(c.eq).toHaveBeenCalledWith("id", "mc-2");
    expect(c.eq).toHaveBeenCalledWith("status", "active");

    const c2 = chain();
    c2.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect(await setMetaConnectionDatasetById("mc-2", "ds-new", makeDb(c2))).toBeNull();
  });
});

describe("deleteMetaConnection", () => {
  it("deletes ONLY the business's first row (oldest created_at, then id), leaves a newer row", async () => {
    // The route's DELETE without connectionId only unsubscribes the first
    // row's Page, so the delete must remove only that row: a bare
    // business_id delete would erase every row the business holds and leave
    // the other Pages subscribed with no row to route them (Bugbot Y52o).
    const older = { ...ACTIVE, id: "mc-1" };
    const newer = { ...ACTIVE, id: "mc-2" };
    const c = chain({ data: [older, newer], error: null });
    await deleteMetaConnection(BIZ, makeDb(c));
    expect(c.delete).toHaveBeenCalled();
    // The first-row read filters by business, the delete targets only the
    // first row by id. The newer row is never named.
    expect(c.eq.mock.calls).toEqual([
      ["business_id", BIZ],
      ["id", "mc-1"]
    ]);
    expect(c.eq).not.toHaveBeenCalledWith("id", "mc-2");
  });

  it("returns without error when there is no row to delete", async () => {
    const c = chain({ data: [], error: null });
    await deleteMetaConnection(BIZ, makeDb(c));
    expect(c.delete).not.toHaveBeenCalled();
  });

  it("throws on error", async () => {
    const c2 = chain({ data: null, error: { message: "del fail" } });
    await expect(deleteMetaConnection(BIZ, makeDb(c2))).rejects.toThrow(/del fail/);
  });
});

describe("default service client", () => {
  it("falls back to createSupabaseServiceClient when no client is passed", async () => {
    const c = chain({ data: [ACTIVE], error: null });
    c.maybeSingle.mockResolvedValue({ data: null, error: null });
    c.single.mockResolvedValue({ data: ACTIVE, error: null });
    defaultClientSpy.mockReturnValue(makeDb(c));

    expect((await getMetaConnection(BIZ))?.id).toBe("mc-1");
    expect((await getPublicMetaConnection(BIZ))?.id).toBe("mc-1");
    expect(await getActiveMetaConnectionByPageId("page-9")).toBeNull();
    expect(await getMetaConnectionByPageId("page-9")).toBeNull();
    expect(await getActiveMetaConnectionByInstagramId("ig-9")).toBeNull();
    expect(await getMetaConnectionByInstagramId("ig-9")).toBeNull();
    expect(await getMetaPageClaim("page-9")).toBeNull();
    await savePendingMetaConnection({ businessId: BIZ, userToken: "t", accountName: null });
    await activateMetaConnection({
      businessId: BIZ,
      pageId: "p",
      pageName: null,
      pageToken: "t"
    });
    await setMetaConnectionActive(BIZ, true);
    await setMetaConnectionDataset(BIZ, "ds-new");
    await setMetaConnectionDmAutoReply(BIZ, false);
    await deleteMetaConnection(BIZ);
    await listMetaConnectionsByMetaUserId("asid-1");
    await deleteMetaConnectionById("mc-1");
    await setMetaConnectionUserId("mc-1", "asid-1");
    await setMetaTokenInvalid(BIZ, false);
    await listMetaConnections(BIZ);
    await listPublicMetaConnections(BIZ);
    await getMetaConnectionById("mc-1");
    await getPublicMetaConnectionById("mc-1");
    await setMetaConnectionDatasetById("mc-1", "ds-new");
    await setMetaConnectionDmAutoReplyById("mc-1", false);
    await setMetaConnectionActiveById("mc-1", true);
    await setMetaTokenInvalidById("mc-1", false);
    await setMetaConnectionLabel(BIZ, null);
    await setMetaConnectionLabelById("mc-1", null);
    expect(defaultClientSpy).toHaveBeenCalledTimes(27);
  });
});

describe("meta_user_id lookups (the deauthorize / data-deletion join key)", () => {
  const ASID = "122098495527401398";

  it("records the id at connect, and never blanks it on a reconnect", async () => {
    const c = chain({ data: [{ id: "mc-1" }], error: null });
    c.single.mockResolvedValue({ data: ACTIVE, error: null });
    await savePendingMetaConnection(
      { businessId: BIZ, userToken: "t", accountName: "Brian", metaUserId: ASID },
      makeDb(c)
    );
    expect(c.update.mock.calls[0][0]).toMatchObject({ meta_user_id: ASID });

    // A reconnect whose /me lookup failed must NOT erase the id the Meta
    // callbacks depend on, so the field is omitted rather than set to null.
    const c2 = chain({ data: [{ id: "mc-1" }], error: null });
    c2.single.mockResolvedValue({ data: ACTIVE, error: null });
    await savePendingMetaConnection(
      { businessId: BIZ, userToken: "t", accountName: "Brian", metaUserId: null },
      makeDb(c2)
    );
    expect(c2.update.mock.calls[0][0]).not.toHaveProperty("meta_user_id");
    // Reconnect restarts the Page picker but must not flip DM auto-reply
    // back on. The column is omitted, so the stored value survives.
    expect(c.update.mock.calls[0][0]).not.toHaveProperty("dm_auto_reply_enabled");
    expect(c2.update.mock.calls[0][0]).not.toHaveProperty("dm_auto_reply_enabled");
  });

  it("finds every connection that person authorized, bounded", async () => {
    const c = chain({ data: [ACTIVE], error: null });
    const rows = await listMetaConnectionsByMetaUserId(ASID, makeDb(c));
    expect(rows).toHaveLength(1);
    expect(c.eq).toHaveBeenCalledWith("meta_user_id", ASID);
    // An unbounded select silently truncates at PostgREST's 1000 rows.
    expect(c.limit).toHaveBeenCalledWith(200);
  });

  it("REFUSES an empty id instead of matching every null row", async () => {
    // .eq("meta_user_id", "") would match nothing, but a blank id reaching
    // the query at all is a bug worth stopping at the door: the callers
    // treat "no rows" as "nothing to delete".
    const c = chain({ data: [ACTIVE], error: null });
    expect(await listMetaConnectionsByMetaUserId("", makeDb(c))).toEqual([]);
    expect(await listMetaConnectionsByMetaUserId("   ", makeDb(c))).toEqual([]);
    expect(c.eq).not.toHaveBeenCalled();
  });

  it("coerces null data and throws on error", async () => {
    expect(
      await listMetaConnectionsByMetaUserId(ASID, makeDb(chain({ data: null, error: null })))
    ).toEqual([]);
    await expect(
      listMetaConnectionsByMetaUserId(ASID, makeDb(chain({ data: null, error: { message: "x" } })))
    ).rejects.toThrow(/x/);
  });
});

describe("deleteMetaConnectionById", () => {
  it("DELETES the row rather than blanking it", async () => {
    // A blanked row keeps status "pending", and the integrations card reads
    // any pending row as an in-progress Page pick: the owner would see
    // "Almost there" and then "No Pages found" instead of a clean
    // disconnected state (Bugbot, PR #1443).
    const c = chain({ data: [{ id: "mc-1" }], error: null });
    expect(await deleteMetaConnectionById("mc-1", makeDb(c))).toBe(true);
    expect(c.delete).toHaveBeenCalled();
    expect(c.update).not.toHaveBeenCalled();
    expect(c.eq).toHaveBeenCalledWith("id", "mc-1");
  });

  it("reports false when the delete matched no row", async () => {
    // PostgREST returns no error for a delete matching nothing, so the caller
    // must not count it as a successful sever.
    expect(await deleteMetaConnectionById("gone", makeDb(chain({ data: [], error: null })))).toBe(
      false
    );
    await expect(
      deleteMetaConnectionById("mc-1", makeDb(chain({ data: null, error: { message: "e" } })))
    ).rejects.toThrow(/e/);
  });
});

describe("setMetaConnectionUserId", () => {
  it("stamps the id and reports whether a row took it", async () => {
    const c = chain({ data: [{ id: "mc-1" }], error: null });
    expect(await setMetaConnectionUserId("mc-1", " 42 ", makeDb(c))).toBe(true);
    expect(c.update.mock.calls[0][0]).toMatchObject({ meta_user_id: "42" });

    expect(await setMetaConnectionUserId("mc-1", "", makeDb(c))).toBe(false);
    expect(
      await setMetaConnectionUserId("mc-1", "42", makeDb(chain({ data: [], error: null })))
    ).toBe(false);
    await expect(
      setMetaConnectionUserId("mc-1", "42", makeDb(chain({ data: null, error: { message: "u" } })))
    ).rejects.toThrow(/u/);
  });
});

describe("setMetaTokenInvalid (the dead-token flag)", () => {
  it("stamps only a connection that is not already flagged", async () => {
    // Guarded so a fleet of failing calls cannot keep moving the timestamp
    // forward and re-arming the owner alert.
    const c = chain({ data: [ACTIVE], error: null });
    expect(await setMetaTokenInvalid(BIZ, true, makeDb(c))).toBe(true);
    expect(c.is).toHaveBeenCalledWith("token_invalid_at", null);
    expect(c.update.mock.calls[0][0]).toMatchObject({
      token_invalid_at: expect.any(String)
    });
    // Delegates to the first row by id.
    expect(c.eq).toHaveBeenCalledWith("id", "mc-1");
  });

  it("reports false when it was already flagged, so only the first alerts", async () => {
    expect(await setMetaTokenInvalid(BIZ, true, makeDb(chain({ data: [], error: null })))).toBe(
      false
    );
  });

  it("clears UNCONDITIONALLY, so a reconnect always heals", async () => {
    const c = chain({ data: [ACTIVE], error: null });
    expect(await setMetaTokenInvalid(BIZ, false, makeDb(c))).toBe(true);
    expect(c.update.mock.calls[0][0]).toMatchObject({ token_invalid_at: null });
    // No is() guard on the clear path: it must work from any state.
    expect(c.is).not.toHaveBeenCalled();
  });

  it("throws on error", async () => {
    await expect(
      setMetaTokenInvalid(BIZ, true, makeDb(chain({ data: null, error: { message: "t" } })))
    ).rejects.toThrow(/t/);
  });

  it("returns false when there is no row to flag", async () => {
    expect(await setMetaTokenInvalid(BIZ, true, makeDb(chain({ data: [], error: null })))).toBe(
      false
    );
  });
});

describe("setMetaTokenInvalidById (the dead-token flag, by row)", () => {
  it("stamps only a connection that is not already flagged", async () => {
    const c = chain({ data: [{ id: "mc-2" }], error: null });
    expect(await setMetaTokenInvalidById("mc-2", true, makeDb(c))).toBe(true);
    expect(c.eq).toHaveBeenCalledWith("id", "mc-2");
    expect(c.eq).not.toHaveBeenCalledWith("business_id", BIZ);
    expect(c.is).toHaveBeenCalledWith("token_invalid_at", null);
    expect(c.update.mock.calls[0][0]).toMatchObject({
      token_invalid_at: expect.any(String)
    });
  });

  it("reports false when it was already flagged", async () => {
    expect(
      await setMetaTokenInvalidById("mc-2", true, makeDb(chain({ data: [], error: null })))
    ).toBe(false);
  });

  it("clears UNCONDITIONALLY", async () => {
    const c = chain({ data: [{ id: "mc-2" }], error: null });
    expect(await setMetaTokenInvalidById("mc-2", false, makeDb(c))).toBe(true);
    expect(c.is).not.toHaveBeenCalled();
  });

  it("throws on error", async () => {
    await expect(
      setMetaTokenInvalidById(
        "mc-2",
        true,
        makeDb(chain({ data: null, error: { message: "t" } }))
      )
    ).rejects.toThrow(/t/);
  });
});

describe("needs_reconnect is derived, never stored twice", () => {
  it("is true when token_invalid_at is set OR needs_reauth is set", () => {
    const base = { ...ACTIVE, page_token_encrypted: "enc(x)" };
    expect(
      toPublicMetaConnection({ ...base, token_invalid_at: null } as never).needs_reconnect
    ).toBe(false);
    expect(
      toPublicMetaConnection({
        ...base,
        token_invalid_at: "2026-08-18T00:00:00Z"
      } as never).needs_reconnect
    ).toBe(true);
    expect(
      toPublicMetaConnection({
        ...base,
        token_invalid_at: null,
        needs_reauth: true
      } as never).needs_reconnect
    ).toBe(true);
  });

  it("is independent of is_active, the owner's own pause switch", () => {
    // Conflating them would tell an owner who paused their connection that
    // their token died, and make a dead token look like a deliberate pause.
    const paused = toPublicMetaConnection({
      ...ACTIVE,
      page_token_encrypted: "enc(x)",
      is_active: false,
      token_invalid_at: null
    } as never);
    expect(paused.needs_reconnect).toBe(false);
    expect(paused.is_active).toBe(false);

    const dead = toPublicMetaConnection({
      ...ACTIVE,
      page_token_encrypted: "enc(x)",
      is_active: true,
      token_invalid_at: "2026-08-18T00:00:00Z"
    } as never);
    expect(dead.needs_reconnect).toBe(true);
    expect(dead.is_active).toBe(true);
  });
});
