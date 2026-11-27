import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The failed-term-renewal retry confirmation in HardwareSizePanel must say
 * a retry never buys a second box while an order is pending. An earlier
 * version warned the retry "can buy a second box before the first one
 * appears" while an order was still settling; the orchestrator now refuses
 * to buy again until the order settles (reconciler-note refusal on every
 * path, plus the pending-order refusal), so the copy must promise the
 * refusal instead of warning about a second purchase.
 */
describe("HardwareSizePanel retry copy", () => {
  // The copy wraps across lines, so collapse whitespace before matching.
  const text = readFileSync(
    join(__dirname, "..", "src/components/admin/HardwareSizePanel.tsx"),
    "utf8"
  ).replace(/\s+/g, " ");

  it("never promises a fresh box is bought on retry", () => {
    expect(text).not.toContain("a fresh box is bought");
    expect(text).not.toContain("a fresh box will be bought");
  });

  it("says a retry never buys a second box while an order is pending", () => {
    expect(text).toContain("never buys a second box");
    expect(text).toContain("still settling");
    expect(text).not.toContain("a new purchase is attempted");
    expect(text).not.toContain("can buy a second box");
  });

  it("says the retry adopts the order's box once it appears", () => {
    // Bugbot (Medium) on merged #2340: a retry inside 24h now adopts the
    // order's box instead of refusing, so the copy promises the adopt.
    // The source spells the apostrophe as &apos;, match it raw.
    expect(text).toContain("adopts the order&apos;s box once it appears");
    expect(text).not.toContain("waits for it to settle instead of buying again");
  });
});
