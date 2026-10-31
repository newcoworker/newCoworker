import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));
vi.mock("@/lib/email/emailed-screenshot-copy", () => ({
  emailedScreenshotBackfillFinished: vi.fn(async () => true)
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { emailedScreenshotBackfillFinished } from "@/lib/email/emailed-screenshot-copy";
import { screenshotPathsFromAttachments } from "../supabase/functions/_shared/email_screenshot_copy.ts";
import {
  AIFLOW_SCREENSHOT_BUCKET,
  AIFLOW_SCREENSHOT_RETENTION_DAYS,
  listStoredFileNames,
  pruneAiFlowScreenshots,
  releaseScreenshotSweepLease,
  saveScreenshotSweepCursor,
  tryAcquireScreenshotSweepLease
} from "@/lib/ai-flows/screenshot-retention";

const AT = new Date("2026-10-31T00:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const CUTOFF = AT.getTime() - AIFLOW_SCREENSHOT_RETENTION_DAYS * DAY_MS;
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const F = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const RUN = "12121212-1212-4121-8121-121212121212";
const RUN_A = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1";
const RUN_B = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1";

const older = new Date(CUTOFF - 1).toISOString();
const exact = new Date(CUTOFF).toISOString();
const newer = new Date(CUTOFF + 1).toISOString();

type Obj = { path: string; updated_at: string | null };

function memoryBucket(
  initial: Obj[],
  hooks?: {
    listError?: Record<string, string>;
    listThrow?: Record<string, unknown>;
    listNull?: string[];
    removeErrorPrefixes?: string[];
    removeThrow?: unknown;
    onList?: (prefix: string, offset: number) => void;
    onRemove?: (paths: string[]) => void;
  }
) {
  const files = new Map(initial.map((file) => [file.path, file.updated_at]));
  const listCalls: Array<{ prefix: string; offset: number; limit: number }> = [];
  const removeCalls: string[][] = [];
  let removedOnce = false;
  const storage = {
    async list(
      prefix: string,
      options: { limit: number; offset: number; sortBy: { column: string; order: string } }
    ) {
      listCalls.push({ prefix, offset: options.offset, limit: options.limit });
      hooks?.onList?.(prefix, options.offset);
      if (hooks?.listThrow && prefix in hooks.listThrow) throw hooks.listThrow[prefix];
      if (hooks?.listError && prefix in hooks.listError) {
        return { data: null, error: { message: hooks.listError[prefix] } };
      }
      if (hooks?.listNull?.includes(prefix)) return { data: null, error: null };
      const base = prefix ? `${prefix}/` : "";
      const child = new Map<string, { id: string | null; updated_at: string | null }>();
      for (const [path, updatedAt] of files) {
        if (base && !path.startsWith(base)) continue;
        const rest = base ? path.slice(base.length) : path;
        if (!rest) continue;
        const slash = rest.indexOf("/");
        if (slash === -1) child.set(rest, { id: `id:${path}`, updated_at: updatedAt });
        else if (!child.has(rest.slice(0, slash))) {
          child.set(rest.slice(0, slash), { id: null, updated_at: null });
        }
      }
      const sorted = [...child.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      const page = sorted.slice(options.offset, options.offset + options.limit);
      return {
        data: page.map(([name, info]) => ({ name, id: info.id, updated_at: info.updated_at })),
        error: null
      };
    },
    async remove(paths: string[]) {
      removeCalls.push([...paths]);
      hooks?.onRemove?.(paths);
      if (hooks?.removeThrow !== undefined && !removedOnce) {
        removedOnce = true;
        throw hooks.removeThrow;
      }
      if (
        hooks?.removeErrorPrefixes?.some((prefix) => paths.some((path) => path.startsWith(prefix)))
      ) {
        return { data: null, error: { message: "remove failed" } };
      }
      for (const path of paths) files.delete(path);
      return { data: paths, error: null };
    }
  };
  return { storage, files, listCalls, removeCalls };
}

function sweepQuery(result: { data: unknown; error: { message: string } | null }) {
  const builder: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const method of ["select", "eq", "order", "limit"]) {
    builder[method] = vi.fn(() => builder);
  }
  builder.maybeSingle = vi.fn(async () => result);
  return builder;
}

function resumePrefixFromSummary(summary: unknown): string | null {
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) return null;
  const value = (summary as Record<string, unknown>).screenshotsNextPrefix;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function clientWith(opts: {
  summary?: unknown;
  error?: { message: string } | null;
  throwOnFrom?: unknown;
  storageFrom?: (bucket: string) => unknown;
}) {
  const query = sweepQuery({
    data: opts.summary === undefined ? null : { resume_prefix: resumePrefixFromSummary(opts.summary) },
    error: opts.error ?? null
  });
  return {
    query,
    db: {
      from: vi.fn(() => {
        if (opts.throwOnFrom !== undefined) throw opts.throwOnFrom;
        return query;
      }),
      storage: {
        from: vi.fn((bucket: string) => {
          if (!opts.storageFrom) throw new Error(`unexpected bucket ${bucket}`);
          return opts.storageFrom(bucket);
        })
      }
    }
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no client"));
});

describe("listStoredFileNames", () => {
  it("pages, skips folders and blank names, and uses the default page size", async () => {
    const calls: Array<{ limit: number; offset: number }> = [];
    const names = await listStoredFileNames(async (_prefix, options) => {
      calls.push({ limit: options.limit, offset: options.offset });
      expect(options.sortBy).toEqual({ column: "name", order: "asc" });
      if (options.offset === 0) {
        return {
          data: [{ name: "step-1.jpg", id: "a", updated_at: older }],
          error: null
        };
      }
      if (options.offset === 1) {
        return { data: [{ name: "step-2.html", id: "b", updated_at: newer }], error: null };
      }
      return { data: [], error: null };
    }, "biz/run", 1);
    expect(names).toEqual(new Set(["step-1.jpg", "step-2.html"]));
    expect(calls.some((call) => call.offset === 0 && call.limit === 1)).toBe(true);
    expect(calls.some((call) => call.offset === 1)).toBe(true);

    const defaults: number[] = [];
    const once = await listStoredFileNames(async (_prefix, options) => {
      defaults.push(options.limit);
      return {
        data: [
          { name: "keep.jpg", id: "k", updated_at: newer },
          { name: "folder", id: null, updated_at: null },
          { name: "", id: "blank", updated_at: older }
        ],
        error: null
      };
    }, "biz/run");
    expect(defaults).toEqual([100]);
    expect(once).toEqual(new Set(["keep.jpg"]));
  });

  it("returns null when the list errors, throws, stalls, or comes back empty of a page", async () => {
    expect(
      await listStoredFileNames(async () => ({ data: null, error: { message: "nope" } }), "p")
    ).toBeNull();
    expect(
      await listStoredFileNames(async () => {
        throw new Error("blew up");
      }, "p")
    ).toBeNull();
    expect(
      await listStoredFileNames(async () => {
        throw "string blew up";
      }, "p")
    ).toBeNull();
    expect(await listStoredFileNames(async () => ({ data: null, error: null }), "p")).toBeNull();
    const stalled = await listStoredFileNames(
      async (_prefix, options) => ({
        data: [{ name: options.offset === 0 ? "a.jpg" : "a.jpg", id: "a", updated_at: older }],
        error: null
      }),
      "p",
      1
    );
    expect(stalled).toBeNull();
    const blankLast = await listStoredFileNames(
      async () => ({ data: [{ name: "", id: "x", updated_at: null }], error: null }),
      "p",
      1
    );
    expect(blankLast).toBeNull();
  });
});

describe("pruneAiFlowScreenshots", () => {
  it("deletes objects older than 90 days and keeps the rest, including a second pass", async () => {
    const bucket = memoryBucket([
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older },
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.html", updated_at: older },
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1-before.jpg", updated_at: older },
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-2.jpg", updated_at: exact },
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-3.jpg", updated_at: newer },
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-4.jpg", updated_at: null },
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-5.jpg", updated_at: "not-a-date" },
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/loose.jpg", updated_at: older },
      { path: "readme.txt", updated_at: older }
    ]);
    const first = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: null
    });
    expect(first.deleted).toBe(3);
    expect(first.capped).toBe(false);
    expect(first.nextPrefix).toBeNull();
    expect(first.errors).toEqual([]);
    expect(first.businessesVisited).toBe(1);
    expect(bucket.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(false);
    expect(bucket.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.html")).toBe(false);
    expect(bucket.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1-before.jpg")).toBe(false);
    expect(bucket.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-2.jpg")).toBe(true);
    expect(bucket.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-3.jpg")).toBe(true);
    expect(bucket.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-4.jpg")).toBe(true);
    expect(bucket.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-5.jpg")).toBe(true);
    expect(bucket.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/loose.jpg")).toBe(true);
    expect(bucket.files.has("readme.txt")).toBe(true);
    expect(bucket.listCalls.some((call) => call.limit === 100)).toBe(true);
    expect(logger.info).toHaveBeenCalledWith(
      "aiflow-screenshots retention: summary",
      expect.objectContaining({ deleted: 3, errors: 0, capped: false, nextPrefix: null })
    );

    const second = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: null
    });
    expect(second.deleted).toBe(0);
    expect(bucket.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-2.jpg")).toBe(true);
  });

  it("returns a clean result for an empty bucket", async () => {
    const bucket = memoryBucket([]);
    const result = await pruneAiFlowScreenshots({ storage: bucket.storage, startAfter: null });
    expect(result).toMatchObject({
      deleted: 0,
      kept: 0,
      businessesVisited: 0,
      nextPrefix: null,
      capped: false,
      errors: []
    });
    expect(bucket.removeCalls).toEqual([]);
  });

  it("pages business prefixes and batches removes", async () => {
    const objects: Obj[] = [];
    for (let i = 0; i < 5; i += 1) {
      objects.push({ path: `${String(i).padStart(8,'0')}-0000-4000-8000-000000000000/12121212-1212-4121-8121-121212121212/step-1.jpg`, updated_at: older });
    }
    const paged = memoryBucket(objects);
    const pageResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: paged.storage,
      startAfter: null,
      listPage: 2
    });
    expect(pageResult.deleted).toBe(5);
    expect(pageResult.errors).toEqual([]);
    const keptPages = memoryBucket(
      [0, 1, 2, 3, 4].map((i) => ({ path: `${String(i).padStart(8,'0')}-0000-4000-8000-000000000000/12121212-1212-4121-8121-121212121212/step-1.jpg`, updated_at: newer }))
    );
    const keptResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: keptPages.storage,
      startAfter: null,
      listPage: 2
    });
    expect(keptResult.deleted).toBe(0);
    expect(keptResult.businessesVisited).toBe(5);
    const rootOffsets = keptPages.listCalls
      .filter((call) => call.prefix === "")
      .map((call) => call.offset);
    expect(rootOffsets).toContain(0);
    expect(rootOffsets).toContain(2);
    expect(rootOffsets).toContain(4);

    const many: Obj[] = [];
    for (let i = 0; i < 101; i += 1) {
      many.push({ path: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-${i}.jpg`, updated_at: older });
    }
    const batched = memoryBucket(many);
    const batchResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: batched.storage,
      startAfter: null
    });
    expect(batchResult.deleted).toBe(101);
    expect(batched.removeCalls.map((call) => call.length)).toEqual([100, 1]);
    expect(batched.listCalls.some((call) => call.prefix === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212" && call.limit === 100)).toBe(
      true
    );
  });

  it("resumes after the saved prefix and stops at the business and delete caps", async () => {
    const bucket = memoryBucket([
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older },
      { path: "mmm/run/step-1.jpg", updated_at: older },
      { path: "ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }
    ]);
    const resumed = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
    });
    expect(resumed.deleted).toBe(1);
    expect(bucket.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(true);
    expect(bucket.files.has("mmm/run/step-1.jpg")).toBe(true);
    expect(bucket.files.has("ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(false);
    expect(resumed.nextPrefix).toBeNull();

    const cappedBusinesses = memoryBucket([
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older },
      { path: "ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }
    ]);
    const byBusiness = await pruneAiFlowScreenshots({
      at: AT,
      storage: cappedBusinesses.storage,
      startAfter: null,
      maxBusinesses: 1
    });
    expect(byBusiness.capped).toBe(true);
    expect(byBusiness.nextPrefix).toBe("ffffffff-ffff-4fff-8fff-ffffffffffff");
    expect(cappedBusinesses.files.has("ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(true);
    const next = await pruneAiFlowScreenshots({
      at: AT,
      storage: cappedBusinesses.storage,
      startAfter: byBusiness.nextPrefix
    });
    expect(next.deleted).toBe(1);
    expect(next.nextPrefix).toBeNull();
    expect(cappedBusinesses.files.has("ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(false);

    const cappedDeletes = memoryBucket([
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older },
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-2.jpg", updated_at: older },
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-3.jpg", updated_at: older }
    ]);
    const secondRun = memoryBucket([
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1/step-1.jpg", updated_at: older },
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1/step-1.jpg", updated_at: older }
    ]);
    const heldRun = await pruneAiFlowScreenshots({
      at: AT,
      storage: secondRun.storage,
      startAfter: null,
      maxDeletes: 1
    });
    expect(heldRun.deleted).toBe(1);
    expect(heldRun.capped).toBe(true);
    expect(secondRun.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1/step-1.jpg")).toBe(true);

    const byDelete = await pruneAiFlowScreenshots({
      at: AT,
      storage: cappedDeletes.storage,
      startAfter: null,
      maxDeletes: 1,
      removeBatch: 10
    });
    expect(byDelete.deleted).toBe(1);
    expect(byDelete.capped).toBe(true);
    expect(byDelete.nextPrefix).toBe(`${A}/12121212-1212-4121-8121-121212121212`);
    expect(cappedDeletes.files.size).toBe(2);
    const resumedRun = await pruneAiFlowScreenshots({
      at: AT,
      storage: cappedDeletes.storage,
      startAfter: byDelete.nextPrefix,
      maxDeletes: 10
    });
    expect(resumedRun.deleted).toBe(2);
    expect(resumedRun.capped).toBe(false);
    expect(resumedRun.nextPrefix).toBeNull();
    expect(cappedDeletes.files.size).toBe(0);
  });

  it("stops on the time budget before deleting, and mid-run once the clock passes", async () => {
    const idle = memoryBucket([{ path: "ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }]);
    const stopped = await pruneAiFlowScreenshots({
      at: AT,
      storage: idle.storage,
      startAfter: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      budgetMs: 0,
      clock: () => 1_000
    });
    expect(stopped).toMatchObject({ deleted: 0, capped: true, nextPrefix: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
    expect(idle.files.size).toBe(1);

    let now = 0;
    const moving = memoryBucket(
      [
        { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1/step-1.jpg", updated_at: older },
        { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1/step-1.jpg", updated_at: older }
      ],
      {
        onList(prefix) {
          if (prefix === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1") now = 10_000;
        }
      }
    );
    const mid = await pruneAiFlowScreenshots({
      at: AT,
      storage: moving.storage,
      startAfter: null,
      budgetMs: 50,
      clock: () => now
    });
    expect(mid.capped).toBe(true);
    expect(mid.deleted).toBe(1);
    expect(moving.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1/step-1.jpg")).toBe(true);
    expect(mid.nextPrefix).toBe(`${A}/b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1`);
  });

  it("keeps going when one business fails to list or remove", async () => {
    const runListed = memoryBucket(
      [
        { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older },
        { path: "ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }
      ],
      { listError: { "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212": "run list failed" } }
    );
    const runListResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: runListed.storage,
      startAfter: null
    });
    expect(runListResult.errors).toEqual([{ prefix: `aiflow-screenshots:${A}`, message: "run list failed" }]);
    expect(runListed.files.has("ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(false);

    const listed = memoryBucket(
      [
        { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older },
        { path: "ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }
      ],
      { listError: { "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa": "list failed" } }
    );
    const listResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: listed.storage,
      startAfter: null
    });
    expect(listResult.deleted).toBe(1);
    expect(listResult.errors).toEqual([{ prefix: `aiflow-screenshots:${A}`, message: "list failed" }]);
    expect(listed.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(true);
    expect(listed.files.has("ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(false);
    expect(listResult.nextPrefix).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(
      "aiflow-screenshots retention: prefix failed",
      expect.objectContaining({ prefix: `aiflow-screenshots:${A}`, error: "list failed" })
    );

    const removed = memoryBucket(
      [
        { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older },
        { path: "ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }
      ],
      { removeErrorPrefixes: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/"] }
    );
    const removeResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: removed.storage,
      startAfter: null
    });
    expect(removeResult.deleted).toBe(1);
    expect(removeResult.errors).toEqual([{ prefix: `aiflow-screenshots:${A}`, message: "remove failed" }]);
    expect(removed.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(true);
    expect(removed.files.has("ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(false);

    const thrown = memoryBucket(
      [
        { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older },
        { path: "ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }
      ],
      { listThrow: { "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa": "string blew up" } }
    );
    const throwResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: thrown.storage,
      startAfter: null
    });
    expect(throwResult.errors).toEqual([{ prefix: `aiflow-screenshots:${A}`, message: "string blew up" }]);
    expect(thrown.files.has("ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(false);

    const numbered = memoryBucket([{ path: "ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }], {
      listThrow: { "": 5 }
    });
    const numberResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: numbered.storage,
      startAfter: null
    });
    expect(numberResult.deleted).toBe(0);
    expect(numberResult.errors).toEqual([
      { prefix: AIFLOW_SCREENSHOT_BUCKET, message: "5" }
    ]);
    expect(numbered.files.has("ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(true);

    const nulled = memoryBucket([{ path: "ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }], {
      listNull: [""]
    });
    const nullResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: nulled.storage,
      startAfter: null
    });
    expect(nullResult.errors[0].message).toBe("aiflow-screenshots list returned no page");

    const stalled = {
      async list(prefix: string) {
        if (prefix !== "") return { data: [], error: null };
        return { data: [{ name: "aaa", id: null, updated_at: null }], error: null };
      },
      async remove(paths: string[]) {
        return { data: paths, error: null };
      }
    };
    const stallResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: stalled,
      startAfter: null,
      listPage: 1
    });
    expect(stallResult.errors[0]).toEqual({
      prefix: AIFLOW_SCREENSHOT_BUCKET,
      message: "aiflow-screenshots list did not advance"
    });

    const objectError = memoryBucket([], {
      listThrow: { "": { message: "plain object" } }
    });
    const objectResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: objectError.storage,
      startAfter: null
    });
    expect(objectResult.errors[0].message).toBe("plain object");

    const bare = memoryBucket([], { listThrow: { "": { code: 1 } } });
    const bareResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: bare.storage,
      startAfter: null
    });
    expect(bareResult.errors[0].message).toBe("[object Object]");

    const removeThrow = memoryBucket(
      [
        { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older },
        { path: "ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }
      ],
      { removeThrow: new Error("remove blew up") }
    );
    const removeThrew = await pruneAiFlowScreenshots({
      at: AT,
      storage: removeThrow.storage,
      startAfter: null
    });
    expect(removeThrew.errors[0]).toEqual({ prefix: `aiflow-screenshots:${A}`, message: "remove blew up" });
    expect(removeThrow.files.has("ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(false);
  });

  it("skips a blank folder name that is not the last entry on the page", async () => {
    const calls: string[] = [];
    const storage = {
      async list(prefix: string, options: { limit: number; offset: number }) {
        if (prefix === "" && options.offset === 0) {
          return {
            data: [
              { name: "", id: null, updated_at: null },
              { name: "ffffffff-ffff-4fff-8fff-ffffffffffff", id: null, updated_at: null }
            ],
            error: null
          };
        }
        if (prefix === "ffffffff-ffff-4fff-8fff-ffffffffffff") {
          if (options.offset > 0) return { data: [], error: null };
          return {
            data: [
              { name: "", id: null, updated_at: null },
              { name: "12121212-1212-4121-8121-121212121212", id: null, updated_at: null }
            ],
            error: null
          };
        }
        if (prefix === "ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212") {
          if (options.offset > 0) return { data: [], error: null };
          calls.push(prefix);
          return {
            data: [
              { name: "", id: "blank", updated_at: older },
              { name: "step-1.jpg", id: "file", updated_at: older }
            ],
            error: null
          };
        }
        return { data: [], error: null };
      },
      async remove(paths: string[]) {
        return { data: paths, error: null };
      }
    };
    const result = await pruneAiFlowScreenshots({
      at: AT,
      storage,
      startAfter: null,
      listPage: 2
    });
    expect(result.errors).toEqual([]);
    expect(result.deleted).toBe(1);
    expect(calls).toEqual(["ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212"]);
  });

  it("reads the resume prefix from the previous sweep and only touches this bucket", async () => {
    const bucket = memoryBucket([
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older },
      { path: "ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }
    ]);
    const wired = clientWith({
      summary: { screenshotsNextPrefix: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" },
      storageFrom(bucketName) {
        expect(bucketName).toBe(AIFLOW_SCREENSHOT_BUCKET);
        return bucket.storage;
      }
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(wired.db as never);
    const result = await pruneAiFlowScreenshots({ at: AT });
    expect(result.deleted).toBe(1);
    expect(bucket.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(true);
    expect(bucket.files.has("ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(false);
    expect(wired.query.eq).toHaveBeenCalledWith("id", "sweep-lease");
    expect(AIFLOW_SCREENSHOT_BUCKET).toBe("aiflow-screenshots");
    expect(AIFLOW_SCREENSHOT_RETENTION_DAYS).toBe(90);

    const failingList = clientWith({
      storageFrom: () => ({
        list: async () => ({ data: null, error: { message: "bucket down" } }),
        remove: async () => ({ data: [], error: null })
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(failingList.db as never);
    const listed = await pruneAiFlowScreenshots({ at: AT });
    expect(listed.errors).toEqual([
      { prefix: AIFLOW_SCREENSHOT_BUCKET, message: "bucket down" }
    ]);
  });

  it("starts over when the saved summary has no resume prefix", async () => {
    const cases: unknown[] = [
      null,
      [],
      "x",
      4,
      {},
      { screenshotsNextPrefix: "" },
      { screenshotsNextPrefix: 4 },
      { screenshotsNextPrefix: null },
      { targets: 2 }
    ];
    for (const summary of cases) {
      const bucket = memoryBucket([{ path: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }]);
      const wired = clientWith({
        summary,
        storageFrom: () => bucket.storage
      });
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(wired.db as never);
      const result = await pruneAiFlowScreenshots({ at: AT });
      expect(result.deleted).toBe(1);
    }

    const missingRow = memoryBucket([{ path: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }]);
    const noRow = clientWith({ storageFrom: () => missingRow.storage });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(noRow.db as never);
    const fromEmpty = await pruneAiFlowScreenshots({ at: AT });
    expect(fromEmpty.deleted).toBe(1);

    const skipped = memoryBucket([{ path: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }]);
    const hold = clientWith({
      summary: { screenshotsNextPrefix: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
      storageFrom: () => skipped.storage
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(hold.db as never);
    const held = await pruneAiFlowScreenshots({ at: AT });
    expect(held.deleted).toBe(0);
    expect(skipped.files.has("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(true);
  });

  it("starts over when the resume read fails, and honors an explicit cursor without reading it", async () => {
    const warned = memoryBucket([{ path: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }]);
    const failed = clientWith({
      error: { message: "locked" },
      storageFrom: () => warned.storage
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(failed.db as never);
    const fromError = await pruneAiFlowScreenshots({ at: AT });
    expect(fromError.deleted).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "aiflow-screenshots retention: resume read failed; starting over",
      { error: "locked" }
    );

    const thrown = memoryBucket([{ path: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }]);
    const boom = clientWith({
      throwOnFrom: new Error("boom"),
      storageFrom: () => thrown.storage
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(boom.db as never);
    const fromThrow = await pruneAiFlowScreenshots({ at: AT });
    expect(fromThrow.deleted).toBe(1);

    const stringThrow = memoryBucket([{ path: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }]);
    const soft = clientWith({
      throwOnFrom: null,
      storageFrom: () => stringThrow.storage
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(soft.db as never);
    const fromNull = await pruneAiFlowScreenshots({ at: AT });
    expect(fromNull.deleted).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "aiflow-screenshots retention: resume read failed; starting over",
      { error: "null" }
    );

    const explicit = memoryBucket([{ path: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }]);
    vi.mocked(createSupabaseServiceClient).mockClear();
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      clientWith({ storageFrom: () => explicit.storage }).db as never
    );
    const honored = await pruneAiFlowScreenshots({ at: AT, startAfter: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" });
    expect(honored.deleted).toBe(0);
    expect(createSupabaseServiceClient).toHaveBeenCalledTimes(1);

    const injected = memoryBucket([
      { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older },
      { path: "ffffffff-ffff-4fff-8fff-ffffffffffff/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }
    ]);
    const cursorOnly = clientWith({
      summary: { screenshotsNextPrefix: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(cursorOnly.db as never);
    const mixed = await pruneAiFlowScreenshots({ at: AT, storage: injected.storage });
    expect(mixed.deleted).toBe(1);
    expect(injected.files.has("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg")).toBe(true);
    expect(cursorOnly.db.storage.from).not.toHaveBeenCalled();

    vi.mocked(createSupabaseServiceClient).mockClear();
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("should not"));
    const local = memoryBucket([{ path: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older }]);
    const alone = await pruneAiFlowScreenshots({
      at: AT,
      storage: local.storage,
      startAfter: null
    });
    expect(alone.deleted).toBe(1);
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();

    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no db"));
    await expect(pruneAiFlowScreenshots()).rejects.toThrow("no db");
  });

  it("stops between remove batches when the clock passes and deletes remain", async () => {
    let now = 0;
    const bucket = memoryBucket(
      [
        { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-1.jpg", updated_at: older },
        { path: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/12121212-1212-4121-8121-121212121212/step-2.jpg", updated_at: older }
      ],
      {
        onRemove() {
          now = 10_000;
        }
      }
    );
    const result = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: null,
      budgetMs: 50,
      clock: () => now,
      removeBatch: 1
    });
    expect(result.deleted).toBe(1);
    expect(result.capped).toBe(true);
    expect(bucket.files.size).toBe(1);
  });

  it("deletes nested objects of any extension and keeps newer ones in the same run", async () => {
    const oldJpg = `${A}/${RUN}/step-3/attempt-1/action-0-before.jpg`;
    const newHtml = `${A}/${RUN}/step-3/attempt-1/action-0-after.html`;
    const oldManifest = `${A}/${RUN}/step-3/attempt-1/manifest.json`;
    const oldBin = `${A}/${RUN}/step-3/attempt-1/notes.bin`;
    const oldFlat = `${A}/${RUN}/step-8.jpg`;
    const newFlat = `${A}/${RUN}/step-9.jpg`;
    const smoke = "smoke-test/shot.jpg";
    const looseRun = `${A}/not-a-run/step-1.jpg`;
    const looseBiz = `not-a-uuid/${RUN}/step-1.jpg`;
    const bucket = memoryBucket([
      { path: oldJpg, updated_at: older },
      { path: newHtml, updated_at: newer },
      { path: oldManifest, updated_at: older },
      { path: oldBin, updated_at: older },
      { path: oldFlat, updated_at: older },
      { path: newFlat, updated_at: newer },
      { path: smoke, updated_at: older },
      { path: looseRun, updated_at: older },
      { path: looseBiz, updated_at: older },
      { path: `${A}/loose.jpg`, updated_at: older }
    ]);
    const result = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: null
    });
    expect(result.deleted).toBe(4);
    expect(result.errors).toEqual([]);
    expect(bucket.files.has(oldJpg)).toBe(false);
    expect(bucket.files.has(oldManifest)).toBe(false);
    expect(bucket.files.has(oldBin)).toBe(false);
    expect(bucket.files.has(oldFlat)).toBe(false);
    expect(bucket.files.has(newHtml)).toBe(true);
    expect(bucket.files.has(newFlat)).toBe(true);
    expect(bucket.files.has(smoke)).toBe(true);
    expect(bucket.files.has(looseRun)).toBe(true);
    expect(bucket.files.has(looseBiz)).toBe(true);
    expect(bucket.files.has(`${A}/loose.jpg`)).toBe(true);
    expect(bucket.listCalls.some((call) => call.prefix === "smoke-test")).toBe(false);
    expect(bucket.listCalls.some((call) => call.prefix === "not-a-uuid")).toBe(false);
    expect(bucket.listCalls.some((call) => call.prefix === `${A}/not-a-run`)).toBe(false);
    expect(bucket.removeCalls.flat().some((path) => !path.startsWith(`${A}/${RUN}/`))).toBe(false);
  });

  it("does not count folders toward the delete cap and stops at the depth limit", async () => {
    const deepFile = `${A}/${RUN}/d1/d2/d3/d4/d5/d6/within.jpg`;
    const tooDeep = `${A}/${RUN}/d1/d2/d3/d4/d5/d6/d7/too-deep.jpg`;
    const firstNested = `${A}/${RUN}/step-1/attempt-1/a.jpg`;
    const secondNested = `${A}/${RUN}/step-1/attempt-1/b.jpg`;
    const capped = memoryBucket([
      { path: firstNested, updated_at: older },
      { path: secondNested, updated_at: older }
    ]);
    const capResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: capped.storage,
      startAfter: null,
      maxDeletes: 1
    });
    expect(capResult.deleted).toBe(1);
    expect(capResult.capped).toBe(true);
    expect(capped.files.has(firstNested)).toBe(false);
    expect(capped.files.has(secondNested)).toBe(true);
    expect(capped.removeCalls.flat()).toHaveLength(1);

    const limited = memoryBucket([
      { path: deepFile, updated_at: older },
      { path: tooDeep, updated_at: older }
    ]);
    const depthResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: limited.storage,
      startAfter: null
    });
    expect(depthResult.deleted).toBe(1);
    expect(limited.files.has(deepFile)).toBe(false);
    expect(limited.files.has(tooDeep)).toBe(true);

    const nestedError = memoryBucket(
      [
        { path: `${A}/${RUN}/step-1/attempt-1/old.jpg`, updated_at: older },
        { path: `${F}/${RUN}/step-1.jpg`, updated_at: older }
      ],
      { listError: { [`${A}/${RUN}/step-1`]: "nested list failed" } }
    );
    const errorResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: nestedError.storage,
      startAfter: null
    });
    expect(errorResult.errors).toEqual([{ prefix: `aiflow-screenshots:${A}`, message: "nested list failed" }]);
    expect(nestedError.files.has(`${A}/${RUN}/step-1/attempt-1/old.jpg`)).toBe(true);
    expect(nestedError.files.has(`${F}/${RUN}/step-1.jpg`)).toBe(false);
  });

  it("moves on the next night when the budget runs out listing fresh captures", async () => {
    let now = 0;
    const freshA = `${A}/${RUN_A}/step-1.jpg`;
    const freshB = `${A}/${RUN_B}/step-1.jpg`;
    const oldLater = `${F}/${RUN}/step-1.jpg`;
    const bucket = memoryBucket(
      [
        { path: freshA, updated_at: newer },
        { path: freshB, updated_at: newer },
        { path: oldLater, updated_at: older }
      ],
      {
        onList(prefix, offset) {
          if (prefix === A && offset === 0) now = 10_000;
        }
      }
    );
    const night1 = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: null,
      budgetMs: 50,
      clock: () => now,
      listPage: 1,
      retainPaths: new Set()
    });
    expect(night1.deleted).toBe(0);
    expect(night1.capped).toBe(true);
    expect(night1.nextPrefix).toBe(`${A}/${RUN_A}`);
    expect(bucket.files.has(oldLater)).toBe(true);

    const night2 = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: night1.nextPrefix,
      listPage: 1
    });
    expect(night2.deleted).toBe(1);
    expect(night2.capped).toBe(false);
    expect(night2.nextPrefix).toBeNull();
    expect(bucket.files.has(oldLater)).toBe(false);
    expect(bucket.files.has(freshA)).toBe(true);
  });

  it("does not delete a screenshot an email row still references", async () => {
    const linked = `${A}/${RUN}/step-1.jpg`;
    const free = `${A}/${RUN}/step-2.jpg`;
    const bucket = memoryBucket([
      { path: linked, updated_at: older },
      { path: free, updated_at: older }
    ]);
    const result = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: null,
      retainPaths: new Set([linked])
    });
    expect(result.deleted).toBe(1);
    expect(bucket.files.has(linked)).toBe(true);
    expect(bucket.files.has(free)).toBe(false);
  });

  it("keeps a refused cross-business screenshot after the backfill marker is written", async () => {
    const foreign = `${B}/${RUN}/step-1.jpg`;
    const free = `${B}/${RUN}/step-2.jpg`;
    const named = screenshotPathsFromAttachments([
      {
        filename: "lead-screenshot.jpg",
        mime_type: "image/jpeg",
        size_bytes: 10,
        storage_path: foreign,
        bucket: AIFLOW_SCREENSHOT_BUCKET
      }
    ]);
    expect(named).toEqual([foreign]);
    const bucket = memoryBucket([
      { path: foreign, updated_at: older },
      { path: free, updated_at: older }
    ]);
    const result = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: null,
      retainPaths: new Set(named)
    });
    expect(emailedScreenshotBackfillFinished).toHaveBeenCalled();
    expect(result.blocked).toBeUndefined();
    expect(result.deleted).toBe(1);
    expect(bucket.files.has(foreign)).toBe(true);
    expect(bucket.files.has(free)).toBe(false);
  });

  it("stops when the storage list or remove call cap is hit", async () => {
    const bucket = memoryBucket([
      { path: `${A}/${RUN}/step-1.jpg`, updated_at: older },
      { path: `${A}/${RUN}/step-2.jpg`, updated_at: older },
      { path: `${F}/${RUN}/step-1.jpg`, updated_at: older }
    ]);
    const listed = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: null,
      maxListCalls: 1
    });
    expect(listed.deleted).toBe(0);
    expect(listed.capped).toBe(true);
    expect(listed.nextPrefix).toBe(A);
    expect(bucket.files.size).toBe(3);

    const removed = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: null,
      maxRemoveCalls: 1,
      removeBatch: 1
    });
    expect(removed.deleted).toBe(1);
    expect(removed.capped).toBe(true);
    expect(removed.nextPrefix).toBe(`${A}/${RUN}`);
    expect(bucket.files.size).toBe(2);
  });

  it("skips only the business whose box reference scan failed", async () => {
    const kept = `${A}/${RUN}/step-1.jpg`;
    const gone = `${F}/${RUN}/step-1.jpg`;
    const bucket = memoryBucket([
      { path: kept, updated_at: older },
      { path: gone, updated_at: older }
    ]);
    const result = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: null,
      excludeBusinessIds: new Set([A])
    });
    expect(result.deleted).toBe(1);
    expect(result.errors).toEqual([
      {
        prefix: `aiflow-screenshots:${A}`,
        message: "box email reference scan failed; prefix skipped tonight"
      }
    ]);
    expect(bucket.files.has(kept)).toBe(true);
    expect(bucket.files.has(gone)).toBe(false);
    expect(bucket.listCalls.some((call) => call.prefix === A)).toBe(false);
  });

  it("resumes after a finished run and stops on a loose file when the list is cut", async () => {
    const later = `${A}/${RUN_B}/step-1.jpg`;
    const earlier = `${A}/${RUN_A}/step-1.jpg`;
    const bucket = memoryBucket([
      { path: earlier, updated_at: older },
      { path: later, updated_at: older }
    ]);
    const resumed = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: `${A}/>${RUN_A}`
    });
    expect(resumed.deleted).toBe(1);
    expect(bucket.files.has(earlier)).toBe(true);
    expect(bucket.files.has(later)).toBe(false);

    const blank = await pruneAiFlowScreenshots({
      at: AT,
      storage: memoryBucket([{ path: later, updated_at: older }]).storage,
      startAfter: `${A}/>`
    });
    expect(blank.deleted).toBe(1);
    const atRun = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: `${A}/${RUN_B}`
    });
    expect(atRun.deleted).toBe(0);
    expect(bucket.files.has(earlier)).toBe(true);
    const slashOnly = await pruneAiFlowScreenshots({
      at: AT,
      storage: memoryBucket([{ path: later, updated_at: older }]).storage,
      startAfter: `${A}/`
    });
    expect(slashOnly.deleted).toBe(1);

    let now = 0;
    const loose = memoryBucket(
      [
        { path: `${A}/0-loose.jpg`, updated_at: older },
        { path: `${A}/${RUN}/step-1.jpg`, updated_at: older }
      ],
      {
        onList(prefix) {
          if (prefix === A) now = 10_000;
        }
      }
    );
    const cut = await pruneAiFlowScreenshots({
      at: AT,
      storage: loose.storage,
      startAfter: null,
      budgetMs: 50,
      clock: () => now,
      listPage: 1
    });
    expect(cut.capped).toBe(true);
    expect(cut.deleted).toBe(0);
    expect(cut.nextPrefix).toBe(A);
    expect(loose.files.size).toBe(2);
  });

  it("takes and releases the sweep lease, and reads the saved cursor", async () => {
    const rpc = vi.fn(async (name: string, args: { p_holder: string; p_ttl_seconds?: number }) => {
      if (name === "try_acquire_aiflow_screenshot_sweep_lease") {
        expect(args.p_ttl_seconds).toBe(180);
        return { data: args.p_holder === "holder", error: null };
      }
      return { error: null };
    });
    const db = { rpc };
    expect(await tryAcquireScreenshotSweepLease("holder", db as never)).toBe(true);
    expect(await tryAcquireScreenshotSweepLease("other", db as never)).toBe(false);
    await releaseScreenshotSweepLease("holder", db as never);
    expect(rpc).toHaveBeenCalledWith("release_aiflow_screenshot_sweep_lease", { p_holder: "holder" });

    const broken = { rpc: vi.fn(async () => ({ data: null, error: { message: "no" } })) };
    await expect(tryAcquireScreenshotSweepLease("holder", broken as never)).rejects.toThrow(
      "screenshot sweep lease: no"
    );
    await expect(releaseScreenshotSweepLease("holder", broken as never)).rejects.toThrow(
      "screenshot sweep lease release: no"
    );

    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    expect(await tryAcquireScreenshotSweepLease("holder")).toBe(true);
    await releaseScreenshotSweepLease("holder");

    const stale = { rpc: vi.fn(async () => ({ data: false, error: null })) };
    expect(await saveScreenshotSweepCursor("lost", "biz/run", stale as never)).toBe(false);
    const saved = { rpc: vi.fn(async () => ({ data: true, error: null })) };
    expect(await saveScreenshotSweepCursor("holder", "biz/run", saved as never)).toBe(true);
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(saved as never);
    expect(await saveScreenshotSweepCursor("holder", null)).toBe(true);
    expect(saved.rpc).toHaveBeenCalledWith("save_aiflow_screenshot_sweep_cursor", {
      p_holder: "holder",
      p_prefix: ""
    });
    const cursorDown = { rpc: vi.fn(async () => ({ data: null, error: { message: "no" } })) };
    await expect(saveScreenshotSweepCursor("holder", "biz/run", cursorDown as never)).rejects.toThrow(
      "screenshot sweep cursor: no"
    );

  });

  it("deletes nothing when the backfill marker is absent, even if files are old", async () => {
    vi.mocked(emailedScreenshotBackfillFinished).mockResolvedValueOnce(false);
    const bucket = memoryBucket([
      { path: `${A}/${RUN}/step-1.jpg`, updated_at: older }
    ]);
    const result = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: null
    });
    expect(result.blocked).toBe(true);
    expect(result.deleted).toBe(0);
    expect(bucket.files.size).toBe(1);
    expect(bucket.listCalls).toEqual([]);
  });
});
