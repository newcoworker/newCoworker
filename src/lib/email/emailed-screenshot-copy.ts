/**
 * Backfill and sweep support for emailed browse captures.
 *
 * Send time (the AiFlow worker) copies each screenshot into
 * `email-attachments` before the email_log row is written. This module is
 * the same rewrite for rows that were stored before that, plus the set of
 * paths the retention sweep must skip while a reference remains.
 *
 * Tenancy: the destination is computed by `emailedScreenshotCopyPath`, which
 * refuses a source that does not already live under this business id.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { DataApiClient } from "@/lib/residency/client";
import { readMovedRows } from "@/lib/residency/read";
import {
  AIFLOW_SCREENSHOT_BUCKET,
  emailedScreenshotCopyPath,
  EMAIL_ATTACHMENTS_BUCKET,
  isAiFlowScreenshotAttachment,
  retainedScreenshotPathsFromAttachments,
  screenshotPathsFromAttachments,
  type ScreenshotAttachmentRef
} from "../../../supabase/functions/_shared/email_screenshot_copy.ts";
import {
  SCREENSHOT_COPY_CALL_TIMEOUT_MS,
  runBoundedCopyCall
} from "@/lib/email/copy-call-timeout";
import { containsJson } from "@/lib/supabase/json-contains";

type ServiceClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const EMAILED_SCREENSHOT_PAGE = 100;

/**
 * Download, upload, and email_log write calls one backfill run may make.
 * Pair of the list and remove caps on the screenshot prune: a page is 100
 * rows, and each copied row is about three calls, so a page started near
 * the deadline must be able to stop before the route's 150s ceiling.
 * Four nightly pages of one screenshot each land on this number.
 */
export const MAX_SCREENSHOT_COPY_CALLS_PER_RUN = 1_200;

type EmailAttachmentRow = {
  id: string;
  business_id: string;
  attachments: unknown;
};

type CopyPlanItem = {
  from: string;
  to: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
};

type RowCopyPlan =
  | { kind: "unchanged" }
  | {
      kind: "copy";
      next: ScreenshotAttachmentRef[];
      copies: CopyPlanItem[];
      refused: string[];
    }
  | { kind: "refused"; paths: string[] };

type MutableAttachment = {
  filename: string;
  mime_type: string;
  size_bytes: number;
  storage_path: string;
  bucket?: string;
};

/**
 * What one email_log row needs. Unchanged rows (no screenshot bucket, or
 * already rewritten to the deterministic copy path) are no-ops, so a second
 * apply does not upload again. A row that is not an array is left unchanged.
 * Attachments are parsed one at a time: a malformed entry is skipped for
 * copying but kept verbatim in the rewritten row, so it never blocks a
 * valid screenshot on the same row from being copied, and the sweep still
 * skips any path that entry names. A malformed entry that itself names a
 * screenshot path still counts as remaining work, so the completion marker
 * stays closed while that reference stands.
 */
function planEmailedScreenshotRow(row: EmailAttachmentRow): RowCopyPlan {
  if (!Array.isArray(row.attachments)) return { kind: "unchanged" };
  const next: ScreenshotAttachmentRef[] = [];
  const copies: CopyPlanItem[] = [];
  const refused: string[] = [];
  let changed = false;
  for (const raw of row.attachments) {
    if (!raw || typeof raw !== "object") {
      next.push(raw as ScreenshotAttachmentRef);
      continue;
    }
    const att = raw as MutableAttachment;
    if (typeof att.storage_path !== "string" || typeof att.filename !== "string") {
      next.push(raw as ScreenshotAttachmentRef);
      continue;
    }
    const parsed = { ...att };
    if (!isAiFlowScreenshotAttachment(parsed)) {
      next.push(parsed);
      continue;
    }
    const dest = emailedScreenshotCopyPath(row.business_id, parsed.storage_path);
    if (!dest) {
      refused.push(parsed.storage_path);
      next.push(parsed);
      continue;
    }
    copies.push({
      from: parsed.storage_path,
      to: dest,
      filename: parsed.filename,
      mimeType: parsed.mime_type,
      sizeBytes: parsed.size_bytes
    });
    parsed.storage_path = dest;
    parsed.bucket = EMAIL_ATTACHMENTS_BUCKET;
    next.push(parsed);
    changed = true;
  }
  if (!changed) {
    return refused.length > 0 ? { kind: "refused", paths: refused } : { kind: "unchanged" };
  }
  return { kind: "copy", next, copies, refused };
}

type ScreenshotObjectStore = {
  download: (
    bucket: string,
    path: string
  ) => Promise<{ data: Uint8Array | null; error: { message: string } | null }>;
  upload: (
    bucket: string,
    path: string,
    bytes: Uint8Array,
    contentType: string
  ) => Promise<{ error: { message: string } | null }>;
};

