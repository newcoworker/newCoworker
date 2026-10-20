import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createSubscription,
  findCheckoutBlockingSubscription,
  getSubscription,
  getSubscriptionById,
  getSubscriptionByStripeSubscriptionId,
  isCheckoutBlockingSubscription,
  isCommitmentElapsed,
  listAllSubscriptions,
  listBusinessIdsWithLiveSubscription,
  listSubscriptionsByBusinessIds,
  listSubscriptionTiersByBusinessIds,
  listSubscriptionTiersForBusiness,
  stripeSubscriptionPeriodCache,
  subscriptionPeriodCacheFromStripe,
  updateSubscription,
  updateSubscriptionIfNotWiped,
  updateSubscriptionIfPaymentFailedCancel,
  type SubscriptionPeriodStripeCache
} from "@/lib/db/subscriptions";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";

const MOCK_SUB = {
  id: "sub-uuid-1",
  business_id: "biz-uuid-1",
  stripe_customer_id: "cus_mock",
  stripe_subscription_id: "sub_mock",
  tier: "starter",
  status: "active",
  created_at: "2026-01-01T00:00:00Z"
};

function mockDb(overrides: Record<string, unknown> = {}) {
  return {
    from: vi.fn().mockReturnThis(),
    insert: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    single: vi.fn().mockResolvedValue({ data: MOCK_SUB, error: null }),
    ...overrides
  };
}

