import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));

import {
  claimDashboardChatTurn,
  DASHBOARD_CHAT_TURN_BUSY_MESSAGE,
  DASHBOARD_CHAT_TURN_LEASE_SECONDS,
  releaseDashboardChatTurn
} from "@/lib/db/dashboard-chat-turn-lease";

const THREAD = "33333333-3333-4333-8333-333333333333";
const TOKEN = "66666666-6666-4666-8666-666666666666";

function makeDb(rpcResult: { data?: unknown; error?: { message: string } | null }) {
  return {
    rpc: vi.fn(async () => ({ data: null, error: null, ...rpcResult }))
  };
}

describe("dashboard chat turn lease", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("matches the SQL default and outlives a 300s inline turn plus a reclaim sweep", () => {
    const dir = join(__dirname, "../supabase/migrations");
    const file = readdirSync(dir).find((name) => name.endsWith("_dashboard_chat_turn_lease.sql"));
    expect(file).toBeTruthy();
    const sql = readFileSync(join(dir, file!), "utf8");
    expect(sql).toContain(
      `p_lease_seconds integer default ${DASHBOARD_CHAT_TURN_LEASE_SECONDS}`
    );
    // maxDuration is 300s. The worker stale window is 300s and the sweep
    // that re-claims a dead job is 30s. The lease has to cover that, and
    // the ~240s background budget sits inside the same window.
    expect(DASHBOARD_CHAT_TURN_LEASE_SECONDS).toBeGreaterThanOrEqual(330);
    expect(DASHBOARD_CHAT_TURN_BUSY_MESSAGE).not.toContain("\u2014");
    expect(DASHBOARD_CHAT_TURN_BUSY_MESSAGE.length).toBeGreaterThan(0);
  });

  describe("claimDashboardChatTurn", () => {
    it("returns the token when the RPC grants the lease, using the default window", async () => {
      const db = makeDb({ data: TOKEN });
      defaultClientSpy.mockReturnValue(db);
      await expect(claimDashboardChatTurn(THREAD)).resolves.toEqual({
        threadId: THREAD,
        token: TOKEN
      });
      expect(db.rpc).toHaveBeenCalledWith("claim_dashboard_chat_turn", {
        p_thread_id: THREAD,
        p_lease_seconds: DASHBOARD_CHAT_TURN_LEASE_SECONDS
      });
    });

    it("passes an explicit lease window", async () => {
      const db = makeDb({ data: TOKEN });
      defaultClientSpy.mockReturnValue(db);
      await expect(claimDashboardChatTurn(THREAD, 120)).resolves.toEqual({
        threadId: THREAD,
        token: TOKEN
      });
      expect(db.rpc).toHaveBeenCalledWith("claim_dashboard_chat_turn", {
        p_thread_id: THREAD,
        p_lease_seconds: 120
      });
    });

    it("returns null when a live lease is already held", async () => {
      defaultClientSpy.mockReturnValue(makeDb({ data: null }));
      await expect(claimDashboardChatTurn(THREAD)).resolves.toBeNull();
    });

    it("throws on RPC error so a lock outage is not treated as free", async () => {
      defaultClientSpy.mockReturnValue(makeDb({ error: { message: "db down" } }));
      await expect(claimDashboardChatTurn(THREAD)).rejects.toThrow(
        "claimDashboardChatTurn: db down"
      );
    });

    it("uses an injected client instead of the default", async () => {
      const db = makeDb({ data: TOKEN });
      await expect(
        claimDashboardChatTurn(THREAD, DASHBOARD_CHAT_TURN_LEASE_SECONDS, db as never)
      ).resolves.toEqual({ threadId: THREAD, token: TOKEN });
      expect(defaultClientSpy).not.toHaveBeenCalled();
    });
  });

  describe("releaseDashboardChatTurn", () => {
    const lease = { threadId: THREAD, token: TOKEN };

    it("returns true when this token still held the lease", async () => {
      const db = makeDb({ data: true });
      defaultClientSpy.mockReturnValue(db);
      await expect(releaseDashboardChatTurn(lease)).resolves.toBe(true);
      expect(db.rpc).toHaveBeenCalledWith("release_dashboard_chat_turn", {
        p_thread_id: THREAD,
        p_token: TOKEN
      });
    });

    it("returns false when the token no longer matches", async () => {
      defaultClientSpy.mockReturnValue(makeDb({ data: false }));
      await expect(releaseDashboardChatTurn(lease)).resolves.toBe(false);
    });

    it("throws on RPC error", async () => {
      defaultClientSpy.mockReturnValue(makeDb({ error: { message: "db down" } }));
      await expect(releaseDashboardChatTurn(lease)).rejects.toThrow(
        "releaseDashboardChatTurn: db down"
      );
    });

    it("uses an injected client instead of the default", async () => {
      const db = makeDb({ data: true });
      await releaseDashboardChatTurn(lease, db as never);
      expect(defaultClientSpy).not.toHaveBeenCalled();
      expect(db.rpc).toHaveBeenCalledTimes(1);
    });
  });
});