type ApplyEmailedScreenshotCopiesResult = {
  copied: number;
  unchanged: number;
  refused: number;
  missing: number;
  failed: number;
};

type ApplyPageResult = ApplyEmailedScreenshotCopiesResult & {
  /** True when the time budget or the copy-call cap stopped the page early. */
  stoppedEarly: boolean;
};

type CopyCallBudget = { left: number };

function spendCopyCall(budget: CopyCallBudget | undefined): boolean {
  if (!budget) return true;
  if (budget.left <= 0) return false;
  budget.left -= 1;
  return true;
}

/**
 * Copy every still-linked screenshot and rewrite the row. `apply` false
 * counts the plan and does not upload or write. A missing source is left
 * linked so the sweep keeps skipping it. Re-running after a successful
 * rewrite finds no screenshot-bucket attachments.
 *
 * A source this business does not own is refused. It is counted and logged,
 * the row is left unchanged, and it does not block the completion marker.
 * The sweep still keeps the object: every screenshot path an email names
 * is in the retain set, including this one.
 *
 * `pastBudget` is checked before each row. `copyCalls` counts each
 * download, upload, and row write. Either stop leaves the current row
 * unwritten so the next run retries it.
 */
export async function applyEmailedScreenshotCopies(args: {
  rows: EmailAttachmentRow[];
  store: ScreenshotObjectStore;
  writeRow: (row: EmailAttachmentRow, next: ScreenshotAttachmentRef[]) => Promise<boolean>;
  apply: boolean;
  pastBudget?: () => boolean;
  copyCalls?: CopyCallBudget;
  log?: (message: string, details: Record<string, unknown>) => void;
}): Promise<ApplyPageResult> {
  const result: ApplyPageResult = {
    copied: 0,
    unchanged: 0,
    refused: 0,
    missing: 0,
    failed: 0,
    stoppedEarly: false
  };
  const log = args.log ?? (() => {});
  for (const row of args.rows) {
    if (args.pastBudget?.()) {
      result.stoppedEarly = true;
      break;
    }
    const plan = planEmailedScreenshotRow(row);
    if (plan.kind === "unchanged") {
      result.unchanged += 1;
      continue;
    }
    if (plan.kind === "refused") {
      result.refused += plan.paths.length;
      log("emailed screenshot copy refused: source is outside this business", {
        businessId: row.business_id,
        emailLogId: row.id,
        paths: plan.paths
      });
      continue;
    }
    result.refused += plan.refused.length;
    if (!args.apply) {
      result.copied += plan.copies.length;
      continue;
    }
    let failed = false;
    let halted = false;
    for (const copy of plan.copies) {
      if (!spendCopyCall(args.copyCalls)) {
        halted = true;
        break;
      }
      const downloaded = await args.store.download(AIFLOW_SCREENSHOT_BUCKET, copy.from);
      if (downloaded.error || !downloaded.data) {
        result.missing += 1;
        result.failed += 1;
        failed = true;
        log("emailed screenshot copy: source missing, reference left in place", {
          businessId: row.business_id,
          emailLogId: row.id,
          path: copy.from,
          error: downloaded.error?.message ?? "no data"
        });
        break;
      }
      if (!spendCopyCall(args.copyCalls)) {
        halted = true;
        break;
      }
      const uploaded = await args.store.upload(
        EMAIL_ATTACHMENTS_BUCKET,
        copy.to,
        downloaded.data,
        copy.mimeType || "image/jpeg"
      );
      if (uploaded.error) {
        result.failed += 1;
        failed = true;
        log("emailed screenshot copy: upload failed", {
          businessId: row.business_id,
          emailLogId: row.id,
          path: copy.to,
          error: uploaded.error.message
        });
        break;
      }
    }
    if (halted) {
      result.stoppedEarly = true;
      break;
    }
    if (failed) continue;
    if (!spendCopyCall(args.copyCalls)) {
      result.stoppedEarly = true;
      break;
    }
    const wrote = await args.writeRow(row, plan.next);
    if (!wrote) {
      result.failed += 1;
      log("emailed screenshot copy: email_log update matched no row", {
        businessId: row.business_id,
        emailLogId: row.id
      });
      continue;
    }
    result.copied += plan.copies.length;
  }
  return result;
}

function referencedPathsFromRows(rows: EmailAttachmentRow[]): Set<string> {
  const out = new Set<string>();
  for (const row of rows) {
    for (const path of screenshotPathsFromAttachments(row.attachments)) {
      out.add(path);
    }
  }
  return out;
}

