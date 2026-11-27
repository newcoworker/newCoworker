import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import {
  CRON_SOURCE_HEADER,
  DIRECT_SOURCE,
  SWEEP_ERRORS_MAX,
  SWEEP_ERROR_TEXT_MAX,
  buildSweepRunRow,
  extractSweepErrors,
  extractSweepSummary,
  parseSweepBody,
  recordSweepRun,
  withSweepRun
} from "@/lib/cron/sweep-run";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { errorResponse, successResponse } from "@/lib/api-response";

const START = Date.parse("2026-08-08T02:50:00.000Z");

/**
 * Captures what was inserted/updated/deleted so assertions read the real
 * row, not a fixture. The insert returns a thenable chainable: `await
 * insert(row)` resolves to `{ error }` (the shape recordSweepRun reads),
 * while `.select("id").single()` returns the start-row id the wrapper
 * updates at the end. Pass startId null to simulate a start insert that
 * returns no id, so the wrapper falls back to a plain insert. Update and
 * delete errors are controlled separately: they are different operations
 * from the insert in production.
 */
function mockSweepRunDb(
  opts: {
    error?: { message: string } | null;
    updateError?: { message: string } | null;
    deleteError?: { message: string } | null;
    startId?: number | null;
  } = {}
) {
  const { error = null, updateError = null, deleteError = null, startId = 42 } = opts;
  const insert = vi.fn((_row: Record<string, unknown>) => ({
    error,
    select: vi.fn(() => ({
      single: vi.fn(async () => ({
        data: startId != null ? { id: startId } : null,
        error
      }))
    }))
  }));
  const update = vi.fn((_row: Record<string, unknown>) => ({
    eq: vi.fn(async () => ({ error: updateError }))
  }));
  const deleteFn = vi.fn(() => ({
    eq: vi.fn(async () => ({ error: deleteError }))
  }));
  const table = { insert, update, delete: deleteFn };
  vi.mocked(createSupabaseServiceClient).mockResolvedValue({
    from: vi.fn().mockReturnValue(table)
  } as unknown as Awaited<ReturnType<typeof createSupabaseServiceClient>>);
  return { insert, update, deleteFn, table };
}

