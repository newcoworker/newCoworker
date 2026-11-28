import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));

import {
  tryClaimHostingerPurchaseLock,
  renewHostingerPurchaseLock,
  releaseHostingerPurchaseLock,
  createHostingerPurchaseLockStore
} from "@/lib/db/hostinger-purchase-locks";
import { PURCHASE_LOCK_TTL_MS } from "@/lib/hostinger/purchase-lock";

/** rpc mock keyed by function name, so one client can answer claim/renew/release differently. */
function makeDb(
  responses: Record<string, { data?: unknown; error?: { message: string } | null }>
) {
  return {
    rpc: vi.fn(async (fn: string) => ({ data: null, error: null, ...responses[fn] }))
  };
}

describe("tryClaimHostingerPurchaseLock", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns true when the RPC grants the lease", async () => {
    const db = makeDb({ try_claim_hostinger_purchase_lock: { data: true } });
    defaultClientSpy.mockReturnValue(db);
    await expect(tryClaimHostingerPurchaseLock("biz-1")).resolves.toBe(true);
    expect(db.rpc).toHaveBeenCalledWith("try_claim_hostinger_purchase_lock", {
      p_business_id: "biz-1",
      p_lease_minutes: 30
    });
  });

  it("returns false when a lease is already held", async () => {
    defaultClientSpy.mockReturnValue(
      makeDb({ try_claim_hostinger_purchase_lock: { data: false } })
    );
    await expect(tryClaimHostingerPurchaseLock("biz-1")).resolves.toBe(false);
  });

  it("throws on RPC error", async () => {
    defaultClientSpy.mockReturnValue(
      makeDb({ try_claim_hostinger_purchase_lock: { error: { message: "db down" } } })
    );
    await expect(tryClaimHostingerPurchaseLock("biz-1")).rejects.toThrow(
      "tryClaimHostingerPurchaseLock: db down"
    );
  });

  it("passes an explicit lease through", async () => {
    const db = makeDb({ try_claim_hostinger_purchase_lock: { data: true } });
    defaultClientSpy.mockReturnValue(db);
    await expect(tryClaimHostingerPurchaseLock("biz-1", 5)).resolves.toBe(true);
    expect(db.rpc).toHaveBeenCalledWith("try_claim_hostinger_purchase_lock", {
      p_business_id: "biz-1",
      p_lease_minutes: 5
    });
  });

  it("uses an injected client instead of the default", async () => {
    const db = makeDb({ try_claim_hostinger_purchase_lock: { data: true } });
    await expect(tryClaimHostingerPurchaseLock("biz-1", 30, db as never)).resolves.toBe(true);
    expect(defaultClientSpy).not.toHaveBeenCalled();
  });
});

describe("renewHostingerPurchaseLock", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("extends a lease this caller already holds", async () => {
    const db = makeDb({ renew_hostinger_purchase_lock: { data: true } });
    defaultClientSpy.mockReturnValue(db);
    await expect(renewHostingerPurchaseLock("biz-1")).resolves.toBe(true);
    expect(db.rpc).toHaveBeenCalledWith("renew_hostinger_purchase_lock", {
      p_business_id: "biz-1",
      p_lease_minutes: 30
    });
  });

  it("returns false when the lease belongs to someone else or has expired", async () => {
    defaultClientSpy.mockReturnValue(
      makeDb({ renew_hostinger_purchase_lock: { data: false } })
    );
    await expect(renewHostingerPurchaseLock("biz-1")).resolves.toBe(false);
  });

  it("throws on RPC error and can use an injected client", async () => {
    defaultClientSpy.mockReturnValue(
      makeDb({ renew_hostinger_purchase_lock: { error: { message: "db down" } } })
    );
    await expect(renewHostingerPurchaseLock("biz-1")).rejects.toThrow(
      "renewHostingerPurchaseLock: db down"
    );
    const db = makeDb({ renew_hostinger_purchase_lock: { data: true } });
    await expect(renewHostingerPurchaseLock("biz-1", 30, db as never)).resolves.toBe(true);
    expect(defaultClientSpy).toHaveBeenCalledTimes(1);
  });
});

describe("releaseHostingerPurchaseLock", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns true when the holder releases", async () => {
    const db = makeDb({ release_hostinger_purchase_lock: { data: true } });
    defaultClientSpy.mockReturnValue(db);
    await expect(releaseHostingerPurchaseLock("biz-1")).resolves.toBe(true);
    expect(db.rpc).toHaveBeenCalledWith("release_hostinger_purchase_lock", {
      p_business_id: "biz-1"
    });
  });

  it("returns false when a non-holder releases", async () => {
    defaultClientSpy.mockReturnValue(
      makeDb({ release_hostinger_purchase_lock: { data: false } })
    );
    await expect(releaseHostingerPurchaseLock("biz-other")).resolves.toBe(false);
  });

  it("throws on RPC error", async () => {
    defaultClientSpy.mockReturnValue(
      makeDb({ release_hostinger_purchase_lock: { error: { message: "db down" } } })
    );
    await expect(releaseHostingerPurchaseLock("biz-1")).rejects.toThrow(
      "releaseHostingerPurchaseLock: db down"
    );
  });

  it("uses an injected client instead of the default", async () => {
    const db = makeDb({ release_hostinger_purchase_lock: { data: true } });
    await expect(releaseHostingerPurchaseLock("biz-1", db as never)).resolves.toBe(true);
    expect(defaultClientSpy).not.toHaveBeenCalled();
  });
});

describe("createHostingerPurchaseLockStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("acquire maps businessId to p_business_id and ttlMs to lease minutes", async () => {
    const db = makeDb({ try_claim_hostinger_purchase_lock: { data: true } });
    defaultClientSpy.mockReturnValue(db);
    const store = createHostingerPurchaseLockStore();
    await expect(store.acquire({ businessId: "biz-1", ttlMs: 90_000 })).resolves.not.toBeNull();
    expect(db.rpc).toHaveBeenCalledWith("try_claim_hostinger_purchase_lock", {
      p_business_id: "biz-1",
      p_lease_minutes: 2
    });
  });

  it("acquire defaults ttlMs to PURCHASE_LOCK_TTL_MS (30 minutes)", async () => {
    const db = makeDb({ try_claim_hostinger_purchase_lock: { data: true } });
    defaultClientSpy.mockReturnValue(db);
    const store = createHostingerPurchaseLockStore();
    await expect(store.acquire({ businessId: "biz-1" })).resolves.not.toBeNull();
    expect(db.rpc).toHaveBeenCalledWith("try_claim_hostinger_purchase_lock", {
      p_business_id: "biz-1",
      p_lease_minutes: 30
    });
    expect(PURCHASE_LOCK_TTL_MS).toBe(30 * 60 * 1000);
  });

  it("acquire floors the lease at one minute", async () => {
    const db = makeDb({ try_claim_hostinger_purchase_lock: { data: true } });
    defaultClientSpy.mockReturnValue(db);
    const store = createHostingerPurchaseLockStore();
    await expect(store.acquire({ businessId: "biz-1", ttlMs: 1 })).resolves.not.toBeNull();
    expect(db.rpc).toHaveBeenCalledWith("try_claim_hostinger_purchase_lock", {
      p_business_id: "biz-1",
      p_lease_minutes: 1
    });
  });

  it("acquire returns null when the claim is refused", async () => {
    defaultClientSpy.mockReturnValue(
      makeDb({ try_claim_hostinger_purchase_lock: { data: false } })
    );
    const store = createHostingerPurchaseLockStore();
    await expect(store.acquire({ businessId: "biz-1" })).resolves.toBeNull();
  });

  it("acquire throws on RPC error", async () => {
    defaultClientSpy.mockReturnValue(
      makeDb({ try_claim_hostinger_purchase_lock: { error: { message: "db down" } } })
    );
    const store = createHostingerPurchaseLockStore();
    await expect(store.acquire({ businessId: "biz-1" })).rejects.toThrow(
      "tryClaimHostingerPurchaseLock: db down"
    );
  });

  it("uses an injected client instead of the default", async () => {
    const db = makeDb({ try_claim_hostinger_purchase_lock: { data: true } });
    const store = createHostingerPurchaseLockStore(db as never);
    await expect(store.acquire({ businessId: "biz-1" })).resolves.not.toBeNull();
    expect(defaultClientSpy).not.toHaveBeenCalled();
  });

  it("release is idempotent: a second call is a no-op", async () => {
    const db = makeDb({
      try_claim_hostinger_purchase_lock: { data: true },
      release_hostinger_purchase_lock: { data: true }
    });
    defaultClientSpy.mockReturnValue(db);
    const store = createHostingerPurchaseLockStore();
    const handle = await store.acquire({ businessId: "biz-1" });
    expect(handle).not.toBeNull();
    await handle!.release();
    await handle!.release();
    const releaseCalls = db.rpc.mock.calls.filter(
      (call) => call[0] === "release_hostinger_purchase_lock"
    );
    expect(releaseCalls).toHaveLength(1);
    expect(db.rpc).toHaveBeenCalledWith("release_hostinger_purchase_lock", {
      p_business_id: "biz-1"
    });
  });

  it("release throws on RPC error", async () => {
    const db = makeDb({
      try_claim_hostinger_purchase_lock: { data: true },
      release_hostinger_purchase_lock: { error: { message: "db down" } }
    });
    defaultClientSpy.mockReturnValue(db);
    const store = createHostingerPurchaseLockStore();
    const handle = await store.acquire({ businessId: "biz-1" });
    await expect(handle!.release()).rejects.toThrow("releaseHostingerPurchaseLock: db down");
  });

  it("heartbeat passes renew through: true while held, false when lost", async () => {
    const db = makeDb({
      try_claim_hostinger_purchase_lock: { data: true },
      renew_hostinger_purchase_lock: { data: true }
    });
    defaultClientSpy.mockReturnValue(db);
    const store = createHostingerPurchaseLockStore();
    const handle = await store.acquire({ businessId: "biz-1" });
    await expect(handle!.heartbeat()).resolves.toBe(true);
    expect(db.rpc).toHaveBeenCalledWith("renew_hostinger_purchase_lock", {
      p_business_id: "biz-1",
      p_lease_minutes: 30
    });

    defaultClientSpy.mockReturnValue(
      makeDb({
        try_claim_hostinger_purchase_lock: { data: true },
        renew_hostinger_purchase_lock: { data: false }
      })
    );
    const handle2 = await store.acquire({ businessId: "biz-1" });
    await expect(handle2!.heartbeat()).resolves.toBe(false);
  });

  it("heartbeat throws on RPC error", async () => {
    const db = makeDb({
      try_claim_hostinger_purchase_lock: { data: true },
      renew_hostinger_purchase_lock: { error: { message: "db down" } }
    });
    defaultClientSpy.mockReturnValue(db);
    const store = createHostingerPurchaseLockStore();
    const handle = await store.acquire({ businessId: "biz-1" });
    await expect(handle!.heartbeat()).rejects.toThrow("renewHostingerPurchaseLock: db down");
  });
});
