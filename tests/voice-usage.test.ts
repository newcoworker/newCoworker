import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { getVoiceBillingSnapshotForBusiness } from "@/lib/db/voice-usage";
import { planMeterMinutes, voicePlanMeter } from "@/lib/plans/usage-meters";

function makeBusinessesResult(data: unknown, error: unknown = null) {
  return {
    select: () => ({
      eq: () => ({
        maybeSingle: async () => ({ data, error })
      })
    })
  };
}

function makeSubResult(data: unknown, error: unknown = null) {
  return {
    select: () => ({
      eq: () => ({
        order: () => ({
          limit: () => ({
            maybeSingle: async () => ({ data, error })
          })
        })
      })
    })
  };
}

function makeUsageResult(data: unknown | null) {
  return {
    select: () => ({
      eq: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data, error: null })
        })
      })
    })
  };
}

function queryChain(load: (from: number) => { data: unknown; error: unknown }) {
  const node: Record<string, unknown> = {};
  let from = 0;
  const self = () => node;
  for (const name of ["select", "eq", "gt", "is", "order", "in"]) node[name] = self;
  node.range = (start: number) => {
    from = start;
    return Promise.resolve(load(start));
  };
  node.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
    Promise.resolve(load(from)).then(resolve, reject);
  return node;
}

function makeResvResult(
  inflight: unknown[] | null,
  settled: unknown[] | null = [],
  settledError: { message: string } | null = null
) {
  return {
    select: (cols: string) => {
      const bonus = String(cols).includes("reserved_bonus_seconds");
      return queryChain((from) => {
        if (!bonus) return { data: inflight, error: null };
        if (settledError) return { data: null, error: settledError };
        if (from > 0) return { data: [], error: null };
        return { data: settled, error: null };
      });
    }
  };
}

function makeBonusResult(rows: unknown[]) {
  return {
    select: () => ({
      eq: () => ({
        is: () => ({
          gt: async () => ({ data: rows, error: null })
        })
      })
    })
  };
}

function mockClient(
  tables: Record<
    string,
    | ReturnType<typeof makeBusinessesResult>
    | ReturnType<typeof makeSubResult>
    | ReturnType<typeof makeUsageResult>
    | ReturnType<typeof makeResvResult>
    | ReturnType<typeof makeBonusResult>
  >
) {
  return {
    from: (name: string) => {
      const h = tables[name];
      if (!h) throw new Error(`unexpected table ${name}`);
      return h;
    }
  } as unknown as Parameters<typeof getVoiceBillingSnapshotForBusiness>[1];
}

