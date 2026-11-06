import { describe, expect, it } from "vitest";
import {
  isStaleKypPricingLine,
  KYP_MIA_PRICING_NOTE,
  KYP_PRICING_BULLETS,
  nextKypPricingMemory,
  retireStaleKypPricingFacts
} from "../scripts/oneshot/patch-kyp-pricing-memory";
import type { MemoryFactRow } from "../src/lib/memory/graph-db";
import type { GraphWriteDeps } from "../src/lib/memory/graph-write";

const STALE = [
  "- Offer: $200/week ($800/month)",
  "- Default to the $200/week booking link. Never confirm or reference the $100 rate to a new lead",
  "- commit to $30/day minimum"
].join("\n");

describe("KYP pricing memory oneshot", () => {
  it("does not treat the corrected bullets as stale", () => {
    for (const bullet of KYP_PRICING_BULLETS) {
      expect(isStaleKypPricingLine(bullet)).toBe(false);
    }
    expect(isStaleKypPricingLine("Never confirm or reference the $100 rate to a new lead")).toBe(
      true
    );
    expect(isStaleKypPricingLine("Offer: $200/week ($800/month)")).toBe(true);
    expect(isStaleKypPricingLine("Meta requires a $30-$50/day minimum")).toBe(true);
    expect(isStaleKypPricingLine("Keep replies short")).toBe(false);
  });

  it("replaces the stale section and is a no-op the second time", () => {
    const first = nextKypPricingMemory(`${STALE}\n- Keep replies short`);
    expect(first.changed).toBe(true);
    expect(first.next).not.toContain("Never confirm or reference the $100");
    expect(first.next).not.toContain("$800/month");
    expect(first.next).not.toContain("$30/day minimum");
    expect(first.next).toContain("Keep replies short");
    for (const bullet of KYP_PRICING_BULLETS) {
      expect(first.next).toContain(bullet);
    }
    const second = nextKypPricingMemory(first.next);
    expect(second.changed).toBe(false);
    expect(second.next).toBe(first.next);
    expect(KYP_MIA_PRICING_NOTE).toContain("not dental");
  });
});

describe("retireStaleKypPricingFacts", () => {
  const BIZ = "11111111-1111-4111-8111-111111111111";

  function staleRow(): MemoryFactRow {
    return {
      id: "fact-stale",
      business_id: BIZ,
      subject_entity_id: "entity-1",
      predicate: "minimum_ad_spend",
      object_entity_id: null,
      object_value: "$200/week minimum",
      source_text: "Meta requires a $30/day minimum",
      stated_at: "2026-10-26T00:00:00.000Z",
      active: true,
      superseded_by: null,
      source: "owner_chat",
      trust: 1,
      attributed_to: null,
      created_at: "2026-10-26T00:00:00.000Z"
    };
  }

  function depsWith(superseded: string[][]): GraphWriteDeps {
    return {
      listFacts: async (_businessId, _subjectId, predicate) =>
        predicate === "minimum_ad_spend" ? [staleRow()] : [],
      insertFact: async () => ({
        ...staleRow(),
        id: "fact-new",
        predicate: "recommended_ad_spend"
      }),
      supersedeFacts: async (ids) => {
        superseded.push(ids);
      },
      touchFact: async () => {}
    };
  }

  it("applies the retirement with confirmRemoval instead of staging it", async () => {
    const superseded: string[][] = [];
    const retired = await retireStaleKypPricingFacts(BIZ, [staleRow()], depsWith(superseded));
    expect(retired).toBe(1);
    expect(superseded).toEqual([["fact-stale"]]);
  });

  it("retires each subject once when the stale list repeats it", async () => {
    const superseded: string[][] = [];
    const retired = await retireStaleKypPricingFacts(
      BIZ,
      [staleRow(), staleRow()],
      depsWith(superseded)
    );
    expect(retired).toBe(1);
    expect(superseded).toEqual([["fact-stale"]]);
  });
});
