import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));

import {
  tryClaimVpsMigration,
  releaseVpsMigrationLock,
  renewVpsMigrationLock,
  hasActiveVpsMigrationLock
} from "@/lib/db/vps-migration-locks";

const BIZ_ID = "11111111-1111-4111-8111-111111111111";

function makeDb(
  rpcResult: { data?: unknown; error?: { message: string } | null },
  fromResult?: { data?: unknown; error?: { message: string } | null }
) {
  const fromChain = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn(async () => ({ data: null, error: null, ...fromResult }))
  };
  return {
    rpc: vi.fn(async () => ({ data: null, error: null, ...rpcResult })),
    from: vi.fn(() => fromChain)
  };
}

describe("vps-migration-locks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("tryClaimVpsMigration", () => {
    it("returns true when the RPC grants the lease", async () => {
      const db = makeDb({ data: true });
      defaultClientSpy.mockReturnValue(db);
      await expect(tryClaimVpsMigration(BIZ_ID, "admin@example.com", "kvm4")).resolves.toBe(true);
      expect(db.rpc).toHaveBeenCalledWith("try_claim_vps_migration", {
        p_business_id: BIZ_ID,
        p_requested_by: "admin@example.com",
        p_target_size: "kvm4"
      });
    });

    it("returns false when a lease is already held", async () => {
      defaultClientSpy.mockReturnValue(makeDb({ data: false }));
      await expect(tryClaimVpsMigration(BIZ_ID, "admin@example.com", "kvm4")).resolves.toBe(false);
    });

    it("throws on RPC error", async () => {
      defaultClientSpy.mockReturnValue(makeDb({ error: { message: "db down" } }));
      await expect(tryClaimVpsMigration(BIZ_ID, "admin@example.com", "kvm4")).rejects.toThrow(
        "tryClaimVpsMigration: db down"
      );
    });

    it("uses an injected client instead of the default", async () => {
      const db = makeDb({ data: true });
      await expect(
        tryClaimVpsMigration(BIZ_ID, "admin@example.com", "kvm4", db as never)
      ).resolves.toBe(true);
      expect(defaultClientSpy).not.toHaveBeenCalled();
    });
  });

  describe("hasActiveVpsMigrationLock", () => {
    it("returns true when locked_until is in the future", async () => {
      const db = makeDb({}, { data: { locked_until: new Date(Date.now() + 60_000).toISOString() } });
      defaultClientSpy.mockReturnValue(db);
      await expect(hasActiveVpsMigrationLock(BIZ_ID)).resolves.toBe(true);
    });

    it("returns false when no row exists or the lease expired", async () => {
      defaultClientSpy.mockReturnValue(makeDb({}, { data: null }));
      await expect(hasActiveVpsMigrationLock(BIZ_ID)).resolves.toBe(false);

      defaultClientSpy.mockReturnValue(
        makeDb({}, { data: { locked_until: new Date(Date.now() - 60_000).toISOString() } })
      );
      await expect(hasActiveVpsMigrationLock(BIZ_ID)).resolves.toBe(false);
    });

    it("throws on read error", async () => {
      defaultClientSpy.mockReturnValue(makeDb({}, { error: { message: "read failed" } }));
      await expect(hasActiveVpsMigrationLock(BIZ_ID)).rejects.toThrow(
        "hasActiveVpsMigrationLock: read failed"
      );
    });
  });

  describe("renewVpsMigrationLock", () => {
    it("extends a lease this caller already holds", async () => {
      const db = makeDb({ data: true });
      defaultClientSpy.mockReturnValue(db);
      await expect(renewVpsMigrationLock(BIZ_ID, "admin@example.com")).resolves.toBe(true);
      expect(db.rpc).toHaveBeenCalledWith("renew_vps_migration_lock", {
        p_business_id: BIZ_ID,
        p_requested_by: "admin@example.com"
      });
    });

    it("returns false when the lease belongs to someone else or has expired", async () => {
      defaultClientSpy.mockReturnValue(makeDb({ data: false }));
      await expect(renewVpsMigrationLock(BIZ_ID, "admin@example.com")).resolves.toBe(false);
    });

    it("throws on RPC error and can use an injected client", async () => {
      defaultClientSpy.mockReturnValue(makeDb({ error: { message: "db down" } }));
      await expect(renewVpsMigrationLock(BIZ_ID, "admin@example.com")).rejects.toThrow(
        "renewVpsMigrationLock: db down"
      );
      const db = makeDb({ data: true });
      await expect(renewVpsMigrationLock(BIZ_ID, "admin@example.com", db as never)).resolves.toBe(true);
      expect(defaultClientSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("releaseVpsMigrationLock", () => {
    it("calls the release RPC", async () => {
      const db = makeDb({});
      defaultClientSpy.mockReturnValue(db);
      await releaseVpsMigrationLock(BIZ_ID);
      expect(db.rpc).toHaveBeenCalledWith("release_vps_migration_lock", {
        p_business_id: BIZ_ID
      });
    });

    it("throws on RPC error", async () => {
      defaultClientSpy.mockReturnValue(makeDb({ error: { message: "db down" } }));
      await expect(releaseVpsMigrationLock(BIZ_ID)).rejects.toThrow(
        "releaseVpsMigrationLock: db down"
      );
    });

    it("uses an injected client instead of the default", async () => {
      const db = makeDb({});
      await releaseVpsMigrationLock(BIZ_ID, db as never);
      expect(defaultClientSpy).not.toHaveBeenCalled();
    });
  });
});
