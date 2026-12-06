/**
 * Pure-function tests for `isChatOverCap` (src/lib/plans/over-cap.ts, used by OverCapBehaviorCard).
 *
 * The full card requires React + DOM and is exercised end-to-end by
 * Playwright; here we lock down the over-cap derivation from the allowance
 * snapshot so the badge never claims the budget is used up (or hides it)
 * on a misread of the snapshot fields.
 */

import { describe, expect, it } from "vitest";
import { isChatOverCap } from "@/lib/plans/over-cap";
import type { AllowanceSnapshot } from "@/lib/plans/allowance-snapshot";

function snapshot(overrides: Partial<AllowanceSnapshot> = {}): AllowanceSnapshot {
  return {
    resource: "chat",
    windowStart: "2026-10-18",
    windowStartAt: "2026-10-18T00:00:00.000Z",
    planCap: 10_000_000,
    planUsed: 0,
    packUsed: 0,
    overageUnits: 0,
    sentUnits: 0,
    packs: [],
    ...overrides
  };
}

describe("isChatOverCap", () => {
  it("returns false with no snapshot or no finite cap", () => {
    expect(isChatOverCap(null)).toBe(false);
    expect(isChatOverCap(snapshot({ planCap: null }))).toBe(false);
  });

  it("returns false while spend is under the cap", () => {
    expect(isChatOverCap(snapshot({ planUsed: 9_999_999 }))).toBe(false);
  });

  it("returns true on overage even when plan spend looks under", () => {
    expect(isChatOverCap(snapshot({ planUsed: 1_000_000, overageUnits: 500_000 }))).toBe(true);
  });

  it("returns true when plan spend reaches the cap with no pack balance left", () => {
    expect(
      isChatOverCap(
        snapshot({
          planUsed: 10_000_000,
          packs: [{ id: "p1", purchased: 10_000_000, remaining: 0, expiresAt: null, purchasedAt: null, debitedThisWindow: 10_000_000 }]
        })
      )
    ).toBe(true);
  });

  it("returns false when plan spend reaches the cap but packs still cover it", () => {
    expect(
      isChatOverCap(
        snapshot({
          planUsed: 10_000_000,
          packs: [{ id: "p1", purchased: 10_000_000, remaining: 4_000_000, expiresAt: null, purchasedAt: null, debitedThisWindow: 6_000_000 }]
        })
      )
    ).toBe(false);
  });
});
