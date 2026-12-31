import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  loadLatestContactLeadFacts,
  loadRecentLeadFactsBlock
} from "@/lib/owner-alerts/lead-facts";

const SELLER = {
  context: {
    vars: {
      lead_name: "Grant Kahane",
      lead_type: "seller",
      lead_address: "72 Farnsworth Drive, Mesa AZ 85209",
      lead_phone: "+14805550100"
    }
  }
};

function runsDb(result: { data: unknown; error: { message: string } | null } | "throw") {
  const calls: { or?: string; limit?: number } = {};
  const filter = {
    eq() {
      return filter;
    },
    gte() {
      return filter;
    },
    or(value: string) {
      calls.or = value;
      return filter;
    },
    order() {
      return filter;
    },
    limit(n: number) {
      calls.limit = n;
      if (result === "throw") return Promise.reject(new Error("down"));
      return Promise.resolve(result);
    }
  };
  return {
    calls,
    from() {
      return {
        select() {
          return filter;
        }
      };
    }
  };
}

describe("loadRecentLeadFactsBlock", () => {
  beforeEach(() => {
    vi.mocked(createSupabaseServiceClient).mockReset();
  });

  it("lists recent runs and skips test runs", async () => {
    const rows = [
      SELLER,
      { context: { trigger: { test_mode: true }, vars: { lead_name: "Test" } } },
      {
        context: {
          trigger: { from: "+14805550199" },
          vars: { lead_first_name: "Nicole" }
        }
      },
      ...Array.from({ length: 7 }, () => SELLER)
    ];
    const db = runsDb({ data: rows, error: null });
    const block = await loadRecentLeadFactsBlock("biz-1", db);
    expect(block).toContain("RECENT LEAD FACTS");
    expect(block).toContain("Never invent");
    expect(block).toContain("Grant Kahane, Seller, 72 Farnsworth Drive, Mesa AZ 85209, +14805550100");
    expect(block).toContain("Nicole, +14805550199");
    expect(block).not.toContain("Test");
    expect(block?.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(8);
  });

  it("returns null when there is nothing to say or the read fails", async () => {
    expect(await loadRecentLeadFactsBlock("biz-1", runsDb({ data: [], error: null }))).toBeNull();
    expect(await loadRecentLeadFactsBlock("biz-1", runsDb({ data: [null, { context: null }], error: null }))).toBeNull();
    expect(
      await loadRecentLeadFactsBlock("biz-1", runsDb({ data: null, error: { message: "no" } }))
    ).toBeNull();
    expect(await loadRecentLeadFactsBlock("biz-1", runsDb({ data: { nope: true }, error: null }))).toBeNull();
    expect(await loadRecentLeadFactsBlock("biz-1", runsDb("throw"))).toBeNull();
  });

  it("says who a live handoff connected the lead to, and who claimed it", async () => {
    const rows = [
      {
        context: {
          vars: {
            lead_name: "Herb Wuesthoff",
            lead_phone: "+14805550110",
            call_outcome: "transferred",
            call_outcome_answered_by: "Gabrielle Mota",
            claimed_agent: "Gabrielle Mota"
          }
        }
      },
      {
        context: {
          vars: {
            lead_name: "Unknown Answerer",
            call_outcome: "transferred",
            call_outcome_answered_by: "a teammate"
          }
        }
      }
    ];
    const block = await loadRecentLeadFactsBlock("biz-1", runsDb({ data: rows, error: null }));
    expect(block).toContain("connected live to Gabrielle Mota");
    expect(block).toContain("claimed by Gabrielle Mota");
    expect(block).not.toContain("connected live to a teammate");
  });

  it("uses the service client when no database is injected", async () => {
    const db = runsDb({ data: [SELLER], error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    const block = await loadRecentLeadFactsBlock("biz-1");
    expect(block).toContain("Grant Kahane");
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("down"));
    expect(await loadRecentLeadFactsBlock("biz-1")).toBeNull();
  });
});

describe("loadLatestContactLeadFacts", () => {
  it("answers from the newest run for that phone and ignores a bad number", async () => {
    const db = runsDb({ data: [SELLER], error: null });
    expect(await loadLatestContactLeadFacts("biz-1", "555", db)).toBeNull();
    expect(db.calls.or).toBeUndefined();
    const fact = await loadLatestContactLeadFacts("biz-1", "+14805550100", db);
    expect(fact).toMatchObject({ name: "Grant Kahane", leadType: "Seller" });
    expect(db.calls.or).toContain("+14805550100");
    expect(db.calls.limit).toBe(1);
    expect(await loadLatestContactLeadFacts("biz-1", "+14805550100", runsDb({ data: [], error: null }))).toBeNull();
    expect(
      await loadLatestContactLeadFacts("biz-1", "+14805550100", runsDb({ data: null, error: { message: "no" } }))
    ).toBeNull();
    expect(await loadLatestContactLeadFacts("biz-1", "+14805550100", runsDb("throw"))).toBeNull();
  });
});
