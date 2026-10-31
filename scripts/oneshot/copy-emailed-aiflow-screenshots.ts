/**
 * copy-emailed-aiflow-screenshots.ts
 *
 * Copies browse captures that an email_log row still points at in
 * `aiflow-screenshots` into `email-attachments` under that same business,
 * then rewrites the attachment to the copy. New sends already do this.
 * This is the backfill for rows written before that.
 *
 * The nightly data-retention sweep runs this copy itself, a few pages per
 * night, under the same lease and time budget, and under a per-run cap on
 * download, upload, and row-write calls. It checks the budget before each
 * row. It writes the completion marker when a fresh scan, itself inside
 * the budget, finds zero resolvable screenshot references and every vps
 * box answered. A path outside the business is refused: counted, left in
 * place, and not a reason to keep the marker closed. The sweep still does
 * not delete that object, because every screenshot path an email names is
 * retained. When a
 * finished scan still finds a resolvable reference, checkpoint_id is
 * cleared so the next run starts from the first row. This script is an
 * optional manual accelerator for the same work. The marker is not written
 * from saved failure counts. An incomplete verify does not write it.
 *
 * Idempotent: a row already rewritten to the deterministic copy path is
 * not uploaded again. A missing source is left linked, counted as a
 * failure, and blocks the marker and the ledger. --apply checkpoints the
 * last central id so a later run resumes there. Dry-run does not write.
 * Merge does not apply it. --business limits the copy and does not write
 * the fleet marker.
 *
 *   set -a && source .env && set +a
 *   npx tsx scripts/oneshot/copy-emailed-aiflow-screenshots.ts
 *   npx tsx scripts/oneshot/copy-emailed-aiflow-screenshots.ts --apply
 *   npx tsx scripts/oneshot/copy-emailed-aiflow-screenshots.ts --business <uuid> --apply
 */
import { loadEnv } from "../../debug/_shared.ts";
import { AIFLOW_SCREENSHOT_BUCKET } from "../../src/lib/ai-flows/screenshot-retention.ts";
import {
  runEmailedScreenshotBackfill,
  updateBoxEmailedScreenshotAttachments,
  writeEmailedScreenshotAttachments
} from "../../src/lib/email/emailed-screenshot-copy.ts";

loadEnv();

const APPLY = process.argv.includes("--apply");

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const BUSINESS_ID = argValue("--business") ?? null;

const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "";
const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
if (!url || !key) {
  console.error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY required in .env");
  process.exit(2);
}

const { createClient } = await import("@supabase/supabase-js");
const { recordOneshotApplied } = await import("./_ledger.ts");

const db = createClient(url, key, { auth: { persistSession: false } });

const summary = await runEmailedScreenshotBackfill({
  db: db as never,
  apply: APPLY,
  businessId: BUSINESS_ID,
  store: {
    async download(bucket, path) {
      const { data, error } = await db.storage.from(bucket).download(path);
      if (error || !data) return { data: null, error: { message: error?.message ?? "no data" } };
      return { data: new Uint8Array(await data.arrayBuffer()), error: null };
    },
    async upload(bucket, path, bytes, contentType) {
      const { error } = await db.storage.from(bucket).upload(path, bytes, {
        contentType,
        upsert: true
      });
      return { error: error ? { message: error.message } : null };
    }
  },
  writeRow: (row, next) =>
    writeEmailedScreenshotAttachments(db as never, row, next, updateBoxEmailedScreenshotAttachments),
  log: (message, details) => {
    console.log(message, JSON.stringify(details));
  }
});

console.log(
  `${APPLY ? "apply" : "dry-run"}: screenshot backfill for ${AIFLOW_SCREENSHOT_BUCKET}`,
  JSON.stringify(summary)
);

if (APPLY && summary.completed) {
  await recordOneshotApplied(db as never, {
    scriptPath: process.argv[1] ?? "copy-emailed-aiflow-screenshots.ts",
    businessId: BUSINESS_ID,
    details: { ...summary }
  });
}

if (APPLY && !summary.completed) process.exit(1);
