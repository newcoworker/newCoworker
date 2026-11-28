import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({
  assertCronAuth: vi.fn()
}));
vi.mock("@/lib/db/businesses", () => ({
  listBusinessesWithRetention: vi.fn()
}));
vi.mock("@/lib/privacy/retention", () => ({
  pruneExpiredContent: vi.fn()
}));
vi.mock("@/lib/memory/kg-events", () => ({
  pruneKgRetrievalEvents: vi.fn(async () => 0)
}));
vi.mock("@/lib/marketing/ai-traffic", () => ({
  pruneAiTrafficEvents: vi.fn(async () => 0)
}));
vi.mock("@/lib/calendar-tools/booking-slot-sms", () => ({
  pruneBookingSlotChoice: vi.fn(async () => 0)
}));
const sweepRows = vi.hoisted(() => ({ inserts: [] as unknown[], updates: [] as unknown[] }));

/**
 * The sweep-run recorder's Supabase chain, shared by the module mock and
 * the per-test clients below: the start insert returns the new row's id,
 * so the finish UPDATES that row instead of inserting a second one.
 */
function sweepRunChain(table: string) {
  return {
    insert: (row: unknown) => {
      sweepRows.inserts.push({ table, row });
      return {
        select: () => ({
          single: async () => ({ data: { id: sweepRows.inserts.length }, error: null })
        })
      };
    },
    update: (row: unknown) => {
      sweepRows.updates.push({ table, row });
      return { eq: async () => ({ error: null }) };
    },
    delete: () => ({ eq: async () => ({ error: null }) })
  };
}

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => ({
    storage: { from: () => ({}) },
    from: (table: string) => sweepRunChain(table)
  }))
}));
vi.mock("@/lib/email/emailed-screenshot-copy", () => ({
  loadLiveReferencedScreenshotPaths: vi.fn(async () => ({
    paths: new Set(),
    excludedBusinessIds: [],
    complete: true
  })),
  emailedScreenshotBackfillFinished: vi.fn(async () => true),
  MAX_SCREENSHOT_COPY_CALLS_PER_RUN: 1200,
  runEmailedScreenshotBackfill: vi.fn(async () => ({
    copied: 0,
    unchanged: 0,
    refused: 0,
    missing: 0,
    failed: 0,
    remaining: 0,
    completed: true,
    excludedBusinessIds: []
  })),
  updateBoxEmailedScreenshotAttachments: vi.fn(),
  writeEmailedScreenshotAttachments: vi.fn()
}));
vi.mock("@/lib/ai-flows/screenshot-retention", () => ({
  AIFLOW_SCREENSHOT_RETENTION_DAYS: 90,
  pruneAiFlowScreenshots: vi.fn(async () => ({
    deleted: 0,
    kept: 0,
    businessesVisited: 0,
    nextPrefix: null,
    capped: false,
    errors: []
  })),
  tryAcquireScreenshotSweepLease: vi.fn(async () => true),
  releaseScreenshotSweepLease: vi.fn(async () => {}),
  saveScreenshotSweepCursor: vi.fn(async () => true)
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import { POST } from "@/app/api/internal/data-retention-sweep/route";
import { logger } from "@/lib/logger";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { assertCronAuth } from "@/lib/cron-auth";
import { listBusinessesWithRetention } from "@/lib/db/businesses";
import { pruneExpiredContent } from "@/lib/privacy/retention";
import { pruneKgRetrievalEvents } from "@/lib/memory/kg-events";
import { pruneAiTrafficEvents } from "@/lib/marketing/ai-traffic";
import { pruneBookingSlotChoice } from "@/lib/calendar-tools/booking-slot-sms";
import {
  pruneAiFlowScreenshots,
  releaseScreenshotSweepLease,
  saveScreenshotSweepCursor,
  tryAcquireScreenshotSweepLease
} from "@/lib/ai-flows/screenshot-retention";
import {
  emailedScreenshotBackfillFinished,
  loadLiveReferencedScreenshotPaths,
  MAX_SCREENSHOT_COPY_CALLS_PER_RUN,
  runEmailedScreenshotBackfill
} from "@/lib/email/emailed-screenshot-copy";

function makeRequest(): Request {
  return new Request("http://localhost/api/internal/data-retention-sweep", {
    method: "POST",
    headers: { Authorization: "Bearer secret" }
  });
}

function sweepDb() {
  return {
    storage: { from: () => ({}) },
    from: (table: string) => sweepRunChain(table)
  };
}

describe("api/internal/data-retention-sweep route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sweepRows.inserts.length = 0;
    sweepRows.updates.length = 0;
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(createSupabaseServiceClient).mockImplementation(async () => sweepDb() as never);
  });

  it("rejects bad cron bearers", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(makeRequest());
    expect(res.status).toBe(403);
  });

  it("prunes every configured tenant and sums the counts", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([
      { id: "biz-1", data_retention_days: 90 },
      { id: "biz-2", data_retention_days: 30 }
    ]);
    vi.mocked(pruneExpiredContent).mockResolvedValue({
      businessId: "x",
      retentionDays: 90,
      cutoffIso: "c",
      tables: [
        { table: "email_log", central: 2, box: 1 },
        { table: "sms_outbound_log", central: 3, box: null }
      ]
    });
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toMatchObject({
      targets: 2,
      pruned: 2,
      centralRows: 10,
      boxRows: 2,
      errors: []
    });
    expect(pruneExpiredContent).toHaveBeenCalledWith("biz-1", 90);
    expect(pruneExpiredContent).toHaveBeenCalledWith("biz-2", 30);
  });

  it("captures per-tenant failures and continues", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([
      { id: "biz-1", data_retention_days: 90 },
      { id: "biz-2", data_retention_days: 30 }
    ]);
    vi.mocked(pruneExpiredContent)
      .mockRejectedValueOnce(new Error("box down"))
      .mockResolvedValueOnce({
        businessId: "biz-2",
        retentionDays: 30,
        cutoffIso: "c",
        tables: [{ table: "email_log", central: 1, box: 0 }]
      });
    const res = await POST(makeRequest());
    const json = await res.json();
    expect(json.data.pruned).toBe(1);
    expect(json.data.errors).toEqual([{ businessId: "biz-1", message: "box down" }]);
  });

  it("prunes the KG comparison ledger on its fixed window and reports the count", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(pruneKgRetrievalEvents).mockResolvedValue(42);
    const res = await POST(makeRequest());
    const json = await res.json();
    expect(json.data.kgEventsPruned).toBe(42);
    expect(pruneKgRetrievalEvents).toHaveBeenCalledTimes(1);
  });

  it("captures a KG-ledger prune failure without failing the sweep (non-Error too)", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(pruneKgRetrievalEvents).mockRejectedValueOnce(new Error("locked"));
    const res = await POST(makeRequest());
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.kgEventsPruned).toBe(0);
    expect(json.data.errors).toEqual([
      { businessId: "platform:kg_retrieval_events", message: "locked" }
    ]);

    vi.mocked(pruneKgRetrievalEvents).mockRejectedValueOnce("string failure");
    const res2 = await POST(makeRequest());
    const json2 = await res2.json();
    expect(json2.data.errors[0].message).toBe("string failure");
  });

  it("prunes the AI-traffic ledger on its fixed window and reports the count", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(pruneAiTrafficEvents).mockResolvedValue(7);
    const res = await POST(makeRequest());
    const json = await res.json();
    expect(json.data.aiTrafficPruned).toBe(7);
    expect(pruneAiTrafficEvents).toHaveBeenCalledTimes(1);
  });

  it("captures an AI-traffic prune failure without failing the sweep (non-Error too)", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(pruneAiTrafficEvents).mockRejectedValueOnce(new Error("locked"));
    const res = await POST(makeRequest());
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.aiTrafficPruned).toBe(0);
    expect(json.data.errors).toEqual([
      { businessId: "platform:ai_traffic_events", message: "locked" }
    ]);

    vi.mocked(pruneAiTrafficEvents).mockRejectedValueOnce("string failure");
    const json2 = await (await POST(makeRequest())).json();
    expect(json2.data.errors[0].message).toBe("string failure");
  });

  it("prunes booking slot logs on a fixed seven-day window and reports the count", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(pruneBookingSlotChoice).mockResolvedValue(3);
    const res = await POST(makeRequest());
    const json = await res.json();
    expect(json.data.bookingSlotChoicePruned).toBe(3);
    expect(pruneBookingSlotChoice).toHaveBeenCalledTimes(1);
  });

  it("captures a booking slot prune failure without failing the sweep (non-Error too)", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(pruneBookingSlotChoice).mockRejectedValueOnce(new Error("locked"));
    const json = await (await POST(makeRequest())).json();
    expect(json.data.bookingSlotChoicePruned).toBe(0);
    expect(json.data.errors).toEqual([
      { businessId: "platform:booking_slot_choice", message: "locked" }
    ]);
    vi.mocked(pruneBookingSlotChoice).mockRejectedValueOnce("string failure");
    const json2 = await (await POST(makeRequest())).json();
    expect(json2.data.errors[0].message).toBe("string failure");
  });

  it("prunes aiflow screenshots on the fixed 90-day window and reports the counts", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(pruneAiFlowScreenshots).mockResolvedValueOnce({
      deleted: 4,
      kept: 2,
      businessesVisited: 3,
      nextPrefix: "biz-9",
      capped: true,
      errors: []
    });
    const res = await POST(makeRequest());
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.screenshotsDeleted).toBe(4);
    expect(json.data.screenshotsKept).toBe(2);
    expect(json.data.screenshotsBusinesses).toBe(3);
    expect(json.data.screenshotsNextPrefix).toBe("biz-9");
    expect(json.data.screenshotsCapped).toBe(true);
    expect(json.data.screenshotsRetentionDays).toBe(90);
    expect(json.data.screenshotsBackfillRefused).toBe(0);
    expect(runEmailedScreenshotBackfill).toHaveBeenCalledWith(
      expect.objectContaining({
        maxPages: 4,
        maxCopyCalls: MAX_SCREENSHOT_COPY_CALLS_PER_RUN
      })
    );
    expect(pruneAiFlowScreenshots).toHaveBeenCalledTimes(1);
    expect(loadLiveReferencedScreenshotPaths).toHaveBeenCalledTimes(1);
    expect(typeof vi.mocked(loadLiveReferencedScreenshotPaths).mock.calls[0][0]).toBe("function");
    const opts = vi.mocked(pruneAiFlowScreenshots).mock.calls[0][0];
    expect(opts?.retainPaths).toEqual(new Set());
    expect(releaseScreenshotSweepLease).toHaveBeenCalledTimes(1);
    expect(typeof opts?.deadlineAt).toBe("number");
    const startedAt = (opts?.deadlineAt ?? 0) - 110_000;
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(0);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("does not delete screenshots when the email reference scan does not finish", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(loadLiveReferencedScreenshotPaths).mockResolvedValueOnce({
      paths: new Set(),
      excludedBusinessIds: [],
      complete: false
    });
    const res = await POST(makeRequest());
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.screenshotsDeleted).toBe(0);
    expect(pruneAiFlowScreenshots).not.toHaveBeenCalled();
    expect(json.data.errors).toEqual([
      {
        businessId: "aiflow-screenshots",
        message: "email reference scan did not finish; no screenshots deleted"
      }
    ]);
  });

  it("passes the live email reference set into the screenshot prune", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    const linked = new Set(["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/run/step-1.jpg"]);
    vi.mocked(loadLiveReferencedScreenshotPaths).mockResolvedValueOnce({
      paths: linked,
      excludedBusinessIds: ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"],
      complete: true
    });
    await POST(makeRequest());
    expect(vi.mocked(pruneAiFlowScreenshots).mock.calls[0][0]?.retainPaths).toBe(linked);
    expect(vi.mocked(pruneAiFlowScreenshots).mock.calls[0][0]?.excludeBusinessIds).toEqual(
      new Set(["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"])
    );
  });

  it("deletes nothing until the emailed screenshot backfill marker exists", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(emailedScreenshotBackfillFinished).mockResolvedValueOnce(false);
    const json = await (await POST(makeRequest())).json();
    expect(pruneAiFlowScreenshots).not.toHaveBeenCalled();
    expect(loadLiveReferencedScreenshotPaths).not.toHaveBeenCalled();
    expect(json.data.screenshotsDeleted).toBe(0);
    expect(json.data.screenshotsNextPrefix).toBeNull();
    expect(runEmailedScreenshotBackfill).toHaveBeenCalled();
    expect(saveScreenshotSweepCursor).not.toHaveBeenCalled();
    expect(json.data.errors).toEqual([
      {
        businessId: "aiflow-screenshots",
        message: "emailed screenshot backfill has not finished; no screenshots deleted"
      }
    ]);
    expect(releaseScreenshotSweepLease).toHaveBeenCalledTimes(1);
    // One run writes ONE row: the start insert (ok:false, "no finish
    // recorded") and the finish UPDATE that replaces it with the outcome.
    expect(sweepRows.inserts).toEqual([
      expect.objectContaining({
        table: "cron_sweep_runs",
        row: expect.objectContaining({
          sweep: "data-retention-sweep",
          ok: false,
          errors: ["run started; no finish recorded (killed before the finish write)"]
        })
      })
    ]);
    expect(sweepRows.updates).toEqual([
      expect.objectContaining({
        table: "cron_sweep_runs",
        row: expect.objectContaining({ sweep: "data-retention-sweep", ok: true })
      })
    ]);
  });

  it("reports refused screenshot paths on the sweep result", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(runEmailedScreenshotBackfill).mockResolvedValueOnce({
      copied: 0,
      unchanged: 0,
      refused: 2,
      missing: 0,
      failed: 0,
      remaining: 0,
      completed: true,
      excludedBusinessIds: []
    });
    const json = await (await POST(makeRequest())).json();
    expect(json.data.screenshotsBackfillRefused).toBe(2);
    expect(logger.warn).toHaveBeenCalledWith(
      "emailed screenshot copy refused paths outside the business",
      { refused: 2 }
    );
  });

  it("does not delete or write a cursor when the sweep lease is held", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(tryAcquireScreenshotSweepLease).mockResolvedValueOnce(false);
    const json = await (await POST(makeRequest())).json();
    expect(pruneAiFlowScreenshots).not.toHaveBeenCalled();
    expect(runEmailedScreenshotBackfill).not.toHaveBeenCalled();
    expect(saveScreenshotSweepCursor).not.toHaveBeenCalled();
    expect(json.data.screenshotsDeleted).toBe(0);
    expect(json.data.screenshotsNextPrefix).toBeNull();
    expect(releaseScreenshotSweepLease).not.toHaveBeenCalled();
    expect(json.data.errors[0].message).toBe("sweep lease held; no screenshots deleted");
    // One run writes ONE row: the start insert (ok:false, "no finish
    // recorded") and the finish UPDATE that replaces it with the outcome.
    expect(sweepRows.inserts).toEqual([
      expect.objectContaining({
        table: "cron_sweep_runs",
        row: expect.objectContaining({
          sweep: "data-retention-sweep",
          ok: false,
          errors: ["run started; no finish recorded (killed before the finish write)"]
        })
      })
    ]);
    expect(sweepRows.updates).toEqual([
      expect.objectContaining({
        table: "cron_sweep_runs",
        row: expect.objectContaining({ sweep: "data-retention-sweep", ok: true })
      })
    ]);
  });

  it("does not save the cursor when this run no longer holds the lease", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(pruneAiFlowScreenshots).mockResolvedValueOnce({
      deleted: 1,
      kept: 0,
      businessesVisited: 1,
      nextPrefix: "biz/run",
      capped: true,
      errors: []
    });
    vi.mocked(saveScreenshotSweepCursor).mockResolvedValueOnce(false);
    const json = await (await POST(makeRequest())).json();
    expect(saveScreenshotSweepCursor).toHaveBeenCalledWith(expect.any(String), "biz/run");
    expect(json.data.errors).toContainEqual({
      businessId: "aiflow-screenshots",
      message: "screenshot cursor not saved; lease no longer held"
    });
    const saveOrder = vi.mocked(saveScreenshotSweepCursor).mock.invocationCallOrder[0];
    const releaseOrder = vi.mocked(releaseScreenshotSweepLease).mock.invocationCallOrder[0];
    expect(saveOrder).toBeLessThan(releaseOrder);
  });

  it("records an email reference scan throw without deleting screenshots", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(loadLiveReferencedScreenshotPaths).mockRejectedValueOnce(new Error("scan down"));
    const json = await (await POST(makeRequest())).json();
    expect(json.data.screenshotsDeleted).toBe(0);
    expect(pruneAiFlowScreenshots).not.toHaveBeenCalled();
    expect(json.data.errors).toEqual([
      { businessId: "aiflow-screenshots", message: "scan down" }
    ]);
    expect(releaseScreenshotSweepLease).toHaveBeenCalledTimes(1);
    // One run writes ONE row: the start insert (ok:false, "no finish
    // recorded") and the finish UPDATE that replaces it with the outcome.
    expect(sweepRows.inserts).toEqual([
      expect.objectContaining({
        table: "cron_sweep_runs",
        row: expect.objectContaining({
          sweep: "data-retention-sweep",
          ok: false,
          errors: ["run started; no finish recorded (killed before the finish write)"]
        })
      })
    ]);
    expect(sweepRows.updates).toEqual([
      expect.objectContaining({
        table: "cron_sweep_runs",
        row: expect.objectContaining({ sweep: "data-retention-sweep", ok: true })
      })
    ]);
  });

  it("releases the lease and records the sweep when a copy download times out", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(createSupabaseServiceClient).mockImplementation(async () => ({
      storage: {
        from: () => ({
          download: (_path: string, _options: unknown, parameters?: { signal?: AbortSignal }) =>
            new Promise((_resolve, reject) => {
              const signal = parameters?.signal;
              if (!signal) {
                reject(new Error("missing abort signal"));
                return;
              }
              signal.addEventListener(
                "abort",
                () => reject(new Error("screenshot copy call timed out")),
                { once: true }
              );
            })
        })
      },
      from: (table: string) => sweepRunChain(table)
    }) as never);
    vi.mocked(runEmailedScreenshotBackfill).mockImplementationOnce(async (args) => {
      const downloaded = await args.store.download("aiflow-screenshots", "biz/run/old.jpg");
      expect(downloaded.error?.message).toBe("screenshot copy call timed out");
      return {
        copied: 0,
        unchanged: 0,
        refused: 0,
        missing: 1,
        failed: 1,
        remaining: -1,
        completed: false,
        excludedBusinessIds: []
      };
    });
    vi.useFakeTimers();
    try {
      const pending = POST(makeRequest());
      await vi.advanceTimersByTimeAsync(8_000);
      const json = await (await pending).json();
      expect(json.data.screenshotsDeleted).toBe(0);
      expect(releaseScreenshotSweepLease).toHaveBeenCalledTimes(1);
      // One run writes ONE row: the start insert (ok:false, "no finish
      // recorded") and the finish UPDATE that replaces it with the outcome.
      expect(sweepRows.inserts).toEqual([
        expect.objectContaining({
          table: "cron_sweep_runs",
          row: expect.objectContaining({
            sweep: "data-retention-sweep",
            ok: false,
            errors: ["run started; no finish recorded (killed before the finish write)"]
          })
        })
      ]);
      expect(sweepRows.updates).toEqual([
        expect.objectContaining({
          table: "cron_sweep_runs",
          row: expect.objectContaining({ sweep: "data-retention-sweep", ok: true })
        })
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records a screenshot prefix failure and still returns 200", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(pruneAiFlowScreenshots).mockResolvedValueOnce({
      deleted: 1,
      kept: 0,
      businessesVisited: 2,
      nextPrefix: null,
      capped: false,
      errors: [{ prefix: "biz-down", message: "list failed" }]
    });
    const json = await (await POST(makeRequest())).json();
    expect(json.data.screenshotsDeleted).toBe(1);
    expect(json.data.errors).toEqual([{ businessId: "biz-down", message: "list failed" }]);
  });

  it("captures a screenshot prune throw without failing the sweep (non-Error too)", async () => {
    vi.mocked(listBusinessesWithRetention).mockResolvedValue([]);
    vi.mocked(pruneAiFlowScreenshots).mockRejectedValueOnce(new Error("storage down"));
    const res = await POST(makeRequest());
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.screenshotsDeleted).toBe(0);
    expect(json.data.errors).toEqual([
      { businessId: "aiflow-screenshots", message: "storage down" }
    ]);

    vi.mocked(pruneAiFlowScreenshots).mockRejectedValueOnce("string failure");
    const json2 = await (await POST(makeRequest())).json();
    expect(json2.data.errors[0].message).toBe("string failure");
  });

  it("500s when the target list itself cannot be read", async () => {
    vi.mocked(listBusinessesWithRetention).mockRejectedValue(new Error("db down"));
    const res = await POST(makeRequest());
    expect(res.status).toBe(500);
  });
});