/** Back-compat alias: the recordSweepRun tests only need the insert. */
function mockInsert(result: { error: { message: string } | null } = { error: null }) {
  return mockSweepRunDb(result).insert;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("extractSweepErrors", () => {
  it("reads the errors array the sweeps actually return", () => {
    expect(extractSweepErrors({ scanned: 3, errors: ["a", "b"] })).toEqual(["a", "b"]);
  });

  it("reads failures too, since the VPS sweeps use that key instead", () => {
    expect(extractSweepErrors({ failures: ["boom"] })).toEqual(["boom"]);
  });

  it("concatenates both when a sweep carries each for a different purpose", () => {
    expect(extractSweepErrors({ errors: ["a"], failures: ["b"] })).toEqual(["a", "b"]);
  });

  it("treats a clean run as no errors", () => {
    expect(extractSweepErrors({ scanned: 0, errors: [] })).toEqual([]);
  });

  it("ignores non-object, null, and array bodies rather than throwing", () => {
    expect(extractSweepErrors("nope")).toEqual([]);
    expect(extractSweepErrors(null)).toEqual([]);
    expect(extractSweepErrors([1, 2])).toEqual([]);
  });

  it("ignores an errors key that is not an array", () => {
    expect(extractSweepErrors({ errors: "one big string" })).toEqual([]);
  });
});

describe("extractSweepSummary", () => {
  it("keeps the counts and drops the error lists and self-timing", () => {
    expect(
      extractSweepSummary({
        businesses: 8,
        snapshots: 24,
        errors: ["x"],
        failures: ["y"],
        durationMs: 2853
      })
    ).toEqual({ businesses: 8, snapshots: 24 });
  });

  it("ignores non-object bodies", () => {
    expect(extractSweepSummary(null)).toEqual({});
    expect(extractSweepSummary([1])).toEqual({});
  });
});

describe("buildSweepRunRow", () => {
  it("derives finished_at from startedAt plus the measured duration", () => {
    const row = buildSweepRunRow({
      sweep: "analytics-snapshot-sweep",
      startedAt: START,
      durationMs: 2853,
      ok: true,
      result: { businesses: 8, snapshots: 24, errors: [], durationMs: 2853 }
    });
    expect(row).toEqual({
      sweep: "analytics-snapshot-sweep",
      started_at: "2026-08-08T02:50:00.000Z",
      finished_at: "2026-08-08T02:50:02.853Z",
      duration_ms: 2853,
      ok: true,
      error_count: 0,
      errors: [],
      summary: { businesses: 8, snapshots: 24 },
      source: "direct"
    });
  });

  it("records the silent-200 case: ok true with a populated errors array", () => {
    const row = buildSweepRunRow({
      sweep: "data-retention-sweep",
      startedAt: START,
      durationMs: 143,
      ok: true,
      result: { targets: 4, pruned: 0, errors: ["tenant a failed", "tenant b failed"] }
    });
    expect(row.ok).toBe(true);
    expect(row.error_count).toBe(2);
    expect(row.errors).toEqual(["tenant a failed", "tenant b failed"]);
  });

  it("caps the stored list but keeps the true count, so a cap never under-reports", () => {
    const many = Array.from({ length: SWEEP_ERRORS_MAX + 10 }, (_, i) => `err ${i}`);
    const row = buildSweepRunRow({
      sweep: "outreach-sweep",
      startedAt: START,
      durationMs: 10,
      ok: true,
      result: { errors: many }
    });
    expect(row.error_count).toBe(SWEEP_ERRORS_MAX + 10);
    expect(row.errors).toHaveLength(SWEEP_ERRORS_MAX);
    expect(row.errors[0]).toBe("err 0");
  });

  it("truncates a single huge error entry", () => {
    const row = buildSweepRunRow({
      sweep: "outreach-sweep",
      startedAt: START,
      durationMs: 10,
      ok: true,
      result: { errors: ["x".repeat(SWEEP_ERROR_TEXT_MAX + 100)] }
    });
    expect(row.errors[0]).toHaveLength(SWEEP_ERROR_TEXT_MAX);
  });

  it("renders Error, object, and unserialisable error entries as text", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const row = buildSweepRunRow({
      sweep: "outreach-sweep",
      startedAt: START,
      durationMs: 10,
      ok: true,
      result: { errors: [new Error("blew up"), { code: 42 }, circular] }
    });
    expect(row.errors[0]).toBe("blew up");
    expect(row.errors[1]).toBe('{"code":42}');
    expect(row.errors[2]).toBe("[object Object]");
  });

  it("records a thrown sweep as ok false with the throw as its only error", () => {
    const row = buildSweepRunRow({
      sweep: "subscription-grace-sweep",
      startedAt: START,
      durationMs: 50,
      ok: false,
      error: new Error("connection reset")
    });
    expect(row.ok).toBe(false);
    expect(row.error_count).toBe(1);
    expect(row.errors).toEqual(["connection reset"]);
    // No counts are trustworthy from a run that threw partway through.
    expect(row.summary).toEqual({});
  });

  it("still records a failure whose thrown value was never captured", () => {
    const row = buildSweepRunRow({
      sweep: "subscription-grace-sweep",
      startedAt: START,
      durationMs: 50,
      ok: false
    });
    expect(row.errors).toEqual(["sweep threw a non-Error value"]);
  });
});

describe("parseSweepBody", () => {
  it("reads the successResponse envelope every internal route uses", async () => {
    const res = successResponse({ businesses: 8, errors: [] });
    expect(parseSweepBody(res.status, await res.text())).toEqual({
      ok: true,
      result: { businesses: 8, errors: [] },
      error: undefined
    });
  });

  it("reads the errorResponse envelope as a failure carrying its error", async () => {
    const res = errorResponse("INTERNAL_SERVER_ERROR", "Sweep failed", 500);
    const parsed = parseSweepBody(res.status, await res.text());
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toEqual({ code: "INTERNAL_SERVER_ERROR", message: "Sweep failed" });
  });

  it("does not believe an ok:true envelope carrying a 5xx status", () => {
    const parsed = parseSweepBody(500, JSON.stringify({ ok: true, data: { x: 1 } }));
    expect(parsed.ok).toBe(false);
  });

  it("does not believe a 200 whose envelope says ok:false", () => {
    const parsed = parseSweepBody(200, JSON.stringify({ ok: false, error: { message: "nope" } }));
    expect(parsed.ok).toBe(false);
  });

  it("falls back on an unparseable body rather than losing the run", () => {
    expect(parseSweepBody(200, "<html>gateway</html>")).toEqual({ ok: true, error: undefined });
    expect(parseSweepBody(502, "<html>gateway</html>")).toEqual({
      ok: false,
      error: "<html>gateway</html>"
    });
  });

  it("handles a JSON body that is not an object", () => {
    expect(parseSweepBody(200, "[1,2]")).toEqual({ ok: true });
    expect(parseSweepBody(200, "null")).toEqual({ ok: true });
  });

  it("falls back to the raw text when a failure envelope carries no error field", () => {
    expect(parseSweepBody(500, JSON.stringify({ ok: false })).error).toBe('{"ok":false}');
  });
});

