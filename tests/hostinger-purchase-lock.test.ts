import { describe, expect, it, vi } from "vitest";
import {
  acquirePurchaseLockWithWait,
  HostingerPurchaseLockYieldError,
  PURCHASE_LOCK_TTL_MS,
  PURCHASE_LOCK_WAIT_MS,
  type HostingerPurchaseLock
} from "@/lib/hostinger/purchase-lock";

describe("acquirePurchaseLockWithWait", () => {
  const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  function makeFakeLock(): { lock: HostingerPurchaseLock; heldBy: () => string | null } {
    let heldBy: string | null = null;
    const lock: HostingerPurchaseLock = {
      acquire: async ({ businessId }: { businessId: string }) => {
        if (heldBy !== null) return null;
        heldBy = businessId;
        return {
          release: async () => {
            heldBy = null;
          },
          heartbeat: async () => true
        };
      }
    };
    return { lock, heldBy: () => heldBy };
  }

  it("acquires immediately when the lock is free", async () => {
    const { lock, heldBy } = makeFakeLock();
    const handle = await acquirePurchaseLockWithWait(lock, {
      businessId: "biz-1",
      sleep: realSleep
    });
    expect(handle).not.toBeNull();
    expect(heldBy()).toBe("biz-1");
    await handle?.release();
    expect(heldBy()).toBeNull();
  });

  it("waits for a held lock and then acquires it", async () => {
    const { lock, heldBy } = makeFakeLock();
    const first = await acquirePurchaseLockWithWait(lock, {
      businessId: "biz-a",
      sleep: realSleep
    });
    expect(first).not.toBeNull();
    // The first holder releases after a beat; the waiter must acquire, not time out.
    setTimeout(() => void first?.release(), 15);
    const second = await acquirePurchaseLockWithWait(lock, {
      businessId: "biz-b",
      waitMs: 1000,
      retryMs: 5,
      sleep: realSleep
    });
    expect(second).not.toBeNull();
    expect(heldBy()).toBe("biz-b");
    await second?.release();
  });

  it("returns null when the bounded wait expires", async () => {
    const { lock } = makeFakeLock();
    const first = await acquirePurchaseLockWithWait(lock, {
      businessId: "biz-a",
      sleep: realSleep
    });
    expect(first).not.toBeNull();
    const second = await acquirePurchaseLockWithWait(lock, {
      businessId: "biz-b",
      waitMs: 30,
      retryMs: 5,
      sleep: realSleep
    });
    expect(second).toBeNull();
    await first?.release();
  });

  it("passes the TTL through to the claim", async () => {
    const acquire = vi.fn().mockResolvedValue({
      release: async () => {},
      heartbeat: async () => true
    });
    const lock: HostingerPurchaseLock = { acquire };
    await acquirePurchaseLockWithWait(lock, {
      businessId: "biz-1",
      sleep: realSleep
    });
    expect(acquire).toHaveBeenCalledWith({ businessId: "biz-1", ttlMs: PURCHASE_LOCK_TTL_MS });
  });

  it("exposes the wait and TTL constants", () => {
    expect(PURCHASE_LOCK_WAIT_MS).toBe(5 * 60 * 1000);
    expect(PURCHASE_LOCK_TTL_MS).toBe(30 * 60 * 1000);
  });
});

describe("HostingerPurchaseLockYieldError", () => {
  it("names itself and says no charge was made", () => {
    const err = new HostingerPurchaseLockYieldError("biz-1", 300_000);
    expect(err.name).toBe("HostingerPurchaseLockYieldError");
    expect(err.message).toMatch(/biz-1 waited 300000ms/);
    expect(err.message).toMatch(/no charge was made/);
  });
});