describe("db/subscriptions", () => {
  beforeEach(() => vi.clearAllMocks());

  describe("cancelSubscriptionIfStripeless", () => {
    function casDb(result: { data: unknown; error: unknown }) {
      // Chain: .update().eq().is().neq().select(), select resolves.
      return {
        ...mockDb(),
        is: vi.fn().mockReturnThis(),
        neq: vi.fn().mockReturnThis(),
        select: vi.fn().mockResolvedValue(result)
      };
    }

    it("cancels and returns true when the row is still Stripe-less", async () => {
      const db = casDb({ data: [{ id: "sub-1" }], error: null });
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

      const { cancelSubscriptionIfStripeless } = await import("@/lib/db/subscriptions");
      expect(await cancelSubscriptionIfStripeless("sub-1")).toBe(true);
      expect(db.update).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "canceled",
          cancel_reason: "admin_force",
          grace_ends_at: null
        })
      );
      // The compare half of the CAS: only Stripe-less, not-yet-canceled rows.
      expect(db.is).toHaveBeenCalledWith("stripe_subscription_id", null);
      expect(db.neq).toHaveBeenCalledWith("status", "canceled");
    });

    it("returns false when the CAS matches no row (became Stripe-linked or already canceled)", async () => {
      const db = casDb({ data: [], error: null });
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

      const { cancelSubscriptionIfStripeless } = await import("@/lib/db/subscriptions");
      expect(await cancelSubscriptionIfStripeless("sub-1")).toBe(false);
    });

    it("treats null data as no-match and throws on DB error", async () => {
      const { cancelSubscriptionIfStripeless } = await import("@/lib/db/subscriptions");

      vi.mocked(createSupabaseServiceClient).mockResolvedValue(
        casDb({ data: null, error: null }) as never
      );
      expect(await cancelSubscriptionIfStripeless("sub-1")).toBe(false);

      vi.mocked(createSupabaseServiceClient).mockResolvedValue(
        casDb({ data: null, error: { message: "replica down" } }) as never
      );
      await expect(cancelSubscriptionIfStripeless("sub-1")).rejects.toThrow(
        "cancelSubscriptionIfStripeless: replica down"
      );
    });
  });

  describe("listBusinessIdsWithStripeLinkedSubscription", () => {
    function stripeLinkedDb(result: { data: unknown; error: unknown }) {
      // Chain: .select().in().not().neq(), the final neq resolves.
      return {
        ...mockDb(),
        in: vi.fn().mockReturnThis(),
        not: vi.fn().mockReturnThis(),
        neq: vi.fn().mockResolvedValue(result)
      };
    }

    it("returns businesses with any non-canceled Stripe-linked row", async () => {
      const db = stripeLinkedDb({
        data: [{ business_id: "live-1" }, { business_id: "live-1" }, { business_id: "mid-flight" }],
        error: null
      });
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

      const { listBusinessIdsWithStripeLinkedSubscription } = await import(
        "@/lib/db/subscriptions"
      );
      const result = await listBusinessIdsWithStripeLinkedSubscription([
        "live-1",
        "mid-flight",
        "released"
      ]);
      expect(result).toEqual(new Set(["live-1", "mid-flight"]));
      expect(db.not).toHaveBeenCalledWith("stripe_subscription_id", "is", null);
      expect(db.neq).toHaveBeenCalledWith("status", "canceled");
    });

    it("returns an empty set for empty input without touching the client", async () => {
      const { listBusinessIdsWithStripeLinkedSubscription } = await import(
        "@/lib/db/subscriptions"
      );
      const result = await listBusinessIdsWithStripeLinkedSubscription([]);
      expect(result).toEqual(new Set());
      expect(createSupabaseServiceClient).not.toHaveBeenCalled();
    });

    it("treats null data as empty and throws on DB error", async () => {
      const { listBusinessIdsWithStripeLinkedSubscription } = await import(
        "@/lib/db/subscriptions"
      );

      vi.mocked(createSupabaseServiceClient).mockResolvedValue(
        stripeLinkedDb({ data: null, error: null }) as never
      );
      expect(await listBusinessIdsWithStripeLinkedSubscription(["a"])).toEqual(new Set());

      vi.mocked(createSupabaseServiceClient).mockResolvedValue(
        stripeLinkedDb({ data: null, error: { message: "replica down" } }) as never
      );
      await expect(listBusinessIdsWithStripeLinkedSubscription(["a"])).rejects.toThrow(
        "listBusinessIdsWithStripeLinkedSubscription: replica down"
      );
    });
  });

  describe("listBusinessIdsWithLiveSubscription", () => {
    it("splits live businesses by Stripe linkage (any-row semantics)", async () => {
      // `in` is called twice (business_id filter, then status filter); the
      // second call resolves the query.
      const db = {
        ...mockDb(),
        in: vi
          .fn()
          .mockReturnValueOnce({
            in: vi.fn().mockResolvedValue({
              data: [
                { business_id: "paid-1", stripe_subscription_id: "sub_a" },
                { business_id: "paid-1", stripe_subscription_id: "sub_a" },
                { business_id: "pilot", stripe_subscription_id: null },
                // A business with BOTH a stripeless and a Stripe-backed live
                // row counts as stripeBacked, never both.
                { business_id: "mixed", stripe_subscription_id: null },
                { business_id: "mixed", stripe_subscription_id: "sub_b" }
              ],
              error: null
            })
          })
      };
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

      const result = await listBusinessIdsWithLiveSubscription([
        "paid-1",
        "pilot",
        "mixed",
        "grace-1"
      ]);
      expect(result.stripeBacked).toEqual(new Set(["paid-1", "mixed"]));
      expect(result.stripeless).toEqual(new Set(["pilot"]));
      expect(result.cancelAtPeriodEnd).toEqual(new Set());
      expect(db.in).toHaveBeenCalledWith("business_id", ["paid-1", "pilot", "mixed", "grace-1"]);
    });

    it("returns empty sets for empty input without touching the client", async () => {
      const result = await listBusinessIdsWithLiveSubscription([]);
      expect(result).toEqual({
        stripeBacked: new Set(),
        stripeless: new Set(),
        cancelAtPeriodEnd: new Set()
      });
      expect(createSupabaseServiceClient).not.toHaveBeenCalled();
    });

    it("treats null data as empty and throws on DB error", async () => {
      const dbNull = {
        ...mockDb(),
        in: vi.fn().mockReturnValueOnce({
          in: vi.fn().mockResolvedValue({ data: null, error: null })
        })
      };
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(dbNull as never);
      expect(await listBusinessIdsWithLiveSubscription(["a"])).toEqual({
        stripeBacked: new Set(),
        stripeless: new Set(),
        cancelAtPeriodEnd: new Set()
      });

      const dbErr = {
        ...mockDb(),
        in: vi.fn().mockReturnValueOnce({
          in: vi.fn().mockResolvedValue({ data: null, error: { message: "replica down" } })
        })
      };
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(dbErr as never);
      await expect(listBusinessIdsWithLiveSubscription(["a"])).rejects.toThrow(
        "listBusinessIdsWithLiveSubscription: replica down"
      );
    });

    it("surfaces cancel_at_period_end businesses separately for posture anti-heal", async () => {
      const db = {
        ...mockDb(),
        in: vi.fn().mockReturnValueOnce({
          in: vi.fn().mockResolvedValue({
            data: [
              {
                business_id: "leaving",
                stripe_subscription_id: "sub_a",
                cancel_at_period_end: true
              },
              {
                business_id: "staying",
                stripe_subscription_id: "sub_b",
                cancel_at_period_end: false
              }
            ],
            error: null
          })
        })
      };
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

      const result = await listBusinessIdsWithLiveSubscription(["leaving", "staying"]);
      expect(result.stripeBacked).toEqual(new Set(["leaving", "staying"]));
      expect(result.cancelAtPeriodEnd).toEqual(new Set(["leaving"]));
    });
  });

  it("subscriptionPeriodCacheFromStripe maps Stripe epoch seconds to ISO cache fields", () => {
    const row = subscriptionPeriodCacheFromStripe({
      current_period_start: 1700000000,
      current_period_end: 1702678400
    });
    expect(row.stripe_current_period_start).toBe(new Date(1700000000 * 1000).toISOString());
    expect(row.stripe_current_period_end).toBe(new Date(1702678400 * 1000).toISOString());
    expect(row.stripe_subscription_cached_at).toMatch(/^\d{4}-/);
  });

  it("stripeSubscriptionPeriodCache returns {} when period fields are missing or wrong type", () => {
    expect(stripeSubscriptionPeriodCache({})).toEqual({});
    expect(stripeSubscriptionPeriodCache({ current_period_start: "x", current_period_end: 1 })).toEqual({});
    expect(stripeSubscriptionPeriodCache(null)).toEqual({});
  });

  it("stripeSubscriptionPeriodCache delegates when both periods are numbers", () => {
    const start = 1700000000;
    const end = 1702678400;
    const viaCache = stripeSubscriptionPeriodCache({ current_period_start: start, current_period_end: end });
    expect(viaCache).toMatchObject({
      stripe_current_period_start: new Date(start * 1000).toISOString(),
      stripe_current_period_end: new Date(end * 1000).toISOString()
    });
    expect(viaCache).toHaveProperty("stripe_subscription_cached_at");
    expect(typeof (viaCache as SubscriptionPeriodStripeCache).stripe_subscription_cached_at).toBe("string");
  });

  it("stripeSubscriptionPeriodCache falls back to items[].current_period (basil API)", () => {
    // Stripe 2025-03-31.basil moved the period fields off the Subscription and
    // onto each SubscriptionItem. Top-level fields are absent on these shapes.
    const start = 1710000000;
    const end = 1712678400;
    const viaItems = stripeSubscriptionPeriodCache({
      items: {
        data: [
          { current_period_start: start, current_period_end: end }
        ]
      }
    });
    expect(viaItems).toMatchObject({
      stripe_current_period_start: new Date(start * 1000).toISOString(),
      stripe_current_period_end: new Date(end * 1000).toISOString()
    });
  });

  it("stripeSubscriptionPeriodCache spans min(start)..max(end) across multi-item subs", () => {
    const viaItems = stripeSubscriptionPeriodCache({
      items: {
        data: [
          { current_period_start: 1720000000, current_period_end: 1722678400 },
          { current_period_start: 1710000000, current_period_end: 1712678400 },
          { current_period_start: 1715000000, current_period_end: 1717678400 }
        ]
      }
    });
    expect(viaItems).toMatchObject({
      stripe_current_period_start: new Date(1710000000 * 1000).toISOString(),
      stripe_current_period_end: new Date(1722678400 * 1000).toISOString()
    });
  });

  it("stripeSubscriptionPeriodCache prefers top-level fields when both shapes are present", () => {
    // Legacy API pinning: keep existing behavior for subs that still return the
    // top-level fields (and any items entries are only used as a fallback).
    const viaBoth = stripeSubscriptionPeriodCache({
      current_period_start: 1700000000,
      current_period_end: 1702678400,
      items: {
        data: [{ current_period_start: 9999999999, current_period_end: 9999999999 }]
      }
    });
    expect(viaBoth).toMatchObject({
      stripe_current_period_start: new Date(1700000000 * 1000).toISOString(),
      stripe_current_period_end: new Date(1702678400 * 1000).toISOString()
    });
  });

  it("stripeSubscriptionPeriodCache returns {} when neither shape has integers", () => {
    expect(stripeSubscriptionPeriodCache({ items: { data: [] } })).toEqual({});
    expect(
      stripeSubscriptionPeriodCache({
        items: { data: [{ current_period_start: "x", current_period_end: 1 }] }
      })
    ).toEqual({});
    // Mirror image of the previous case: a numeric `start` paired with a
    // non-numeric `end` must also yield `{}`. This pins the false branch of
    // the per-item end-type guard (the start-guard false branch is already
    // covered above), so every item-level type check is exercised.
    expect(
      stripeSubscriptionPeriodCache({
        items: { data: [{ current_period_start: 1, current_period_end: "x" }] }
      })
    ).toEqual({});
  });

  it("createSubscription inserts and returns row", async () => {
    const db = mockDb();
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const result = await createSubscription({
      id: "sub-uuid-1",
      business_id: "biz-uuid-1",
      stripe_customer_id: null,
      stripe_subscription_id: null,
      tier: "starter",
      status: "pending"
    });
    expect(result.tier).toBe("starter");
  });

  it("createSubscription throws on error", async () => {
    const db = mockDb({ single: vi.fn().mockResolvedValue({ data: null, error: { message: "dup" } }) });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(createSubscription({
      id: "x",
      business_id: "y",
      stripe_customer_id: null,
      stripe_subscription_id: null,
      tier: "starter",
      status: "pending"
    })).rejects.toThrow("createSubscription");
  });

  it("getSubscription returns subscription", async () => {
    const db = mockDb({ single: vi.fn().mockResolvedValue({ data: MOCK_SUB, error: null }) });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const result = await getSubscription("biz-uuid-1");
    expect(result?.status).toBe("active");
  });

  it("getSubscription returns null on error", async () => {
    const db = mockDb({ single: vi.fn().mockResolvedValue({ data: null, error: { message: "nf" } }) });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const result = await getSubscription("bad");
    expect(result).toBeNull();
  });

  it("getSubscriptionByStripeSubscriptionId returns subscription", async () => {
    const db = mockDb({ single: vi.fn().mockResolvedValue({ data: MOCK_SUB, error: null }) });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const result = await getSubscriptionByStripeSubscriptionId("sub_mock");
    expect(result?.stripe_subscription_id).toBe("sub_mock");
  });

  it("getSubscriptionByStripeSubscriptionId returns null on error", async () => {
    const db = mockDb({ single: vi.fn().mockResolvedValue({ data: null, error: { message: "nf" } }) });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const result = await getSubscriptionByStripeSubscriptionId("bad_sub");
    expect(result).toBeNull();
  });

  it("updateSubscription calls update with patch", async () => {
    const eqFn = vi.fn().mockResolvedValue({ error: null });
    const db = { ...mockDb(), eq: eqFn };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await updateSubscription("sub-uuid-1", { status: "canceled" });
    expect(db.update).toHaveBeenCalledWith({ status: "canceled" });
  });

  it("updateSubscription throws on error", async () => {
    const db = { ...mockDb(), eq: vi.fn().mockResolvedValue({ error: { message: "fail" } }) };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(updateSubscription("sub-uuid-1", { status: "active" })).rejects.toThrow("updateSubscription");
  });

  it("listSubscriptionsByBusinessIds returns an empty map for empty input", async () => {
    const result = await listSubscriptionsByBusinessIds([]);
    expect(result.size).toBe(0);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("listSubscriptionsByBusinessIds keeps the newest row per business", async () => {
    const db = {
      ...mockDb(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({
        data: [
          { ...MOCK_SUB, id: "sub-new", business_id: "biz-uuid-1" },
          { ...MOCK_SUB, id: "sub-old", business_id: "biz-uuid-1" },
          { ...MOCK_SUB, id: "sub-2", business_id: "biz-uuid-2" }
        ],
        error: null
      })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const result = await listSubscriptionsByBusinessIds(["biz-uuid-1", "biz-uuid-2"]);
    expect(result.get("biz-uuid-1")?.id).toBe("sub-new");
    expect(result.get("biz-uuid-2")?.id).toBe("sub-2");
  });

  it("listSubscriptionsByBusinessIds throws on query error", async () => {
    const db = {
      ...mockDb(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({ data: null, error: { message: "boom" } })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(listSubscriptionsByBusinessIds(["biz-uuid-1"])).rejects.toThrow(
      "listSubscriptionsByBusinessIds"
    );
  });

  it("listSubscriptionTiersByBusinessIds returns an empty map for empty input", async () => {
    const result = await listSubscriptionTiersByBusinessIds([]);
    expect(result.size).toBe(0);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("listSubscriptionTiersByBusinessIds pages, skips a bad tier, and dedupes", async () => {
    const range = vi
      .fn()
      .mockResolvedValueOnce({
        data: [
          { business_id: "biz-1", tier: "standard" },
          { business_id: "biz-1", tier: "standard" },
          { business_id: "biz-1", tier: "not-a-tier" }
        ],
        error: null
      })
      .mockResolvedValueOnce({
        data: [
          { business_id: "biz-2", tier: "starter" },
          { business_id: "biz-2", tier: "enterprise" }
        ],
        error: null
      });
    const order = vi.fn().mockReturnThis();
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      order,
      range
    };

    const result = await listSubscriptionTiersByBusinessIds(
      ["biz-1", "biz-2"],
      db as never,
      3
    );
    expect(range).toHaveBeenNthCalledWith(1, 0, 2);
    expect(range).toHaveBeenNthCalledWith(2, 3, 5);
    expect(order).toHaveBeenCalledWith("created_at", { ascending: true });
    expect(result.get("biz-1")).toEqual(["standard"]);
    expect(result.get("biz-2")).toEqual(["starter", "enterprise"]);

    const one = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      range: vi.fn().mockResolvedValue({
        data: [{ business_id: "biz-2", tier: "enterprise" }],
        error: null
      })
    };
    expect(await listSubscriptionTiersForBusiness("biz-2", one as never)).toEqual(["enterprise"]);
  });

  it("listSubscriptionTiersByBusinessIds uses the service client when none is passed", async () => {
    const range = vi.fn().mockResolvedValue({ data: [], error: null });
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      range
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    const result = await listSubscriptionTiersByBusinessIds(["biz-1"]);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
    expect(result.size).toBe(0);
  });

  it("listSubscriptionTiersByBusinessIds uses a 1000-row page when pageSize is not positive", async () => {
    const range = vi.fn().mockResolvedValue({ data: null, error: null });
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      range
    };
    const result = await listSubscriptionTiersByBusinessIds(["biz-1"], db as never, 0);
    expect(range).toHaveBeenCalledWith(0, 999);
    expect(result.size).toBe(0);
  });

  it("listSubscriptionTiersByBusinessIds throws on query error", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      range: vi.fn().mockResolvedValue({ data: null, error: { message: "boom" } })
    };
    await expect(listSubscriptionTiersByBusinessIds(["biz-1"], db as never)).rejects.toThrow(
      "listSubscriptionTiersByBusinessIds"
    );
  });

  it("listSubscriptionTiersForBusiness is empty when the business has no rows", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      range: vi.fn().mockResolvedValue({ data: [], error: null })
    };
    expect(await listSubscriptionTiersForBusiness("biz-missing", db as never)).toEqual([]);
  });

  it("listAllSubscriptions returns every row ([] for null data) and throws on error", async () => {
    const rows = [
      { ...MOCK_SUB, id: "sub-new" },
      { ...MOCK_SUB, id: "sub-old", status: "canceled" }
    ];
    const db = mockDb({ order: vi.fn().mockResolvedValue({ data: rows, error: null }) });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    expect(await listAllSubscriptions()).toEqual(rows);

    const empty = mockDb({ order: vi.fn().mockResolvedValue({ data: null, error: null }) });
    expect(await listAllSubscriptions(empty as never)).toEqual([]);

    const bad = mockDb({
      order: vi.fn().mockResolvedValue({ data: null, error: { message: "boom" } })
    });
    await expect(listAllSubscriptions(bad as never)).rejects.toThrow("listAllSubscriptions: boom");
  });

  it("getSubscriptionById returns the row, null when missing, and throws on error", async () => {
    const found = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: MOCK_SUB, error: null })
    };
    expect(await getSubscriptionById("sub-uuid-1", found as never)).toEqual(MOCK_SUB);
    expect(found.eq).toHaveBeenCalledWith("id", "sub-uuid-1");
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();

    const missing = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(missing as never);
    expect(await getSubscriptionById("missing")).toBeNull();

    const bad = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: { message: "boom" } })
    };
    await expect(getSubscriptionById("sub-uuid-1", bad as never)).rejects.toThrow(
      "getSubscriptionById: boom"
    );
  });

  it("updateSubscriptionIfPaymentFailedCancel matches only the in-flight payment_failed row", async () => {
    const eq = vi.fn().mockReturnThis();
    const select = vi.fn().mockResolvedValue({ data: [{ id: "sub-uuid-1" }], error: null });
    const db = {
      from: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      eq,
      select
    };
    const won = await updateSubscriptionIfPaymentFailedCancel(
      "sub-uuid-1",
      "sub_old",
      { status: "canceled", cancel_reason: "payment_failed" },
      db as never
    );
    expect(won).toBe(true);
    expect(db.update).toHaveBeenCalledWith({
      status: "canceled",
      cancel_reason: "payment_failed"
    });
    expect(eq).toHaveBeenCalledWith("id", "sub-uuid-1");
    expect(eq).toHaveBeenCalledWith("cancel_reason", "payment_failed");
    expect(eq).toHaveBeenCalledWith("stripe_subscription_id", "sub_old");
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();

    const lost = {
      from: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockResolvedValue({ data: [], error: null })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(lost as never);
    expect(
      await updateSubscriptionIfPaymentFailedCancel("sub-uuid-1", "sub_old", { status: "canceled" })
    ).toBe(false);

    const empty = {
      from: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockResolvedValue({ data: null, error: null })
    };
    expect(
      await updateSubscriptionIfPaymentFailedCancel(
        "sub-uuid-1",
        "sub_old",
        { status: "canceled" },
        empty as never
      )
    ).toBe(false);

    const bad = {
      from: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      select: vi.fn().mockResolvedValue({ data: null, error: { message: "boom" } })
    };
    await expect(
      updateSubscriptionIfPaymentFailedCancel(
        "sub-uuid-1",
        "sub_old",
        { status: "canceled" },
        bad as never
      )
    ).rejects.toThrow("updateSubscriptionIfPaymentFailedCancel: boom");
  });

  it("updateSubscriptionIfNotWiped returns updated row when wiped_at IS NULL matches", async () => {
    // Conditional update used by the resubscribe orchestrator's final
    // resurrect-write to avoid silently overwriting a row whose data
    // backup has already been deleted by the grace-sweep cron. The
    // happy path: the predicate matched, the update returned the row.
    const updatedRow = { ...MOCK_SUB, status: "active", wiped_at: null };
    const isFn = vi.fn().mockReturnThis();
    const selectFn = vi.fn().mockResolvedValue({ data: [updatedRow], error: null });
    const db = {
      from: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      is: isFn,
      select: selectFn
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const result = await updateSubscriptionIfNotWiped("sub-uuid-1", { status: "active" });
    expect(result).toEqual(updatedRow);
    expect(db.from).toHaveBeenCalledWith("subscriptions");
    expect(db.update).toHaveBeenCalledWith({ status: "active" });
    expect(db.eq).toHaveBeenCalledWith("id", "sub-uuid-1");
    expect(isFn).toHaveBeenCalledWith("wiped_at", null);
  });

  it("updateSubscriptionIfNotWiped returns null when wiped_at IS NOT NULL (grace-sweep raced)", async () => {
    // Race-loss path: the grace-sweep cron stamped wiped_at between
    // the orchestrator's read and this conditional write, so the
    // `wiped_at IS NULL` filter excludes the row and Postgres returns
    // an empty array. The orchestrator uses this null return to abort
    // and cancel the brand-new Stripe sub.
    const db = {
      from: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      select: vi.fn().mockResolvedValue({ data: [], error: null })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const result = await updateSubscriptionIfNotWiped("sub-uuid-1", { status: "active" });
    expect(result).toBeNull();
  });

  it("updateSubscriptionIfNotWiped returns null when data is null (defensive)", async () => {
    // PostgREST has been observed to return `data: null, error: null`
    // for some no-row UPDATE shapes; guard against it explicitly.
    const db = {
      from: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      select: vi.fn().mockResolvedValue({ data: null, error: null })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const result = await updateSubscriptionIfNotWiped("sub-uuid-1", { status: "active" });
    expect(result).toBeNull();
  });

  it("updateSubscriptionIfNotWiped throws on Postgres error", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      select: vi.fn().mockResolvedValue({ data: null, error: { message: "boom" } })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(
      updateSubscriptionIfNotWiped("sub-uuid-1", { status: "active" })
    ).rejects.toThrow("updateSubscriptionIfNotWiped: boom");
  });

  it("updateSubscriptionIfNotWiped accepts an injected client (skips createSupabaseServiceClient)", async () => {
    // The optional `client` parameter is part of the public contract
    // of every other db helper in this module; pin it for parity.
    const updatedRow = { ...MOCK_SUB, status: "active" };
    const injected = {
      from: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      select: vi.fn().mockResolvedValue({ data: [updatedRow], error: null })
    };
    const result = await updateSubscriptionIfNotWiped(
      "sub-uuid-1",
      { status: "active" },
      injected as never
    );
    expect(result).toEqual(updatedRow);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("listSubscriptionsByBusinessIds returns an empty map when data is null", async () => {
    const db = {
      ...mockDb(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({ data: null, error: null })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const result = await listSubscriptionsByBusinessIds(["biz-uuid-1"]);
    expect(result.size).toBe(0);
  });

  describe("isCheckoutBlockingSubscription", () => {
    const now = new Date("2026-07-01T00:00:00.000Z");
    const base = { grace_ends_at: null, wiped_at: null, stripe_subscription_id: null };

    it("blocks on an active subscription", () => {
      expect(
        isCheckoutBlockingSubscription({ ...base, status: "active" as const }, now)
      ).toBe(true);
    });

    it("blocks a canceled subscription still in its data-retention grace window", () => {
      expect(
        isCheckoutBlockingSubscription(
          {
            status: "canceled" as const,
            grace_ends_at: "2026-07-15T00:00:00.000Z",
            wiped_at: null,
            stripe_subscription_id: "sub_x"
          },
          now
        )
      ).toBe(true);
    });

    it("blocks a paid pending row (webhook mid-flight)", () => {
      expect(
        isCheckoutBlockingSubscription(
          { ...base, status: "pending" as const, stripe_subscription_id: "sub_x" },
          now
        )
      ).toBe(true);
    });

    it("allows an unpaid pending row (abandoned checkout stays retryable)", () => {
      expect(
        isCheckoutBlockingSubscription({ ...base, status: "pending" as const }, now)
      ).toBe(false);
    });

    it("allows a fully-canceled subscription past grace (fresh signup ok)", () => {
      expect(
        isCheckoutBlockingSubscription(
          {
            status: "canceled" as const,
            grace_ends_at: "2026-06-01T00:00:00.000Z",
            wiped_at: "2026-06-02T00:00:00.000Z",
            stripe_subscription_id: "sub_x"
          },
          now
        )
      ).toBe(false);
    });
  });

  describe("isCommitmentElapsed", () => {
    const now = new Date("2026-07-01T00:00:00.000Z");
    // Rollover phase: the Stripe period is a single month.
    const monthlyPeriod = {
      stripe_current_period_start: "2026-06-15T00:00:00.000Z",
      stripe_current_period_end: "2026-07-15T00:00:00.000Z"
    };

    it("is true for a term plan past renewal_at whose Stripe period is monthly (rollover)", () => {
      expect(
        isCommitmentElapsed(
          { billing_period: "biennial", renewal_at: "2026-06-30T00:00:00.000Z", ...monthlyPeriod },
          now
        )
      ).toBe(true);
    });

    it("is true exactly at the renewal_at boundary", () => {
      expect(
        isCommitmentElapsed(
          { billing_period: "annual", renewal_at: "2026-07-01T00:00:00.000Z", ...monthlyPeriod },
          now
        )
      ).toBe(true);
    });

    it("is false while the commitment is still running", () => {
      expect(
        isCommitmentElapsed(
          { billing_period: "biennial", renewal_at: "2027-01-01T00:00:00.000Z", ...monthlyPeriod },
          now
        )
      ).toBe(false);
    });

    it("is false inside a RENEWED full term (auto-renew ON: stale renewal_at, multi-month Stripe period)", () => {
      // Auto-renew renewed another 24-month prepaid term; renewal_at was
      // never advanced. The multi-month Stripe period proves the customer
      // is inside a live contract, not rolling month-to-month.
      expect(
        isCommitmentElapsed(
          {
            billing_period: "biennial",
            renewal_at: "2026-06-15T00:00:00.000Z",
            stripe_current_period_start: "2026-06-15T00:00:00.000Z",
            stripe_current_period_end: "2028-06-15T00:00:00.000Z"
          },
          now
        )
      ).toBe(false);
    });

    it("is false for monthly plans (no commitment)", () => {
      expect(
        isCommitmentElapsed(
          { billing_period: "monthly", renewal_at: "2026-01-01T00:00:00.000Z", ...monthlyPeriod },
          now
        )
      ).toBe(false);
    });

    it("is false when billing_period or renewal_at is missing/unparseable", () => {
      expect(
        isCommitmentElapsed(
          { billing_period: null, renewal_at: "2026-01-01T00:00:00.000Z", ...monthlyPeriod },
          now
        )
      ).toBe(false);
      expect(
        isCommitmentElapsed({ billing_period: "annual", renewal_at: null, ...monthlyPeriod }, now)
      ).toBe(false);
      expect(
        isCommitmentElapsed(
          { billing_period: "annual", renewal_at: "not-a-date", ...monthlyPeriod },
          now
        )
      ).toBe(false);
    });

    it("fails toward 'still committed' when Stripe period bounds are missing or unparseable", () => {
      const base = { billing_period: "annual" as const, renewal_at: "2026-01-01T00:00:00.000Z" };
      expect(
        isCommitmentElapsed(
          { ...base, stripe_current_period_start: null, stripe_current_period_end: "2026-07-15T00:00:00.000Z" },
          now
        )
      ).toBe(false);
      expect(
        isCommitmentElapsed(
          { ...base, stripe_current_period_start: "2026-06-15T00:00:00.000Z", stripe_current_period_end: null },
          now
        )
      ).toBe(false);
      expect(
        isCommitmentElapsed(
          { ...base, stripe_current_period_start: "junk", stripe_current_period_end: "2026-07-15T00:00:00.000Z" },
          now
        )
      ).toBe(false);
    });
  });

  describe("findCheckoutBlockingSubscription", () => {
    it("returns null for empty input without touching the DB", async () => {
      await expect(findCheckoutBlockingSubscription([])).resolves.toBeNull();
      expect(createSupabaseServiceClient).not.toHaveBeenCalled();
    });

    it("finds a blocking row even when a newer unpaid pending row shadows it", async () => {
      // The Amy incident shape: latest row is the stray unpaid pending, the
      // active row sits underneath. The guard must scan past the pending row.
      const db = {
        ...mockDb(),
        in: vi.fn().mockReturnThis(),
        order: vi.fn().mockResolvedValue({
          data: [
            { ...MOCK_SUB, id: "sub-pending", status: "pending", stripe_subscription_id: null },
            { ...MOCK_SUB, id: "sub-active", status: "active" }
          ],
          error: null
        })
      };
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

      const result = await findCheckoutBlockingSubscription(["biz-uuid-1"]);
      expect(result?.id).toBe("sub-active");
    });

    it("returns null when every row is non-blocking", async () => {
      const db = {
        ...mockDb(),
        in: vi.fn().mockReturnThis(),
        order: vi.fn().mockResolvedValue({
          data: [
            { ...MOCK_SUB, id: "sub-pending", status: "pending", stripe_subscription_id: null },
            {
              ...MOCK_SUB,
              id: "sub-old",
              status: "canceled",
              grace_ends_at: "2020-01-01T00:00:00.000Z",
              wiped_at: "2020-01-02T00:00:00.000Z"
            }
          ],
          error: null
        })
      };
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

      await expect(findCheckoutBlockingSubscription(["biz-uuid-1"])).resolves.toBeNull();
    });

    it("returns null when the query returns no rows (data null)", async () => {
      const db = {
        ...mockDb(),
        in: vi.fn().mockReturnThis(),
        order: vi.fn().mockResolvedValue({ data: null, error: null })
      };
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

      await expect(findCheckoutBlockingSubscription(["biz-uuid-1"])).resolves.toBeNull();
    });

    it("throws on a query error (fail closed at the checkout gate)", async () => {
      const db = {
        ...mockDb(),
        in: vi.fn().mockReturnThis(),
        order: vi.fn().mockResolvedValue({ data: null, error: { message: "boom" } })
      };
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

      await expect(findCheckoutBlockingSubscription(["biz-uuid-1"])).rejects.toThrow(
        "findCheckoutBlockingSubscription: boom"
      );
    });
  });

  describe("persistHostingerBillingIdOnLiveSubscription", () => {
    const live = {
      ...MOCK_SUB,
      hostinger_billing_subscription_id: null
    };

    function liveDb(result: { data: unknown; error: unknown }) {
      return {
        ...mockDb(),
        in: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue(result)
      };
    }

    it("returns false without touching the client when the id is empty", async () => {
      const { persistHostingerBillingIdOnLiveSubscription } = await import(
        "@/lib/db/subscriptions"
      );
      expect(await persistHostingerBillingIdOnLiveSubscription("biz-1", null)).toBe(false);
      expect(await persistHostingerBillingIdOnLiveSubscription("biz-1", "")).toBe(false);
      expect(createSupabaseServiceClient).not.toHaveBeenCalled();
    });

    it("returns false when there is no live row", async () => {
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(
        liveDb({ data: null, error: null }) as never
      );
      const { persistHostingerBillingIdOnLiveSubscription } = await import(
        "@/lib/db/subscriptions"
      );
      expect(await persistHostingerBillingIdOnLiveSubscription("biz-1", "hsub-1")).toBe(false);
    });

    it("returns false when the live lookup errors", async () => {
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(
        liveDb({ data: null, error: { message: "replica down" } }) as never
      );
      const { persistHostingerBillingIdOnLiveSubscription } = await import(
        "@/lib/db/subscriptions"
      );
      expect(await persistHostingerBillingIdOnLiveSubscription("biz-1", "hsub-1")).toBe(false);
    });

    it("returns false when the live row already has this id", async () => {
      const db = liveDb({
        data: { ...live, hostinger_billing_subscription_id: "hsub-1" },
        error: null
      });
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
      const { persistHostingerBillingIdOnLiveSubscription } = await import(
        "@/lib/db/subscriptions"
      );
      expect(await persistHostingerBillingIdOnLiveSubscription("biz-1", "hsub-1")).toBe(false);
      expect(db.update).not.toHaveBeenCalled();
    });

    it("stamps the live row", async () => {
      const db = liveDb({ data: live, error: null });
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
      const { persistHostingerBillingIdOnLiveSubscription } = await import(
        "@/lib/db/subscriptions"
      );
      expect(await persistHostingerBillingIdOnLiveSubscription("biz-1", "hsub-1")).toBe(true);
      expect(db.update).toHaveBeenCalledWith({ hostinger_billing_subscription_id: "hsub-1" });
    });

    it("onlyIfMissing still stamps when the live row has no id yet", async () => {
      const db = liveDb({ data: live, error: null });
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
      const { persistHostingerBillingIdOnLiveSubscription } = await import(
        "@/lib/db/subscriptions"
      );
      expect(
        await persistHostingerBillingIdOnLiveSubscription("biz-1", "hsub-1", {
          onlyIfMissing: true
        })
      ).toBe(true);
      expect(db.update).toHaveBeenCalledWith({ hostinger_billing_subscription_id: "hsub-1" });
    });

    it("onlyIfMissing refuses to overwrite a different existing id", async () => {
      const db = liveDb({
        data: { ...live, hostinger_billing_subscription_id: "other" },
        error: null
      });
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
      const { persistHostingerBillingIdOnLiveSubscription } = await import(
        "@/lib/db/subscriptions"
      );
      expect(
        await persistHostingerBillingIdOnLiveSubscription("biz-1", "hsub-1", {
          onlyIfMissing: true
        })
      ).toBe(false);
      expect(db.update).not.toHaveBeenCalled();
    });
  });

  describe("cancelUnpaidPendingSiblings", () => {
    it("returns 0 when there is no live subscription", async () => {
      const db = {
        ...mockDb(),
        in: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
      };
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
      const { cancelUnpaidPendingSiblings } = await import("@/lib/db/subscriptions");
      expect(await cancelUnpaidPendingSiblings("biz-1")).toBe(0);
    });

    it("cancels unpaid pending rows and skips the live id", async () => {
      let fromCount = 0;
      const db = {
        from: vi.fn(() => {
          fromCount += 1;
          if (fromCount === 1) {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              in: vi.fn().mockReturnThis(),
              order: vi.fn().mockReturnThis(),
              limit: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn().mockResolvedValue({
                data: { ...MOCK_SUB, id: "live" },
                error: null
              })
            };
          }
          if (fromCount === 2) {
            const chain = {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              is: vi.fn()
            };
            chain.is.mockResolvedValue({
              data: [{ id: "pending-1" }, { id: "live" }, { id: "pending-2" }],
              error: null
            });
            return chain;
          }
          return {
            update: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockReturnThis(),
            neq: vi.fn().mockReturnThis(),
            select: vi.fn().mockResolvedValue({ data: [{ id: "x" }], error: null })
          };
        })
      };
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
      const { cancelUnpaidPendingSiblings } = await import("@/lib/db/subscriptions");
      expect(await cancelUnpaidPendingSiblings("biz-1")).toBe(2);
    });

    it("counts only CAS wins when a pending row becomes Stripe-linked mid-flight", async () => {
      let fromCount = 0;
      const db = {
        from: vi.fn(() => {
          fromCount += 1;
          if (fromCount === 1) {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              in: vi.fn().mockReturnThis(),
              order: vi.fn().mockReturnThis(),
              limit: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn().mockResolvedValue({
                data: { ...MOCK_SUB, id: "live" },
                error: null
              })
            };
          }
          if (fromCount === 2) {
            const chain = {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              is: vi.fn()
            };
            chain.is.mockResolvedValue({
              data: [{ id: "pending-1" }],
              error: null
            });
            return chain;
          }
          return {
            update: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockReturnThis(),
            neq: vi.fn().mockReturnThis(),
            select: vi.fn().mockResolvedValue({ data: [], error: null })
          };
        })
      };
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
      const { cancelUnpaidPendingSiblings } = await import("@/lib/db/subscriptions");
      expect(await cancelUnpaidPendingSiblings("biz-1")).toBe(0);
    });

    it("treats a null pending list as empty and throws on a query error", async () => {
      const { cancelUnpaidPendingSiblings } = await import("@/lib/db/subscriptions");

      vi.mocked(createSupabaseServiceClient).mockResolvedValue({
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          in: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({ data: MOCK_SUB, error: null }),
          is: vi.fn().mockResolvedValue({ data: null, error: null })
        }))
      } as never);
      expect(await cancelUnpaidPendingSiblings("biz-1")).toBe(0);

      vi.mocked(createSupabaseServiceClient).mockResolvedValue({
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          in: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({ data: MOCK_SUB, error: null }),
          is: vi.fn().mockResolvedValue({ data: null, error: { message: "replica down" } })
        }))
      } as never);
      await expect(cancelUnpaidPendingSiblings("biz-1")).rejects.toThrow(
        "cancelUnpaidPendingSiblings: replica down"
      );
    });
  });
});
