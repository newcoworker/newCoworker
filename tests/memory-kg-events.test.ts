/**
 * KG retrieval ledger (src/lib/memory/kg-events.ts): PostgREST wire shapes
 * for record/list/prune/summary, and the pure comparison analytics, the
 * verdict matrix, aggregation, per-business grouping, and the headline,
 * that /admin/memory-graph renders.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));

import {
  KG_EVENTS_RETENTION_DAYS,
  KG_KEEP_MIN_LOOKUPS,
  aggregateKgStats,
  classifyKgVerdict,
  countKgRetrievalEvents,
  countUnverifiedClaims,
  getKgAdminSummary,
  groupKgStatsByBusiness,
  isUnverifiedClaimLine,
  kgKeepVerdict,
  kgVerdictHeadline,
  listKgExtractionSpend,
  listKgRetrievalEvents,
  listKgRetrievalStatsRows,
  pruneKgRetrievalEvents,
  recordKgRetrievalEvent,
  type KgRetrievalEventInsert
} from "@/lib/memory/kg-events";

const BIZ = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  vi.clearAllMocks();
});

type Chain = Record<string, ReturnType<typeof vi.fn>>;

function chain(result: { data?: unknown; error?: unknown; count?: number | null }, terminal: string): Chain {
  const c: Chain = {};
  for (const m of ["from", "select", "insert", "delete", "eq", "gte", "lt", "order", "limit", "maybeSingle"]) {
    c[m] = vi.fn(() => (m === terminal ? Promise.resolve(result) : c));
  }
  return c;
}

function insertRow(overrides: Partial<KgRetrievalEventInsert> = {}): KgRetrievalEventInsert {
  return {
    business_id: BIZ,
    mode: "shadow",
    question: "what are your hours?",
    answer: "9-5 weekdays",
    graph_context: "",
    memory_context: "- hours 9-5",
    graph_matched_entities: 0,
    graph_facts: 0,
    graph_context_chars: 0,
    memory_context_chars: 11,
    memory_selected: 1,
    memory_from_archive: 0,
    memory_fallback: false,
    caller_provided: false,
    ...overrides
  };
}

describe("recordKgRetrievalEvent", () => {
  it("inserts into kg_retrieval_events", async () => {
    const c = chain({ error: null }, "insert");
    await recordKgRetrievalEvent(insertRow(), c as never);
    expect(c.from).toHaveBeenCalledWith("kg_retrieval_events");
    expect(c.insert).toHaveBeenCalledWith(expect.objectContaining({ business_id: BIZ }));
  });

  it("throws on error and supports the default client", async () => {
    const failing = chain({ error: { message: "denied" } }, "insert");
    await expect(recordKgRetrievalEvent(insertRow(), failing as never)).rejects.toThrow(
      "recordKgRetrievalEvent: denied"
    );
    const ok = chain({ error: null }, "insert");
    defaultClientSpy.mockReturnValue(ok);
    await recordKgRetrievalEvent(insertRow());
    expect(defaultClientSpy).toHaveBeenCalled();
  });
});

describe("listKgRetrievalEvents / listKgRetrievalStatsRows", () => {
  it("filters by business + window, newest first, bounded", async () => {
    const c = chain({ data: [{ id: "e1" }], error: null }, "limit");
    const rows = await listKgRetrievalEvents(BIZ, "2026-07-01T00:00:00Z", 50, c as never);
    expect(rows).toEqual([{ id: "e1" }]);
    expect(c.eq).toHaveBeenCalledWith("business_id", BIZ);
    expect(c.gte).toHaveBeenCalledWith("created_at", "2026-07-01T00:00:00Z");
    expect(c.order).toHaveBeenCalledWith("created_at", { ascending: false });
    expect(c.limit).toHaveBeenCalledWith(50);
  });

  it("maps null data to [], throws on error, supports the default client", async () => {
    const failing = chain({ data: null, error: { message: "bad" } }, "limit");
    await expect(listKgRetrievalEvents(BIZ, "2026-07-01T00:00:00Z", 50, failing as never)).rejects.toThrow(
      "listKgRetrievalEvents: bad"
    );
    const empty = chain({ data: null, error: null }, "limit");
    defaultClientSpy.mockReturnValue(empty);
    expect(await listKgRetrievalEvents(BIZ, "2026-07-01T00:00:00Z")).toEqual([]);
    expect(defaultClientSpy).toHaveBeenCalled();
  });

  it("stats rows select the compact column list fleet-wide", async () => {
    const c = chain({ data: [{ business_id: BIZ }], error: null }, "limit");
    const rows = await listKgRetrievalStatsRows("2026-07-01T00:00:00Z", 100, c as never);
    expect(rows).toEqual([{ business_id: BIZ }]);
    expect(c.select).toHaveBeenCalledWith(expect.stringContaining("graph_context_chars"));
    expect(c.gte).toHaveBeenCalledWith("created_at", "2026-07-01T00:00:00Z");
  });

  it("stats rows: null → [], error throws, default client works", async () => {
    const failing = chain({ data: null, error: { message: "bad" } }, "limit");
    await expect(listKgRetrievalStatsRows("2026-07-01T00:00:00Z", 10, failing as never)).rejects.toThrow(
      "listKgRetrievalStatsRows: bad"
    );
    const empty = chain({ data: null, error: null }, "limit");
    defaultClientSpy.mockReturnValue(empty);
    expect(await listKgRetrievalStatsRows("2026-07-01T00:00:00Z")).toEqual([]);
  });
});

describe("countKgRetrievalEvents", () => {
  it("head-counts a business window; null count → 0; error throws; default client works", async () => {
    const c = chain({ count: 7, error: null }, "gte");
    expect(await countKgRetrievalEvents(BIZ, "2026-07-01T00:00:00Z", c as never)).toBe(7);
    expect(c.select).toHaveBeenCalledWith("id", { count: "exact", head: true });

    const nullCount = chain({ count: null, error: null }, "gte");
    expect(await countKgRetrievalEvents(BIZ, "2026-07-01T00:00:00Z", nullCount as never)).toBe(0);

    const failing = chain({ count: null, error: { message: "bad" } }, "gte");
    await expect(countKgRetrievalEvents(BIZ, "2026-07-01T00:00:00Z", failing as never)).rejects.toThrow(
      "countKgRetrievalEvents: bad"
    );

    defaultClientSpy.mockReturnValue(chain({ count: 1, error: null }, "gte"));
    expect(await countKgRetrievalEvents(BIZ, "2026-07-01T00:00:00Z")).toBe(1);
  });
});

describe("pruneKgRetrievalEvents", () => {
  it("deletes rows older than the fixed retention window", async () => {
    const c = chain({ data: [{ id: "a" }, { id: "b" }], error: null }, "select");
    const now = new Date("2026-07-23T00:00:00Z");
    const deleted = await pruneKgRetrievalEvents(now, c as never);
    expect(deleted).toBe(2);
    const cutoff = new Date(
      now.getTime() - KG_EVENTS_RETENTION_DAYS * 24 * 60 * 60 * 1000
    ).toISOString();
    expect(c.lt).toHaveBeenCalledWith("created_at", cutoff);
  });

  it("maps null data to 0, throws on error, supports the default client + clock", async () => {
    const failing = chain({ data: null, error: { message: "locked" } }, "select");
    await expect(pruneKgRetrievalEvents(new Date(), failing as never)).rejects.toThrow(
      "pruneKgRetrievalEvents: locked"
    );
    const empty = chain({ data: null, error: null }, "select");
    defaultClientSpy.mockReturnValue(empty);
    expect(await pruneKgRetrievalEvents()).toBe(0);
  });
});

describe("getKgAdminSummary", () => {
  function summaryDb(opts: {
    entities?: { count: number | null; error?: { message: string } | null };
    facts?: { count: number | null; error?: { message: string } | null };
    event?: { data: unknown; error?: { message: string } | null };
  }) {
    const from = vi.fn((table: string) => {
      if (table === "memory_entities") {
        // Preserve `count: null` exactly, the module's `?? 0` is under test.
        const result = {
          count: opts.entities === undefined ? 0 : opts.entities.count,
          error: opts.entities?.error ?? null
        };
        const c: Chain = {};
        for (const m of ["select"]) c[m] = vi.fn(() => c);
        c.eq = vi.fn(() => Promise.resolve(result));
        return c;
      }
      if (table === "memory_facts") {
        const result = {
          count: opts.facts === undefined ? 0 : opts.facts.count,
          error: opts.facts?.error ?? null
        };
        const c: Chain = {};
        c.select = vi.fn(() => c);
        let eqCalls = 0;
        c.eq = vi.fn(() => {
          eqCalls += 1;
          return eqCalls === 2 ? Promise.resolve(result) : c;
        });
        return c;
      }
      const result = { data: opts.event?.data ?? null, error: opts.event?.error ?? null };
      const c: Chain = {};
      for (const m of ["select", "eq", "order", "limit"]) c[m] = vi.fn(() => c);
      c.maybeSingle = vi.fn(() => Promise.resolve(result));
      return c;
    });
    return { from };
  }

  it("returns counts and the latest event timestamp", async () => {
    const db = summaryDb({
      entities: { count: 7 },
      facts: { count: 3 },
      event: { data: { created_at: "2026-07-22T10:00:00Z" } }
    });
    expect(await getKgAdminSummary(BIZ, db as never)).toEqual({
      entityCount: 7,
      factCount: 3,
      lastEventAt: "2026-07-22T10:00:00Z"
    });
  });

  it("null counts/rows → zeros and null; errors throw; default client works", async () => {
    const db = summaryDb({
      entities: { count: null },
      facts: { count: null },
      event: { data: null }
    });
    expect(await getKgAdminSummary(BIZ, db as never)).toEqual({
      entityCount: 0,
      factCount: 0,
      lastEventAt: null
    });

    await expect(
      getKgAdminSummary(BIZ, summaryDb({ entities: { count: null, error: { message: "x" } } }) as never)
    ).rejects.toThrow("getKgAdminSummary(entities): x");
    await expect(
      getKgAdminSummary(BIZ, summaryDb({ facts: { count: null, error: { message: "y" } } }) as never)
    ).rejects.toThrow("getKgAdminSummary(facts): y");
    await expect(
      getKgAdminSummary(BIZ, summaryDb({ event: { data: null, error: { message: "z" } } }) as never)
    ).rejects.toThrow("getKgAdminSummary(events): z");

    defaultClientSpy.mockReturnValue(summaryDb({}));
    expect((await getKgAdminSummary(BIZ)).entityCount).toBe(0);
  });
});

describe("classifyKgVerdict", () => {
  it("covers the full matrix", () => {
    // Graph hit, memory fell back (or empty) → graph was the only relevant source.
    expect(
      classifyKgVerdict({ graph_context_chars: 10, memory_context_chars: 50, memory_fallback: true })
    ).toBe("graph_won");
    expect(
      classifyKgVerdict({ graph_context_chars: 10, memory_context_chars: 0, memory_fallback: false })
    ).toBe("graph_won");
    // Both contributed question-relevant context.
    expect(
      classifyKgVerdict({ graph_context_chars: 10, memory_context_chars: 50, memory_fallback: false })
    ).toBe("both");
    // Memory answered, graph silent.
    expect(
      classifyKgVerdict({ graph_context_chars: 0, memory_context_chars: 50, memory_fallback: false })
    ).toBe("memory_only");
    // Nothing relevant anywhere (fallback filler or empty).
    expect(
      classifyKgVerdict({ graph_context_chars: 0, memory_context_chars: 50, memory_fallback: true })
    ).toBe("neither");
    expect(
      classifyKgVerdict({ graph_context_chars: 0, memory_context_chars: 0, memory_fallback: false })
    ).toBe("neither");
  });
});

describe("countUnverifiedClaims / isUnverifiedClaimLine", () => {
  const CONTEXT = [
    "- Amy Laidlaw (person)",
    "- Amy Laidlaw phone: 555-555-0135",
    "- Bryan Buyer roof_status: replaced 2019, claimed by +14805551234 (unverified)",
    "- Bryan Buyer budget: 500k, claimed by webchat (unverified)"
  ].join("\n");

  it("counts only attributed claim lines; empty contexts count zero", () => {
    expect(countUnverifiedClaims(CONTEXT)).toBe(2);
    expect(countUnverifiedClaims("- plain fact")).toBe(0);
    expect(countUnverifiedClaims("")).toBe(0);
  });

  it("classifies single lines for the amber rendering", () => {
    // Legacy format: rows written before the em dash sweep are still stored.
    expect(isUnverifiedClaimLine("- x — claimed by a@b.co (unverified)")).toBe(true);
    expect(isUnverifiedClaimLine("- x, claimed by a@b.co (unverified)")).toBe(true);
    expect(isUnverifiedClaimLine("- Amy Laidlaw phone: 555-555-0135")).toBe(false);
  });
});

describe("kgKeepVerdict", () => {
  const stats = (lookups: number, graphOnlyRate: number, claimReliance: number | null) => ({
    lookups,
    graphOnlyRate,
    claimReliance
  });

  it("covers the full matrix: pending, earning, claims-downgrade, borderline, not earning", () => {
    expect(kgKeepVerdict(stats(KG_KEEP_MIN_LOOKUPS - 1, 50, 0))).toBe("insufficient_data");
    expect(kgKeepVerdict(stats(20, 10, 0))).toBe("earning");
    expect(kgKeepVerdict(stats(20, 15, null))).toBe("earning");
    // Quality qualifier: a win rate riding on hearsay never shows clean green.
    expect(kgKeepVerdict(stats(20, 15, 51))).toBe("earning_on_claims");
    expect(kgKeepVerdict(stats(20, 15, 50))).toBe("earning");
    expect(kgKeepVerdict(stats(20, 3, 0))).toBe("borderline");
    expect(kgKeepVerdict(stats(20, 9, 0))).toBe("borderline");
    expect(kgKeepVerdict(stats(20, 2, 0))).toBe("not_earning");
    // Claim reliance only ever DOWNGRADES, it can't rescue a low win rate.
    expect(kgKeepVerdict(stats(20, 2, 90))).toBe("not_earning");
  });

  it("honors a custom minimum sample", () => {
    expect(kgKeepVerdict(stats(5, 15, 0), 5)).toBe("earning");
    expect(kgKeepVerdict(stats(4, 15, 0), 5)).toBe("insufficient_data");
  });
});

describe("listKgExtractionSpend", () => {
  /** Chain resolving one page per .range() call (PostgREST paging). */
  function chain(pages: Array<{ data?: unknown; error?: unknown }>) {
    let page = 0;
    const c: Record<string, ReturnType<typeof vi.fn>> = {};
    for (const m of ["from", "select", "eq", "gte", "order"]) c[m] = vi.fn(() => c);
    c.range = vi.fn(() => Promise.resolve(pages[Math.min(page++, pages.length - 1)]));
    return c;
  }

  it("sums call_count/cost_micros per business across days and models", async () => {
    const c = chain([
      {
        data: [
          { business_id: "b1", call_count: 2, cost_micros: 100 },
          { business_id: "b1", call_count: 3, cost_micros: 250 },
          { business_id: "b2", call_count: 1, cost_micros: 40 }
        ],
        error: null
      }
    ]);
    const spend = await listKgExtractionSpend("2026-07-17", c as never);
    expect(spend.get("b1")).toEqual({ calls: 5, costMicros: 350 });
    expect(spend.get("b2")).toEqual({ calls: 1, costMicros: 40 });
    expect(c.from).toHaveBeenCalledWith("gemini_spend_daily");
    expect(c.eq).toHaveBeenCalledWith("surface", "memory_graph");
    expect(c.gte).toHaveBeenCalledWith("day", "2026-07-17");
    expect(c.range).toHaveBeenCalledWith(0, 999);
    // TOTAL order for offset paging: one row per day/tenant/model/pricing
    // source, so every sort key must participate.
    for (const col of ["day", "business_id", "model", "pricing_source"]) {
      expect(c.order).toHaveBeenCalledWith(col, { ascending: true });
    }
  });

  it("pages past PostgREST's silent 1000-row cap", async () => {
    const fullPage = Array.from({ length: 1000 }, () => ({
      business_id: "b1",
      call_count: 1,
      cost_micros: 10
    }));
    const c = chain([
      { data: fullPage, error: null },
      { data: [{ business_id: "b2", call_count: 2, cost_micros: 20 }], error: null }
    ]);
    const spend = await listKgExtractionSpend("2026-07-17", c as never);
    expect(spend.get("b1")).toEqual({ calls: 1000, costMicros: 10_000 });
    expect(spend.get("b2")).toEqual({ calls: 2, costMicros: 20 });
    expect(c.range).toHaveBeenCalledWith(1000, 1999);
  });

  it("null data → empty map; errors throw; default client works", async () => {
    const empty = chain([{ data: null, error: null }]);
    defaultClientSpy.mockReturnValue(empty);
    expect((await listKgExtractionSpend("2026-07-17")).size).toBe(0);

    const failing = chain([{ data: null, error: { message: "denied" } }]);
    await expect(listKgExtractionSpend("2026-07-17", failing as never)).rejects.toThrow(
      "listKgExtractionSpend: denied"
    );
  });
});

