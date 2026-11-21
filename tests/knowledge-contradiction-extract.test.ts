import { describe, expect, it } from "vitest";
import {
  extractFacts,
  monthlyEquivalent,
  priceValuesAgree,
  stripTemplatePlaceholders,
  type ExtractInput
} from "@/lib/knowledge-contradictions/extract";

function input(text: string, overrides: Partial<ExtractInput> = {}): ExtractInput {
  return {
    source: "identity",
    location: "identity.md",
    ref: { kind: "identity" },
    text,
    ...overrides
  };
}

describe("knowledge-contradiction extract", () => {
  it("extracts a weekly rate and normalizes it to monthly", () => {
    const facts = extractFacts(input("Our rate is $100/week."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.factKey).toBe("price");
    expect(facts[0]?.displayValue).toBe("$100/week");
    expect(facts[0]?.normalized).toBeCloseTo((100 * 52) / 12, 5);
  });

  it("extracts a monthly rate on the same fact key", () => {
    const facts = extractFacts(input("Membership is $800/month."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.factKey).toBe("price");
    expect(facts[0]?.normalized).toBe(800);
  });

  it("keeps a daily rate on its own family key, apart from the weekly fee", () => {
    const daily = extractFacts(input("Ad spend runs $25-$30/day."));
    expect(daily).toHaveLength(1);
    expect(daily[0]?.factKey).toBe("price:daily");
    expect(daily[0]?.factLabel).toBe("daily price");
    expect(daily[0]?.normalized).toBe(750);
  });

  it("extracts a yearly rate onto the monthly key", () => {
    const yearly = extractFacts(input("Annual plan is $1200/year."));
    expect(yearly).toHaveLength(1);
    expect(yearly[0]?.factKey).toBe("price");
    expect(yearly[0]?.normalized).toBe(100);
  });

  it("extracts per-visit and per-each rates onto the session key", () => {
    const visit = extractFacts(input("Drop-in is $60/visit."));
    expect(visit).toHaveLength(1);
    expect(visit[0]?.factKey).toBe("price:session");
    expect(visit[0]?.normalized).toBe(60);
    const each = extractFacts(input("One class is $40 each."));
    expect(each).toHaveLength(1);
    expect(each[0]?.factKey).toBe("price:session");
    expect(each[0]?.normalized).toBe(40);
  });

  it("skips a money match too large to be finite", () => {
    const facts = extractFacts(input(`Founders rate is $${"9".repeat(400)}.`));
    expect(facts.filter((f) => f.kind === "price")).toHaveLength(0);
  });

  it("keeps hourly and per-session rates on their own keys", () => {
    const facts = extractFacts(input("Coaching is $50/hour. A consult is $75/session."));
    expect(facts.map((f) => f.factKey)).toEqual(["price:hourly", "price:session"]);
    expect(facts.map((f) => f.normalized)).toEqual([50, 75]);
  });

  it("keeps a bare amount off the rate key", () => {
    const facts = extractFacts(input("Setup fee is $500."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.factKey).toBe("price:amount");
    expect(facts[0]?.normalized).toBe(500);
  });

  it("extracts a range by its low end", () => {
    const facts = extractFacts(input("Plans run $100-$150/week."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.displayValue).toBe("$100-$150/week");
    expect(facts[0]?.normalized).toBeCloseTo((100 * 52) / 12, 5);
  });

  it("dedupes the same value twice in one source", () => {
    const facts = extractFacts(input("$100/week. Yes, $100/week."));
    expect(facts).toHaveLength(1);
  });

  it("extracts business hours as start and end minutes", () => {
    const facts = extractFacts(input("We are open 9am-5pm every weekday."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.factKey).toBe("hours");
    expect(facts[0]?.normalized).toBe(`${9 * 60}-${17 * 60}`);
  });

  it("extracts hours with minutes and a to separator", () => {
    const facts = extractFacts(input("Open 9:30 AM to 6:00 PM."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.normalized).toBe(`${9 * 60 + 30}-${18 * 60}`);
  });

  it("extracts a phone number as ten digits", () => {
    const facts = extractFacts(input("Call us at (480) 555-1234."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.factKey).toBe("phone");
    expect(facts[0]?.normalized).toBe("4805551234");
  });

  it("extracts a street address and normalizes case and punctuation", () => {
    const facts = extractFacts(input("Visit us at 123 Main Street, Tempe."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.factKey).toBe("address");
    expect(facts[0]?.displayValue).toBe("123 Main Street");
    expect(facts[0]?.normalized).toBe("123 main street");
  });

  it("ignores template placeholders", () => {
    const facts = extractFacts(input("Your price is {{vars.price}} per week."));
    expect(facts).toHaveLength(0);
    expect(stripTemplatePlaceholders("a {{vars.x}} b")).toBe("a   b");
  });

  it("returns nothing for text with no comparable facts", () => {
    expect(extractFacts(input("We love helping our customers."))).toHaveLength(0);
  });

  it("converts every rate unit to monthly", () => {
    expect(monthlyEquivalent(100, "week")).toBeCloseTo((100 * 52) / 12, 5);
    expect(monthlyEquivalent(100, "day")).toBe(3000);
    expect(monthlyEquivalent(100, "month")).toBe(100);
    expect(monthlyEquivalent(1200, "year")).toBe(100);
    expect(monthlyEquivalent(50, "hour")).toBeNull();
    expect(monthlyEquivalent(50, "session")).toBeNull();
    expect(monthlyEquivalent(50, null)).toBeNull();
  });

  it("agrees within 10 percent and disagrees beyond it", () => {
    expect(priceValuesAgree(800, (200 * 52) / 12)).toBe(true);
    expect(priceValuesAgree(100, 100)).toBe(true);
    expect(priceValuesAgree(0, 0)).toBe(true);
    expect(priceValuesAgree((100 * 52) / 12, (200 * 52) / 12)).toBe(false);
    expect(priceValuesAgree(100, 112)).toBe(false);
    expect(priceValuesAgree(100, 110)).toBe(true);
  });
});
