import { describe, expect, it, vi } from "vitest";
import {
  applyBillingPauseEffects,
  pauseCollectionParamsFromState,
  releaseBillingPauseIfHeld,
  syncAddonPauseWithMembership
} from "@/lib/billing/billing-pause-effects";

const BIZ = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-10-05T15:00:00.000Z");
const PAUSED_AT = "2026-09-01T00:00:00.000Z";

function rpcClient(impl?: (name: string, args: Record<string, unknown>) => { error: { message: string } | null }) {
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    return impl ? impl(name, args) : { error: null };
  });
  return { rpc };
}

describe("pauseCollectionParamsFromState", () => {
  it("clears collection when the membership is not paused", () => {
    expect(
      pauseCollectionParamsFromState({ billing_paused: false, billing_pause_resumes_at: null })
    ).toEqual({ pause_collection: null });
  });

  it("voids with no resume date when the pause is open-ended", () => {
    expect(
      pauseCollectionParamsFromState({
        billing_paused: true,
        billing_pause_resumes_at: null
      })
    ).toEqual({ pause_collection: { behavior: "void" } });
  });

  it("ignores an unparseable resume date", () => {
    expect(
      pauseCollectionParamsFromState({
        billing_paused: true,
        billing_pause_resumes_at: "not-a-date"
      })
    ).toEqual({ pause_collection: { behavior: "void" } });
  });

  it("passes a resume instant through as unix seconds", () => {
    expect(
      pauseCollectionParamsFromState({
        billing_paused: true,
        billing_pause_resumes_at: "2026-11-01T00:00:00.000Z"
      })
    ).toEqual({
      pause_collection: {
        behavior: "void",
        resumes_at: Math.floor(Date.parse("2026-11-01T00:00:00.000Z") / 1000)
      }
    });
  });
});

