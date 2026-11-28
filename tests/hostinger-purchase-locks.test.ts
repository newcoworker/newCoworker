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

const HOLDER_A = "11111111-1111-4111-8111-111111111111";
const HOLDER_B = "22222222-2222-4222-8222-222222222222";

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

  it("returns the holder id when the RPC grants the lease", async () => {
    const db = makeDb({ try_claim_hostinger_purchase_lock: { data: HOLDER_A } });
    defaultClientSpy.mockReturnValue(db);
    await expect(tryClaimHostingerPurchaseLock("biz-1")).resolves.toBe(HOLDER_A);
    expect(db.rpc).toHaveBeenCalledWith("try_claim_hostinger_purchase_lock", {
      p_business_id: "biz-1",
      p_lease_minutes: 30
    });
  });

  it("returns null when a lease is already held", async () => {
    defaultClientSpy.mockReturnValue(
      makeDb({ try_claim_hostinger_purchase_lock: { data: null } })
    );
    await expect(tryClaimHostingerPurchaseLock("biz-1")).resolves.toBeNull();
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
    const db = makeDb({ try_claim_hostinger_purchase_lock: { data: HOLDER_A } });
    defaultClientSpy.mockReturnValue(db);
    await expect(tryClaimHostingerPurchaseLock("biz-1", 5)).resolves.toBe(HOLDER_A);
    expect(db.rpc).toHaveBeenCalledWith("try_claim_hostinger_purchase_lock", {
      p_business_id: "biz-1",
      p_lease_minutes: 5
    });
  });

  it("uses an injected client instead of the default", async () => {
    const db = makeDb({ try_claim_hostinger_purchase_lock: { data: HOLDER_A } });
    await expect(tryClaimHostingerPurchaseLock("biz-1", 30, db as never)).resolves.toBe(HOLDER_A);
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
    await expect(renewHostingerPurchaseLock("biz-1", HOLDER_A)).resolves.toBe(true);
    expect(db.rpc).toHaveBeenCalledWith("renew_hostinger_purchase_lock", {
      p_business_id: "biz-1",
      p_holder_id: HOLDER_A,
      p_lease_minutes: 30
    });
  });

  it("returns false when the lease belongs to someone else or has expired", async () => {
    defaultClientSpy.mockReturnValue(
      makeDb({ renew_hostinger_purchase_lock: { data: false } })
    );
    await expect(renewHostingerPurchaseLock("biz-1", HOLDER_B)).resolves.toBe(false);
  });

  it("throws on RPC error and can use an injected client", async () => {
    defaultClientSpy.mockReturnValue(
      makeDb({ renew_hostinger_purchase_lock: { error: { message: "db down" } } })
    );
    await expect(renewHostingerPurchaseLock("biz-1", HOLDER_A)).rejects.toThrow(
      "renewHostingerPurchaseLock: db down"
    );
    const db = makeDb({ renew_hostinger_purchase_lock: { data: true } });
    await expect(renewHostingerPurchaseLock("biz-1", HOLDER_A, 30, db as never)).resolves.toBe(true);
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
    await expect(releaseHostingerPurchaseLock("biz-1", HOLDER_A)).resolves.toBe(true);
    expect(db.rpc).toHaveBeenCalledWith("release_hostinger_purchase_lock", {
      p_business_id: "biz-1",
      p_holder_id: HOLDER_A
    });
  });

  it("returns false when a non-holder releases", async () => {
    defaultClientSpy.mockReturnValue(
      makeDb({ release_hostinger_purchase_lock: { data: false } })
    );
    await expect(releaseHostingerPurchaseLock("biz-1", HOLDER_B)).resolves.toBe(false);
  });

  it("throws on RPC error", async () => {
    defaultClientSpy.mockReturnValue(
      makeDb({ release_hostinger_purchase_lock: { error: { message: "db down" } } })
    );
    await expect(releaseHostingerPurchaseLock("biz-1", HOLDER_A)).rejects.toThrow(
      "releaseHostingerPurchaseLock: db down"
    );
  });

  it("uses an injected client instead of the default", async () => {
    const db = makeDb({ release_hostinger_purchase_lock: { data: true } });
    await expect(releaseHostingerPurchaseLock("biz-1", HOLDER_A, db as never)).resolves.toBe(true);
    expect(defaultClientSpy).not.toHaveBeenCalled();
  });
});

describe("createHostingerPurchaseLockStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("acquire maps businessId to p_business_id and ttlMs to lease minutes", async () => {
    const db = makeDb({ try_claim_hostinger_purchase_lock: { data: HOLDER_A } });
    defaultClientSpy.mockReturnValue(db);
    const store = createHostingerPurchaseLockStore();
    await expect(store.acquire({ businessId: "biz-1", ttlMs: 90_000 })).resolves.not.toBeNull();
    expect(db.rpc).toHaveBeenCalledWith("try_claim_hostinger_purchase_lock", {
      p_business_id: "biz-1",
      p_lease_minutes: 2
    });
  });

  it("acquire defaults ttlMs to PURCHASE_LOCK_TTL_MS (30 minutes)", async () => {
    const db = makeDb({ try_claim_hostinger_purchase_lock: { data: HOLDER_A } });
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
    const db = makeDb({ try_claim_hostinger_purchase_lock: { data: HOLDER_A } });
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
      makeDb({ try_claim_hostinger_purchase_lock: { data: null } })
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
    const db = makeDb({ try_claim_hostinger_purchase_lock: { data: HOLDER_A } });
    const store = createHostingerPurchaseLockStore(db as never);
    await expect(store.acquire({ businessId: "biz-1" })).resolves.not.toBeNull();
    expect(defaultClientSpy).not.toHaveBeenCalled();
  });

  it("release is idempotent: a second call is a no-op", async () => {
    const db = makeDb({
      try_claim_hostinger_purchase_lock: { data: HOLDER_A },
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
      p_business_id: "biz-1",
      p_holder_id: HOLDER_A
    });
  });

  it("release throws on RPC error", async () => {
    const db = makeDb({
      try_claim_hostinger_purchase_lock: { data: HOLDER_A },
      release_hostinger_purchase_lock: { error: { message: "db down" } }
    });
    defaultClientSpy.mockReturnValue(db);
    const store = createHostingerPurchaseLockStore();
    const handle = await store.acquire({ businessId: "biz-1" });
    await expect(handle!.release()).rejects.toThrow("releaseHostingerPurchaseLock: db down");
  });

  it("heartbeat passes renew through: true while held, false when lost", async () => {
    const db = makeDb({
      try_claim_hostinger_purchase_lock: { data: HOLDER_A },
      renew_hostinger_purchase_lock: { data: true }
    });
    defaultClientSpy.mockReturnValue(db);
    const store = createHostingerPurchaseLockStore();
    const handle = await store.acquire({ businessId: "biz-1" });
    await expect(handle!.heartbeat()).resolves.toBe(true);
    expect(db.rpc).toHaveBeenCalledWith("renew_hostinger_purchase_lock", {
      p_business_id: "biz-1",
      p_holder_id: HOLDER_A,
      p_lease_minutes: 30
    });

    defaultClientSpy.mockReturnValue(
      makeDb({
        try_claim_hostinger_purchase_lock: { data: HOLDER_A },
        renew_hostinger_purchase_lock: { data: false }
      })
    );
    const handle2 = await store.acquire({ businessId: "biz-1" });
    await expect(handle2!.heartbeat()).resolves.toBe(false);
  });

  it("heartbeat throws on RPC error", async () => {
    const db = makeDb({
      try_claim_hostinger_purchase_lock: { data: HOLDER_A },
      renew_hostinger_purchase_lock: { error: { message: "db down" } }
    });
    defaultClientSpy.mockReturnValue(db);
    const store = createHostingerPurchaseLockStore();
    const handle = await store.acquire({ businessId: "biz-1" });
    await expect(handle!.heartbeat()).rejects.toThrow("renewHostingerPurchaseLock: db down");
  });

  it("a stale attempt renews and releases with its own holder id, which the RPC refuses", async () => {
    // Attempt 1 claims the lock and gets holder A. Its lease expires, so
    // attempt 2 claims the same business and gets holder B. The stale
    // attempt 1 handle must still pass ITS holder id to renew and
    // release: the RPC checks holder_id, so a stale renew or release
    // cannot touch the newer claim. The unit level proves the handle
    // carries its own id; the integration test proves the SQL refuses it.
    const db = makeDb({
      try_claim_hostinger_purchase_lock: { data: HOLDER_A },
      renew_hostinger_purchase_lock: { data: false },
      release_hostinger_purchase_lock: { data: false }
    });
    defaultClientSpy.mockReturnValue(db);
    const store = createHostingerPurchaseLockStore();
    const staleHandle = await store.acquire({ businessId: "biz-1" });
    expect(staleHandle).not.toBeNull();
    await expect(staleHandle!.heartbeat()).resolves.toBe(false);
    await staleHandle!.release();
    expect(db.rpc).toHaveBeenCalledWith("renew_hostinger_purchase_lock", {
      p_business_id: "biz-1",
      p_holder_id: HOLDER_A,
      p_lease_minutes: 30
    });
    expect(db.rpc).toHaveBeenCalledWith("release_hostinger_purchase_lock", {
      p_business_id: "biz-1",
      p_holder_id: HOLDER_A
    });
  });
});
