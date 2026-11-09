import { describe, expect, it } from "vitest";
import {
  aiBudgetPlanMeter,
  planMeterMinutes,
  settledBonusSecondsForGrants,
  smsPlanMeterFromGrants,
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

describe("smsPlanMeterFromGrants", () => {
  const included = 5_000;
  const windowStart = "2026-09-01T00:00:00.000Z";
  const nowMs = Date.parse("2026-09-19T12:00:00.000Z");
  const leftoverLive = {
    purchased: 500,
    remaining: 300,
    purchasedAt: "2026-08-10T00:00:00.000Z",
    expiresAt: "2026-10-01T00:00:00.000Z"
  };

  it("counts leftover pack overflow after a window rollover", () => {
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 5_200,
        includedCap: included,
        grants: [leftoverLive],
        windowStart,
        nowMs
      })
    ).toEqual({ used: 5_200, cap: 5_500 });
  });

  it("drops overflow from a pack that expired this window while another live pack keeps the cap", () => {
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 5_200,
        includedCap: included,
        grants: [
          leftoverLive,
          {
            purchased: 500,
            remaining: 0,
            purchasedAt: "2026-09-05T00:00:00.000Z",
            expiresAt: "2026-09-10T00:00:00.000Z"
          }
        ],
        windowStart,
        nowMs
      })
    ).toEqual({ used: 5_000, cap: 5_300 });
  });

  it("drops leftover last-window consumption covering an older pack that expired this window", () => {
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 5_200,
        includedCap: included,
        grants: [
          leftoverLive,
          {
            purchased: 500,
            remaining: 0,
            purchasedAt: "2026-07-01T00:00:00.000Z",
            expiresAt: "2026-09-10T00:00:00.000Z"
          }
        ],
        windowStart,
        nowMs
      })
    ).toEqual({ used: 5_000, cap: 5_300 });
  });

  it("does not let an unused expired pack wipe leftover live-pack overflow", () => {
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 5_200,
        includedCap: included,
        grants: [
          leftoverLive,
          {
            purchased: 500,
            remaining: 500,
            purchasedAt: "2026-07-01T00:00:00.000Z",
            expiresAt: "2026-09-10T00:00:00.000Z"
          }
        ],
        windowStart,
        nowMs
      })
    ).toEqual({ used: 5_200, cap: 5_500 });
  });

  it("counts same-window pack draw on a still-live grant", () => {
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 5_200,
        includedCap: included,
        grants: [
          {
            purchased: 500,
            remaining: 300,
            purchasedAt: "2026-09-05T00:00:00.000Z",
            expiresAt: "2026-10-01T00:00:00.000Z"
          }
        ],
        windowStart,
        nowMs
      })
    ).toEqual({ used: 5_200, cap: 5_500 });
  });

  it("does not wipe included usage after rollover while under cap", () => {
    // 400 of this pack were spent last window. This period is under the
    // included cap, so the denominator keeps only the 100 still unused.
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 100,
        includedCap: included,
        grants: [{ ...leftoverLive, remaining: 100 }],
        windowStart,
        nowMs
      })
    ).toEqual({ used: 100, cap: 5_100 });
  });

  it("keeps a leftover pack's still-unused texts and drops what was spent last period", () => {
    // Amy, 1 Oct 2026: 249 text-units this window, 500-pack bought 26 Sep
    // (previous window), 299 still unused. Cap is 5,000 + 299, not 5,500.
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 249,
        includedCap: included,
        grants: [
          {
            purchased: 500,
            remaining: 299,
            purchasedAt: "2026-09-26T15:36:04.838Z",
            expiresAt: "2026-10-26T15:36:04.816Z"
          }
        ],
        windowStart: "2026-09-28T22:42:02.000Z",
        nowMs: Date.parse("2026-10-01T17:35:00.000Z")
      })
    ).toEqual({ used: 249, cap: 5_299 });
  });

  it("treats a missing window as no this-period pack draw", () => {
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 5_200,
        includedCap: included,
        grants: [leftoverLive],
        windowStart: "",
        nowMs
      })
    ).toEqual({ used: 5_000, cap: 5_300 });
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 5_200,
        includedCap: included,
        grants: [leftoverLive],
        windowStart: null,
        nowMs
      })
    ).toEqual({ used: 5_000, cap: 5_300 });
  });

  it("treats missing expiry as live and null grants as no packs", () => {
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 5_200,
        includedCap: included,
        grants: [{ purchased: 500, remaining: 300, purchasedAt: "2026-08-10T00:00:00.000Z" }],
        windowStart,
        nowMs
      })
    ).toEqual({ used: 5_200, cap: 5_500 });
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 5_200,
        includedCap: included,
        grants: null,
        windowStart,
        nowMs
      })
    ).toEqual({ used: 5_000, cap: 5_000 });
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 5_200,
        includedCap: included,
        grants: undefined,
        windowStart,
        nowMs
      })
    ).toEqual({ used: 5_000, cap: 5_000 });
  });

  it("ignores packs that expired in a previous window", () => {
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 5_200,
        includedCap: included,
        grants: [
          leftoverLive,
          {
            purchased: 500,
            remaining: 0,
            purchasedAt: "2026-07-01T00:00:00.000Z",
            expiresAt: "2026-08-15T00:00:00.000Z"
          }
        ],
        windowStart,
        nowMs
      })
    ).toEqual({ used: 5_200, cap: 5_500 });
  });

  it("uses Date.now when nowMs is omitted", () => {
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 4_180,
        includedCap: included,
        grants: [
          {
            purchased: 500,
            remaining: 500,
            purchasedAt: "2026-09-05T00:00:00.000Z",
            expiresAt: "2099-01-01T00:00:00.000Z"
          }
        ],
        windowStart
      })
    ).toEqual({ used: 4_180, cap: 5_500 });
  });

  it("drops an expired-only grant from both sides", () => {
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 5_200,
        includedCap: included,
        grants: [
          {
            purchased: 500,
            remaining: 0,
            purchasedAt: "2026-09-05T00:00:00.000Z",
            expiresAt: "2026-09-10T00:00:00.000Z"
          }
        ],
        windowStart,
        nowMs
      })
    ).toEqual({ used: 5_000, cap: 5_000 });
  });

  it("stacks two live packs in the denominator", () => {
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: 5_200,
        includedCap: included,
        grants: [
          leftoverLive,
          {
            purchased: 1_000,
            remaining: 1_000,
            purchasedAt: "2026-09-05T00:00:00.000Z",
            expiresAt: "2026-10-01T00:00:00.000Z"
          }
        ],
        windowStart,
        nowMs
      })
    ).toEqual({ used: 5_200, cap: 6_500 });
  });

  it("treats garbage SMS amounts as zero", () => {
    expect(
      smsPlanMeterFromGrants({
        usedThisPeriod: Number.NaN,
        includedCap: Number.NEGATIVE_INFINITY,
        grants: [{ purchased: -1, remaining: Number.NaN }],
        windowStart,
        nowMs
      })
    ).toEqual({ used: 0, cap: 0 });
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

describe("aiBudgetPlanMeter", () => {
  const base = 10_000_000; // $10 Standard included
  const pack = 5_000_000; // $5 credit pack

  it("at included cap, a new credit pack raises the denominator", () => {
    expect(
      aiBudgetPlanMeter({
        spendMicros: base,
        baseCapMicros: base,
        activeCreditMicros: pack
      })
    ).toEqual({ used: 10_000_000, cap: 15_000_000 });
  });

  it("after spend into the pack the numerator climbs", () => {
    expect(
      aiBudgetPlanMeter({
        spendMicros: 12_000_000,
        baseCapMicros: base,
        activeCreditMicros: pack
      })
    ).toEqual({ used: 12_000_000, cap: 15_000_000 });
  });

  it("after a clawback voids the credit the extra grant drops out of the denominator", () => {
    expect(
      aiBudgetPlanMeter({
        spendMicros: 12_000_000,
        baseCapMicros: base,
        activeCreditMicros: 0
      })
    ).toEqual({ used: 10_000_000, cap: 10_000_000 });
  });

  it("stacks unexpired credit packs", () => {
    expect(
      aiBudgetPlanMeter({
        spendMicros: 12_000_000,
        baseCapMicros: base,
        activeCreditMicros: pack + pack
      })
    ).toEqual({ used: 12_000_000, cap: 20_000_000 });
  });

  it("under the included cap with no credit shows spend over the base", () => {
    expect(
      aiBudgetPlanMeter({
        spendMicros: 4_380_000,
        baseCapMicros: base,
        activeCreditMicros: 0
      })
    ).toEqual({ used: 4_380_000, cap: 10_000_000 });
  });

  it("counts only the unspent remainder after the period rolls, because spend drains credit FIFO", () => {
    // $5 pack, $2 drained by last period's overflow: this period's active
    // credit is the $3 left, not the $5 purchased.
    expect(
      aiBudgetPlanMeter({
        spendMicros: 270_000,
        baseCapMicros: base,
        activeCreditMicros: 3_000_000
      })
    ).toEqual({ used: 270_000, cap: base + 3_000_000 });
  });
});