describe("recordSweepRun", () => {
  it("inserts the built row into cron_sweep_runs", async () => {
    const insert = mockInsert();
    await recordSweepRun({
      sweep: "document-expiration-sweep",
      startedAt: START,
      durationMs: 120,
      ok: true,
      result: { scanned: 0, errors: [] }
    });
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        sweep: "document-expiration-sweep",
        duration_ms: 120,
        ok: true,
        error_count: 0
      })
    );
  });

  it("logs and swallows an insert error, so bookkeeping cannot fail the sweep", async () => {
    mockInsert({ error: { message: "permission denied" } });
    await expect(
      recordSweepRun({ sweep: "s", startedAt: START, durationMs: 1, ok: true, result: {} })
    ).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      "recordSweepRun insert failed",
      expect.objectContaining({ error: "permission denied" })
    );
  });

  it("logs and swallows a thrown client, for the same reason", async () => {
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    await expect(
      recordSweepRun({ sweep: "s", startedAt: START, durationMs: 1, ok: true, result: {} })
    ).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      "recordSweepRun threw",
      expect.objectContaining({ error: "no env" })
    );
  });

  it("stringifies a non-Error throw from the client", async () => {
    vi.mocked(createSupabaseServiceClient).mockRejectedValue("nope");
    await recordSweepRun({ sweep: "s", startedAt: START, durationMs: 1, ok: true, result: {} });
    expect(logger.error).toHaveBeenCalledWith(
      "recordSweepRun threw",
      expect.objectContaining({ error: "nope" })
    );
  });
});

