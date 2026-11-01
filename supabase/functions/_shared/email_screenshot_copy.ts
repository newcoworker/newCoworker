/**
 * Emailed browse captures belong to the email, not to the 90-day screenshot
 * bucket. At send time and in the backfill, a screenshot attachment is copied
 * into `email-attachments` under the same business's prefix and the
 * email_log row is rewritten to that copy.
 *
 * The copy path is the only place tenancy is decided. A source object whose
 * first segment is not this business is refused, so a row can never be used
 * to write into another tenant's prefix.
 */

export const AIFLOW_SCREENSHOT_BUCKET = "aiflow-screenshots";
export const EMAIL_ATTACHMENTS_BUCKET = "email-attachments";

/** Folder under the business prefix. Inbound mail uses `inbound/`, not this. */
export const EMAILED_SCREENSHOT_FOLDER = "flow-screenshot";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ScreenshotAttachmentRef = {
  bucket?: string | null;
  storage_path?: string | null;
};

export function isAiFlowScreenshotAttachment(att: ScreenshotAttachmentRef): boolean {
  return (
    att.bucket === AIFLOW_SCREENSHOT_BUCKET &&
    typeof att.storage_path === "string" &&
    att.storage_path.length > 0
  );
}

/**
 * Object key in `email-attachments`, or null when the source is not an
 * object this business owns. Null is a refusal, not a path to invent.
 */
export function emailedScreenshotCopyPath(
  businessId: string,
  sourcePath: string
): string | null {
  if (!UUID_RE.test(businessId)) return null;
  if (sourcePath.includes("\\") || sourcePath.includes("..")) return null;
  const parts = sourcePath.split("/").filter((part) => part.length > 0);
  if (parts.length < 2) return null;
  if (parts[0] !== businessId) return null;
  if (parts.some((part) => part === ".")) return null;
  return `${businessId}/${EMAILED_SCREENSHOT_FOLDER}/${parts.slice(1).join("/")}`;
}

/**
 * Safety net for the screenshot sweep: an object email_log still names is
 * not deleted. Once the backfill rewrites the row, the path drops out of
 * this set and the 90-day rule applies. This is the only exemption hook.
 */
export function screenshotRetainedForEmail(
  path: string,
  referenced: ReadonlySet<string>
): boolean {
  return referenced.has(path);
}

/**
 * Every aiflow-screenshots object an attachment list names. Ownership does
 * not matter: a path outside this business is still an object an email
 * points at, and the sweep must not delete it. Copying uses
 * `retainedScreenshotPathsFromAttachments`, which still refuses that path.
 */
export function screenshotPathsFromAttachments(attachments: unknown): string[] {
  if (!Array.isArray(attachments)) return [];
  const out: string[] = [];
  for (const raw of attachments) {
    if (!raw || typeof raw !== "object") continue;
    const att = raw as ScreenshotAttachmentRef;
    if (!isAiFlowScreenshotAttachment(att) || typeof att.storage_path !== "string") continue;
    out.push(att.storage_path);
  }
  return out;
}

/**
 * Paths on this business's email row that still point at the screenshot
 * bucket AND live under that same business. A foreign path is not copied
 * and does not count as backfill work still to do. The sweep's retain set
 * is `screenshotPathsFromAttachments`, which keeps that path anyway.
 */
export function retainedScreenshotPathsFromAttachments(
  businessId: string,
  attachments: unknown
): string[] {
  if (!Array.isArray(attachments)) return [];
  const out: string[] = [];
  for (const raw of attachments) {
    if (!raw || typeof raw !== "object") continue;
    const att = raw as ScreenshotAttachmentRef;
    if (!isAiFlowScreenshotAttachment(att) || typeof att.storage_path !== "string") continue;
    if (emailedScreenshotCopyPath(businessId, att.storage_path) === null) continue;
    out.push(att.storage_path);
  }
  return out;
}

export type StagedEmailedScreenshot =
  | { storagePath: string; bucket: string }
  | { error: string };

/**
 * Copy already-downloaded screenshot bytes into email-attachments.
 * The caller has the bytes from the send. Upload failure is returned, not
 * swallowed: the send must retry rather than log a path the sweep can delete.
 */
