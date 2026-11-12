import { describe, expect, it } from "vitest";
import {
  planMeterMinutes,
  settledBonusSecondsForGrants,
  sumUsageGrants,
  voicePlanMeter
} from "@/lib/plans/usage-meters";

const MIN = 60;
const STANDARD_VOICE_CAP = 250 * MIN; // 15_000s, Standard included pool
const PACK_30 = 30 * MIN;

describe("sumUsageGrants", () => {
  it("treats null/empty as zeros", () => {
    expect(sumUsageGrants(null)).toEqual({ purchased: 0, remaining: 0, consumed: 0 });
    expect(sumUsageGrants(undefined)).toEqual({ purchased: 0, remaining: 0, consumed: 0 });
    expect(sumUsageGrants([])).toEqual({ purchased: 0, remaining: 0, consumed: 0 });
  });

  it("sums per grant so one malformed row cannot steal another grant's consumed", () => {
    expect(
      sumUsageGrants([
        { purchased: PACK_30, remaining: 0 },
        { purchased: 0, remaining: 120 }
      ])
    ).toEqual({ purchased: PACK_30, remaining: 120, consumed: PACK_30 });
  });

  it("ignores non-finite and negative amounts", () => {
    expect(
      sumUsageGrants([
        { purchased: Number.NaN, remaining: -5 },
        { purchased: "1800" as unknown as number, remaining: 600 }
      ])
    ).toEqual({ purchased: 1800, remaining: 600, consumed: 1200 });
  });
});

const VOICE_WINDOW = "2026-09-01T00:00:00.000Z";
const VOICE_NOW = Date.parse("2026-09-19T12:00:00.000Z");

function packBoughtThisWindow(remaining: number, purchased = PACK_30) {
  return {
    purchased,
    remaining,
    purchasedAt: "2026-09-05T00:00:00.000Z",
    expiresAt: "2026-10-01T00:00:00.000Z"
  };
}

describe("voicePlanMeter clamps", () => {
  it("clamps consumed to purchased and included used to included cap", () => {
    expect(
      voicePlanMeter({
        committedIncludedSeconds: 20_000,
        tierCapSeconds: STANDARD_VOICE_CAP,
        grants: [packBoughtThisWindow(0)],
        windowStart: VOICE_WINDOW,
        nowMs: VOICE_NOW
      })
    ).toEqual({ used: STANDARD_VOICE_CAP + PACK_30, cap: STANDARD_VOICE_CAP + PACK_30 });
  });

  it("treats garbage numbers as zero", () => {
    expect(
      voicePlanMeter({
        committedIncludedSeconds: Number.NaN,
        tierCapSeconds: Number.NEGATIVE_INFINITY,
        grants: [{ purchased: -1, remaining: Number.NaN }],
        windowStart: "not-a-date",
        bonusDrawnThisPeriodSeconds: Number.NaN
      })
    ).toEqual({ used: 0, cap: 0 });
    expect(
      voicePlanMeter({
        committedIncludedSeconds: 0,
        tierCapSeconds: 60,
        grants: null,
        windowStart: VOICE_WINDOW,
        nowMs: VOICE_NOW
      })
    ).toEqual({ used: 0, cap: 60 });
  });
});

