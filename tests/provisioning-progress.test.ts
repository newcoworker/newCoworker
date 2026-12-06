import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  recordProvisioningProgress,
  getLatestMigrationStatus,
  getLatestProvisioningStatus,
  getLatestPurchaseStatus,
  getProvisioningLogs,
  hasPriorOpsNewSignupAlert,
  hasPriorOpsProvisioningStuckAlert,
  hasPriorSuccessfulProvision,
  listUnresolvedPurchasesAtSize,
  shouldShowProvisioningProgress,
  shouldMountProvisioningWidget,
  isBusinessRunningStatus
} from "@/lib/provisioning/progress";
import { insertCoworkerLog } from "@/lib/db/logs";

vi.mock("@/lib/db/logs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/logs")>();
  return {
    ...actual,
    insertCoworkerLog: vi.fn()
  };
});

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";

describe("provisioning/progress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(insertCoworkerLog).mockResolvedValue({
      id: "id-1",
      business_id: "00000000-0000-4000-8000-000000000001",
      task_type: "provisioning",
      status: "thinking",
      log_payload: {},
      created_at: "2026-01-01T00:00:00Z"
    });
  });

  it("recordProvisioningProgress clamps percent and sets thinking for in-flight", async () => {
    await recordProvisioningProgress({
      businessId: "00000000-0000-4000-8000-000000000001",
      phase: "test",
      percent: 33,
      message: "m",
      source: "orchestrator"
    });
    expect(insertCoworkerLog).toHaveBeenCalledWith(
      expect.objectContaining({
        task_type: "provisioning",
        status: "thinking",
        log_payload: expect.objectContaining({ percent: 33 })
      })
    );
  });

  it("recordProvisioningProgress respects explicit success below 100", async () => {
    await recordProvisioningProgress({
      businessId: "00000000-0000-4000-8000-000000000001",
      phase: "x",
      percent: 10,
      message: "m",
      source: "vps",
      status: "success"
    });
    expect(insertCoworkerLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "success", log_payload: expect.objectContaining({ percent: 10 }) })
    );
  });

  it("recordProvisioningProgress uses explicit error status", async () => {
    await recordProvisioningProgress({
      businessId: "00000000-0000-4000-8000-000000000001",
      phase: "fail",
      percent: 50,
      message: "bad",
      source: "orchestrator",
      status: "error"
    });
    expect(insertCoworkerLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "error" })
    );
  });

  it("recordProvisioningProgress uses success at 100% without explicit status", async () => {
    await recordProvisioningProgress({
      businessId: "00000000-0000-4000-8000-000000000001",
      phase: "done",
      percent: 100,
      message: "ok",
      source: "vps"
    });
    expect(insertCoworkerLog).toHaveBeenCalledWith(
      expect.objectContaining({ status: "success" })
    );
  });

  it("isBusinessRunningStatus is true for online and high_load only", () => {
    expect(isBusinessRunningStatus("online")).toBe(true);
    expect(isBusinessRunningStatus("high_load")).toBe(true);
    expect(isBusinessRunningStatus("offline")).toBe(false);
  });

  it("shouldShowProvisioningProgress hides when online with no logs", () => {
    expect(shouldShowProvisioningProgress("online", null)).toBe(false);
  });

  it("shouldShowProvisioningProgress hides when high_load with no logs", () => {
    expect(shouldShowProvisioningProgress("high_load", null)).toBe(false);
  });

  it("shouldShowProvisioningProgress hides when online and percent complete", () => {
    expect(
      shouldShowProvisioningProgress("online", {
        percent: 100,
        updatedAt: "x",
        phase: "done",
        logStatus: "success"
      })
    ).toBe(false);
  });

  it("shouldShowProvisioningProgress hides when high_load and percent complete", () => {
    expect(
      shouldShowProvisioningProgress("high_load", {
        percent: 100,
        updatedAt: "x",
        phase: "done",
        logStatus: "success"
      })
    ).toBe(false);
  });

  it("shouldShowProvisioningProgress hides when online at partial percent but log status is error", () => {
    expect(
      shouldShowProvisioningProgress("online", {
        percent: 95,
        updatedAt: "x",
        phase: "deploy_failed",
        logStatus: "error"
      })
    ).toBe(false);
  });

  it("shouldMountProvisioningWidget stays true for terminal error so owner sees failure UI", () => {
    const latest = {
      percent: 95,
      updatedAt: "x",
      phase: "deploy_failed",
      logStatus: "error" as const
    };
    expect(shouldShowProvisioningProgress("online", latest)).toBe(false);
    expect(shouldMountProvisioningWidget("online", latest)).toBe(true);
  });

  it("shouldMountProvisioningWidget delegates to shouldShowProvisioningProgress when latest is not error", () => {
    expect(shouldMountProvisioningWidget("online", null)).toBe(false);
    expect(
      shouldMountProvisioningWidget("online", {
        percent: 50,
        updatedAt: "x",
        phase: "x",
        logStatus: "thinking"
      })
    ).toBe(true);
    expect(
      shouldMountProvisioningWidget("online", {
        percent: 100,
        updatedAt: "x",
        phase: "done",
        logStatus: "success"
      })
    ).toBe(false);
    expect(shouldMountProvisioningWidget("offline", null)).toBe(true);
  });

  it("shouldShowProvisioningProgress shows when offline", () => {
    expect(shouldShowProvisioningProgress("offline", null)).toBe(true);
  });

  it("shouldShowProvisioningProgress shows when online but not complete", () => {
    expect(
      shouldShowProvisioningProgress("online", {
        percent: 50,
        updatedAt: "x",
        phase: "x",
        logStatus: "thinking"
      })
    ).toBe(true);
  });

  it("shouldShowProvisioningProgress shows when high_load but not complete", () => {
    expect(
      shouldShowProvisioningProgress("high_load", {
        percent: 50,
        updatedAt: "x",
        phase: "x",
        logStatus: "thinking"
      })
    ).toBe(true);
  });

  it("shouldShowProvisioningProgress treats missing percent as 0 for online", () => {
    const latest = {
      updatedAt: "x",
      phase: "x"
    } as unknown as import("@/lib/provisioning/progress").LatestProvisioningStatus;
    expect(shouldShowProvisioningProgress("online", latest)).toBe(true);
  });

  it("getLatestProvisioningStatus returns null when no row", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(getLatestProvisioningStatus("00000000-0000-4000-8000-000000000001")).resolves.toBeNull();
  });

  // The stuck-alert dedupe row is ops bookkeeping, not tenant progress. It is
  // written as `thinking` at whatever percent the alert path happened to know,
  // which is 0 when the latest-status lookup threw. Being the newest
  // provisioning row, it then became "the latest status" and
  // shouldShowProvisioningProgress(online, {percent: 0, thinking}) put a 0%
  // provisioning ring on a live tenant's dashboard. The retry route already
  // excludes this phase for the same reason.
  it("getLatestProvisioningStatus ignores the ops stuck-alert marker row", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      neq: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      filter: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          log_payload: { percent: 85, phase: "cloudflared" },
          created_at: "2026-01-01T00:00:00Z",
          status: "thinking"
        },
        error: null
      })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const latest = await getLatestProvisioningStatus("00000000-0000-4000-8000-000000000001");
    expect(latest?.percent).toBe(85);
    // The query itself must exclude the marker phase, otherwise the newest row
    // wins and the real progress is never seen.
    expect(db.not).toHaveBeenCalledWith(
      "log_payload->>phase",
      "eq",
      "ops_provisioning_stuck_alert_sent"
    );
  });

  it("getLatestPurchaseStatus only reads purchase_pending / purchase_completed rows", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          log_payload: { percent: 12, phase: "purchase_pending" },
          created_at: "2026-01-01T00:00:00Z"
        },
        error: null
      })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const latest = await getLatestPurchaseStatus("00000000-0000-4000-8000-000000000001");
    expect(latest).toEqual({ phase: "purchase_pending", updatedAt: "2026-01-01T00:00:00Z" });
    // The query must filter to the purchase lifecycle only: the plain
    // latest row is usually the terminal `failed` row a bad attempt wrote,
    // which would hide a still-settling order from the no-second-purchase
    // refusal.
    expect(db.in).toHaveBeenCalledWith("log_payload->>phase", [
      "purchase_pending",
      "purchase_completed"
    ]);
  });

  it("getLatestPurchaseStatus returns null when no purchase row", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(
      getLatestPurchaseStatus("00000000-0000-4000-8000-000000000001")
    ).resolves.toBeNull();
  });

  it("getLatestPurchaseStatus returns the order's first purchase_pending time, not the latest beat", async () => {
    // The pending poll re-emits purchase_pending every minute, so the
    // latest row's created_at keeps advancing; the refusal and stale-match
    // cutoffs need the order's FIRST pending time, stored on the row as
    // purchaseStartedAt. Without it the box created at purchase time falls
    // outside the stale-match window.
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          log_payload: {
            percent: 12,
            phase: "purchase_pending",
            purchaseStartedAt: "2026-01-01T00:00:00Z"
          },
          created_at: "2026-01-01T00:10:00Z"
        },
        error: null
      })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const latest = await getLatestPurchaseStatus("00000000-0000-4000-8000-000000000001");
    expect(latest).toEqual({ phase: "purchase_pending", updatedAt: "2026-01-01T00:00:00Z" });
  });

  it("getLatestPurchaseStatus falls back to created_at when the row has no purchaseStartedAt", async () => {
    // Rows written before purchaseStartedAt was stored carry no start
    // time; the latest beat is the only anchor they have.
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          log_payload: { percent: 12, phase: "purchase_pending" },
          created_at: "2026-01-01T00:10:00Z"
        },
        error: null
      })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const latest = await getLatestPurchaseStatus("00000000-0000-4000-8000-000000000001");
    expect(latest).toEqual({ phase: "purchase_pending", updatedAt: "2026-01-01T00:10:00Z" });
  });

  it("getLatestPurchaseStatus falls back to created_at when purchaseStartedAt is not a date", async () => {
    // A stored start time that does not parse is no anchor at all; the
    // latest beat is the only fallback, same as a missing start time.
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          log_payload: {
            percent: 12,
            phase: "purchase_pending",
            purchaseStartedAt: "not-a-date"
          },
          created_at: "2026-01-01T00:10:00Z"
        },
        error: null
      })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const latest = await getLatestPurchaseStatus("00000000-0000-4000-8000-000000000001");
    expect(latest).toEqual({ phase: "purchase_pending", updatedAt: "2026-01-01T00:10:00Z" });
  });

  it("getLatestPurchaseStatus returns an empty phase when the row has no phase", async () => {
    // A row with no phase string still names the order's start time when
    // it has one; the missing phase reads as empty, never undefined.
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          log_payload: {
            percent: 12,
            purchaseStartedAt: "2026-01-01T00:00:00Z"
          },
          created_at: "2026-01-01T00:10:00Z"
        },
        error: null
      })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const latest = await getLatestPurchaseStatus("00000000-0000-4000-8000-000000000001");
    expect(latest).toEqual({ phase: "", updatedAt: "2026-01-01T00:00:00Z" });
  });

  it("getLatestPurchaseStatus throws on db error", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: { message: "db fail" } })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(
      getLatestPurchaseStatus("00000000-0000-4000-8000-000000000001")
    ).rejects.toThrow(/getLatestPurchaseStatus: db fail/);
  });

  it("getLatestPurchaseStatus returns null when the latest row has no payload", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: { log_payload: null, created_at: "2026-01-01T00:00:00Z" },
        error: null
      })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(
      getLatestPurchaseStatus("00000000-0000-4000-8000-000000000001")
    ).resolves.toBeNull();
  });

  it("recordProvisioningProgress stores detail on the row", async () => {
    await recordProvisioningProgress({
      businessId: "00000000-0000-4000-8000-000000000001",
      phase: "purchase_pending",
      percent: 12,
      message: "m",
      source: "orchestrator",
      detail: { orderId: "o1", purchaseStartedAt: "2026-01-01T00:00:00Z" }
    });
    expect(insertCoworkerLog).toHaveBeenCalledWith(
      expect.objectContaining({
        log_payload: expect.objectContaining({
          phase: "purchase_pending",
          orderId: "o1",
          purchaseStartedAt: "2026-01-01T00:00:00Z"
        })
      })
    );
  });

  it("getLatestProvisioningStatus throws on db error", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: { message: "db fail" } })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(getLatestProvisioningStatus("00000000-0000-4000-8000-000000000001")).rejects.toThrow(
      "getLatestProvisioningStatus"
    );
  });

  it("getLatestProvisioningStatus coerces invalid percent and phase", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          log_payload: {
            phase: 123,
            percent: "nope",
            message: "m",
            source: "vps"
          },
          created_at: "2026-01-01T00:00:00Z",
          status: "thinking"
        },
        error: null
      })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const s = await getLatestProvisioningStatus("00000000-0000-4000-8000-000000000001");
    expect(s?.percent).toBe(0);
    expect(s?.phase).toBe("");
    expect(s?.logStatus).toBe("thinking");
  });

  it("getLatestProvisioningStatus maps payload", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          log_payload: {
            phase: "p",
            percent: 42,
            message: "m",
            source: "vps"
          },
          created_at: "2026-06-01T12:00:00Z",
          status: "success"
        },
        error: null
      })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const s = await getLatestProvisioningStatus("00000000-0000-4000-8000-000000000001");
    expect(s).toEqual({
      percent: 42,
      updatedAt: "2026-06-01T12:00:00Z",
      phase: "p",
      logStatus: "success"
    });
  });

  it("getLatestProvisioningStatus maps error row status", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          log_payload: {
            phase: "deploy_failed",
            percent: 95,
            message: "x",
            source: "orchestrator"
          },
          created_at: "2026-06-01T12:00:00Z",
          status: "error"
        },
        error: null
      })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const s = await getLatestProvisioningStatus("00000000-0000-4000-8000-000000000001");
    expect(s?.logStatus).toBe("error");
    expect(s?.percent).toBe(95);
  });

  it("getLatestProvisioningStatus maps urgent_alert row status", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          log_payload: {
            phase: "p",
            percent: 10,
            message: "m",
            source: "vps"
          },
          created_at: "2026-06-01T12:00:00Z",
          status: "urgent_alert"
        },
        error: null
      })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const s = await getLatestProvisioningStatus("00000000-0000-4000-8000-000000000001");
    expect(s?.logStatus).toBe("urgent_alert");
  });

  it("getLatestProvisioningStatus normalizes unknown row status to thinking", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          log_payload: {
            phase: "p",
            percent: 1,
            message: "m",
            source: "vps"
          },
          created_at: "2026-01-01T00:00:00Z",
          status: "unexpected_value"
        },
        error: null
      })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const s = await getLatestProvisioningStatus("00000000-0000-4000-8000-000000000001");
    expect(s?.logStatus).toBe("thinking");
  });

  it("getLatestProvisioningStatus treats omitted status as thinking", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          log_payload: {
            phase: "p",
            percent: 2,
            message: "m",
            source: "vps"
          },
          created_at: "2026-01-01T00:00:00Z"
        },
        error: null
      })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const s = await getLatestProvisioningStatus("00000000-0000-4000-8000-000000000001");
    expect(s?.logStatus).toBe("thinking");
  });

  it("getProvisioningLogs returns rows", async () => {
    const row = {
      id: "l1",
      business_id: "00000000-0000-4000-8000-000000000001",
      task_type: "provisioning",
      status: "thinking",
      log_payload: {},
      created_at: "2026-01-01T00:00:00Z"
    };
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({ data: [row], error: null })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const logs = await getProvisioningLogs("00000000-0000-4000-8000-000000000001", 10);
    expect(logs).toEqual([row]);
  });

  it("getProvisioningLogs returns empty when data is null without error", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({ data: null, error: null })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(getProvisioningLogs("00000000-0000-4000-8000-000000000001")).resolves.toEqual([]);
  });

  it("getProvisioningLogs throws on error", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({ data: null, error: { message: "e" } })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(getProvisioningLogs("00000000-0000-4000-8000-000000000001")).rejects.toThrow(
      "getProvisioningLogs"
    );
  });

  it("hasPriorOpsNewSignupAlert is true when the alert-sent row exists", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      filter: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: { id: "log-1" }, error: null })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(
      hasPriorOpsNewSignupAlert("00000000-0000-4000-8000-000000000001")
    ).resolves.toBe(true);
    expect(db.filter).toHaveBeenCalledWith(
      "log_payload->>phase",
      "eq",
      "ops_new_signup_alert_sent"
    );
  });

  it("hasPriorOpsNewSignupAlert is false when no alert-sent row exists", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      filter: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(
      hasPriorOpsNewSignupAlert("00000000-0000-4000-8000-000000000001")
    ).resolves.toBe(false);
  });

  it("hasPriorOpsNewSignupAlert throws on db error", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      filter: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: { message: "db down" } })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(
      hasPriorOpsNewSignupAlert("00000000-0000-4000-8000-000000000001")
    ).rejects.toThrow("hasPriorOpsNewSignupAlert");
  });

  it("hasPriorOpsProvisioningStuckAlert is true when the alert-sent row exists", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      filter: vi.fn().mockReturnThis(),
      gte: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: { id: "log-1" }, error: null })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(
      hasPriorOpsProvisioningStuckAlert("00000000-0000-4000-8000-000000000001")
    ).resolves.toBe(true);
    expect(db.filter).toHaveBeenCalledWith(
      "log_payload->>phase",
      "eq",
      "ops_provisioning_stuck_alert_sent"
    );
  });

  // The dedupe was lifetime-scoped, copied from hasPriorOpsNewSignupAlert
  // where once-per-business is correct. For stuck alerts it meant ops was
  // told about the FIRST incident a tenant ever had and never again, so a
  // later real freeze (dual-assigned box, both billing) went unannounced.
  it("hasPriorOpsProvisioningStuckAlert only looks back over the recent window", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      gte: vi.fn().mockReturnThis(),
      filter: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await hasPriorOpsProvisioningStuckAlert("00000000-0000-4000-8000-000000000001");

    expect(db.gte).toHaveBeenCalledWith("created_at", expect.any(String));
    const since = Date.parse(vi.mocked(db.gte).mock.calls[0][1] as string);
    const windowMs = Date.now() - since;
    // Long enough to cover one incident (route budget plus watchdog retries),
    // far short of a tenant's lifetime.
    expect(windowMs).toBeGreaterThan(60 * 60 * 1000);
    expect(windowMs).toBeLessThan(48 * 60 * 60 * 1000);
  });

  it("hasPriorOpsProvisioningStuckAlert is false when no alert-sent row exists", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      filter: vi.fn().mockReturnThis(),
      gte: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(
      hasPriorOpsProvisioningStuckAlert("00000000-0000-4000-8000-000000000001")
    ).resolves.toBe(false);
  });

  it("hasPriorOpsProvisioningStuckAlert throws on db error", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      filter: vi.fn().mockReturnThis(),
      gte: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: { message: "db down" } })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(
      hasPriorOpsProvisioningStuckAlert("00000000-0000-4000-8000-000000000001")
    ).rejects.toThrow("hasPriorOpsProvisioningStuckAlert");
  });

  it("hasPriorSuccessfulProvision is true when a complete success row exists", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      filter: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: { id: "log-complete" }, error: null })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(
      hasPriorSuccessfulProvision("00000000-0000-4000-8000-000000000001")
    ).resolves.toBe(true);
    expect(db.filter).toHaveBeenCalledWith("log_payload->>phase", "eq", "complete");
  });

  it("hasPriorSuccessfulProvision throws on db error", async () => {
    const db = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      filter: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: { message: "db down" } })
    };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    await expect(
      hasPriorSuccessfulProvision("00000000-0000-4000-8000-000000000001")
    ).rejects.toThrow("hasPriorSuccessfulProvision");
  });
});