describe("getVoiceBillingSnapshotForBusiness", () => {
  beforeEach(() => {
    vi.mocked(createSupabaseServiceClient).mockReset();
    // Pin "now" inside the fixtures' first month-window (period start
    // 2026-04-01) so the monthly quota key equals the raw period start,
    // matching how a monthly subscription behaves.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-15T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns null when business missing", async () => {
    const client = mockClient({
      businesses: makeBusinessesResult(null, null)
    });
    await expect(getVoiceBillingSnapshotForBusiness("b1", client)).resolves.toBeNull();
  });

  it("returns null on business query error", async () => {
    const client = mockClient({
      businesses: makeBusinessesResult(null, { message: "nope" })
    });
    await expect(getVoiceBillingSnapshotForBusiness("b1", client)).resolves.toBeNull();
  });

  it("returns null when subscription period missing", async () => {
    const client = mockClient({
      businesses: makeBusinessesResult({ tier: "starter", enterprise_limits: null }),
      subscriptions: makeSubResult({ stripe_current_period_start: null })
    });
    await expect(getVoiceBillingSnapshotForBusiness("b1", client)).resolves.toBeNull();
  });

  it("returns null on subscription query error", async () => {
    const client = mockClient({
      businesses: makeBusinessesResult({ tier: "starter", enterprise_limits: null }),
      subscriptions: makeSubResult(null, { message: "db" })
    });
    await expect(getVoiceBillingSnapshotForBusiness("b1", client)).resolves.toBeNull();
  });

  it("uses createSupabaseServiceClient when client omitted", async () => {
    const client = mockClient({
      businesses: makeBusinessesResult({ tier: "starter", enterprise_limits: null }),
      subscriptions: makeSubResult({ stripe_current_period_start: "2026-04-01T00:00:00.000Z" }),
      voice_billing_period_usage: makeUsageResult({
        tier_cap_seconds: 600,
        committed_included_seconds: 0
      }),
      voice_reservations: makeResvResult([]),
      voice_bonus_grants: makeBonusResult([])
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client as never);
    const snap = await getVoiceBillingSnapshotForBusiness("b1");
    expect(createSupabaseServiceClient).toHaveBeenCalled();
    expect(snap?.includedHeadroomSeconds).toBe(600);
  });

  it("uses enterprise_limits for tier cap fallback when usage row absent", async () => {
    const ent = { voiceIncludedSecondsPerStripePeriod: 99_999 };
    const client = mockClient({
      businesses: makeBusinessesResult({ tier: "enterprise", enterprise_limits: ent }),
      subscriptions: makeSubResult({ stripe_current_period_start: "2026-04-01T00:00:00.000Z" }),
      voice_billing_period_usage: makeUsageResult(null),
      voice_reservations: makeResvResult([]),
      voice_bonus_grants: makeBonusResult([])
    });
    const snap = await getVoiceBillingSnapshotForBusiness("b1", client);
    expect(snap?.tierCapSeconds).toBe(99_999);
    expect(snap?.includedHeadroomSeconds).toBe(99_999);
  });

  it("treats null tier as starter and null reservation/bonus rows as empty", async () => {
    const client = {
      from: (name: string) => {
        if (name === "businesses") {
          return makeBusinessesResult({ tier: null, enterprise_limits: null });
        }
        if (name === "subscriptions") {
          return makeSubResult({ stripe_current_period_start: "2026-04-01T00:00:00.000Z" });
        }
        if (name === "voice_billing_period_usage") {
          return makeUsageResult({
            tier_cap_seconds: 600,
            committed_included_seconds: 0
          });
        }
        if (name === "voice_reservations") {
          return makeResvResult(null);
        }
        if (name === "voice_bonus_grants") {
          return {
            select: () => ({
              eq: () => ({
                is: () => ({
                  gt: async () => ({ data: null, error: null })
                })
              })
            })
          };
        }
        throw new Error(name);
      }
    } as unknown as Parameters<typeof getVoiceBillingSnapshotForBusiness>[1];
    const snap = await getVoiceBillingSnapshotForBusiness("b1", client);
    expect(snap?.reservedIncludedInflight).toBe(0);
    expect(snap?.bonusSecondsAvailable).toBe(0);
    expect(snap?.bonusSecondsPurchased).toBe(0);
    expect(snap?.bonusSecondsConsumed).toBe(0);
  });

  it("returns snapshot with headroom and bonus", async () => {
    const client = mockClient({
      businesses: makeBusinessesResult({ tier: "starter", enterprise_limits: null }),
      subscriptions: makeSubResult({ stripe_current_period_start: "2026-04-01T00:00:00.000Z" }),
      voice_billing_period_usage: makeUsageResult({
        tier_cap_seconds: 600,
        committed_included_seconds: 100
      }),
      voice_reservations: makeResvResult([
        { reserved_included_seconds: 60 },
        { reserved_included_seconds: 40 }
      ]),
      voice_bonus_grants: makeBonusResult([{ seconds_remaining: 120 }, {}])
    });

    const snap = await getVoiceBillingSnapshotForBusiness(
      "00000000-0000-4000-8000-000000000099",
      client
    );
    expect(snap).toEqual({
      stripePeriodStart: "2026-04-01T00:00:00.000Z",
      tierCapSeconds: 600,
      committedIncludedSeconds: 100,
      reservedIncludedInflight: 100,
      includedHeadroomSeconds: 400,
      bonusSecondsAvailable: 120,
      bonusSecondsPurchased: 0,
      bonusSecondsConsumed: 0,
      bonusGrants: [
        { purchased: 0, remaining: 120, purchasedAt: null, expiresAt: null },
        { purchased: 0, remaining: 0, purchasedAt: null, expiresAt: null }
      ],
      bonusDrawnThisPeriodSeconds: 0,
      // The one grant holding minutes carries no expiry in this fixture, and
      // the other holds none, so there is no date to show.
      bonusSoonestExpiresAt: null
    });
  });

  it("reports the soonest expiry among grants that still hold minutes", async () => {
    const client = mockClient({
      businesses: makeBusinessesResult({ tier: "starter", enterprise_limits: null }),
      subscriptions: makeSubResult({ stripe_current_period_start: "2026-04-01T00:00:00.000Z" }),
      voice_billing_period_usage: makeUsageResult({
        tier_cap_seconds: 600,
        committed_included_seconds: 0
      }),
      voice_reservations: makeResvResult([]),
      voice_bonus_grants: makeBonusResult([
        { seconds_remaining: 600, expires_at: "2026-06-01T00:00:00.000Z" },
        // Drained: unexpired, but no displayed balance disappears on its
        // date, so it must not win even though it expires first.
        { seconds_remaining: 0, expires_at: "2026-05-02T00:00:00.000Z" },
        { seconds_remaining: 1800, expires_at: "2026-05-20T00:00:00.000Z" }
      ])
    });
    const snap = await getVoiceBillingSnapshotForBusiness("b1", client);
    expect(snap?.bonusSecondsAvailable).toBe(2400);
    expect(snap?.bonusSecondsPurchased).toBe(0);
    expect(snap?.bonusSecondsConsumed).toBe(0);
    expect(snap?.bonusSoonestExpiresAt).toBe("2026-05-20T00:00:00.000Z");
  });

  it("counts unexpired pack grant size (not leftover) for the PLAN meter", async () => {
    const client = mockClient({
      businesses: makeBusinessesResult({ tier: "standard", enterprise_limits: null }),
      subscriptions: makeSubResult({ stripe_current_period_start: "2026-04-01T00:00:00.000Z" }),
      voice_billing_period_usage: makeUsageResult({
        tier_cap_seconds: 15_000,
        committed_included_seconds: 15_000
      }),
      voice_reservations: makeResvResult([]),
      voice_bonus_grants: makeBonusResult([
        { seconds_purchased: 1_800, seconds_remaining: 660, expires_at: "2026-05-20T00:00:00.000Z" },
        // Drained but unexpired: still in the lifetime purchased total. The PLAN
        // meter, not this snapshot, decides whether that spend belongs to
        // this period.
        { seconds_purchased: 1_800, seconds_remaining: 0, expires_at: "2026-06-01T00:00:00.000Z" }
      ])
    });
    const snap = await getVoiceBillingSnapshotForBusiness("b1", client);
    expect(snap?.bonusSecondsPurchased).toBe(3_600);
    expect(snap?.bonusSecondsConsumed).toBe(2_940);
    expect(snap?.bonusSecondsAvailable).toBe(660);
  });

  it("feeds the PLAN meter 269/280 for the Amy at-cap + 30-min pack case", async () => {
    const client = mockClient({
      businesses: makeBusinessesResult({ tier: "standard", enterprise_limits: null }),
      subscriptions: makeSubResult({ stripe_current_period_start: "2026-04-01T00:00:00.000Z" }),
      voice_billing_period_usage: makeUsageResult({
        tier_cap_seconds: 15_000,
        committed_included_seconds: 15_000
      }),
      voice_reservations: makeResvResult([]),
      voice_bonus_grants: makeBonusResult([
        {
          seconds_purchased: 1_800,
          seconds_remaining: 660,
          purchased_at: "2026-04-02T00:00:00.000Z"
        }
      ])
    });
    const snap = await getVoiceBillingSnapshotForBusiness("b1", client);
    expect(snap).not.toBeNull();
    expect(
      planMeterMinutes(
        voicePlanMeter({
          committedIncludedSeconds: snap!.committedIncludedSeconds,
          tierCapSeconds: snap!.tierCapSeconds,
          grants: snap!.bonusGrants,
          windowStart: snap!.stripePeriodStart,
          bonusDrawnThisPeriodSeconds: snap!.bonusDrawnThisPeriodSeconds
        })
      )
    ).toEqual({ used: 269, cap: 280 });
  });

  it("keys the snapshot on the current month-window for a prepaid multi-month period", async () => {
    // 12-month prepaid term started 2026-04-01; three months in, the snapshot
    // must read/report the 2026-07-01 month-window, not the raw term start.
    vi.setSystemTime(new Date("2026-07-20T00:00:00.000Z"));
    const client = mockClient({
      businesses: makeBusinessesResult({ tier: "starter", enterprise_limits: null }),
      subscriptions: makeSubResult({ stripe_current_period_start: "2026-04-01T00:00:00.000Z" }),
      voice_billing_period_usage: makeUsageResult({
        tier_cap_seconds: 600,
        committed_included_seconds: 0
      }),
      voice_reservations: makeResvResult([]),
      voice_bonus_grants: makeBonusResult([])
    });
    const snap = await getVoiceBillingSnapshotForBusiness("b1", client);
    expect(snap?.stripePeriodStart).toBe("2026-07-01T00:00:00.000Z");
  });

  it("coerces missing reserved_included_seconds to zero", async () => {
    const client = mockClient({
      businesses: makeBusinessesResult({ tier: "starter", enterprise_limits: null }),
      subscriptions: makeSubResult({ stripe_current_period_start: "2026-04-01T00:00:00.000Z" }),
      voice_billing_period_usage: makeUsageResult({
        tier_cap_seconds: 600,
        committed_included_seconds: 0
      }),
      voice_reservations: makeResvResult([{}], null),
      voice_bonus_grants: makeBonusResult([])
    });
    const snap = await getVoiceBillingSnapshotForBusiness("b1", client);
    expect(snap?.reservedIncludedInflight).toBe(0);
  });

  it("sums bonus seconds settled against older live grants, not expired ones", async () => {
    const client = mockClient({
      businesses: makeBusinessesResult({ tier: "standard", enterprise_limits: null }),
      subscriptions: makeSubResult({ stripe_current_period_start: "2026-04-01T00:00:00.000Z" }),
      voice_billing_period_usage: makeUsageResult({
        tier_cap_seconds: 15_000,
        committed_included_seconds: 15_000
      }),
      voice_reservations: makeResvResult([], [
        {
          reserved_included_seconds: 100,
          reserved_bonus_seconds: 80,
          bonus_grant_allocations: [
            null,
            1,
            { seconds: 10 },
            { grant_id: "older", seconds: 80 }
          ],
          voice_settlements: [{ billable_seconds: 150 }, { billable_seconds: null }]
        },
        {
          reserved_included_seconds: 0,
          reserved_bonus_seconds: 300,
          bonus_grant_allocations: [{ grant_id: "expired", seconds: 300 }],
          voice_settlements: [{ billable_seconds: 300 }]
        },
        { reserved_bonus_seconds: 40, voice_settlements: null, bonus_grant_allocations: "nope" }
      ]),
      voice_bonus_grants: makeBonusResult([
        {
          id: "older",
          seconds_purchased: 1_800,
          seconds_remaining: 1_200,
          purchased_at: "2026-03-01T00:00:00.000Z"
        }
      ])
    });
    const snap = await getVoiceBillingSnapshotForBusiness("b1", client);
    expect(snap?.bonusDrawnThisPeriodSeconds).toBe(50);
  });

  it("keeps the snapshot when the settled-bonus read fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const client = mockClient({
      businesses: makeBusinessesResult({ tier: "starter", enterprise_limits: null }),
      subscriptions: makeSubResult({ stripe_current_period_start: "2026-04-01T00:00:00.000Z" }),
      voice_billing_period_usage: makeUsageResult({
        tier_cap_seconds: 600,
        committed_included_seconds: 0
      }),
      voice_reservations: makeResvResult([], [], { message: "bonus read failed" }),
      voice_bonus_grants: makeBonusResult([])
    });
    const snap = await getVoiceBillingSnapshotForBusiness("b1", client);
    expect(snap?.bonusDrawnThisPeriodSeconds).toBe(0);
    expect(snap?.includedHeadroomSeconds).toBe(600);
    expect(errorSpy).toHaveBeenCalledWith("bonusDrawnThisPeriodSeconds", "bonus read failed");
    errorSpy.mockRestore();
  });

  it("pages the settled-bonus read", async () => {
    const page = Array.from({ length: 1000 }, () => ({
      reserved_included_seconds: 0,
      reserved_bonus_seconds: 1,
      voice_settlements: [{ billable_seconds: 0 }]
    }));
    const client = mockClient({
      businesses: makeBusinessesResult({ tier: "starter", enterprise_limits: null }),
      subscriptions: makeSubResult({ stripe_current_period_start: "2026-04-01T00:00:00.000Z" }),
      voice_billing_period_usage: makeUsageResult({
        tier_cap_seconds: 600,
        committed_included_seconds: 0
      }),
      voice_reservations: makeResvResult([], page),
      voice_bonus_grants: makeBonusResult([])
    });
    const snap = await getVoiceBillingSnapshotForBusiness("b1", client);
    expect(snap?.bonusDrawnThisPeriodSeconds).toBe(0);
  });
});
