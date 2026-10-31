/**
 * 90-day retention for the private `aiflow-screenshots` bucket.
 *
 * Browse captures live under `{business_id}/{run_id}/`. The flat ones are
 * `step-N.jpg` and `step-N.html` (including `step-N-before`). Debug captures
 * nest further: `step-N/attempt-K/action-M-before.jpg` (and `.html`) plus
 * `manifest.json` stored as text/plain. Storage list is one level at a time,
 * so the sweep walks every folder under a uuid/uuid run, up to a depth
 * limit, and deletes whatever is older than the window. Anything that is
 * not `{uuid}/{uuid}/...` is left alone. This runs inside the existing
 * daily data-retention sweep (pg_cron 01:35 UTC, Edge
 * `data-retention-sweep`, Next `/api/internal/data-retention-sweep`). It is
 * not a new scheduler, and it does not read or write `storage.objects` with
 * SQL: every delete is a Storage `list` + `remove`.
 *
 * One night lists a bounded number of business prefixes and deletes a bounded
 * number of objects, then stores `screenshotsNextPrefix` on the sweep summary.
 * The next night resumes after that prefix. A finished pass stores null and
 * the night after starts again. Deletes are idempotent, so a resumed prefix
 * or an overlapping run only removes what is still older than the window.
 * A list or remove failure on one business is recorded and the sweep moves
 * on. The investigate view treats a missing object as "no longer available"
 * rather than a broken image.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";

type ServiceClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Private bucket the ai-flow worker writes browse captures into. */
export const AIFLOW_SCREENSHOT_BUCKET = "aiflow-screenshots";

/**
 * Fixed platform window, matching the other ops prunes on this sweep
 * (kg_retrieval_events, ai_traffic_events). Not the tenant
 * `data_retention_days` setting: captures are operational artifacts.
 */
export const AIFLOW_SCREENSHOT_RETENTION_DAYS = 90;

/** Storage list page size. The API default is 100; ask for it explicitly. */
const LIST_PAGE = 100;

/** `remove()` batch size, kept under the API's practical cap. */
const REMOVE_BATCH = 100;

/**
 * Business prefixes finished per run. Together with the delete cap and the
 * time budget, one night stays inside the sweep's existing 150s ceiling
 * even when thousands of businesses have captures. The saved resume prefix
 * is what lets the next night continue instead of repeating this slice.
 */
const MAX_BUSINESSES_PER_RUN = 400;

/** Objects removed per run. The backlog drains across nights. Folder entries do not count. */
const MAX_DELETES_PER_RUN = 2000;

/**
 * Folder levels under `{uuid}/{uuid}` the sweep will enter.
 *
 * Debug captures are two levels down (`step-N/attempt-K/file`). Six leaves
 * room for another nesting without walking an unbounded tree. A folder at
 * the limit is not entered, and it is not a delete.
 */
const MAX_FOLDER_DEPTH = 6;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(name: string): boolean {
  return UUID_RE.test(name);
}

/**
 * Wall clock for the screenshot portion. The sweep's watchdog SLOW line is
 * 120s and the route ceiling is 150s, so this leaves room for the tenant
 * content prune that runs first.
 */
const BUDGET_MS = 60_000;

const DAY_MS = 24 * 60 * 60 * 1000;

const SWEEP_NAME = "data-retention-sweep";

const RESUME_KEY = "screenshotsNextPrefix";

type ScreenshotListEntry = {
  name: string;
  id: string | null;
  updated_at: string | null;
};

type ScreenshotListOptions = {
  limit: number;
  offset: number;
  sortBy: { column: "name"; order: "asc" };
};

type ScreenshotLister = (
  prefix: string,
  options: ScreenshotListOptions
) => Promise<{
  data: ScreenshotListEntry[] | null;
  error: { message: string } | null;
}>;

type ScreenshotStorage = {
  list: ScreenshotLister;
  remove: (paths: string[]) => Promise<{
    data: unknown;
    error: { message: string } | null;
  }>;
};

export type ScreenshotPruneResult = {
  deleted: number;
  kept: number;
  businessesVisited: number;
  /** Business folder to resume after. Null means this pass finished the bucket. */
  nextPrefix: string | null;
  /** True when a cap or the time budget stopped the pass with prefixes left. */
  capped: boolean;
  errors: Array<{ prefix: string; message: string }>;
};

