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
  type ScreenshotAttachmentRef
} from "../../../supabase/functions/_shared/email_screenshot_copy.ts";

type ServiceClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const EMAILED_SCREENSHOT_PAGE = 100;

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

function asAttachments(value: unknown): MutableAttachment[] | null {
  if (!Array.isArray(value)) return null;
  const out: MutableAttachment[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") return null;
    const att = raw as MutableAttachment;
    if (typeof att.storage_path !== "string" || typeof att.filename !== "string") return null;
    out.push({ ...att });
  }
  return out;
}

/**
 * What one email_log row needs. Unchanged rows (no screenshot bucket, or
 * already rewritten to the deterministic copy path) are no-ops, so a second
 * apply does not upload again. A row that is not an array of attachment
 * objects is left unchanged. The sweep still skips a path on that row that
 * this business owns, so a malformed sibling cannot make the capture deletable.
 */
function planEmailedScreenshotRow(row: EmailAttachmentRow): RowCopyPlan {
  const attachments = asAttachments(row.attachments);
  if (!attachments) return { kind: "unchanged" };
  const copies: CopyPlanItem[] = [];
  const refused: string[] = [];
  let changed = false;
  for (const att of attachments) {
    if (!isAiFlowScreenshotAttachment(att)) continue;
    const dest = emailedScreenshotCopyPath(row.business_id, att.storage_path);
    if (!dest) {
      refused.push(att.storage_path);
      continue;
    }
    copies.push({
      from: att.storage_path,
      to: dest,
      filename: att.filename,
      mimeType: att.mime_type,
      sizeBytes: att.size_bytes
    });
    att.storage_path = dest;
    att.bucket = EMAIL_ATTACHMENTS_BUCKET;
    changed = true;
  }
  if (!changed) {
    return refused.length > 0 ? { kind: "refused", paths: refused } : { kind: "unchanged" };
  }
  return { kind: "copy", next: attachments, copies, refused };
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

/**
 * Copy every still-linked screenshot and rewrite the row. `apply` false
 * counts the plan and does not upload or write. A missing source is left
 * linked so the sweep keeps skipping it. Re-running after a successful
 * rewrite finds no screenshot-bucket attachments.
 */
export async function applyEmailedScreenshotCopies(args: {
  rows: EmailAttachmentRow[];
  store: ScreenshotObjectStore;
  writeRow: (row: EmailAttachmentRow, next: ScreenshotAttachmentRef[]) => Promise<boolean>;
  apply: boolean;
  log?: (message: string, details: Record<string, unknown>) => void;
}): Promise<ApplyEmailedScreenshotCopiesResult> {
  const result: ApplyEmailedScreenshotCopiesResult = {
    copied: 0,
    unchanged: 0,
    refused: 0,
    missing: 0,
    failed: 0
  };
  const log = args.log ?? (() => {});
  for (const row of args.rows) {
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
    for (const copy of plan.copies) {
      const downloaded = await args.store.download(AIFLOW_SCREENSHOT_BUCKET, copy.from);
      if (downloaded.error || !downloaded.data) {
        result.missing += 1;
        failed = true;
        log("emailed screenshot copy: source missing, reference left in place", {
          businessId: row.business_id,
          emailLogId: row.id,
          path: copy.from,
          error: downloaded.error?.message ?? "no data"
        });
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
    if (failed) continue;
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
    for (const path of retainedScreenshotPathsFromAttachments(row.business_id, row.attachments)) {
      out.add(path);
    }
  }
  return out;
}

type ScreenshotReferenceScan = {
  readCentralPage: (offset: number, pageSize: number) => Promise<EmailAttachmentRow[]>;
  listVpsBusinessIds: () => Promise<string[]>;
  readBoxPage: (
    businessId: string,
    offset: number,
    pageSize: number
  ) => Promise<EmailAttachmentRow[]>;
  pastBudget: () => boolean;
};

/**
 * Every screenshot object an email row still names. Null when the scan
 * stops early: the caller must not delete, because a partial set would
 * drop a reference that had not been read yet.
 */
async function collectReferencedScreenshotPaths(
  scan: ScreenshotReferenceScan
): Promise<Set<string> | null> {
  const pageSize = EMAILED_SCREENSHOT_PAGE;
  const out = new Set<string>();
  let offset = 0;
  for (;;) {
    if (scan.pastBudget()) return null;
    const rows = await scan.readCentralPage(offset, pageSize);
    for (const path of referencedPathsFromRows(rows)) out.add(path);
    if (rows.length < pageSize) break;
    offset += rows.length;
  }
  const businesses = await scan.listVpsBusinessIds();
  for (const businessId of businesses) {
    let boxOffset = 0;
    for (;;) {
      if (scan.pastBudget()) return null;
      const rows = await scan.readBoxPage(businessId, boxOffset, pageSize);
      for (const path of referencedPathsFromRows(rows)) out.add(path);
      if (rows.length < pageSize) break;
      boxOffset += rows.length;
    }
  }
  return out;
}

async function resolveDb(db?: ServiceClient): Promise<ServiceClient> {
  if (db) return db;
  return createSupabaseServiceClient();
}

async function readCentralScreenshotEmailPage(
  db: ServiceClient,
  offset: number,
  pageSize: number
): Promise<EmailAttachmentRow[]> {
  const { data, error } = await db
    .from("email_log")
    .select("id, business_id, attachments")
    .contains("attachments", [{ bucket: AIFLOW_SCREENSHOT_BUCKET }])
    .order("id", { ascending: true })
    .range(offset, offset + pageSize - 1);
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
  offset: number,
  pageSize: number
): Promise<EmailAttachmentRow[]> {
  return readMovedRows<EmailAttachmentRow>(businessId, {
    table: "email_log",
    columns: ["id", "business_id", "attachments"],
    order: [{ column: "id", ascending: true }],
    limit: pageSize,
    offset
  });
}

/** Every email_log row that still points at the screenshot bucket. Null if the scan stops early. */
export async function listAllEmailedScreenshotRows(
  pastBudget: () => boolean,
  db?: ServiceClient
): Promise<EmailAttachmentRow[] | null> {
  const client = await resolveDb(db);
  const byId = new Map<string, EmailAttachmentRow>();
  const paths = await collectReferencedScreenshotPaths({
    pastBudget,
    readCentralPage: async (offset, pageSize) => {
      const rows = await readCentralScreenshotEmailPage(client, offset, pageSize);
      for (const row of rows) byId.set(row.id, row);
      return rows;
    },
    listVpsBusinessIds: () => listVpsBusinessIds(client),
    readBoxPage: async (businessId, offset, pageSize) => {
      const rows = await readBoxScreenshotEmailPage(businessId, offset, pageSize);
      for (const row of rows) {
        // The box was asked for this business only. A row that names another
        // business cannot add that tenant's object to the retain set or to
        // the copy list.
        if (row.business_id !== businessId) continue;
        if (retainedScreenshotPathsFromAttachments(row.business_id, row.attachments).length === 0) {
          continue;
        }
        if (!byId.has(row.id)) byId.set(row.id, row);
      }
      return rows;
    }
  });
  if (!paths) return null;
  return [...byId.values()];
}

/** Live scan used by the retention route. Null means do not delete. */
export async function loadLiveReferencedScreenshotPaths(
  pastBudget: () => boolean,
  db?: ServiceClient
): Promise<Set<string> | null> {
  const rows = await listAllEmailedScreenshotRows(pastBudget, db);
  if (!rows) return null;
  return referencedPathsFromRows(rows);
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
  boxUpdate?: (businessId: string, emailLogId: string, attachments: ScreenshotAttachmentRef[]) => Promise<boolean>
): Promise<boolean> {
  const { data, error } = await db
    .from("email_log")
    .update({ attachments: next })
    .eq("id", row.id)
    .eq("business_id", row.business_id)
    .select("id");
  if (error) throw new Error(`email_log attachment rewrite: ${error.message}`);
  if (Array.isArray(data) && data.length > 0) return true;
  if (!boxUpdate) return false;
  return boxUpdate(row.business_id, row.id, next);
}

export async function updateBoxEmailedScreenshotAttachments(
  businessId: string,
  emailLogId: string,
  attachments: ScreenshotAttachmentRef[]
): Promise<boolean> {
  const api = new DataApiClient(businessId);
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