describe("withSweepRun", () => {
  const request = new Request("https://app.test/api/internal/x", { method: "POST" });

  it("returns the handler's response untouched and still readable", async () => {
    mockSweepRunDb();
    const wrapped = withSweepRun("analytics-snapshot-sweep", async () =>
      successResponse({ businesses: 8, errors: [], durationMs: 2853 })
    );
    const res = await wrapped(request);
    expect(res.status).toBe(200);
    // The clone must not have consumed the body the caller still needs.
    await expect(res.json()).resolves.toEqual({
      ok: true,
      data: { businesses: 8, errors: [], durationMs: 2853 }
    });
  });

  it("inserts a start row at entry, so a killed function still leaves a row", async () => {
    const { insert, update } = mockSweepRunDb();
    const wrapped = withSweepRun("analytics-snapshot-sweep", async () =>
      successResponse({ businesses: 8, snapshots: 24, errors: [] })
    );
    await wrapped(request);
    expect(insert).toHaveBeenCalledTimes(1);
    const startRow = insert.mock.calls[0][0] as Record<string, unknown>;
    expect(startRow).toMatchObject({
      sweep: "analytics-snapshot-sweep",
      ok: false,
      error_count: 1,
      errors: [expect.stringContaining("no finish recorded")],
      duration_ms: 0
    });
    // The start row's finished_at is its own start: no finish recorded yet.
    expect(startRow.started_at).toBe(startRow.finished_at);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("records a successful run by updating the start row with the sweep's own counts", async () => {
    const { insert, update } = mockSweepRunDb();
    const wrapped = withSweepRun("analytics-snapshot-sweep", async () =>
      successResponse({ businesses: 8, snapshots: 24, errors: [] })
    );
    await wrapped(request);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        sweep: "analytics-snapshot-sweep",
        ok: true,
        error_count: 0,
        summary: { businesses: 8, snapshots: 24 }
      })
    );
    // The update targets the start row's id, not a second insert.
    const eq = vi.mocked(update).mock.results[0].value.eq as ReturnType<typeof vi.fn>;
    expect(eq).toHaveBeenCalledWith("id", 42);
  });

  it("records a 500 answer as a failed run on the same row", async () => {
    const { insert, update } = mockSweepRunDb();
    const wrapped = withSweepRun("data-retention-sweep", async () =>
      errorResponse("INTERNAL_SERVER_ERROR", "Sweep failed", 500)
    );
    await wrapped(request);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ sweep: "data-retention-sweep", ok: false, error_count: 1 })
    );
  });

  it("deletes the start row on a rejected cron bearer, so probes fabricate nothing", async () => {
    const { insert, update, deleteFn } = mockSweepRunDb();
    for (const status of [401, 403]) {
      const wrapped = withSweepRun("subscription-grace-sweep", async () =>
        errorResponse(status === 401 ? "UNAUTHORIZED" : "FORBIDDEN", "Invalid cron bearer", status)
      );
      const res = await wrapped(request);
      expect(res.status).toBe(status);
    }
    expect(insert).toHaveBeenCalledTimes(2);
    expect(update).not.toHaveBeenCalled();
    expect(deleteFn).toHaveBeenCalledTimes(2);
    const eq = vi.mocked(deleteFn).mock.results[0].value.eq as ReturnType<typeof vi.fn>;
    expect(eq).toHaveBeenCalledWith("id", 42);
  });

  it("skips the delete when the start insert returned no id to delete", async () => {
    // The start insert failed, so there is no row to remove: the 403
    // still stands on its own, with nothing fabricated and nothing to
    // clean up.
    const { insert, update, deleteFn } = mockSweepRunDb({ startId: null });
    const wrapped = withSweepRun("subscription-grace-sweep", async () =>
      errorResponse("FORBIDDEN", "Invalid cron bearer", 403)
    );
    const res = await wrapped(request);
    expect(res.status).toBe(403);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(deleteFn).not.toHaveBeenCalled();
  });

  it("records a thrown handler on the start row and rethrows it unchanged", async () => {
    const { insert, update } = mockSweepRunDb();
    const boom = new Error("unhandled");
    const wrapped = withSweepRun("outreach-sweep", async () => {
      throw boom;
    });
    await expect(wrapped(request)).rejects.toBe(boom);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ sweep: "outreach-sweep", ok: false, errors: ["unhandled"] })
    );
  });

  it("still records the run when the response body cannot be read", async () => {
    const { insert, update } = mockSweepRunDb();
    const unreadable = new Response("x", { status: 200 });
    vi.spyOn(unreadable, "clone").mockImplementation(() => {
      throw new Error("stream already locked");
    });
    const wrapped = withSweepRun("meta-capi-drain", async () => unreadable);
    await wrapped(request);
    expect(logger.warn).toHaveBeenCalledWith(
      "withSweepRun could not read the sweep response body",
      expect.objectContaining({ sweep: "meta-capi-drain" })
    );
    expect(insert).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ sweep: "meta-capi-drain" }));
  });

  it("stringifies a non-Error thrown while reading the body", async () => {
    mockSweepRunDb();
    const unreadable = new Response("x", { status: 200 });
    vi.spyOn(unreadable, "clone").mockImplementation(() => {
      throw "locked";
    });
    const wrapped = withSweepRun("meta-capi-drain", async () => unreadable);
    await wrapped(request);
    expect(logger.warn).toHaveBeenCalledWith(
      "withSweepRun could not read the sweep response body",
      expect.objectContaining({ error: "locked" })
    );
  });

  it("measures a duration that reflects how long the handler actually took", async () => {
    const { update } = mockSweepRunDb();
    const wrapped = withSweepRun("blog-publish-sweep", async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return successResponse({ published: 1 });
    });
    await wrapped(request);
    const row = update.mock.calls[0][0] as { duration_ms: number };
    expect(row.duration_ms).toBeGreaterThanOrEqual(20);
  });

  it("falls back to a plain insert when the start insert returns no id", async () => {
    const { insert, update } = mockSweepRunDb({ startId: null });
    const wrapped = withSweepRun("analytics-snapshot-sweep", async () =>
      successResponse({ businesses: 8, snapshots: 24, errors: [] })
    );
    await wrapped(request);
    expect(update).not.toHaveBeenCalled();
    expect(insert).toHaveBeenCalledTimes(2);
    const finishRow = insert.mock.calls[1][0] as Record<string, unknown>;
    expect(finishRow).toMatchObject({
      sweep: "analytics-snapshot-sweep",
      ok: true,
      error_count: 0
    });
  });

  it("logs and swallows an update failure instead of double-inserting a finish row", async () => {
    const { insert, update } = mockSweepRunDb({ updateError: { message: "update denied" } });
    const wrapped = withSweepRun("analytics-snapshot-sweep", async () =>
      successResponse({ businesses: 8, snapshots: 24, errors: [] })
    );
    await wrapped(request);
    // One start insert, one attempted update, no second insert: the start
    // row stays as the honest "no finish recorded" record.
    expect(insert).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      "updateSweepRun update failed",
      expect.objectContaining({ error: "update denied" })
    );
  });

  it("logs and swallows a delete failure on a rejected bearer, keeping the 401", async () => {
    const { deleteFn } = mockSweepRunDb({ deleteError: { message: "delete denied" } });
    const wrapped = withSweepRun("subscription-grace-sweep", async () =>
      errorResponse("FORBIDDEN", "Invalid cron bearer", 403)
    );
    const res = await wrapped(request);
    expect(res.status).toBe(403);
    expect(deleteFn).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      "deleteSweepRun delete failed",
      expect.objectContaining({ error: "delete denied" })
    );
  });
});

