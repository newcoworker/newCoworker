import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import {
  AIFLOW_SCREENSHOT_BUCKET,
  AIFLOW_SCREENSHOT_RETENTION_DAYS,
  listStoredFileNames,
  pruneAiFlowScreenshots
} from "@/lib/ai-flows/screenshot-retention";

const AT = new Date("2026-10-31T00:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const CUTOFF = AT.getTime() - AIFLOW_SCREENSHOT_RETENTION_DAYS * DAY_MS;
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

function clientWith(opts: {
  summary?: unknown;
  error?: { message: string } | null;
  throwOnFrom?: unknown;
  storageFrom?: (bucket: string) => unknown;
}) {
  const query = sweepQuery({
    data: opts.summary === undefined ? null : { summary: opts.summary },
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
      { path: "biz/run/step-1.jpg", updated_at: older },
      { path: "biz/run/step-1.html", updated_at: older },
      { path: "biz/run/step-1-before.jpg", updated_at: older },
      { path: "biz/run/step-2.jpg", updated_at: exact },
      { path: "biz/run/step-3.jpg", updated_at: newer },
      { path: "biz/run/step-4.jpg", updated_at: null },
      { path: "biz/run/step-5.jpg", updated_at: "not-a-date" },
      { path: "biz/loose.jpg", updated_at: older },
      { path: "readme.txt", updated_at: older },
      { path: "biz/run/nested/hidden.jpg", updated_at: older }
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
    expect(bucket.files.has("biz/run/step-1.jpg")).toBe(false);
    expect(bucket.files.has("biz/run/step-1.html")).toBe(false);
    expect(bucket.files.has("biz/run/step-1-before.jpg")).toBe(false);
    expect(bucket.files.has("biz/run/step-2.jpg")).toBe(true);
    expect(bucket.files.has("biz/run/step-3.jpg")).toBe(true);
    expect(bucket.files.has("biz/run/step-4.jpg")).toBe(true);
    expect(bucket.files.has("biz/run/step-5.jpg")).toBe(true);
    expect(bucket.files.has("biz/loose.jpg")).toBe(true);
    expect(bucket.files.has("readme.txt")).toBe(true);
    expect(bucket.files.has("biz/run/nested/hidden.jpg")).toBe(true);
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
    expect(bucket.files.has("biz/run/step-2.jpg")).toBe(true);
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
      objects.push({ path: `biz-${i}/run/step-1.jpg`, updated_at: older });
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
      [0, 1, 2, 3, 4].map((i) => ({ path: `biz-${i}/run/step-1.jpg`, updated_at: newer }))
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
      many.push({ path: `solo/run/step-${i}.jpg`, updated_at: older });
    }
    const batched = memoryBucket(many);
    const batchResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: batched.storage,
      startAfter: null
    });
    expect(batchResult.deleted).toBe(101);
    expect(batched.removeCalls.map((call) => call.length)).toEqual([100, 1]);
    expect(batched.listCalls.some((call) => call.prefix === "solo/run" && call.limit === 100)).toBe(
      true
    );
  });

  it("resumes after the saved prefix and stops at the business and delete caps", async () => {
    const bucket = memoryBucket([
      { path: "aaa/run/step-1.jpg", updated_at: older },
      { path: "mmm/run/step-1.jpg", updated_at: older },
      { path: "zzz/run/step-1.jpg", updated_at: older }
    ]);
    const resumed = await pruneAiFlowScreenshots({
      at: AT,
      storage: bucket.storage,
      startAfter: "mmm"
    });
    expect(resumed.deleted).toBe(1);
    expect(bucket.files.has("aaa/run/step-1.jpg")).toBe(true);
    expect(bucket.files.has("mmm/run/step-1.jpg")).toBe(true);
    expect(bucket.files.has("zzz/run/step-1.jpg")).toBe(false);
    expect(resumed.nextPrefix).toBeNull();

    const cappedBusinesses = memoryBucket([
      { path: "aaa/run/step-1.jpg", updated_at: older },
      { path: "zzz/run/step-1.jpg", updated_at: older }
    ]);
    const byBusiness = await pruneAiFlowScreenshots({
      at: AT,
      storage: cappedBusinesses.storage,
      startAfter: null,
      maxBusinesses: 1
    });
    expect(byBusiness.capped).toBe(true);
    expect(byBusiness.nextPrefix).toBe("aaa");
    expect(cappedBusinesses.files.has("zzz/run/step-1.jpg")).toBe(true);
    const next = await pruneAiFlowScreenshots({
      at: AT,
      storage: cappedBusinesses.storage,
      startAfter: byBusiness.nextPrefix
    });
    expect(next.deleted).toBe(1);
    expect(next.nextPrefix).toBeNull();
    expect(cappedBusinesses.files.has("zzz/run/step-1.jpg")).toBe(false);

    const cappedDeletes = memoryBucket([
      { path: "aaa/run/step-1.jpg", updated_at: older },
      { path: "aaa/run/step-2.jpg", updated_at: older },
      { path: "aaa/run/step-3.jpg", updated_at: older }
    ]);
    const secondRun = memoryBucket([
      { path: "aaa/run-a/step-1.jpg", updated_at: older },
      { path: "aaa/run-b/step-1.jpg", updated_at: older }
    ]);
    const heldRun = await pruneAiFlowScreenshots({
      at: AT,
      storage: secondRun.storage,
      startAfter: null,
      maxDeletes: 1
    });
    expect(heldRun.deleted).toBe(1);
    expect(heldRun.capped).toBe(true);
    expect(secondRun.files.has("aaa/run-b/step-1.jpg")).toBe(true);

    const byDelete = await pruneAiFlowScreenshots({
      at: AT,
      storage: cappedDeletes.storage,
      startAfter: null,
      maxDeletes: 1,
      removeBatch: 10
    });
    expect(byDelete.deleted).toBe(1);
    expect(byDelete.capped).toBe(true);
    expect(byDelete.nextPrefix).toBeNull();
    expect(cappedDeletes.files.size).toBe(2);
    const rest = await pruneAiFlowScreenshots({
      at: AT,
      storage: cappedDeletes.storage,
      startAfter: byDelete.nextPrefix,
      maxDeletes: 10
    });
    expect(rest.deleted).toBe(2);
    expect(cappedDeletes.files.size).toBe(0);
  });

  it("stops on the time budget before deleting, and mid-run once the clock passes", async () => {
    const idle = memoryBucket([{ path: "zzz/run/step-1.jpg", updated_at: older }]);
    const stopped = await pruneAiFlowScreenshots({
      at: AT,
      storage: idle.storage,
      startAfter: "prev",
      budgetMs: 0,
      clock: () => 1_000
    });
    expect(stopped).toMatchObject({ deleted: 0, capped: true, nextPrefix: "prev" });
    expect(idle.files.size).toBe(1);

    let now = 0;
    const moving = memoryBucket(
      [
        { path: "aaa/run-a/step-1.jpg", updated_at: older },
        { path: "aaa/run-b/step-1.jpg", updated_at: older }
      ],
      {
        onList(prefix) {
          if (prefix === "aaa/run-b") now = 10_000;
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
    expect(moving.files.has("aaa/run-b/step-1.jpg")).toBe(true);
    expect(mid.nextPrefix).toBeNull();
  });

  it("keeps going when one business fails to list or remove", async () => {
    const runListed = memoryBucket(
      [
        { path: "aaa/run/step-1.jpg", updated_at: older },
        { path: "zzz/run/step-1.jpg", updated_at: older }
      ],
      { listError: { "aaa/run": "run list failed" } }
    );
    const runListResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: runListed.storage,
      startAfter: null
    });
    expect(runListResult.errors).toEqual([{ prefix: "aaa", message: "run list failed" }]);
    expect(runListed.files.has("zzz/run/step-1.jpg")).toBe(false);

    const listed = memoryBucket(
      [
        { path: "aaa/run/step-1.jpg", updated_at: older },
        { path: "zzz/run/step-1.jpg", updated_at: older }
      ],
      { listError: { aaa: "list failed" } }
    );
    const listResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: listed.storage,
      startAfter: null
    });
    expect(listResult.deleted).toBe(1);
    expect(listResult.errors).toEqual([{ prefix: "aaa", message: "list failed" }]);
    expect(listed.files.has("aaa/run/step-1.jpg")).toBe(true);
    expect(listed.files.has("zzz/run/step-1.jpg")).toBe(false);
    expect(listResult.nextPrefix).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(
      "aiflow-screenshots retention: prefix failed",
      expect.objectContaining({ prefix: "aaa", error: "list failed" })
    );

    const removed = memoryBucket(
      [
        { path: "aaa/run/step-1.jpg", updated_at: older },
        { path: "zzz/run/step-1.jpg", updated_at: older }
      ],
      { removeErrorPrefixes: ["aaa/"] }
    );
    const removeResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: removed.storage,
      startAfter: null
    });
    expect(removeResult.deleted).toBe(1);
    expect(removeResult.errors).toEqual([{ prefix: "aaa", message: "remove failed" }]);
    expect(removed.files.has("aaa/run/step-1.jpg")).toBe(true);
    expect(removed.files.has("zzz/run/step-1.jpg")).toBe(false);

    const thrown = memoryBucket(
      [
        { path: "aaa/run/step-1.jpg", updated_at: older },
        { path: "zzz/run/step-1.jpg", updated_at: older }
      ],
      { listThrow: { aaa: "string blew up" } }
    );
    const throwResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: thrown.storage,
      startAfter: null
    });
    expect(throwResult.errors).toEqual([{ prefix: "aaa", message: "string blew up" }]);
    expect(thrown.files.has("zzz/run/step-1.jpg")).toBe(false);

    const numbered = memoryBucket([{ path: "zzz/run/step-1.jpg", updated_at: older }], {
      listThrow: { "": 5 }
    });
    const numberResult = await pruneAiFlowScreenshots({
      at: AT,
      storage: numbered.storage,
      startAfter: null
    });
    expect(numberResult.deleted).toBe(0);
    expect(numberResult.errors).toEqual([
      { prefix: `platform:${AIFLOW_SCREENSHOT_BUCKET}`, message: "5" }
    ]);
    expect(numbered.files.has("zzz/run/step-1.jpg")).toBe(true);

    const nulled = memoryBucket([{ path: "zzz/run/step-1.jpg", updated_at: older }], {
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
      prefix: `platform:${AIFLOW_SCREENSHOT_BUCKET}`,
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
        { path: "aaa/run/step-1.jpg", updated_at: older },
        { path: "zzz/run/step-1.jpg", updated_at: older }
      ],
      { removeThrow: new Error("remove blew up") }
    );
    const removeThrew = await pruneAiFlowScreenshots({
      at: AT,
      storage: removeThrow.storage,
      startAfter: null
    });
    expect(removeThrew.errors[0]).toEqual({ prefix: "aaa", message: "remove blew up" });
    expect(removeThrow.files.has("zzz/run/step-1.jpg")).toBe(false);
  });

  it("skips a blank folder name that is not the last entry on the page", async () => {
    const calls: string[] = [];
    const storage = {
      async list(prefix: string, options: { limit: number; offset: number }) {
        if (prefix === "" && options.offset === 0) {
          return {
            data: [
              { name: "", id: null, updated_at: null },
              { name: "zzz", id: null, updated_at: null }
            ],
            error: null
          };
        }
        if (prefix === "zzz") {
          if (options.offset > 0) return { data: [], error: null };
          return {
            data: [
              { name: "", id: null, updated_at: null },
              { name: "run", id: null, updated_at: null }
            ],
            error: null
          };
        }
        if (prefix === "zzz/run") {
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
    expect(calls).toEqual(["zzz/run"]);
  });

  it("reads the resume prefix from the previous sweep and only touches this bucket", async () => {
    const bucket = memoryBucket([
      { path: "aaa/run/step-1.jpg", updated_at: older },
      { path: "zzz/run/step-1.jpg", updated_at: older }
    ]);
    const wired = clientWith({
      summary: { screenshotsNextPrefix: "mmm" },
      storageFrom(bucketName) {
        expect(bucketName).toBe(AIFLOW_SCREENSHOT_BUCKET);
        return bucket.storage;
      }
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(wired.db as never);
    const result = await pruneAiFlowScreenshots({ at: AT });
    expect(result.deleted).toBe(1);
    expect(bucket.files.has("aaa/run/step-1.jpg")).toBe(true);
    expect(bucket.files.has("zzz/run/step-1.jpg")).toBe(false);
    expect(wired.query.eq).toHaveBeenCalledWith("sweep", "data-retention-sweep");
    expect(wired.query.order).toHaveBeenCalledWith("finished_at", { ascending: false });
    expect(wired.query.limit).toHaveBeenCalledWith(1);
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
      { prefix: `platform:${AIFLOW_SCREENSHOT_BUCKET}`, message: "bucket down" }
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
      { screenshotsNextPrefix: null }
    ];
    for (const summary of cases) {
      const bucket = memoryBucket([{ path: "bbb/run/step-1.jpg", updated_at: older }]);
      const wired = clientWith({
        summary,
        storageFrom: () => bucket.storage
      });
      vi.mocked(createSupabaseServiceClient).mockResolvedValue(wired.db as never);
      const result = await pruneAiFlowScreenshots({ at: AT });
      expect(result.deleted).toBe(1);
    }

    const missingRow = memoryBucket([{ path: "bbb/run/step-1.jpg", updated_at: older }]);
    const noRow = clientWith({ storageFrom: () => missingRow.storage });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(noRow.db as never);
    const fromEmpty = await pruneAiFlowScreenshots({ at: AT });
    expect(fromEmpty.deleted).toBe(1);

    const skipped = memoryBucket([{ path: "bbb/run/step-1.jpg", updated_at: older }]);
    const hold = clientWith({
      summary: { screenshotsNextPrefix: "ccc" },
      storageFrom: () => skipped.storage
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(hold.db as never);
    const held = await pruneAiFlowScreenshots({ at: AT });
    expect(held.deleted).toBe(0);
    expect(skipped.files.has("bbb/run/step-1.jpg")).toBe(true);
  });

  it("starts over when the resume read fails, and honors an explicit cursor without reading it", async () => {
    const warned = memoryBucket([{ path: "bbb/run/step-1.jpg", updated_at: older }]);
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

    const thrown = memoryBucket([{ path: "bbb/run/step-1.jpg", updated_at: older }]);
    const boom = clientWith({
      throwOnFrom: new Error("boom"),
      storageFrom: () => thrown.storage
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(boom.db as never);
    const fromThrow = await pruneAiFlowScreenshots({ at: AT });
    expect(fromThrow.deleted).toBe(1);

    const stringThrow = memoryBucket([{ path: "bbb/run/step-1.jpg", updated_at: older }]);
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

    const explicit = memoryBucket([{ path: "bbb/run/step-1.jpg", updated_at: older }]);
    vi.mocked(createSupabaseServiceClient).mockClear();
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      clientWith({ storageFrom: () => explicit.storage }).db as never
    );
    const honored = await pruneAiFlowScreenshots({ at: AT, startAfter: "ccc" });
    expect(honored.deleted).toBe(0);
    expect(createSupabaseServiceClient).toHaveBeenCalledTimes(1);

    const injected = memoryBucket([
      { path: "aaa/run/step-1.jpg", updated_at: older },
      { path: "zzz/run/step-1.jpg", updated_at: older }
    ]);
    const cursorOnly = clientWith({
      summary: { screenshotsNextPrefix: "mmm" }
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(cursorOnly.db as never);
    const mixed = await pruneAiFlowScreenshots({ at: AT, storage: injected.storage });
    expect(mixed.deleted).toBe(1);
    expect(injected.files.has("aaa/run/step-1.jpg")).toBe(true);
    expect(cursorOnly.db.storage.from).not.toHaveBeenCalled();

    vi.mocked(createSupabaseServiceClient).mockClear();
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("should not"));
    const local = memoryBucket([{ path: "bbb/run/step-1.jpg", updated_at: older }]);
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
        { path: "aaa/run/step-1.jpg", updated_at: older },
        { path: "aaa/run/step-2.jpg", updated_at: older }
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
});
