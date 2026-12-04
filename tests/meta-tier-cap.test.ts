import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));
const defaultClientSpy = vi.fn();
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
  MAX_META_CONNECTIONS_ENTERPRISE,
  countConnectedMetaPages,
  countLiveMetaPages,
  getMetaPageCapState,
  metaAddAllowed,
  metaPageCapForTier,
  metaUnpauseAllowed,
  pauseExtraMetaConnectionsOnDowngrade,
  type MetaConnectionCapRow
} from "@/lib/meta/tier-cap";

const BIZ = "11111111-1111-4111-8111-111111111111";

function row(overrides: Partial<MetaConnectionCapRow> = {}): MetaConnectionCapRow {
  return {
    id: "mc-1",
    status: "active",
    is_active: true,
    page_id: "page-1",
    created_at: "2026-12-01T00:00:00Z",
    ...overrides
  };
}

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

describe("metaPageCapForTier", () => {
  it("caps enterprise at 10 and every other tier at 1", () => {
    expect(MAX_META_CONNECTIONS_ENTERPRISE).toBe(10);
    expect(metaPageCapForTier("enterprise")).toBe(10);
    expect(metaPageCapForTier("starter")).toBe(1);
    expect(metaPageCapForTier("standard")).toBe(1);
    expect(metaPageCapForTier(null)).toBe(1);
    expect(metaPageCapForTier(undefined)).toBe(1);
    expect(metaPageCapForTier("ENTERPRISE")).toBe(1);
    expect(metaPageCapForTier("")).toBe(1);
    expect(metaPageCapForTier("unknown-tier")).toBe(1);
  });
});

describe("countConnectedMetaPages / countLiveMetaPages", () => {
  it("counts rows with a Page id as connected, including paused ones", () => {
    const rows = [
      row({ id: "a" }),
      row({ id: "b", status: "active", is_active: false }),
      row({ id: "c", status: "pending", page_id: null }),
      row({ id: "d", status: "pending", page_id: "" }),
      row({ id: "e", status: "pending", page_id: "page-5" })
    ];
    expect(countConnectedMetaPages(rows)).toBe(3);
    expect(countConnectedMetaPages([])).toBe(0);
  });

  it("counts only live rows: active, unpaused, with a Page", () => {
    const rows = [
      row({ id: "a" }),
      row({ id: "b", status: "active", is_active: false }),
      row({ id: "c", status: "pending", is_active: true }),
      row({ id: "d", status: "active", is_active: true, page_id: null }),
      row({ id: "e", status: "active", is_active: true, page_id: "page-5" })
    ];
    expect(countLiveMetaPages(rows)).toBe(2);
    expect(countLiveMetaPages([])).toBe(0);
  });
});

describe("metaAddAllowed", () => {
  it("allows an add below the cap and refuses at it", () => {
    expect(metaAddAllowed("starter", [])).toBe(true);
    expect(metaAddAllowed("starter", [row()])).toBe(false);
    expect(metaAddAllowed(null, [row()])).toBe(false);
    const nine = Array.from({ length: 9 }, (_, i) =>
      row({ id: `c-${i}`, page_id: `page-${i}` })
    );
    expect(metaAddAllowed("enterprise", nine)).toBe(true);
    expect(metaAddAllowed("enterprise", [...nine, row({ id: "c-9" })])).toBe(false);
  });

  it("counts a paused Page toward the cap, so it blocks an add", () => {
    expect(metaAddAllowed("starter", [row({ is_active: false })])).toBe(false);
  });
});

describe("metaUnpauseAllowed", () => {
  it("refuses a missing target row", () => {
    expect(metaUnpauseAllowed("starter", [row({ id: "a" })], "nope")).toBe(false);
  });

  it("allows re-unpausing a row that is already live (no-op)", () => {
    expect(metaUnpauseAllowed("starter", [row({ id: "a" })], "a")).toBe(true);
  });

  it("refuses unpausing a second Page on starter when one is already live", () => {
    const rows = [
      row({ id: "a" }),
      row({ id: "b", is_active: false, page_id: "page-2" })
    ];
    expect(metaUnpauseAllowed("starter", rows, "b")).toBe(false);
    expect(metaUnpauseAllowed("enterprise", rows, "b")).toBe(true);
  });

  it("allows unpausing a pending target that holds no Page yet", () => {
    const rows = [
      row({ id: "a" }),
      row({ id: "b", status: "pending", page_id: null, is_active: false })
    ];
    expect(metaUnpauseAllowed("starter", rows, "b")).toBe(true);
  });

  it("refuses unpausing at the enterprise boundary of 10 live Pages", () => {
    const rows = Array.from({ length: 10 }, (_, i) =>
      row({ id: `c-${i}`, page_id: `page-${i}` })
    );
    rows.push(row({ id: "extra", is_active: false, page_id: "page-99" }));
    expect(metaUnpauseAllowed("enterprise", rows, "extra")).toBe(false);
  });
});

