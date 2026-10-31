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
import { screenshotRetainedForEmail } from "../../../supabase/functions/_shared/email_screenshot_copy.ts";
import { emailedScreenshotBackfillFinished } from "@/lib/email/emailed-screenshot-copy";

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

/** Storage list calls per run, including folders. Stops the walk like the delete cap. */
const MAX_LIST_CALLS_PER_RUN = 8_000;

/** Storage remove calls per run. Independent of how many objects each call carries. */
const MAX_REMOVE_CALLS_PER_RUN = 500;

/**
 * The copy backfill's matching cap is `MAX_SCREENSHOT_COPY_CALLS_PER_RUN`
 * in emailed-screenshot-copy.ts. It cannot live here: this file imports that module.
 */

/** Lease lifetime. Longer than the route's 110s screenshot budget. */
const SCREENSHOT_SWEEP_LEASE_TTL_SECONDS = 180;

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
  /**
   * Where the next run starts. Null means this pass finished the bucket.
   * `businessId` starts at that business. `businessId/runId` starts at that
   * run. `businessId/>runId` starts after that run.
   */
  nextPrefix: string | null;
  /** True when a cap or the time budget stopped the pass with prefixes left. */
  capped: boolean;
  errors: Array<{ prefix: string; message: string }>;
  /** True when the emailed-screenshot backfill marker is absent. Nothing was deleted. */
  blocked?: boolean;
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
  /**
   * Absolute time the walk must stop. The route passes this from its own
   * start so the tenant prune that already ran is counted, and the handler
   * can still write cron_sweep_runs under the 150s ceiling.
   */
  deadlineAt?: number;
  budgetMs?: number;
  listPage?: number;
  removeBatch?: number;
  /** Object keys email_log still names. Omitted means none. */
  retainPaths?: ReadonlySet<string>;
  /** Businesses whose box reference scan failed. Their prefixes are not deleted. */
  excludeBusinessIds?: ReadonlySet<string>;
  maxListCalls?: number;
  maxRemoveCalls?: number;
};

type Resolved = {
  at: Date;
  clock: () => number;
  storage: ScreenshotStorage;
  startAfter: string | null;
  maxBusinesses: number;
  maxDeletes: number;
  deadlineAt: number;
  listPage: number;
  removeBatch: number;
  retainPaths: ReadonlySet<string>;
  excludeBusinessIds: ReadonlySet<string>;
  maxListCalls: number;
  maxRemoveCalls: number;
};

type WalkResult =
  | { ok: true; stopped: boolean; listIncomplete: boolean }
  | { ok: false; message: string };

type StepResult =
  | { status: "ok" }
  | { status: "capped"; cursor: string }
  | { status: "error"; message: string };

type ScreenshotResume = {
  business: string;
  afterRun: string | null;
  atRun: string | null;
};

function parseScreenshotResume(prefix: string | null): ScreenshotResume | null {
  if (!prefix) return null;
  const slash = prefix.indexOf("/");
  if (slash < 0) return { business: prefix, afterRun: null, atRun: null };
  const business = prefix.slice(0, slash);
  const rest = prefix.slice(slash + 1);
  if (rest.startsWith(">")) {
    return { business, afterRun: rest.slice(1) || null, atRun: null };
  }
  return { business, afterRun: null, atRun: rest || null };
}

function runAlreadyDone(name: string, resume: ScreenshotResume | null): boolean {
  if (!resume) return false;
  if (resume.afterRun && name <= resume.afterRun) return true;
  if (resume.atRun && name < resume.atRun) return true;
  return false;
}

const LIST_SORT = { column: "name" as const, order: "asc" as const };