type PruneOptions = {
  /** Instant the 90-day window is measured from. Defaults to now. */
  at?: Date;
  /** Clock for the time budget. Defaults to Date.now. */
  clock?: () => number;
  storage?: ScreenshotStorage;
  /**
   * Resume after this business-folder name. Null starts at the beginning.
   * Omit to read the previous sweep summary's screenshotsNextPrefix.
   */
  startAfter?: string | null;
  maxBusinesses?: number;
  maxDeletes?: number;
  budgetMs?: number;
  listPage?: number;
  removeBatch?: number;
};

type Resolved = {
  at: Date;
  clock: () => number;
  storage: ScreenshotStorage;
  startAfter: string | null;
  maxBusinesses: number;
  maxDeletes: number;
  budgetMs: number;
  listPage: number;
  removeBatch: number;
};

type WalkResult = { ok: true; stopped: boolean } | { ok: false; message: string };

type StepResult = { status: "ok" } | { status: "capped" } | { status: "error"; message: string };

const LIST_SORT = { column: "name" as const, order: "asc" as const };

function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (error !== null && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

function limitsFrom(opts?: PruneOptions): Omit<Resolved, "storage" | "startAfter"> {
  return {
    at: opts?.at ?? new Date(),
    clock: opts?.clock ?? Date.now,
    maxBusinesses: opts?.maxBusinesses ?? MAX_BUSINESSES_PER_RUN,
    maxDeletes: opts?.maxDeletes ?? MAX_DELETES_PER_RUN,
    budgetMs: opts?.budgetMs ?? BUDGET_MS,
    listPage: opts?.listPage ?? LIST_PAGE,
    removeBatch: opts?.removeBatch ?? REMOVE_BATCH
  };
}

function resumePrefixFromSummary(summary: unknown): string | null {
  if (typeof summary !== "object" || summary === null || Array.isArray(summary)) return null;
  const value = (summary as Record<string, unknown>)[RESUME_KEY];
  return typeof value === "string" && value.length > 0 ? value : null;
}

async function loadResumePrefix(db: ServiceClient): Promise<string | null> {
  try {
    const { data, error } = await db
      .from("cron_sweep_runs")
      .select("summary")
      .eq("sweep", SWEEP_NAME)
      .order("finished_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) {
      logger.warn("aiflow-screenshots retention: resume read failed; starting over", {
        error: error.message
      });
      return null;
    }
    return resumePrefixFromSummary(data?.summary);
  } catch (err) {
    logger.warn("aiflow-screenshots retention: resume read failed; starting over", {
      error: errorMessage(err)
    });
    return null;
  }
}

function adaptStorage(db: ServiceClient): ScreenshotStorage {
  const bucket = db.storage.from(AIFLOW_SCREENSHOT_BUCKET);
  return {
    list(prefix, options) {
      return bucket.list(prefix, options).then((res) => {
        if (res.error) return { data: null, error: res.error };
        return { data: res.data, error: null };
      });
    },
    remove(paths) {
      return bucket.remove(paths);
    }
  };
}

async function resolvePruneDeps(opts?: PruneOptions): Promise<Resolved> {
  const limits = limitsFrom(opts);
  if (opts?.storage && opts.startAfter !== undefined) {
    return { ...limits, storage: opts.storage, startAfter: opts.startAfter };
  }
  const db = await createSupabaseServiceClient();
  const storage = opts?.storage ?? adaptStorage(db);
  const startAfter =
    opts?.startAfter !== undefined ? opts.startAfter : await loadResumePrefix(db);
  return { ...limits, storage, startAfter };
}

/**
 * File names directly inside `prefix`, or null when the list failed.
 * Null means "unknown", not "empty": callers must not hide objects they
 * could not check. Folders (`id === null`) are not names.
 */
export async function listStoredFileNames(
  list: ScreenshotLister,
  prefix: string,
  pageSize: number = LIST_PAGE
): Promise<Set<string> | null> {
  const names = new Set<string>();
  const walked = await walkPrefix(list, prefix, pageSize, async (entries) => {
    for (const entry of entries) {
      if (entry.id === null) continue;
      names.add(entry.name);
    }
    return "continue";
  });
  if (!walked.ok) return null;
  return names;
}

function lastCursorName(entries: ScreenshotListEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].name) return entries[i].name;
  }
  return "";
}