describe("getMetaPageCapState", () => {
  function makeDb(bizTerminal: unknown, connTerminal: unknown) {
    const bizChain = chain(bizTerminal);
    bizChain.maybeSingle.mockResolvedValue(bizTerminal);
    const connChain = chain(connTerminal);
    return {
      db: {
        from: vi.fn((table: string) => (table === "businesses" ? bizChain : connChain))
      } as never,
      bizChain,
      connChain
    };
  }

  it("reads the tier and the rows, oldest first", async () => {
    const rows = [row({ id: "a" }), row({ id: "b", is_active: false })];
    const { db, bizChain, connChain } = makeDb(
      { data: { tier: "enterprise" }, error: null },
      { data: rows, error: null }
    );
    const state = await getMetaPageCapState(BIZ, db);
    expect(state).toEqual({
      tier: "enterprise",
      cap: 10,
      connectedCount: 2,
      liveCount: 1,
      rows
    });
    expect(bizChain.select).toHaveBeenCalledWith("tier");
    expect(bizChain.eq).toHaveBeenCalledWith("id", BIZ);
    expect(connChain.select).toHaveBeenCalledWith(
      "id,status,is_active,page_id,created_at"
    );
    expect(connChain.eq).toHaveBeenCalledWith("business_id", BIZ);
    expect(connChain.order).toHaveBeenCalledWith("created_at", { ascending: true });
    expect(connChain.order).toHaveBeenCalledWith("id", { ascending: true });
  });

  it("treats a missing business row as tier null with cap 1", async () => {
    const { db } = makeDb(
      { data: null, error: null },
      { data: [row()], error: null }
    );
    const state = await getMetaPageCapState(BIZ, db);
    expect(state.tier).toBeNull();
    expect(state.cap).toBe(1);
    expect(state.connectedCount).toBe(1);
    expect(state.liveCount).toBe(1);
  });

  it("treats a null connections read as no rows", async () => {
    const { db } = makeDb(
      { data: { tier: "starter" }, error: null },
      { data: null, error: null }
    );
    const state = await getMetaPageCapState(BIZ, db);
    expect(state.connectedCount).toBe(0);
    expect(state.liveCount).toBe(0);
    expect(state.rows).toEqual([]);
  });

  it("throws when the tier read fails", async () => {
    const { db } = makeDb(
      { data: null, error: { message: "tier boom" } },
      { data: [], error: null }
    );
    await expect(getMetaPageCapState(BIZ, db)).rejects.toThrow(/tier boom/);
  });

  it("throws when the connections read fails", async () => {
    const { db } = makeDb(
      { data: { tier: "starter" }, error: null },
      { data: null, error: { message: "rows boom" } }
    );
    await expect(getMetaPageCapState(BIZ, db)).rejects.toThrow(/rows boom/);
  });

  it("falls back to the service client when no client is passed", async () => {
    const bizChain = chain({ data: { tier: "starter" }, error: null });
    bizChain.maybeSingle.mockResolvedValue({ data: { tier: "starter" }, error: null });
    const connChain = chain({ data: [], error: null });
    defaultClientSpy.mockReturnValue({
      from: vi.fn((table: string) => (table === "businesses" ? bizChain : connChain))
    });
    const state = await getMetaPageCapState(BIZ);
    expect(state.cap).toBe(1);
    expect(state.rows).toEqual([]);
  });
});

