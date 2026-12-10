import { describe, expect, it } from "vitest";
import { preservedDebugMax } from "@/lib/ai-flows/debug-roundtrip";

describe("preservedDebugMax", () => {
  it("echoes an existing max window, including one with no until", () => {
    expect(
      preservedDebugMax({ debugLevel: "max", debugMaxUntil: "2026-11-03T16:00:00.000Z" })
    ).toEqual({ debugLevel: "max", debugMaxUntil: "2026-11-03T16:00:00.000Z" });
    expect(preservedDebugMax({ debugLevel: "max" })).toEqual({ debugLevel: "max" });
    expect(preservedDebugMax({ debugLevel: "max", debugMaxUntil: "" })).toEqual({
      debugLevel: "max"
    });
    expect(preservedDebugMax({ debugLevel: "max", debugMaxUntil: null })).toEqual({
      debugLevel: "max"
    });
  });

  it("drops off, screens, and a missing level so the screenshot checkbox stays in charge", () => {
    expect(preservedDebugMax({ debugLevel: "off", debugMaxUntil: "2026-11-03T16:00:00.000Z" })).toEqual(
      {}
    );
    expect(preservedDebugMax({ debugLevel: "screens" })).toEqual({});
    expect(preservedDebugMax({})).toEqual({});
    expect(preservedDebugMax(null)).toEqual({});
    expect(preservedDebugMax(undefined)).toEqual({});
  });
});