describe("aggregateKgStats / groupKgStatsByBusiness / kgVerdictHeadline", () => {
  const events = [
    // graph_won
    { business_id: "b1", graph_context_chars: 100, memory_context_chars: 200, memory_fallback: true, caller_provided: true },
    // both
    { business_id: "b1", graph_context_chars: 50, memory_context_chars: 300, memory_fallback: false, caller_provided: false },
    // memory_only
    { business_id: "b1", graph_context_chars: 0, memory_context_chars: 100, memory_fallback: false, caller_provided: false },
    // neither
    { business_id: "b2", graph_context_chars: 0, memory_context_chars: 0, memory_fallback: false, caller_provided: false }
  ];

  it("aggregates verdicts, rates, and averages", () => {
    const stats = aggregateKgStats(events);
    expect(stats.lookups).toBe(4);
    expect(stats.verdicts).toEqual({ graph_won: 1, both: 1, memory_only: 1, neither: 1 });
    expect(stats.graphContributionRate).toBe(50);
    expect(stats.graphOnlyRate).toBe(25);
    expect(stats.avgGraphChars).toBe(38); // (100+50+0+0)/4 = 37.5 → 38
    expect(stats.avgMemoryChars).toBe(150);
    expect(stats.memoryFallbackRate).toBe(25);
    expect(stats.callerScopedRate).toBe(25);
  });

  it("handles the empty window", () => {
    const stats = aggregateKgStats([]);
    expect(stats.lookups).toBe(0);
    expect(stats.graphContributionRate).toBe(0);
    expect(stats.avgGraphChars).toBe(0);
    expect(stats.avgMemoryMs).toBeNull();
    expect(stats.avgGraphMs).toBeNull();
    expect(stats.claimReliance).toBeNull();
    expect(kgVerdictHeadline(stats)).toContain("No lookups recorded");
  });

  it("averages latency over MEASURED rows only (pre-migration rows are null-tolerant)", () => {
    const stats = aggregateKgStats([
      {
        graph_context_chars: 10,
        memory_context_chars: 10,
        memory_fallback: false,
        caller_provided: false,
        memory_retrieval_ms: 2,
        graph_retrieval_ms: 30
      },
      {
        graph_context_chars: 0,
        memory_context_chars: 10,
        memory_fallback: false,
        caller_provided: false,
        memory_retrieval_ms: 4,
        graph_retrieval_ms: 10
      },
      // Pre-migration row: no measurements at all.
      {
        graph_context_chars: 0,
        memory_context_chars: 0,
        memory_fallback: false,
        caller_provided: false
      }
    ]);
    expect(stats.avgMemoryMs).toBe(3);
    expect(stats.avgGraphMs).toBe(20);
  });

  it("computes claimReliance from persisted counts, falling back to context text; null when the graph never contributed", () => {
    const base = {
      memory_context_chars: 10,
      memory_fallback: false,
      caller_provided: false
    };
    const stats = aggregateKgStats([
      // Persisted count says claims present.
      { ...base, graph_context_chars: 40, graph_claims: 2 },
      // Persisted count says clean.
      { ...base, graph_context_chars: 40, graph_claims: 0 },
      // Pre-migration row: falls back to parsing the context text.
      { ...base, graph_context_chars: 40, graph_context: "- x, claimed by y (unverified)" },
      // Pre-migration row with neither count nor text: counts as clean.
      { ...base, graph_context_chars: 40 },
      // Non-contributing rows never enter the denominator.
      { ...base, graph_context_chars: 0, graph_claims: 5 }
    ]);
    expect(stats.claimReliance).toBe(50); // 2 of 4 contributing lean on claims

    const silent = aggregateKgStats([{ ...base, graph_context_chars: 0 }]);
    expect(silent.claimReliance).toBeNull();
  });

  it("groups per business", () => {
    const grouped = groupKgStatsByBusiness(events);
    expect(grouped.get("b1")?.lookups).toBe(3);
    expect(grouped.get("b2")?.lookups).toBe(1);
    expect(grouped.get("b2")?.verdicts.neither).toBe(1);
  });

  it("renders the at-a-glance headline", () => {
    const line = kgVerdictHeadline(aggregateKgStats(events));
    expect(line).toContain("Graph contributed on 50% of 4 lookups");
    expect(line).toContain("only relevant source on 25%");
    expect(line).toContain("fell back to filler on 25%");
  });
});