describe("pauseExtraMetaConnectionsOnDowngrade", () => {
  function makePauseDb(readTerminal: unknown, updateTerminal?: unknown | unknown[]) {
    const chains: Chain[] = [];
    const readChain = chain(readTerminal);
    const terminals = Array.isArray(updateTerminal)
      ? updateTerminal
      : [updateTerminal ?? { data: [{ id: "x" }], error: null }];
    let nextUpdate = 0;
    const db = {
      from: vi.fn(() => {
        const terminal = terminals[Math.min(nextUpdate, terminals.length - 1)];
        nextUpdate += 1;
        const c = chain(terminal);
        chains.push(c);
        return c;
      })
    } as never;
    // First from() call is the read; swap in the read chain for it.
    (db as { from: ReturnType<typeof vi.fn> }).from.mockImplementationOnce(() => readChain);
    return { db, chains, readChain };
  }

  it("pauses every live Page after the oldest and leaves the rest alone", async () => {
    const rows = [
      row({ id: "old", created_at: "2026-11-01T00:00:00Z" }),
      row({ id: "mid", created_at: "2026-11-02T00:00:00Z", page_id: "page-2" }),
      row({ id: "new", created_at: "2026-11-03T00:00:00Z", page_id: "page-3" }),
      row({ id: "pend", status: "pending", page_id: null }),
      row({ id: "paused", is_active: false, page_id: "page-9" })
    ];
    const { db, chains } = makePauseDb({ data: rows, error: null });
    const result = await pauseExtraMetaConnectionsOnDowngrade(BIZ, db);
    expect(result).toEqual({ pausedIds: ["mid", "new"], failedIds: [] });
    // One read chain + two update chains.
    expect(chains).toHaveLength(2);
    expect(chains[0].update).toHaveBeenCalledWith(
      expect.objectContaining({ is_active: false })
    );
    expect(chains[0].eq).toHaveBeenCalledWith("id", "mid");
    expect(chains[0].select).toHaveBeenCalledWith("id");
    expect(chains[1].eq).toHaveBeenCalledWith("id", "new");
    for (const c of chains) {
      expect(c.delete).not.toHaveBeenCalled();
    }
  });

  it("makes no writes when at most one Page is live", async () => {
    const { db, chains } = makePauseDb({
      data: [row({ id: "only" }), row({ id: "pend", status: "pending", page_id: null })],
      error: null
    });
    const result = await pauseExtraMetaConnectionsOnDowngrade(BIZ, db);
    expect(result).toEqual({ pausedIds: [], failedIds: [] });
    expect(chains).toHaveLength(0);
  });

  it("makes no writes when nothing is live", async () => {
    const { db, chains } = makePauseDb({ data: [], error: null });
    const result = await pauseExtraMetaConnectionsOnDowngrade(BIZ, db);
    expect(result).toEqual({ pausedIds: [], failedIds: [] });
    expect(chains).toHaveLength(0);
  });

  it("treats a null read as no rows", async () => {
    const { db, chains } = makePauseDb({ data: null, error: null });
    const result = await pauseExtraMetaConnectionsOnDowngrade(BIZ, db);
    expect(result).toEqual({ pausedIds: [], failedIds: [] });
    expect(chains).toHaveLength(0);
  });

  it("still pauses the remaining extras when a mid-loop update fails and reports the failures", async () => {
    const rows = [
      row({ id: "a" }),
      row({ id: "b", page_id: "page-2" }),
      row({ id: "c", page_id: "page-3" })
    ];
    const { db, chains } = makePauseDb({ data: rows, error: null }, [
      { data: null, error: { message: "update boom" } },
      { data: [{ id: "c" }], error: null }
    ]);
    const result = await pauseExtraMetaConnectionsOnDowngrade(BIZ, db);
    expect(result).toEqual({ pausedIds: ["c"], failedIds: ["b"] });
    expect(chains).toHaveLength(2);
    expect(chains[0].eq).toHaveBeenCalledWith("id", "b");
    expect(chains[1].eq).toHaveBeenCalledWith("id", "c");
  });

  it("throws when the read fails", async () => {
    const { db } = makePauseDb({ data: null, error: { message: "read boom" } });
    await expect(pauseExtraMetaConnectionsOnDowngrade(BIZ, db)).rejects.toThrow(
      /read boom/
    );
  });

  it("reports a lone failed update instead of throwing", async () => {
    const rows = [row({ id: "a" }), row({ id: "b", page_id: "page-2" })];
    const { db } = makePauseDb(
      { data: rows, error: null },
      { data: null, error: { message: "update boom" } }
    );
    const result = await pauseExtraMetaConnectionsOnDowngrade(BIZ, db);
    expect(result).toEqual({ pausedIds: [], failedIds: ["b"] });
  });

  it("falls back to the service client when no client is passed", async () => {
    const readChain = chain({ data: [row({ id: "only" })], error: null });
    defaultClientSpy.mockReturnValue({ from: vi.fn(() => readChain) });
    const result = await pauseExtraMetaConnectionsOnDowngrade(BIZ);
    expect(result).toEqual({ pausedIds: [], failedIds: [] });
  });
});
