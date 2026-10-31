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
 * Paths on this business's email row that still point at the screenshot
 * bucket AND live under that same business. A foreign key on the row is
 * ignored so it cannot shield another tenant's object.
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