describe("listUnresolvedPurchasesAtSize", () => {
  const WINDOW = {
    vpsSize: "kvm1" as const,
    windowStartMs: Date.parse("2026-11-27T12:00:00Z"),
    windowEndMs: Date.parse("2026-11-27T12:20:00Z"),
    excludeBusinessId: "biz-us"
  };

  /** PostgREST-style chainable builder that awaits to { data, error }. */
  function thenableBuilder(result: { data: unknown; error: unknown }) {
    const builder = {
      select: vi.fn(),
      eq: vi.fn(),
      in: vi.fn(),
      gte: vi.fn(),
      order: vi.fn(),
      limit: vi.fn(),
      then: (resolve: (value: unknown) => void) => {
        resolve(result);
      }
    };
    for (const key of ["select", "eq", "in", "gte", "order", "limit"] as const) {
      builder[key].mockReturnValue(builder);
    }
    return builder;
  }

  function mockDb(
    logRows: unknown[],
    bizRows: unknown[],
    logError: unknown = null,
    bizError: unknown = null
  ) {
    const logs = thenableBuilder({ data: logRows, error: logError });
    const biz = thenableBuilder({ data: bizRows, error: bizError });
    const db = { from: vi.fn((table: string) => (table === "businesses" ? biz : logs)) };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    return { logs, biz, db };
  }

  function pendingRow(businessId: string, startedAt: string, createdAt = startedAt) {
    return {
      business_id: businessId,
      log_payload: { phase: "purchase_pending", purchaseStartedAt: startedAt },
      created_at: createdAt
    };
  }

  function completedRow(businessId: string, createdAt: string) {
    return {
      business_id: businessId,
      log_payload: { phase: "purchase_completed" },
      created_at: createdAt
    };
  }

  it("returns another business with a pending row at the same size in the window", async () => {
    mockDb(
      [pendingRow("biz-other", "2026-11-27T12:05:00Z")],
      [{ id: "biz-other", tier: "starter", vps_size: null }]
    );
    const result = await listUnresolvedPurchasesAtSize(WINDOW);
    expect(result).toEqual([
      { businessId: "biz-other", purchaseStartedAtMs: Date.parse("2026-11-27T12:05:00Z") }
    ]);
  });

  it("only reads purchase lifecycle rows from the window start", async () => {
    const { logs } = mockDb(
      [pendingRow("biz-other", "2026-11-27T12:05:00Z")],
      [{ id: "biz-other", tier: "starter", vps_size: null }]
    );
    await listUnresolvedPurchasesAtSize(WINDOW);
    expect(logs.in).toHaveBeenCalledWith("log_payload->>phase", [
      "purchase_pending",
      "purchase_completed"
    ]);
    expect(logs.gte).toHaveBeenCalledWith(
      "created_at",
      new Date(WINDOW.windowStartMs).toISOString()
    );
  });

  it("excludes our own business and skips the businesses lookup when nothing is left", async () => {
    const { db } = mockDb([pendingRow("biz-us", "2026-11-27T12:05:00Z")], []);
    const result = await listUnresolvedPurchasesAtSize(WINDOW);
    expect(result).toEqual([]);
    expect(db.from).not.toHaveBeenCalledWith("businesses");
  });

  it("excludes a business whose latest row is purchase_completed", async () => {
    mockDb(
      [
        completedRow("biz-other", "2026-11-27T12:06:00Z"),
        pendingRow("biz-other", "2026-11-27T12:05:00Z")
      ],
      [{ id: "biz-other", tier: "starter", vps_size: null }]
    );
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).resolves.toEqual([]);
  });

  it("excludes a different size", async () => {
    mockDb(
      [pendingRow("biz-other", "2026-11-27T12:05:00Z")],
      [{ id: "biz-other", tier: "standard", vps_size: null }]
    );
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).resolves.toEqual([]);
  });

  it("excludes a purchase started outside the window", async () => {
    mockDb(
      [pendingRow("biz-other", "2026-11-27T11:00:00Z")],
      [{ id: "biz-other", tier: "starter", vps_size: null }]
    );
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).resolves.toEqual([]);
  });

  it("includes a business whose size cannot be resolved (fail closed)", async () => {
    // No business row at all: its box cannot be ruled out as a
    // different size, so it counts.
    mockDb([pendingRow("biz-other", "2026-11-27T12:05:00Z")], []);
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).resolves.toEqual([
      { businessId: "biz-other", purchaseStartedAtMs: Date.parse("2026-11-27T12:05:00Z") }
    ]);
    // A corrupt tier likewise cannot be mapped, so it counts too.
    mockDb(
      [pendingRow("biz-other", "2026-11-27T12:05:00Z")],
      [{ id: "biz-other", tier: "weird", vps_size: null }]
    );
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).resolves.toEqual([
      { businessId: "biz-other", purchaseStartedAtMs: Date.parse("2026-11-27T12:05:00Z") }
    ]);
  });

  it("falls back to created_at when purchaseStartedAt is missing", async () => {
    mockDb(
      [
        {
          business_id: "biz-other",
          log_payload: { phase: "purchase_pending" },
          created_at: "2026-11-27T12:05:00Z"
        }
      ],
      [{ id: "biz-other", tier: "starter", vps_size: null }]
    );
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).resolves.toEqual([
      { businessId: "biz-other", purchaseStartedAtMs: Date.parse("2026-11-27T12:05:00Z") }
    ]);
  });

  it("throws when the logs read fails", async () => {
    mockDb([], [], { message: "logs down" });
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).rejects.toThrow(
      "listUnresolvedPurchasesAtSize"
    );
  });

  it("throws when the businesses read fails", async () => {
    mockDb([pendingRow("biz-other", "2026-11-27T12:05:00Z")], [], null, {
      message: "businesses down"
    });
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).rejects.toThrow(
      "listUnresolvedPurchasesAtSize"
    );
  });

  it("skips rows with a non-string business id", async () => {
    mockDb(
      [
        { business_id: 42, log_payload: { phase: "purchase_pending" }, created_at: "2026-11-27T12:05:00Z" },
        pendingRow("biz-other", "2026-11-27T12:05:00Z")
      ],
      [{ id: "biz-other", tier: "starter", vps_size: null }]
    );
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).resolves.toEqual([
      { businessId: "biz-other", purchaseStartedAtMs: Date.parse("2026-11-27T12:05:00Z") }
    ]);
  });

  it("falls back to created_at when purchaseStartedAt is unparsable", async () => {
    mockDb(
      [
        {
          business_id: "biz-other",
          log_payload: { phase: "purchase_pending", purchaseStartedAt: "not-a-date" },
          created_at: "2026-11-27T12:05:00Z"
        }
      ],
      [{ id: "biz-other", tier: "starter", vps_size: null }]
    );
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).resolves.toEqual([
      { businessId: "biz-other", purchaseStartedAtMs: Date.parse("2026-11-27T12:05:00Z") }
    ]);
  });

  it("returns [] when the logs read returns no rows", async () => {
    // PostgREST returns data null (not []) when nothing matches: the
    // nullish fallback must hold, not crash on iterating null.
    mockDb(null as unknown as unknown[], []);
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).resolves.toEqual([]);
  });

  it("excludes a row whose payload carries no phase", async () => {
    // A row with no phase string is not a purchase lifecycle row: the
    // phase falls back to "" and the window filter drops it.
    mockDb(
      [
        {
          business_id: "biz-other",
          log_payload: {},
          created_at: "2026-11-27T12:05:00Z"
        }
      ],
      [{ id: "biz-other", tier: "starter", vps_size: null }]
    );
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).resolves.toEqual([]);
  });

  it("excludes a row with no purchaseStartedAt and no usable created_at", async () => {
    // Neither timestamp parses, so startedAtMs is NaN and the finite
    // check drops the row instead of counting a purchase it cannot date.
    mockDb(
      [
        {
          business_id: "biz-other",
          log_payload: { phase: "purchase_pending" },
          created_at: 123
        }
      ],
      [{ id: "biz-other", tier: "starter", vps_size: null }]
    );
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).resolves.toEqual([]);
  });

  it("includes the business when the businesses read returns no rows", async () => {
    // PostgREST returns data null (not []) when nothing matches: the
    // nullish fallback must hold, and with no size row the business
    // counts (fail closed) instead of being silently dropped.
    mockDb(
      [pendingRow("biz-other", "2026-11-27T12:05:00Z")],
      null as unknown as unknown[]
    );
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).resolves.toEqual([
      { businessId: "biz-other", purchaseStartedAtMs: Date.parse("2026-11-27T12:05:00Z") }
    ]);
  });

  it("skips a business row whose id is not a string (fail closed)", async () => {
    // A malformed businesses row cannot be mapped to a size, so its
    // business counts (fail closed) instead of being silently dropped.
    mockDb(
      [pendingRow("biz-other", "2026-11-27T12:05:00Z")],
      [{ id: 42, tier: "starter", vps_size: null }]
    );
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).resolves.toEqual([
      { businessId: "biz-other", purchaseStartedAtMs: Date.parse("2026-11-27T12:05:00Z") }
    ]);
  });

  it("excludes a business whose pinned size differs", async () => {
    // vps_size is a string pin: starter pinned to kvm2 resolves to kvm2,
    // not this window's kvm1, so the business is not unresolved at kvm1.
    mockDb(
      [pendingRow("biz-other", "2026-11-27T12:05:00Z")],
      [{ id: "biz-other", tier: "starter", vps_size: "kvm2" }]
    );
    await expect(listUnresolvedPurchasesAtSize(WINDOW)).resolves.toEqual([]);
  });
});