/**
 * The cron bearer <redacted> not exclusive to pg_cron: the Meta webhook kicks
 * /api/internal/messenger-worker with it on every inbound message. Without a
 * recorded source, that traffic would keep the ledger looking alive while
 * the per-minute cron job was dead.
 */
describe("run attribution", () => {
  const cronRequest = (job: string) =>
    new Request("https://app.test/api/internal/messenger-worker", {
      method: "POST",
      headers: { [CRON_SOURCE_HEADER]: job }
    });

  it("records the bridge name when the Edge cron bridge stamped the request", async () => {
    const { insert } = mockSweepRunDb();
    const wrapped = withSweepRun("messenger-worker", async () => successResponse({ claimed: 0 }));
    await wrapped(cronRequest("messenger-jobs-sweep"));
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ sweep: "messenger-worker", source: "messenger-jobs-sweep" })
    );
  });

  it("records the Meta webhook's unstamped kick as direct, not as a cron run", async () => {
    const { insert } = mockSweepRunDb();
    const wrapped = withSweepRun("messenger-worker", async () => successResponse({ claimed: 1 }));
    await wrapped(new Request("https://app.test/api/internal/messenger-worker", { method: "POST" }));
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ source: DIRECT_SOURCE }));
  });

  it("treats a blank header as direct rather than as an empty-named cron job", async () => {
    const { insert } = mockSweepRunDb();
    const wrapped = withSweepRun("messenger-worker", async () => successResponse({ claimed: 0 }));
    await wrapped(cronRequest("   "));
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ source: DIRECT_SOURCE }));
  });

  it("keeps the source on a thrown run too", async () => {
    const { update } = mockSweepRunDb();
    const wrapped = withSweepRun("messenger-worker", async () => {
      throw new Error("boom");
    });
    await expect(wrapped(cronRequest("messenger-jobs-sweep"))).rejects.toThrow("boom");
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, source: "messenger-jobs-sweep" })
    );
  });

  it("defaults to direct when the builder is called without a source", () => {
    expect(
      buildSweepRunRow({ sweep: "s", startedAt: START, durationMs: 1, ok: true, result: {} }).source
    ).toBe(DIRECT_SOURCE);
  });
});

/**
 * The start-row helpers are module-private; these tests drive them through
 * withSweepRun, which is the only production caller. A start insert that
 * fails must fall back to a plain insert at the end, and a client that
 * throws mid-run must never take the sweep's own response down with it.
 */