type ScreenshotReferenceScan = {
  /** Keyset page. `afterId` null is the first page. */
  readCentralPage: (afterId: string | null, pageSize: number) => Promise<EmailAttachmentRow[]>;
  listVpsBusinessIds: () => Promise<string[]>;
  readBoxPage: (
    businessId: string,
    afterId: string | null,
    pageSize: number
  ) => Promise<EmailAttachmentRow[]>;
  pastBudget: () => boolean;
};

export type ScreenshotReferenceScanResult = {
  paths: Set<string>;
  /** Box reads that failed. The sweep must not delete those prefixes tonight. */
  excludedBusinessIds: string[];
  /** False when the central scan or the time budget stopped early. Delete nothing. */
  complete: boolean;
};

const BACKFILL_ROW_ID = "emailed-screenshot-backfill";

export function backfillCanFinish(
  counts: { missing: number; failed: number },
  remaining: number
): boolean {
  return counts.missing === 0 && counts.failed === 0 && remaining === 0;
}

/**
 * Every screenshot object an email row still names. Null when the scan
 * stops early: the caller must not delete, because a partial set would
 * drop a reference that had not been read yet.
 */
function nextAfterId(rows: EmailAttachmentRow[], previous: string | null): string | null {
  const last = rows[rows.length - 1]?.id;
  if (!last || last === previous) return null;
  return last;
}

async function collectReferencedScreenshotPaths(
  scan: ScreenshotReferenceScan
): Promise<ScreenshotReferenceScanResult> {
  const pageSize = EMAILED_SCREENSHOT_PAGE;
  const out = new Set<string>();
  const excludedBusinessIds: string[] = [];
  let afterId: string | null = null;
  for (;;) {
    if (scan.pastBudget()) return { paths: out, excludedBusinessIds, complete: false };
    const rows = await scan.readCentralPage(afterId, pageSize);
    for (const path of referencedPathsFromRows(rows)) out.add(path);
    if (rows.length < pageSize) break;
    const next = nextAfterId(rows, afterId);
    if (!next) return { paths: out, excludedBusinessIds, complete: false };
    afterId = next;
  }
  const businesses = await scan.listVpsBusinessIds();
  for (const businessId of businesses) {
    let boxAfter: string | null = null;
    let failed = false;
    for (;;) {
      if (scan.pastBudget()) return { paths: out, excludedBusinessIds, complete: false };
      let rows: EmailAttachmentRow[];
      try {
        rows = await scan.readBoxPage(businessId, boxAfter, pageSize);
      } catch {
        excludedBusinessIds.push(businessId);
        failed = true;
        break;
      }
      for (const path of referencedPathsFromRows(rows)) out.add(path);
      if (rows.length < pageSize) break;
      const next = nextAfterId(rows, boxAfter);
      if (!next) {
        excludedBusinessIds.push(businessId);
        failed = true;
        break;
      }
      boxAfter = next;
    }
    if (failed) continue;
  }
  return { paths: out, excludedBusinessIds, complete: true };
}

async function resolveDb(db?: ServiceClient): Promise<ServiceClient> {
  if (db) return db;
  return createSupabaseServiceClient();
}

async function readCentralScreenshotEmailPage(
  db: ServiceClient,
  afterId: string | null,
  pageSize: number
): Promise<EmailAttachmentRow[]> {
  // jsonb @> [{ bucket }]. containsJson sends that as JSON text. Passing the
  // array to .contains() is serialized as "{[object Object]}" and matches
  // nothing, which is why the nightly prune deleted no screenshots.
  let query = containsJson(
    db.from("email_log").select("id, business_id, attachments"),
    "attachments",
    [{ bucket: AIFLOW_SCREENSHOT_BUCKET }]
  ).order("id", { ascending: true });
  if (afterId) query = query.gt("id", afterId);
  const { data, error } = await query.limit(pageSize);
  if (error) throw new Error(`email_log screenshot scan: ${error.message}`);
  return (data ?? []) as EmailAttachmentRow[];
}