describe("getLatestMigrationStatus", () => {
  const BIZ = "00000000-0000-4000-8000-000000000001";

  function migrationDb(maybeSingleResult: unknown) {
    return {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      like: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue(maybeSingleResult)
    };
  }

  it("returns the newest migration row with phase fields stripped from the detail bag", async () => {
    const db = migrationDb({
      data: {
        log_payload: {
          phase: "migration_deploy",
          percent: 25,
          message: "deploy complete",
          source: "vps",
          newVmId: 1900001,
          oldVmId: 1800985
        },
        created_at: "2026-07-20T12:00:00.000Z",
        status: "success"
      },
      error: null
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const latest = await getLatestMigrationStatus(BIZ);
    expect(latest).toEqual({
      phase: "migration_deploy",
      percent: 25,
      updatedAt: "2026-07-20T12:00:00.000Z",
      logStatus: "success",
      detail: { newVmId: 1900001, oldVmId: 1800985 }
    });
    // The query itself must scope to migration rows for this business, newest first.
    expect(db.eq).toHaveBeenCalledWith("business_id", BIZ);
    expect(db.eq).toHaveBeenCalledWith("task_type", "provisioning");
    expect(db.like).toHaveBeenCalledWith("log_payload->>phase", "migration_%");
    expect(db.order).toHaveBeenCalledWith("created_at", { ascending: false });
    expect(db.limit).toHaveBeenCalledWith(1);
  });

  it("returns null when there is no migration row, or the row has no payload", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      migrationDb({ data: null, error: null }) as never
    );
    await expect(getLatestMigrationStatus(BIZ)).resolves.toBeNull();

    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      migrationDb({
        data: { log_payload: null, created_at: "2026-07-20T12:00:00.000Z", status: "thinking" },
        error: null
      }) as never
    );
    await expect(getLatestMigrationStatus(BIZ)).resolves.toBeNull();
  });

  it("throws on db error", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      migrationDb({ data: null, error: { message: "db fail" } }) as never
    );
    await expect(getLatestMigrationStatus(BIZ)).rejects.toThrow("getLatestMigrationStatus: db fail");
  });

  it("coerces a non-string phase and a non-number percent", async () => {
    const db = migrationDb({
      data: {
        log_payload: {
          phase: 42,
          percent: "high",
          message: "deploy complete",
          source: "vps",
          newVmId: 1900001
        },
        created_at: "2026-07-20T12:00:00.000Z",
        status: "thinking"
      },
      error: null
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);

    const latest = await getLatestMigrationStatus(BIZ);
    expect(latest).toEqual({
      phase: "",
      percent: 0,
      updatedAt: "2026-07-20T12:00:00.000Z",
      logStatus: "thinking",
      detail: { newVmId: 1900001 }
    });
  });
});