/**
 * The next page of names strictly after `after`.
 *
 * Offset paging is not stable once this run deletes objects: a removed
 * business prefix disappears, and the next offset then skips the folders
 * that slid into its place. Each batch therefore re-lists from the start
 * and skips names already handed to the visitor. Names that were deleted
 * are simply gone, so the following batch starts at what remains.
 */
async function readAfter(
  list: ScreenshotLister,
  prefix: string,
  after: string,
  pageSize: number
): Promise<{ ok: true; entries: ScreenshotListEntry[]; more: boolean } | { ok: false; message: string }> {
  const collected: ScreenshotListEntry[] = [];
  let offset = 0;
  let previousLast = "";
  for (;;) {
    let page: { data: ScreenshotListEntry[] | null; error: { message: string } | null };
    try {
      page = await list(prefix, { limit: pageSize, offset, sortBy: LIST_SORT });
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }
    if (page.error) return { ok: false, message: errorMessage(page.error) };
    if (!page.data) return { ok: false, message: "aiflow-screenshots list returned no page" };
    const entries = page.data;
    if (entries.length === 0) return { ok: true, entries: collected, more: false };
    const cursorName = lastCursorName(entries);
    if (!cursorName || cursorName <= previousLast) {
      return { ok: false, message: "aiflow-screenshots list did not advance" };
    }
    previousLast = cursorName;
    for (const entry of entries) {
      if (!entry.name || entry.name <= after) continue;
      collected.push(entry);
      if (collected.length === pageSize) return { ok: true, entries: collected, more: true };
    }
    if (entries.length < pageSize) return { ok: true, entries: collected, more: false };
    offset += entries.length;
  }
}

async function walkPrefix(
  list: ScreenshotLister,
  prefix: string,
  pageSize: number,
  visit: (entries: ScreenshotListEntry[]) => Promise<"continue" | "stop">
): Promise<WalkResult> {
  let after = "";
  for (;;) {
    const batch = await readAfter(list, prefix, after, pageSize);
    if (!batch.ok) return batch;
    if (batch.entries.length === 0) return { ok: true, stopped: false };
    after = batch.entries[batch.entries.length - 1].name;
    const signal = await visit(batch.entries);
    if (signal === "stop") return { ok: true, stopped: true };
    if (!batch.more) return { ok: true, stopped: false };
  }
}

function isExpired(updatedAt: string | null, cutoffMs: number): boolean {
  if (!updatedAt) return false;
  const parsed = Date.parse(updatedAt);
  if (Number.isNaN(parsed)) return false;
  return parsed < cutoffMs;
}

export async function pruneAiFlowScreenshots(opts?: PruneOptions): Promise<ScreenshotPruneResult> {
  const deps = await resolvePruneDeps(opts);
  return runPrune(deps);
}

