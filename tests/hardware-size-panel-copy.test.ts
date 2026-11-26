import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The failed-term-renewal retry confirmation in HardwareSizePanel used to
 * promise "Otherwise a fresh box is bought." That is false when the failed
 * attempt bought nothing, and worse when its order is still settling
 * (`payment_initiated`): the retry then attempts a NEW purchase, which can
 * buy a second box before the first one appears. The copy must say a
 * purchase is attempted, and name the still-settling case, instead of
 * stating a fresh box as the outcome.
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

  it("says a new purchase is attempted, and names the still-settling order", () => {
    expect(text).toContain("a new purchase is attempted");
    expect(text).toContain("still settling");
  });
});