describe("start-row failures, driven through withSweepRun", () => {
  const request = new Request("https://app.test/api/internal/x", { method: "POST" });

  it("falls back to a plain insert and logs when the start insert errors", async () => {
    const { insert, update } = mockSweepRunDb({ error: { message: "insert denied" } });
    const wrapped = withSweepRun("analytics-snapshot-sweep", async () =>
      successResponse({ businesses: 8, snapshots: 24, errors: [] })
    );
    const res = await wrapped(request);
    expect(res.status).toBe(200);
    expect(logger.error).toHaveBeenCalledWith(
      "recordSweepRunStart insert failed",
      expect.objectContaining({ error: "insert denied" })
    );
    // No start id, so the finish is a plain second insert, never an update.
    expect(update).not.toHaveBeenCalled();
    expect(insert).toHaveBeenCalledTimes(2);
    const finishRow = insert.mock.calls[1][0] as Record<string, unknown>;
    expect(finishRow).toMatchObject({ ok: true, error_count: 0 });
  });

  it("still runs the sweep when the client throws on the start insert", async () => {
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no env"));
    const wrapped = withSweepRun("analytics-snapshot-sweep", async () =>
      successResponse({ businesses: 8, snapshots: 24, errors: [] })
    );
    const res = await wrapped(request);
    expect(res.status).toBe(200);
    expect(logger.error).toHaveBeenCalledWith(
      "recordSweepRunStart threw",
      expect.objectContaining({ error: "no env" })
    );
  });

  it("stringifies a non-Error thrown on the start insert", async () => {
    vi.mocked(createSupabaseServiceClient).mockRejectedValue("nope");
    const wrapped = withSweepRun("analytics-snapshot-sweep", async () =>
      successResponse({ businesses: 8, snapshots: 24, errors: [] })
    );
    const res = await wrapped(request);
    expect(res.status).toBe(200);
    expect(logger.error).toHaveBeenCalledWith(
      "recordSweepRunStart threw",
      expect.objectContaining({ error: "nope" })
    );
  });

  it("logs and swallows a client throw on the finish update, keeping the 200", async () => {
    const { table } = mockSweepRunDb();
    let calls = 0;
    vi.mocked(createSupabaseServiceClient).mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return { from: vi.fn().mockReturnValue(table) } as unknown as Awaited<
          ReturnType<typeof createSupabaseServiceClient>
        >;
      }
      throw new Error("no env");
    });
    const wrapped = withSweepRun("analytics-snapshot-sweep", async () =>
      successResponse({ businesses: 8, snapshots: 24, errors: [] })
    );
    const res = await wrapped(request);
    expect(res.status).toBe(200);
    expect(logger.error).toHaveBeenCalledWith(
      "updateSweepRun threw",
      expect.objectContaining({ error: "no env" })
    );
  });

  it("stringifies a non-Error thrown on the finish update", async () => {
    const { table } = mockSweepRunDb();
    let calls = 0;
    vi.mocked(createSupabaseServiceClient).mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return { from: vi.fn().mockReturnValue(table) } as unknown as Awaited<
          ReturnType<typeof createSupabaseServiceClient>
        >;
      }
      throw "nope";
    });
    const wrapped = withSweepRun("analytics-snapshot-sweep", async () =>
      successResponse({ businesses: 8, snapshots: 24, errors: [] })
    );
    const res = await wrapped(request);
    expect(res.status).toBe(200);
    expect(logger.error).toHaveBeenCalledWith(
      "updateSweepRun threw",
      expect.objectContaining({ error: "nope" })
    );
  });

  it("logs and swallows a client throw on the bearer-rejection delete, keeping the 403", async () => {
    const { table } = mockSweepRunDb();
    let calls = 0;
    vi.mocked(createSupabaseServiceClient).mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return { from: vi.fn().mockReturnValue(table) } as unknown as Awaited<
          ReturnType<typeof createSupabaseServiceClient>
        >;
      }
      throw new Error("no env");
    });
    const wrapped = withSweepRun("subscription-grace-sweep", async () =>
      errorResponse("FORBIDDEN", "Invalid cron bearer", 403)
    );
    const res = await wrapped(request);
    expect(res.status).toBe(403);
    expect(logger.error).toHaveBeenCalledWith(
      "deleteSweepRun threw",
      expect.objectContaining({ error: "no env" })
    );
  });

  it("stringifies a non-Error thrown on the bearer-rejection delete", async () => {
    const { table } = mockSweepRunDb();
    let calls = 0;
    vi.mocked(createSupabaseServiceClient).mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return { from: vi.fn().mockReturnValue(table) } as unknown as Awaited<
          ReturnType<typeof createSupabaseServiceClient>
        >;
      }
      throw "nope";
    });
    const wrapped = withSweepRun("subscription-grace-sweep", async () =>
      errorResponse("FORBIDDEN", "Invalid cron bearer", 403)
    );
    const res = await wrapped(request);
    expect(res.status).toBe(403);
    expect(logger.error).toHaveBeenCalledWith(
      "deleteSweepRun threw",
      expect.objectContaining({ error: "nope" })
    );
  });
});