async function runPrune(deps: Resolved): Promise<ScreenshotPruneResult> {
  const cutoffMs = deps.at.getTime() - AIFLOW_SCREENSHOT_RETENTION_DAYS * DAY_MS;
  const started = deps.clock();
  const deadline = started + deps.budgetMs;
  const pastBudget = () => deps.clock() >= deadline;

  let deleted = 0;
  let kept = 0;
  let visited = 0;
  let lastCompleted: string | null = null;
  const errors: ScreenshotPruneResult["errors"] = [];

  const resumePoint = () => lastCompleted ?? deps.startAfter;

  const finish = (nextPrefix: string | null, capped: boolean): ScreenshotPruneResult => {
    const result: ScreenshotPruneResult = {
      deleted,
      kept,
      businessesVisited: visited,
      nextPrefix,
      capped,
      errors
    };
    logger.info("aiflow-screenshots retention: summary", {
      deleted,
      kept,
      businessesVisited: visited,
      nextPrefix,
      capped,
      errors: errors.length
    });
    return result;
  };

  const recordFailure = (prefix: string, message: string) => {
    errors.push({ prefix, message });
    logger.error("aiflow-screenshots retention: prefix failed", { prefix, error: message });
  };

  const removeExpired = async (paths: string[]): Promise<StepResult> => {
    let index = 0;
    while (index < paths.length) {
      if (deleted >= deps.maxDeletes || pastBudget()) return { status: "capped" };
      const room = deps.maxDeletes - deleted;
      const batch = paths.slice(index, index + Math.min(deps.removeBatch, room));
      try {
        const removed = await deps.storage.remove(batch);
        if (removed.error) return { status: "error", message: errorMessage(removed.error) };
      } catch (err) {
        return { status: "error", message: errorMessage(err) };
      }
      deleted += batch.length;
      index += batch.length;
    }
    return { status: "ok" };
  };

  const prunePrefix = async (prefix: string, depth: number): Promise<StepResult> => {
    let failure: string | null = null;
    let capped = false;
    const walked = await walkPrefix(deps.storage.list, prefix, deps.listPage, async (entries) => {
      const expired: string[] = [];
      for (const entry of entries) {
        if (pastBudget() || deleted >= deps.maxDeletes) {
          capped = true;
          return "stop";
        }
        if (entry.id === null) {
          // A folder is not an object delete. Enter it unless this is as
          // deep as the walk is allowed to go.
          if (depth >= MAX_FOLDER_DEPTH) {
            kept += 1;
            continue;
          }
          const nested = await prunePrefix(`${prefix}/${entry.name}`, depth + 1);
          if (nested.status === "error") {
            failure = nested.message;
            return "stop";
          }
          if (nested.status === "capped") {
            capped = true;
            return "stop";
          }
          continue;
        }
        if (!isExpired(entry.updated_at, cutoffMs)) {
          kept += 1;
          continue;
        }
        expired.push(`${prefix}/${entry.name}`);
      }
      const removed = await removeExpired(expired);
      if (removed.status === "error") {
        failure = removed.message;
        return "stop";
      }
      if (removed.status === "capped") {
        capped = true;
        return "stop";
      }
      return "continue";
    });
    if (!walked.ok) return { status: "error", message: walked.message };
    if (failure) return { status: "error", message: failure };
    if (capped) return { status: "capped" };
    return { status: "ok" };
  };

  const pruneBusiness = async (business: string): Promise<StepResult> => {
    let failure: string | null = null;
    let capped = false;
    const walked = await walkPrefix(
      deps.storage.list,
      business,
      deps.listPage,
      async (entries) => {
        for (const entry of entries) {
          if (pastBudget() || deleted >= deps.maxDeletes) {
            capped = true;
            return "stop";
          }
          if (entry.id !== null || !isUuid(entry.name)) {
            kept += 1;
            continue;
          }
          const run = await prunePrefix(`${business}/${entry.name}`, 0);
          if (run.status === "error") {
            failure = run.message;
            return "stop";
          }
          if (run.status === "capped") {
            capped = true;
            return "stop";
          }
        }
        return "continue";
      }
    );
    if (!walked.ok) return { status: "error", message: walked.message };
    if (failure) return { status: "error", message: failure };
    if (capped) return { status: "capped" };
    return { status: "ok" };
  };

  const walked = await walkPrefix(deps.storage.list, "", deps.listPage, async (entries) => {
    for (const entry of entries) {
      if (entry.id !== null || !isUuid(entry.name)) {
        kept += 1;
        continue;
      }
      if (deps.startAfter && entry.name <= deps.startAfter) continue;
      if (visited >= deps.maxBusinesses || deleted >= deps.maxDeletes || pastBudget()) {
        return "stop";
      }
      const outcome = await pruneBusiness(entry.name);
      if (outcome.status === "error") {
        recordFailure(entry.name, outcome.message);
        lastCompleted = entry.name;
        visited += 1;
        continue;
      }
      if (outcome.status === "capped") return "stop";
      lastCompleted = entry.name;
      visited += 1;
    }
    return "continue";
  });

  if (!walked.ok) {
    recordFailure(`platform:${AIFLOW_SCREENSHOT_BUCKET}`, walked.message);
    return finish(resumePoint(), false);
  }
  if (walked.stopped) return finish(resumePoint(), true);
  return finish(null, false);
}