describe("voicePlanMeter (Amy-style Standard 250 min + 30 min pack)", () => {
  it("at included cap, a new 30-min pack raises the denominator to 280", () => {
    const meter = voicePlanMeter({
      committedIncludedSeconds: STANDARD_VOICE_CAP,
      tierCapSeconds: STANDARD_VOICE_CAP,
      grants: [packBoughtThisWindow(PACK_30)],
      windowStart: VOICE_WINDOW,
      nowMs: VOICE_NOW
    });
    expect(planMeterMinutes(meter)).toEqual({ used: 250, cap: 280 });
  });

  it("after pack usage the numerator climbs while the denominator stays included+grant", () => {
    // 11 min still in the pack → 19 min drawn from it → 269/280.
    const meter = voicePlanMeter({
      committedIncludedSeconds: STANDARD_VOICE_CAP,
      tierCapSeconds: STANDARD_VOICE_CAP,
      grants: [packBoughtThisWindow(11 * MIN)],
      windowStart: VOICE_WINDOW,
      nowMs: VOICE_NOW
    });
    expect(planMeterMinutes(meter)).toEqual({ used: 269, cap: 280 });
  });

  it("does not use remaining pack balance as the denominator for a pack bought this period", () => {
    const meter = voicePlanMeter({
      committedIncludedSeconds: STANDARD_VOICE_CAP,
      tierCapSeconds: STANDARD_VOICE_CAP,
      grants: [packBoughtThisWindow(11 * MIN)],
      windowStart: VOICE_WINDOW,
      nowMs: VOICE_NOW
    });
    expect(planMeterMinutes(meter).cap).toBe(280);
    expect(planMeterMinutes(meter).cap).not.toBe(250);
    expect(planMeterMinutes(meter).cap).not.toBe(261);
  });

  it("drops the grant from the denominator once it expires", () => {
    const meter = voicePlanMeter({
      committedIncludedSeconds: STANDARD_VOICE_CAP,
      tierCapSeconds: STANDARD_VOICE_CAP,
      grants: [
        {
          purchased: PACK_30,
          remaining: 11 * MIN,
          purchasedAt: "2026-09-05T00:00:00.000Z",
          expiresAt: "2026-09-10T00:00:00.000Z"
        }
      ],
      windowStart: VOICE_WINDOW,
      nowMs: VOICE_NOW
    });
    expect(planMeterMinutes(meter)).toEqual({ used: 250, cap: 250 });
  });

  it("keeps a pack drained this period in the denominator", () => {
    const meter = voicePlanMeter({
      committedIncludedSeconds: STANDARD_VOICE_CAP,
      tierCapSeconds: STANDARD_VOICE_CAP,
      grants: [packBoughtThisWindow(0)],
      windowStart: VOICE_WINDOW,
      nowMs: VOICE_NOW
    });
    expect(planMeterMinutes(meter)).toEqual({ used: 280, cap: 280 });
  });

  it("drops a pack that was drained last period", () => {
    const meter = voicePlanMeter({
      committedIncludedSeconds: 1_200,
      tierCapSeconds: STANDARD_VOICE_CAP,
      grants: [
        {
          purchased: PACK_30,
          remaining: 0,
          purchasedAt: "2026-08-10T00:00:00.000Z",
          expiresAt: "2026-10-01T00:00:00.000Z"
        }
      ],
      windowStart: VOICE_WINDOW,
      bonusDrawnThisPeriodSeconds: 0,
      nowMs: VOICE_NOW
    });
    expect(planMeterMinutes(meter)).toEqual({ used: 20, cap: 250 });
  });

  it("stacks multiple purchases bought this period", () => {
    const meter = voicePlanMeter({
      committedIncludedSeconds: STANDARD_VOICE_CAP,
      tierCapSeconds: STANDARD_VOICE_CAP,
      grants: [packBoughtThisWindow(11 * MIN), packBoughtThisWindow(PACK_30)],
      windowStart: VOICE_WINDOW,
      nowMs: VOICE_NOW
    });
    expect(planMeterMinutes(meter)).toEqual({ used: 269, cap: 310 });
  });

  it("counts a leftover pack only for the balance still spendable this period", () => {
    // 11 min left at the window open, then 8 of those are used after the
    // included cap. Denominator stays 250 + 11, not the original 30.
    const meter = voicePlanMeter({
      committedIncludedSeconds: STANDARD_VOICE_CAP,
      tierCapSeconds: STANDARD_VOICE_CAP,
      grants: [
        {
          purchased: PACK_30,
          remaining: 3 * MIN,
          purchasedAt: "2026-08-10T00:00:00.000Z",
          expiresAt: "2026-10-01T00:00:00.000Z"
        }
      ],
      windowStart: VOICE_WINDOW,
      bonusDrawnThisPeriodSeconds: 8 * MIN,
      nowMs: VOICE_NOW
    });
    expect(planMeterMinutes(meter)).toEqual({ used: 258, cap: 261 });
  });

  it("leaves last period's spent minutes out of this period (Amy, 1 Oct 2026)", () => {
    const meter = voicePlanMeter({
      committedIncludedSeconds: 1_200,
      tierCapSeconds: STANDARD_VOICE_CAP,
      grants: [
        {
          purchased: 1_800,
          remaining: 1_680,
          purchasedAt: "2026-09-28T01:50:04.392Z",
          expiresAt: "2026-10-28T01:50:04.374Z"
        },
        {
          purchased: 1_800,
          remaining: 192,
          purchasedAt: "2026-09-23T21:03:03.190Z",
          expiresAt: "2026-10-23T21:03:03.162Z"
        },
        {
          purchased: 1_800,
          remaining: 0,
          purchasedAt: "2026-09-20T02:51:02.159Z",
          expiresAt: "2026-10-20T02:51:02.108Z"
        },
        {
          purchased: 1_800,
          remaining: 0,
          purchasedAt: "2026-09-14T17:07:08.155Z",
          expiresAt: "2026-10-14T17:07:08.129Z"
        }
      ],
      windowStart: "2026-09-28T22:42:02.000Z",
      bonusDrawnThisPeriodSeconds: 0,
      nowMs: Date.parse("2026-10-01T17:35:00.000Z")
    });
    expect(planMeterMinutes(meter)).toEqual({ used: 20, cap: 281 });
  });

  it("adds this-window pack use and older-pack draw without subtracting one from the other", () => {
    const meter = voicePlanMeter({
      committedIncludedSeconds: STANDARD_VOICE_CAP,
      tierCapSeconds: STANDARD_VOICE_CAP,
      grants: [
        packBoughtThisWindow(11 * MIN),
        {
          purchased: PACK_30,
          remaining: 3 * MIN,
          purchasedAt: "2026-08-10T00:00:00.000Z",
          expiresAt: "2026-10-01T00:00:00.000Z"
        }
      ],
      windowStart: VOICE_WINDOW,
      bonusDrawnThisPeriodSeconds: 8 * MIN,
      nowMs: VOICE_NOW
    });
    expect(planMeterMinutes(meter)).toEqual({ used: 277, cap: 291 });
  });
});