describe("syncAddonPauseWithMembership", () => {
  const paused = { billing_paused: true, billing_pause_resumes_at: null };

  it("does nothing when the tenant has no priority support subscription", async () => {
    const retrieve = vi.fn();
    await syncAddonPauseWithMembership(
      { businessId: BIZ, membership: paused },
      { getLivePrioritySupport: vi.fn().mockResolvedValue(null), getStripe: () => ({ subscriptions: { retrieve, update: vi.fn() } }) }
    );
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("does nothing when the live row has no Stripe id", async () => {
    const retrieve = vi.fn();
    await syncAddonPauseWithMembership(
      { businessId: BIZ, membership: paused },
      {
        getLivePrioritySupport: vi.fn().mockResolvedValue({ stripe_subscription_id: "" }),
        getStripe: () => ({ subscriptions: { retrieve, update: vi.fn() } })
      }
    );
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("skips the write when Stripe already matches", async () => {
    const update = vi.fn();
    await syncAddonPauseWithMembership(
      { businessId: BIZ, membership: paused },
      {
        getLivePrioritySupport: vi.fn().mockResolvedValue({ stripe_subscription_id: "sub_ps" }),
        getStripe: () => ({
          subscriptions: {
            retrieve: vi.fn().mockResolvedValue({ pause_collection: { behavior: "void" } }),
            update
          }
        })
      }
    );
    expect(update).not.toHaveBeenCalled();
  });

  it("skips the write when the add-on resume instant already matches", async () => {
    const resumesAt = Math.floor(Date.parse("2026-11-01T00:00:00.000Z") / 1000);
    const update = vi.fn();
    await syncAddonPauseWithMembership(
      {
        businessId: BIZ,
        membership: { billing_paused: true, billing_pause_resumes_at: "2026-11-01T00:00:00.000Z" }
      },
      {
        getLivePrioritySupport: vi.fn().mockResolvedValue({ stripe_subscription_id: "sub_ps" }),
        getStripe: () => ({
          subscriptions: {
            retrieve: vi.fn().mockResolvedValue({
              pause_collection: { behavior: "void", resumes_at: resumesAt }
            }),
            update
          }
        })
      }
    );
    expect(update).not.toHaveBeenCalled();
  });

  it("updates the add-on when its resume date differs, including an unparseable membership date", async () => {
    const update = vi.fn().mockResolvedValue({});
    await syncAddonPauseWithMembership(
      {
        businessId: BIZ,
        membership: { billing_paused: true, billing_pause_resumes_at: "nope" }
      },
      {
        getLivePrioritySupport: vi.fn().mockResolvedValue({ stripe_subscription_id: "sub_ps" }),
        getStripe: () => ({
          subscriptions: {
            retrieve: vi.fn().mockResolvedValue({
              pause_collection: { behavior: "void", resumes_at: 1790000000 }
            }),
            update
          }
        })
      }
    );
    expect(update).toHaveBeenCalledWith("sub_ps", { pause_collection: { behavior: "void" } });
  });

  it("pauses the add-on when it is still charging", async () => {
    const update = vi.fn().mockResolvedValue({});
    await syncAddonPauseWithMembership(
      { businessId: BIZ, membership: paused },
      {
        getLivePrioritySupport: vi.fn().mockResolvedValue({ stripe_subscription_id: "sub_ps" }),
        getStripe: () => ({
          subscriptions: {
            retrieve: vi.fn().mockResolvedValue({ pause_collection: null }),
            update
          }
        })
      }
    );
    expect(update).toHaveBeenCalledWith("sub_ps", { pause_collection: { behavior: "void" } });
  });

  it("throws when the add-on cannot be read", async () => {
    await expect(
      syncAddonPauseWithMembership(
        { businessId: BIZ, membership: paused },
        {
          getLivePrioritySupport: vi.fn().mockResolvedValue({ stripe_subscription_id: "sub_ps" }),
          getStripe: () => ({
            subscriptions: {
              retrieve: vi.fn().mockRejectedValue("stripe down"),
              update: vi.fn()
            }
          })
        }
      )
    ).rejects.toThrow("could not read priority support subscription: stripe down");
  });

  it("throws when the add-on update is rejected", async () => {
    await expect(
      syncAddonPauseWithMembership(
        { businessId: BIZ, membership: paused },
        {
          getLivePrioritySupport: vi.fn().mockResolvedValue({ stripe_subscription_id: "sub_ps" }),
          getStripe: () => ({
            subscriptions: {
              retrieve: vi.fn().mockResolvedValue({ pause_collection: null }),
              update: vi.fn().mockRejectedValue(new Error("no such subscription"))
            }
          })
        }
      )
    ).rejects.toThrow("could not update priority support subscription: no such subscription");
  });
});

describe("applyBillingPauseEffects", () => {
  it("does nothing when the membership was not paused and still is not", async () => {
    const rpc = vi.fn();
    const getLive = vi.fn();
    const result = await applyBillingPauseEffects(
      {
        businessId: BIZ,
        wasPaused: false,
        previousPausedAt: null,
        next: { billing_paused: false, billing_pause_resumes_at: null },
        now: NOW
      },
      { createClient: async () => ({ rpc }), getLivePrioritySupport: getLive }
    );
    expect(result).toEqual({ billing_paused_at: null });
    expect(rpc).not.toHaveBeenCalled();
    expect(getLive).not.toHaveBeenCalled();
  });

  it("freezes entitlements when a pause begins", async () => {
    const client = rpcClient();
    const result = await applyBillingPauseEffects(
      {
        businessId: BIZ,
        wasPaused: false,
        previousPausedAt: null,
        next: { billing_paused: true, billing_pause_resumes_at: null },
        now: NOW
      },
      {
        createClient: async () => client,
        getLivePrioritySupport: vi.fn().mockResolvedValue(null)
      }
    );
    expect(result.billing_paused_at).toBe(NOW.toISOString());
    expect(client.rpc).toHaveBeenCalledWith("freeze_billing_pause_entitlements", {
      p_business_id: BIZ,
      p_paused_at: NOW.toISOString()
    });
  });

  it("freezes a pause that was already flagged but never stamped", async () => {
    const client = rpcClient();
    const result = await applyBillingPauseEffects(
      {
        businessId: BIZ,
        wasPaused: true,
        previousPausedAt: null,
        next: { billing_paused: true, billing_pause_resumes_at: "2026-12-01T00:00:00.000Z" },
        now: NOW
      },
      {
        createClient: async () => client,
        getLivePrioritySupport: vi.fn().mockResolvedValue(null)
      }
    );
    expect(result.billing_paused_at).toBe(NOW.toISOString());
    expect(client.rpc).toHaveBeenCalledWith(
      "freeze_billing_pause_entitlements",
      expect.objectContaining({ p_paused_at: NOW.toISOString() })
    );
  });

  it("does not freeze again while a stamped pause continues", async () => {
    const client = rpcClient();
    const result = await applyBillingPauseEffects(
      {
        businessId: BIZ,
        wasPaused: true,
        previousPausedAt: PAUSED_AT,
        next: { billing_paused: true, billing_pause_resumes_at: null },
        now: NOW
      },
      {
        createClient: async () => client,
        getLivePrioritySupport: vi.fn().mockResolvedValue(null)
      }
    );
    expect(result.billing_paused_at).toBe(PAUSED_AT);
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it("thaws on resume, using now when the pause was never stamped", async () => {
    const client = rpcClient();
    const result = await applyBillingPauseEffects(
      {
        businessId: BIZ,
        wasPaused: true,
        previousPausedAt: null,
        next: { billing_paused: false, billing_pause_resumes_at: null },
        now: NOW
      },
      {
        createClient: async () => client,
        getLivePrioritySupport: vi.fn().mockResolvedValue(null)
      }
    );
    expect(result.billing_paused_at).toBeNull();
    expect(client.rpc).toHaveBeenCalledWith("thaw_billing_pause_entitlements", {
      p_business_id: BIZ,
      p_paused_at: NOW.toISOString(),
      p_resumed_at: NOW.toISOString()
    });
  });

  it("thaws using the original pause start", async () => {
    const client = rpcClient();
    await applyBillingPauseEffects(
      {
        businessId: BIZ,
        wasPaused: true,
        previousPausedAt: PAUSED_AT,
        next: { billing_paused: false, billing_pause_resumes_at: null },
        now: NOW
      },
      {
        createClient: async () => client,
        getLivePrioritySupport: vi.fn().mockResolvedValue(null)
      }
    );
    expect(client.rpc).toHaveBeenCalledWith("thaw_billing_pause_entitlements", {
      p_business_id: BIZ,
      p_paused_at: PAUSED_AT,
      p_resumed_at: NOW.toISOString()
    });
  });

  it("surfaces a freeze RPC failure", async () => {
    const client = rpcClient(() => ({ error: { message: "permission denied" } }));
    await expect(
      applyBillingPauseEffects(
        {
          businessId: BIZ,
          wasPaused: false,
          previousPausedAt: null,
          next: { billing_paused: true, billing_pause_resumes_at: null },
          now: NOW
        },
        {
          createClient: async () => client,
          getLivePrioritySupport: vi.fn().mockResolvedValue(null)
        }
      )
    ).rejects.toThrow("freeze_billing_pause_entitlements: permission denied");
  });
});

describe("releaseBillingPauseIfHeld", () => {
  it("returns without IO when the membership was not paused", async () => {
    const rpc = vi.fn();
    await releaseBillingPauseIfHeld(
      false,
      { businessId: BIZ, pausedAt: PAUSED_AT, now: NOW },
      { createClient: async () => ({ rpc }) }
    );
    expect(rpc).not.toHaveBeenCalled();
  });

  it("thaws and clears the add-on pause when the membership was paused", async () => {
    const client = rpcClient();
    const update = vi.fn().mockResolvedValue({});
    await releaseBillingPauseIfHeld(
      true,
      { businessId: BIZ, pausedAt: PAUSED_AT, now: NOW },
      {
        createClient: async () => client,
        getLivePrioritySupport: vi.fn().mockResolvedValue({ stripe_subscription_id: "sub_ps" }),
        getStripe: () => ({
          subscriptions: {
            retrieve: vi.fn().mockResolvedValue({ pause_collection: { behavior: "void" } }),
            update
          }
        })
      }
    );
    expect(update).toHaveBeenCalledWith("sub_ps", { pause_collection: null });
    expect(client.rpc).toHaveBeenCalledWith(
      "thaw_billing_pause_entitlements",
      expect.objectContaining({ p_paused_at: PAUSED_AT, p_resumed_at: NOW.toISOString() })
    );
  });
});