async function listVpsBusinessIds(db: ServiceClient): Promise<string[]> {
  const ids: string[] = [];
  let offset = 0;
  const pageSize = EMAILED_SCREENSHOT_PAGE;
  for (;;) {
    const { data, error } = await db
      .from("businesses")
      .select("id")
      .eq("data_residency_mode", "vps")
      .order("id", { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw new Error(`vps business list: ${error.message}`);
    const rows = (data ?? []) as Array<{ id: string }>;
    for (const row of rows) ids.push(row.id);
    if (rows.length < pageSize) return ids;
    offset += rows.length;
  }
}

async function readBoxScreenshotEmailPage(
  businessId: string,
  afterId: string | null,
  pageSize: number
): Promise<EmailAttachmentRow[]> {
  return readMovedRows<EmailAttachmentRow>(businessId, {
    table: "email_log",
    columns: ["id", "business_id", "attachments"],
    filters: afterId ? [{ column: "id", op: "gt", value: afterId }] : [],
    order: [{ column: "id", ascending: true }],
    limit: pageSize
  });
}

/**
 * Raw box pages one filtered page may walk. The box read has no
 * screenshot filter, so a page of email_log rows is mostly rows that name
 * no screenshot. One filtered page walks up to this many raw pages, so a
 * stretch of unrelated rows does not burn the run's page budget one raw
 * page at a time, while the cap still bounds how far one page can walk.
 */
const BOX_SCREENSHOT_RAW_PAGES_PER_PAGE = 10;

type BoxScreenshotReferencePage = {
  /** Only the rows on the scanned stretch that still name a screenshot. */
  rows: EmailAttachmentRow[];
  /** Raw keyset cursor after the last raw row scanned, for the next call. */
  afterId: string | null;
  /** True when the box has no more raw rows to scan. */
  exhausted: boolean;
  /**
   * True when a full raw page ended on the cursor it started from, so the
   * keyset cannot advance. The caller records the box as failed instead
   * of rereading the same page, which is what the unfiltered loop did.
   */
  stuck: boolean;
};

/**
 * Box email_log rows that still name a screenshot, scanned past rows that
 * do not. A call returns at most pageSize screenshot rows. exhausted is
 * true only when the raw scan reached the end of the box, so a short
 * filtered page is not mistaken for the end while unscanned rows remain.
 * When exhausted is false, afterId always advanced past the scanned rows,
 * so the caller makes progress even when a call found no screenshot rows.
 * The budget is checked before every raw read: a raw read can run the
 * Data API 10s timeout, so a walk that checked once could run long past
 * the run ceiling. A budget stop returns the rows read so far with
 * exhausted false and the cursor after the last scanned raw row, so the
 * caller resumes the walk instead of treating it as finished.
 */
async function readBoxScreenshotReferencePage(
  businessId: string,
  afterId: string | null,
  pageSize: number,
  pastBudget: () => boolean
): Promise<BoxScreenshotReferencePage> {
  const rows: EmailAttachmentRow[] = [];
  let cursor = afterId;
  for (let scanned = 0; scanned < BOX_SCREENSHOT_RAW_PAGES_PER_PAGE; scanned += 1) {
    if (pastBudget()) {
      return { rows, afterId: cursor, exhausted: false, stuck: false };
    }
    const page = await readBoxScreenshotEmailPage(businessId, cursor, pageSize);
    for (const row of page) {
      if (retainedScreenshotPathsFromAttachments(row.business_id, row.attachments).length > 0) {
        rows.push(row);
      }
    }
    if (page.length < pageSize) {
      return { rows, afterId: nextAfterId(page, cursor), exhausted: true, stuck: false };
    }
    const next = nextAfterId(page, cursor);
    if (!next) return { rows, afterId: cursor, exhausted: false, stuck: true };
    cursor = next;
    if (rows.length >= pageSize) break;
  }
  return { rows, afterId: cursor, exhausted: false, stuck: false };
}

type EmailedScreenshotListing = {
  rows: EmailAttachmentRow[];
  /** Screenshot paths named by the pages that were read, refused ones included. */
  paths: Set<string>;
  excludedBusinessIds: string[];
  complete: boolean;
};

/** Every email_log row that still points at the screenshot bucket. */
export async function listAllEmailedScreenshotRows(
  pastBudget: () => boolean,
  db?: ServiceClient
): Promise<EmailedScreenshotListing> {
  const client = await resolveDb(db);
  const byId = new Map<string, EmailAttachmentRow>();
  const scan = await collectReferencedScreenshotPaths({
    pastBudget,
    readCentralPage: async (afterId, pageSize) => {
      const rows = await readCentralScreenshotEmailPage(client, afterId, pageSize);
      for (const row of rows) byId.set(row.id, row);
      return rows;
    },
    listVpsBusinessIds: () => listVpsBusinessIds(client),
    readBoxPage: async (businessId, afterId, pageSize) => {
      const rows = await readBoxScreenshotEmailPage(businessId, afterId, pageSize);
      for (const row of rows) {
        // The box was asked for this business only. A row for someone else
        // is not copied. Its screenshot paths still stay in the retain set,
        // because this function returns the whole page and the scan keeps
        // every aiflow-screenshots path on it.
        if (row.business_id !== businessId) continue;
        if (screenshotPathsFromAttachments(row.attachments).length === 0) continue;
        if (!byId.has(row.id)) byId.set(row.id, row);
      }
      return rows;
    }
  });
  return {
    rows: scan.complete ? [...byId.values()] : [],
    paths: scan.complete ? scan.paths : new Set<string>(),
    excludedBusinessIds: scan.excludedBusinessIds,
    complete: scan.complete
  };
}

/** Live scan used by the retention route. complete false means do not delete. */
export async function loadLiveReferencedScreenshotPaths(
  pastBudget: () => boolean,
  db?: ServiceClient
): Promise<ScreenshotReferenceScanResult> {
  const listed = await listAllEmailedScreenshotRows(pastBudget, db);
  if (!listed.complete) {
    return { paths: new Set(), excludedBusinessIds: listed.excludedBusinessIds, complete: false };
  }
  return {
    paths: listed.paths,
    excludedBusinessIds: listed.excludedBusinessIds,
    complete: true
  };
}

/**
 * Write the rewritten attachments. Central first. A vps row that central
 * already purged is updated on the box. Both writes are the same bytes, so
 * a journal replay of the central write does not diverge from the box write.
 */
export async function writeEmailedScreenshotAttachments(
  db: ServiceClient,
  row: EmailAttachmentRow,
  next: ScreenshotAttachmentRef[],
  boxUpdate?: (businessId: string, emailLogId: string, attachments: ScreenshotAttachmentRef[]) => Promise<boolean>,
  timeoutMs: number = SCREENSHOT_COPY_CALL_TIMEOUT_MS
): Promise<boolean> {
  const { data, error } = await runBoundedCopyCall(timeoutMs, async (signal) =>
    db
      .from("email_log")
      .update({ attachments: next })
      .eq("id", row.id)
      .eq("business_id", row.business_id)
      .abortSignal(signal)
      .select("id")
  );
  if (error) throw new Error(`email_log attachment rewrite: ${error.message}`);
  if (Array.isArray(data) && data.length > 0) return true;
  if (!boxUpdate) return false;
  return boxUpdate(row.business_id, row.id, next);
}

export async function updateBoxEmailedScreenshotAttachments(
  businessId: string,
  emailLogId: string,
  attachments: ScreenshotAttachmentRef[],
  timeoutMs: number = SCREENSHOT_COPY_CALL_TIMEOUT_MS
): Promise<boolean> {
  const api = new DataApiClient(businessId, { timeoutMs });
  const res = await api.update({
    table: "email_log",
    set: { attachments },
    filters: [
      { column: "id", op: "eq", value: emailLogId },
      { column: "business_id", op: "eq", value: businessId }
    ],
    returning: true
  });
  if (!res.ok) throw new Error(`box email_log rewrite: ${res.message}`);
  return res.rows.length > 0;
}

type EmailedScreenshotCheckpoint = {
  lastId: string | null;
  copied: number;
  unchanged: number;
  refused: number;
  missing: number;
  failed: number;
};

function emptyCheckpoint(): EmailedScreenshotCheckpoint {
  return { lastId: null, copied: 0, unchanged: 0, refused: 0, missing: 0, failed: 0 };
}

function checkpointFromDetails(value: unknown, lastId: string | null): EmailedScreenshotCheckpoint {
  const details = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const num = (key: string) => (typeof details[key] === "number" ? details[key] : 0);
  return {
    lastId,
    copied: num("copied"),
    unchanged: num("unchanged"),
    refused: num("refused"),
    missing: num("missing"),
    failed: num("failed")
  };
}

export async function readEmailedScreenshotCheckpoint(
  db: ServiceClient
): Promise<EmailedScreenshotCheckpoint> {
  const { data, error } = await db
    .from("aiflow_screenshot_retention")
    .select("completed_at, checkpoint_id, details")
    .eq("id", BACKFILL_ROW_ID)
    .maybeSingle();
  if (error) throw new Error(`screenshot backfill checkpoint: ${error.message}`);
  if (!data || data.completed_at) return emptyCheckpoint();
  return checkpointFromDetails(data.details, data.checkpoint_id ?? null);
}

/**
 * Save the resume cursor and the counts so far. completed_at is deliberately
 * absent from this upsert: on conflict only the listed columns change, so a
 * gate that already opened stays open. A checkpoint write on a later night
 * must never reopen the gate, because a run that then stops at maxPages or
 * the time budget would never rewrite the marker and pruning would stay off.
 * A fresh row still gets a null completed_at because the column is nullable. Only
 * markEmailedScreenshotBackfillComplete ever sets completed_at, and only
 * clearEmailedScreenshotCheckpoint ever moves the cursor without counts.
 */
export async function writeEmailedScreenshotCheckpoint(
  db: ServiceClient,
  checkpoint: EmailedScreenshotCheckpoint
): Promise<void> {
  const { error } = await db.from("aiflow_screenshot_retention").upsert({
    id: BACKFILL_ROW_ID,
    checkpoint_id: checkpoint.lastId,
    details: {
      copied: checkpoint.copied,
      unchanged: checkpoint.unchanged,
      refused: checkpoint.refused,
      missing: checkpoint.missing,
      failed: checkpoint.failed
    },
    updated_at: new Date().toISOString()
  });
  if (error) throw new Error(`screenshot backfill checkpoint write: ${error.message}`);
}

/** True only when the backfill row has completed_at. A missing row is not finished. */
export async function emailedScreenshotBackfillFinished(db?: ServiceClient): Promise<boolean> {
  const client = await resolveDb(db);
  const { data, error } = await client
    .from("aiflow_screenshot_retention")
    .select("completed_at")
    .eq("id", BACKFILL_ROW_ID)
    .maybeSingle();
  if (error) throw new Error(`screenshot backfill marker: ${error.message}`);
  return Boolean(data?.completed_at);
}

/**
 * Writes the completion marker only when nothing still points at the screenshot
 * bucket and nothing was missing. Otherwise it does not write.
 */
export async function markEmailedScreenshotBackfillComplete(
  db: ServiceClient,
  args: { missing: number; failed: number; remaining: number; details?: Record<string, unknown> }
): Promise<boolean> {
  if (!backfillCanFinish(args, args.remaining)) return false;
  const { error } = await db.from("aiflow_screenshot_retention").upsert({
    id: BACKFILL_ROW_ID,
    completed_at: new Date().toISOString(),
    checkpoint_id: null,
    details: args.details ?? {},
    updated_at: new Date().toISOString()
  });
  if (error) throw new Error(`screenshot backfill marker write: ${error.message}`);
  return true;
}

type EmailedScreenshotBackfillResult = ApplyEmailedScreenshotCopiesResult & {
  remaining: number;
  completed: boolean;
  excludedBusinessIds: string[];
};

function addCopyCounts(
  into: ApplyEmailedScreenshotCopiesResult,
  from: ApplyEmailedScreenshotCopiesResult
): void {
  into.copied += from.copied;
  into.unchanged += from.unchanged;
  into.refused += from.refused;
  into.missing += from.missing;
  into.failed += from.failed;
}

/**
 * Rows that still name a screenshot this business owns. A refused path is
 * unresolvable, so it does not count here and does not block the marker.
 * It stays in the retain set, so the sweep does not delete that object.
 */
function resolvableScreenshotRows(rows: EmailAttachmentRow[]): number {
  let count = 0;
  for (const row of rows) {
    if (retainedScreenshotPathsFromAttachments(row.business_id, row.attachments).length > 0) {
      count += 1;
    }
  }
  return count;
}

/**
 * Drop the keyset cursor without touching completed_at. The next run reads
 * from the first email_log id. Used when a finished scan still finds a
 * resolvable reference behind the cursor (a refused row does not do this).
 */
async function clearEmailedScreenshotCheckpoint(db: ServiceClient): Promise<void> {
  const { error } = await db.from("aiflow_screenshot_retention").upsert({
    id: BACKFILL_ROW_ID,
    checkpoint_id: null,
    updated_at: new Date().toISOString()
  });
  if (error) throw new Error(`screenshot backfill checkpoint clear: ${error.message}`);
}

/**
 * Per-business box cursor, kept as its own row in the same gate table so no
 * migration is needed and the service-role-only grants already cover it.
 * The fleet checkpoint row is never touched by these helpers, and the gate
 * marker row (BACKFILL_ROW_ID) is never read here, so a box cursor cannot
 * open, close, or impersonate the gate.
 *
 * Why a cursor at all: the box read has no screenshot-bucket filter (the
 * box API read returns every email_log row), so without one each night
 * rereads from the first id and rows past the leftover page budget are
 * never copied. The cursor advances only past a page that was fully
 * processed: a page that stopped early, missed a source, or failed a write
 * leaves the cursor where it was, so the next night retries that page.
 *
 * Only fleet runs read or write box cursors. A single-business run filters
 * rows to that business, so letting it move the shared cursor would skip
 * rows it never looked at.
 */
function boxBackfillRowId(businessId: string): string {
  return `${BACKFILL_ROW_ID}:box:${businessId}`;
}

async function readBoxEmailedScreenshotCheckpoint(
  db: ServiceClient,
  businessId: string
): Promise<string | null> {
  const { data, error } = await db
    .from("aiflow_screenshot_retention")
    .select("checkpoint_id")
    .eq("id", boxBackfillRowId(businessId))
    .maybeSingle();
  if (error) throw new Error(`screenshot box backfill checkpoint: ${error.message}`);
  if (!data || typeof data.checkpoint_id !== "string") return null;
  return data.checkpoint_id;
}

async function writeBoxEmailedScreenshotCheckpoint(
  db: ServiceClient,
  businessId: string,
  lastId: string
): Promise<void> {
  const { error } = await db.from("aiflow_screenshot_retention").upsert({
    id: boxBackfillRowId(businessId),
    checkpoint_id: lastId,
    updated_at: new Date().toISOString()
  });
  if (error) throw new Error(`screenshot box backfill checkpoint write: ${error.message}`);
}

async function clearBoxEmailedScreenshotCheckpoint(
  db: ServiceClient,
  businessId: string
): Promise<void> {
  const { error } = await db.from("aiflow_screenshot_retention").upsert({
    id: boxBackfillRowId(businessId),
    checkpoint_id: null,
    updated_at: new Date().toISOString()
  });
  if (error) throw new Error(`screenshot box backfill checkpoint clear: ${error.message}`);
}

/**
 * Copies every still-linked screenshot and, on --apply, checkpoints after
 * each central page so a later run resumes at the last id, and after each
 * fully processed box page so a later run resumes that business's box
 * instead of rereading it from the first id. Box pages are filtered to
 * rows that still name a screenshot, so a stretch of unrelated box rows
 * does not burn the page budget one raw page at a time. Checkpoint writes
 * never touch completed_at, so a gate that already opened stays open even
 * when a later run stops at maxPages or the time budget. The completion
 * marker is written only when a fresh scan finds no resolvable references,
 * nothing was missing, every vps box answered, and that scan itself
 * finished inside the budget. Once the marker exists, the trailing verify
 * is skipped: the route's retain scan is the check that gates the prune,
 * and running both scans in one budget is what starved it. A refused path
 * is counted on the result and does not keep the marker closed. When the
 * scan does finish and a resolvable reference remains, checkpoint_id is
 * cleared so the next run starts over, and every box cursor is cleared
 * with it. A single --business run does not move the fleet checkpoint,
 * any box cursor, or write the marker.
 */
export async function runEmailedScreenshotBackfill(args: {
  db: ServiceClient;
  store: ScreenshotObjectStore;
  writeRow: (row: EmailAttachmentRow, next: ScreenshotAttachmentRef[]) => Promise<boolean>;
  apply: boolean;
  businessId?: string | null;
  /** Central plus box pages to copy this call. Omitted means no page cap. */
  maxPages?: number;
  /** Download, upload, and row-write calls. Omitted uses the per-run cap. */
  maxCopyCalls?: number;
  pastBudget?: () => boolean;
  log?: (message: string, details: Record<string, unknown>) => void;
}): Promise<EmailedScreenshotBackfillResult> {
  const log = args.log ?? (() => {});
  const businessId = args.businessId ?? null;
  const scope = (rows: EmailAttachmentRow[]) =>
    businessId ? rows.filter((row) => row.business_id === businessId) : rows;
  const totals: ApplyEmailedScreenshotCopiesResult = {
    copied: 0,
    unchanged: 0,
    refused: 0,
    missing: 0,
    failed: 0
  };
  const excludedBusinessIds: string[] = [];

  if (!args.apply) {
    const listed = await listAllEmailedScreenshotRows(() => false, args.db);
    if (!listed.complete) {
      return { ...totals, failed: 1, remaining: -1, completed: false, excludedBusinessIds };
    }
    const summary = await applyEmailedScreenshotCopies({
      rows: scope(listed.rows),
      store: args.store,
      writeRow: args.writeRow,
      apply: false,
      log
    });
    return {
      ...summary,
      remaining: scope(listed.rows).length,
      completed: false,
      excludedBusinessIds: listed.excludedBusinessIds
    };
  }

  // Once the gate marker exists, the trailing full verify would be a second
  // full scan on top of the route's retain scan, sharing the same budget.
  // Skip it: the copy loop below still makes progress, and the route's
  // retain scan remains the check that gates the prune. A night that
  // writes the marker for the first time still runs the verify, because
  // the marker did not exist when this run started.
  const markerExisted = businessId
    ? false
    : await emailedScreenshotBackfillFinished(args.db);
  const checkpoint = businessId ? emptyCheckpoint() : await readEmailedScreenshotCheckpoint(args.db);
  let afterId = checkpoint.lastId;
  let pages = 0;
  let stoppedEarly = false;
  const maxPages = args.maxPages ?? Number.POSITIVE_INFINITY;
  const pastBudget = args.pastBudget ?? (() => false);
  const copyCalls: CopyCallBudget = {
    left: args.maxCopyCalls ?? MAX_SCREENSHOT_COPY_CALLS_PER_RUN
  };
  const stopBeforePage = () => {
    if (pastBudget() || pages >= maxPages) {
      stoppedEarly = true;
      return true;
    }
    pages += 1;
    return false;
  };
  for (;;) {
    if (stopBeforePage()) break;
    const page = await readCentralScreenshotEmailPage(args.db, afterId, EMAILED_SCREENSHOT_PAGE);
    const summary = await applyEmailedScreenshotCopies({
      rows: scope(page),
      store: args.store,
      writeRow: args.writeRow,
      apply: true,
      pastBudget,
      copyCalls,
      log
    });
    addCopyCounts(totals, summary);
    if (summary.stoppedEarly || summary.missing > 0 || summary.failed > 0) {
      stoppedEarly = true;
      break;
    }
    if (page.length === 0) break;
    const next = nextAfterId(page, afterId);
    if (!next) {
      totals.failed += 1;
      stoppedEarly = true;
      break;
    }
    afterId = next;
    if (!businessId) {
      // Totals so far, not a fresh zero: a run that stops at maxPages or the
      // time budget on a later page still leaves real progress behind.
      await writeEmailedScreenshotCheckpoint(args.db, { ...totals, lastId: afterId });
    }
    if (page.length < EMAILED_SCREENSHOT_PAGE) break;
  }

  let boxBusinesses: string[] = [];
  if (!stoppedEarly) {
    const businesses = businessId ? [businessId] : await listVpsBusinessIds(args.db);
    boxBusinesses = businesses;
    for (const id of businesses) {
      // Fleet runs resume the box where the last night stopped. A scoped
      // run starts at the first id and never moves the shared cursor.
      let boxAfter: string | null = businessId
        ? null
        : await readBoxEmailedScreenshotCheckpoint(args.db, id);
      for (;;) {
        if (stopBeforePage()) break;
        let page: BoxScreenshotReferencePage;
        try {
          page = await readBoxScreenshotReferencePage(id, boxAfter, EMAILED_SCREENSHOT_PAGE, pastBudget);
        } catch (err) {
          excludedBusinessIds.push(id);
          totals.failed += 1;
          stoppedEarly = true;
          log("emailed screenshot copy: box scan failed", {
            businessId: id,
            error: err instanceof Error ? err.message : String(err)
          });
          break;
        }
        const summary = await applyEmailedScreenshotCopies({
          rows: scope(page.rows),
          store: args.store,
          writeRow: args.writeRow,
          apply: true,
          pastBudget,
          copyCalls,
          log
        });
        addCopyCounts(totals, summary);
        if (summary.stoppedEarly || summary.missing > 0 || summary.failed > 0) {
          stoppedEarly = true;
          break;
        }
        if (page.stuck) {
          excludedBusinessIds.push(id);
          totals.failed += 1;
          stoppedEarly = true;
          break;
        }
        if (!businessId && page.afterId !== null) {
          // Only a fully processed page moves the cursor, so a night that
          // stops at the page budget resumes past the rows it already
          // copied instead of rereading the box from the first id.
          await writeBoxEmailedScreenshotCheckpoint(args.db, id, page.afterId);
        }
        if (page.afterId !== null) boxAfter = page.afterId;
        if (page.exhausted) break;
      }
      if (stoppedEarly) break;
    }
  }

  if (businessId || stoppedEarly || markerExisted) {
    return { ...totals, remaining: -1, completed: false, excludedBusinessIds };
  }
  const verify = await listAllEmailedScreenshotRows(pastBudget, args.db);
  const remaining = verify.complete ? resolvableScreenshotRows(verify.rows) : -1;
  if (verify.complete && remaining > 0) {
    await clearEmailedScreenshotCheckpoint(args.db);
    // Box ids are random uuids, so a row created after a box cursor passed
    // it can sort before that cursor. The full verify just found a leftover
    // row, so clear every box cursor and let the next night rescan from the
    // first id instead of resuming past it.
    for (const id of boxBusinesses) {
      await clearBoxEmailedScreenshotCheckpoint(args.db, id);
    }
  }
  const fresh =
    verify.complete &&
    remaining === 0 &&
    verify.excludedBusinessIds.length === 0 &&
    excludedBusinessIds.length === 0;
  const completed =
    fresh &&
    (await markEmailedScreenshotBackfillComplete(args.db, {
      missing: 0,
      failed: 0,
      remaining: 0,
      details: { ...totals, remaining }
    }));
  return { ...totals, remaining, completed, excludedBusinessIds };
}