describe("settledBonusSecondsForGrants", () => {
  const older = new Set(["older"]);

  it("treats null and empty as zero", () => {
    expect(settledBonusSecondsForGrants(null, older)).toBe(0);
    expect(settledBonusSecondsForGrants(undefined, older)).toBe(0);
    expect(settledBonusSecondsForGrants([], older)).toBe(0);
  });

  it("fills included first, then bonus, and never past the reserved bonus", () => {
    expect(
      settledBonusSecondsForGrants(
        [
          {
            reservedIncludedSeconds: 60,
            reservedBonusSeconds: 50,
            billableSeconds: 100,
            allocations: [{ grantId: "older", seconds: 50 }]
          },
          {
            reservedIncludedSeconds: 60,
            reservedBonusSeconds: 50,
            billableSeconds: 200,
            allocations: [{ grantId: "older", seconds: 50 }]
          },
          {
            reservedIncludedSeconds: 60,
            reservedBonusSeconds: 50,
            billableSeconds: 50,
            allocations: [{ grantId: "older", seconds: 50 }]
          }
        ],
        older
      )
    ).toBe(40 + 50 + 0);
  });

  it("skips a call whose included, bonus, or billable figure is missing", () => {
    const counted = {
      reservedIncludedSeconds: 0,
      reservedBonusSeconds: 40,
      billableSeconds: 25,
      allocations: [{ grantId: "older", seconds: 40 }]
    };
    expect(
      settledBonusSecondsForGrants(
        [
          { reservedIncludedSeconds: Number.NaN, reservedBonusSeconds: 50, billableSeconds: 100, allocations: [counted.allocations[0]] },
          { reservedIncludedSeconds: -1, reservedBonusSeconds: 50, billableSeconds: 100, allocations: [counted.allocations[0]] },
          { reservedIncludedSeconds: 0, reservedBonusSeconds: 0, billableSeconds: 100, allocations: [counted.allocations[0]] },
          { reservedIncludedSeconds: 0, reservedBonusSeconds: 40, billableSeconds: Number.NaN, allocations: [counted.allocations[0]] },
          { reservedIncludedSeconds: 0, reservedBonusSeconds: 40, billableSeconds: 0, allocations: [counted.allocations[0]] },
          counted
        ],
        older
      )
    ).toBe(25);
  });

  it("charges only the grants named in the reserve snapshot", () => {
    expect(
      settledBonusSecondsForGrants(
        [
          {
            reservedIncludedSeconds: 0,
            reservedBonusSeconds: 500,
            billableSeconds: 500,
            allocations: [
              { grantId: "expired", seconds: 300 },
              { grantId: "older", seconds: 200 },
              { grantId: "older", seconds: 50 }
            ]
          },
          {
            reservedIncludedSeconds: 0,
            reservedBonusSeconds: 100,
            billableSeconds: 0,
            allocations: [{ grantId: "older", seconds: 100 }]
          },
          {
            reservedIncludedSeconds: 0,
            reservedBonusSeconds: 100,
            billableSeconds: 100
          },
          {
            reservedIncludedSeconds: 0,
            reservedBonusSeconds: 40,
            billableSeconds: 40,
            allocations: [{ grantId: "", seconds: 10 }, { grantId: "older", seconds: Number.NaN }]
          }
        ],
        older
      )
    ).toBe(200);
  });
});