export async function stageEmailedScreenshot(args: {
  businessId: string;
  sourcePath: string;
  bytes: Uint8Array;
  upload: (
    bucket: string,
    path: string,
    bytes: Uint8Array
  ) => Promise<{ error: { message: string } | null }>;
}): Promise<StagedEmailedScreenshot> {
  const dest = emailedScreenshotCopyPath(args.businessId, args.sourcePath);
  if (!dest) return { error: "screenshot path is outside this business" };
  const uploaded = await args.upload(EMAIL_ATTACHMENTS_BUCKET, dest, args.bytes);
  if (uploaded.error) return { error: `screenshot copy failed: ${uploaded.error.message}` };
  return { storagePath: dest, bucket: EMAIL_ATTACHMENTS_BUCKET };
}

export type FlowEmailScreenshot =
  | { action: "omit" }
  | { action: "fail"; error: string }
  | {
      action: "attach";
      bytes: Uint8Array;
      meta: {
        filename: string;
        mime_type: string;
        size_bytes: number;
        storage_path: string;
        bucket: string;
      };
    };

/**
 * True only for a real not-found: Supabase storage reports "Object not
 * found" (or a 404) when the object is gone, and a null data result with
 * no error means there was nothing to download. The worker download
 * wrapper used to turn a null body into an error shaped "no data"; that
 * shape is also a gone source, not a transient failure. Any other
 * download error (5xx, network blip, timeout) is transient and must
 * retry, not fail.
 */
function isScreenshotDownloadNotFound(args: {
  data: Uint8Array | null;
  error: { message: string } | null;
}): boolean {
  if (!args.error) return args.data === null;
  const message = args.error.message.toLowerCase();
  return (
    message.includes("404") ||
    message.includes("object not found") ||
    message === "no data"
  );
}

/**
 * Download the published capture and copy it into email-attachments.
 * Only a real not-found is terminal: the bytes are already gone, so
 * retrying the send cannot bring them back. Any other download error
 * throws so the run retries, and a copy failure throws as well. The
 * caller must not send until this returns.
 */
export async function resolveFlowEmailScreenshot(args: {
  businessId: string;
  sourcePath: string;
  filename: string;
  download: (
    path: string
  ) => Promise<{ data: Uint8Array | null; error: { message: string } | null }>;
  upload: (
    bucket: string,
    path: string,
    bytes: Uint8Array
  ) => Promise<{ error: { message: string } | null }>;
  log?: (message: string, details: Record<string, unknown>) => void;
}): Promise<FlowEmailScreenshot> {
  const downloaded = await args.download(args.sourcePath);
  if (downloaded.error || !downloaded.data) {
    const detail = downloaded.error?.message ?? "no data";
    if (!isScreenshotDownloadNotFound(downloaded)) {
      throw new Error(`send_email: screenshot download failed: ${detail}`);
    }
    args.log?.("send_email: screenshot source is gone", {
      businessId: args.businessId,
      path: args.sourcePath,
      error: detail
    });
    return {
      action: "fail",
      error: `send_email: screenshot no longer stored: ${detail}`
    };
  }
  const staged = await stageEmailedScreenshot({
    businessId: args.businessId,
    sourcePath: args.sourcePath,
    bytes: downloaded.data,
    upload: args.upload
  });
  if ("error" in staged) throw new Error(`send_email: ${staged.error}`);
  return {
    action: "attach",
    bytes: downloaded.data,
    meta: {
      filename: args.filename,
      mime_type: "image/jpeg",
      size_bytes: downloaded.data.byteLength,
      storage_path: staged.storagePath,
      bucket: staged.bucket
    }
  };
}

/**
 * The send callback runs only after the screenshot copy has succeeded or
 * there was nothing to attach. A copy failure throws out of `resolve` and
 * never reaches `send`.
 */
export async function sendFlowEmailAfterScreenshot<T>(args: {
  resolve: () => Promise<FlowEmailScreenshot>;
  send: (shot: FlowEmailScreenshot) => Promise<T>;
}): Promise<T | { action: "fail"; error: string }> {
  const shot = await args.resolve();
  if (shot.action === "fail") return shot;
  return args.send(shot);
}
