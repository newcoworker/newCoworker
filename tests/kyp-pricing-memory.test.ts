import { describe, expect, it } from "vitest";
import {
  isStaleKypPricingLine,
  KYP_MIA_PRICING_NOTE,
  KYP_PRICING_BULLETS,
  nextKypPricingMemory
} from "../scripts/oneshot/patch-kyp-pricing-memory";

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