function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (error !== null && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

function limitsFrom(
  opts: PruneOptions | undefined,
  nowMs: number
): Omit<Resolved, "storage" | "startAfter"> {
  return {
    at: opts?.at ?? new Date(),
    clock: opts?.clock ?? Date.now,
    maxBusinesses: opts?.maxBusinesses ?? MAX_BUSINESSES_PER_RUN,
    maxDeletes: opts?.maxDeletes ?? MAX_DELETES_PER_RUN,
    deadlineAt: opts?.deadlineAt ?? nowMs + (opts?.budgetMs ?? BUDGET_MS),
    listPage: opts?.listPage ?? LIST_PAGE,
    removeBatch: opts?.removeBatch ?? REMOVE_BATCH,
    retainPaths: opts?.retainPaths ?? new Set<string>(),
    excludeBusinessIds: opts?.excludeBusinessIds ?? new Set<string>(),
    maxListCalls: opts?.maxListCalls ?? MAX_LIST_CALLS_PER_RUN,
    maxRemoveCalls: opts?.maxRemoveCalls ?? MAX_REMOVE_CALLS_PER_RUN
  };
}

/**
 * The cursor lives on the sweep-lease row, not on cron_sweep_runs. A summary
 * written after the lease was released cannot move it. A missing row or an
 * empty prefix means start at the beginning.
 */
async function loadResumePrefix(db: ServiceClient): Promise<string | null> {
  try {
    const { data, error } = await db
      .from("aiflow_screenshot_retention")
      .select("resume_prefix")
      .eq("id", "sweep-lease")
      .maybeSingle();
    if (error) {
      logger.warn("aiflow-screenshots retention: resume read failed; starting over", {
        error: error.message
      });
      return null;
    }
    const value = (data as { resume_prefix?: unknown } | null)?.resume_prefix;
    return typeof value === "string" && value.length > 0 ? value : null;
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
  const nowMs = (opts?.clock ?? Date.now)();
  const limits = limitsFrom(opts, nowMs);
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
  const walked = await walkPrefix(
    list,
    prefix,
    pageSize,
    async (entries) => {
      for (const entry of entries) {
        if (entry.id === null) continue;
        names.add(entry.name);
      }
      return "continue";
    },
    () => false
  );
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
 * Every name in one prefix, in one forward pass.
 *
 * Offset only increases. Restarting each batch at offset 0 re-reads every
 * earlier page and is quadratic in the number of prefixes. Names are
 * collected before anything is deleted, so a removed folder cannot shift
 * the next page.
 *
 * `complete` is false when the time budget stops the list with names left
 * unread. The caller treats that as a cap and moves on.
 */
async function listPrefixEntries(
  list: ScreenshotLister,
  prefix: string,
  pageSize: number,
  pastBudget: () => boolean
): Promise<{ ok: true; entries: ScreenshotListEntry[]; complete: boolean } | { ok: false; message: string }> {
  const entries: ScreenshotListEntry[] = [];
  let offset = 0;
  let previousLast = "";
  for (;;) {
    if (pastBudget()) return { ok: true, entries, complete: false };
    let page: { data: ScreenshotListEntry[] | null; error: { message: string } | null };
    try {
      page = await list(prefix, { limit: pageSize, offset, sortBy: LIST_SORT });
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }
    if (page.error) return { ok: false, message: errorMessage(page.error) };
    if (!page.data) return { ok: false, message: "aiflow-screenshots list returned no page" };
    const batch = page.data;
    if (batch.length === 0) return { ok: true, entries, complete: true };
    const cursorName = lastCursorName(batch);
    if (!cursorName || cursorName <= previousLast) {
      return { ok: false, message: "aiflow-screenshots list did not advance" };
    }
    previousLast = cursorName;
    for (const entry of batch) {
      if (entry.name) entries.push(entry);
    }
    if (batch.length < pageSize) return { ok: true, entries, complete: true };
    offset += batch.length;
  }
}

async function walkPrefix(
  list: ScreenshotLister,
  prefix: string,
  pageSize: number,
  visit: (entries: ScreenshotListEntry[]) => Promise<"continue" | "stop">,
  pastBudget: () => boolean
): Promise<WalkResult> {
  const listed = await listPrefixEntries(list, prefix, pageSize, pastBudget);
  if (!listed.ok) return listed;
  if (listed.entries.length === 0) {
    return { ok: true, stopped: !listed.complete, listIncomplete: !listed.complete };
  }
  const signal = await visit(listed.entries);
  if (signal === "stop" || !listed.complete) {
    return { ok: true, stopped: true, listIncomplete: !listed.complete };
  }
  return { ok: true, stopped: false, listIncomplete: false };
}

function isExpired(updatedAt: string | null, cutoffMs: number): boolean {
  if (!updatedAt) return false;
  const parsed = Date.parse(updatedAt);
  if (Number.isNaN(parsed)) return false;
  return parsed < cutoffMs;
}

export async function pruneAiFlowScreenshots(opts?: PruneOptions): Promise<ScreenshotPruneResult> {
  if (!(await emailedScreenshotBackfillFinished())) {
    logger.info("aiflow-screenshots retention: backfill marker absent; nothing deleted");
    return {
      deleted: 0,
      kept: 0,
      businessesVisited: 0,
      nextPrefix: opts?.startAfter ?? null,
      capped: false,
      blocked: true,
      errors: [
        {
          prefix: AIFLOW_SCREENSHOT_BUCKET,
          message: "emailed screenshot backfill has not finished; no screenshots deleted"
        }
      ]
    };
  }
  const deps = await resolvePruneDeps(opts);
  return runPrune(deps);
}

async function runPrune(deps: Resolved): Promise<ScreenshotPruneResult> {
  const cutoffMs = deps.at.getTime() - AIFLOW_SCREENSHOT_RETENTION_DAYS * DAY_MS;
  let listCalls = 0;
  let removeCalls = 0;
  const pastBudget = () =>
    deps.clock() >= deps.deadlineAt ||
    listCalls >= deps.maxListCalls ||
    removeCalls >= deps.maxRemoveCalls;
  const storage: ScreenshotStorage = {
    list: (prefix, options) => {
      listCalls += 1;
      return deps.storage.list(prefix, options);
    },
    remove: (paths) => {
      removeCalls += 1;
      return deps.storage.remove(paths);
    }
  };

  let deleted = 0;
  let kept = 0;
  let visited = 0;
  let lastCompleted: string | null = null;
  const errors: ScreenshotPruneResult["errors"] = [];
  const resume = parseScreenshotResume(deps.startAfter);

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

  const recordFailure = (businessId: string | null, message: string) => {
    const prefix = businessId
      ? `${AIFLOW_SCREENSHOT_BUCKET}:${businessId}`
      : AIFLOW_SCREENSHOT_BUCKET;
    errors.push({ prefix, message });
    logger.error("aiflow-screenshots retention: prefix failed", { prefix, error: message });
  };

  const removeExpired = async (paths: string[]): Promise<StepResult> => {
    let index = 0;
    while (index < paths.length) {
      if (deleted >= deps.maxDeletes || pastBudget()) return { status: "capped", cursor: "" };
      const room = deps.maxDeletes - deleted;
      const batch = paths.slice(index, index + Math.min(deps.removeBatch, room));
      try {
        const removed = await storage.remove(batch);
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
    const walked = await walkPrefix(storage.list, prefix, deps.listPage, async (entries) => {
      const expired: string[] = [];
      for (const entry of entries) {
        if (pastBudget() || deleted >= deps.maxDeletes) {
          capped = true;
          return "stop";
        }
        if (entry.id === null) {
          // A folder is not an object delete, and one past the depth limit
          // is not counted as kept either. It is simply not entered.
          if (depth >= MAX_FOLDER_DEPTH) continue;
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
        const objectPath = `${prefix}/${entry.name}`;
        if (screenshotRetainedForEmail(objectPath, deps.retainPaths)) {
          kept += 1;
          continue;
        }
        if (!isExpired(entry.updated_at, cutoffMs)) {
          kept += 1;
          continue;
        }
        expired.push(objectPath);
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
    }, pastBudget);
    if (!walked.ok) return { status: "error", message: walked.message };
    if (failure) return { status: "error", message: failure };
    if (capped || walked.stopped) return { status: "capped", cursor: "" };
    return { status: "ok" };
  };

  const pruneBusiness = async (business: string, runResume: ScreenshotResume | null): Promise<StepResult> => {
    let failure: string | null = null;
    let stopAtRun: string | null = null;
    const atThisRun = (name: string): string => `${business}/${name}`;
    const walked = await walkPrefix(
      storage.list,
      business,
      deps.listPage,
      async (entries) => {
        for (const entry of entries) {
          if (pastBudget() || deleted >= deps.maxDeletes) {
            if (entry.id === null && isUuid(entry.name)) stopAtRun = entry.name;
            return "stop";
          }
          if (entry.id !== null || !isUuid(entry.name)) {
            kept += 1;
            continue;
          }
          if (runAlreadyDone(entry.name, runResume)) continue;
          const run = await prunePrefix(`${business}/${entry.name}`, 0);
          if (run.status === "error") {
            failure = run.message;
            return "stop";
          }
          if (run.status === "capped") {
            stopAtRun = entry.name;
            return "stop";
          }
        }
        return "continue";
      },
      pastBudget
    );
    if (!walked.ok) return { status: "error", message: walked.message };
    if (failure) return { status: "error", message: failure };
    if (stopAtRun) return { status: "capped", cursor: atThisRun(stopAtRun) };
    if (walked.stopped || walked.listIncomplete) return { status: "capped", cursor: business };
    return { status: "ok" };
  };

  const rootResume = resume;
  const walked = await walkPrefix(storage.list, "", deps.listPage, async (entries) => {
    for (const entry of entries) {
      if (entry.id !== null || !isUuid(entry.name)) {
        kept += 1;
        continue;
      }
      if (rootResume && entry.name < rootResume.business) continue;
      if (deps.excludeBusinessIds.has(entry.name)) {
        recordFailure(entry.name, "box email reference scan failed; prefix skipped tonight");
        continue;
      }
      if (visited >= deps.maxBusinesses || deleted >= deps.maxDeletes || pastBudget()) {
        lastCompleted = entry.name;
        return "stop";
      }
      const runResume = rootResume && entry.name === rootResume.business ? rootResume : null;
      const outcome = await pruneBusiness(entry.name, runResume);
      if (outcome.status === "error") {
        recordFailure(entry.name, outcome.message);
        lastCompleted = entry.name;
        visited += 1;
        continue;
      }
      if (outcome.status === "capped") {
        // Stay on this business. The cursor names the run to resume so the
        // next night does not restart the business at its first run.
        lastCompleted = outcome.cursor;
        visited += 1;
        return "stop";
      }
      lastCompleted = entry.name;
      visited += 1;
    }
    return "continue";
  }, pastBudget);

  if (!walked.ok) {
    recordFailure(null, walked.message);
    return finish(resumePoint(), false);
  }
  if (walked.stopped) return finish(resumePoint(), true);
  return finish(null, false);
}

export async function tryAcquireScreenshotSweepLease(
  holder: string,
  db?: ServiceClient
): Promise<boolean> {
  const client = db ?? (await createSupabaseServiceClient());
  const { data, error } = await client.rpc("try_acquire_aiflow_screenshot_sweep_lease", {
    p_holder: holder,
    p_ttl_seconds: SCREENSHOT_SWEEP_LEASE_TTL_SECONDS
  });
  if (error) throw new Error(`screenshot sweep lease: ${error.message}`);
  return data === true;
}

export async function releaseScreenshotSweepLease(holder: string, db?: ServiceClient): Promise<void> {
  const client = db ?? (await createSupabaseServiceClient());
  const { error } = await client.rpc("release_aiflow_screenshot_sweep_lease", { p_holder: holder });
  if (error) throw new Error(`screenshot sweep lease release: ${error.message}`);
}

/**
 * Writes the resume cursor only while `holder` still owns an unexpired lease.
 * False means this run must not treat the cursor as saved. A stale runner
 * updates zero rows.
 */
export async function saveScreenshotSweepCursor(
  holder: string,
  prefix: string | null,
  db?: ServiceClient
): Promise<boolean> {
  const client = db ?? (await createSupabaseServiceClient());
  const { data, error } = await client.rpc("save_aiflow_screenshot_sweep_cursor", {
    p_holder: holder,
    p_prefix: prefix ?? ""
  });
  if (error) throw new Error(`screenshot sweep cursor: ${error.message}`);
  return data === true;
}
