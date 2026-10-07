/**
 * The neutral badge is the quiet pill (KVM2, "no subscription", "Not
 * connected"). It used to be soft-stone, a fixed light beige, which
 * disappears on the light page. It has to follow the type color instead.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const BADGE = readFileSync(join(import.meta.dirname, "../src/components/ui/Badge.tsx"), "utf8");

describe("neutral badge contrast", () => {
  it("uses the type color, not the fixed light beige", () => {
    const neutral = BADGE.slice(BADGE.indexOf("neutral:"), BADGE.indexOf("};"));
    expect(neutral).toContain("text-parchment");
    expect(neutral).toContain("bg-parchment/10");
    expect(neutral).not.toContain("soft-stone");
  });
});
