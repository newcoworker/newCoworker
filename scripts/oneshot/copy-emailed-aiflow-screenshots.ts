/**
 * copy-emailed-aiflow-screenshots.ts
 *
 * Copies browse captures that an email_log row still points at in
 * `aiflow-screenshots` into `email-attachments` under that same business,
 * then rewrites the attachment to the copy. New sends already do this.
 * This is the backfill for rows written before that.
 *
 * The daily screenshot sweep skips any object email_log still names, so
 * this can run after the sweep code is deployed without those emails
 * losing their only copy. Run it before you want those old screenshot
 * objects to become eligible for the 90-day delete.
 *
 * Idempotent: a row already rewritten to the deterministic copy path is
 * not uploaded again. A missing source is left linked and reported.
 * Dry-run by default. Ledger-recorded on --apply. Merge does not apply it.
 *
 *   set -a && source .env && set +a
 *   npx tsx scripts/oneshot/copy-emailed-aiflow-screenshots.ts
 *   npx tsx scripts/oneshot/copy-emailed-aiflow-screenshots.ts --apply
 *   npx tsx scripts/oneshot/copy-emailed-aiflow-screenshots.ts --business <uuid> --apply
 */
import { loadEnv } from "../../debug/_shared.ts";
import { AIFLOW_SCREENSHOT_BUCKET } from "../../src/lib/ai-flows/screenshot-retention.ts";
import {
  applyEmailedScreenshotCopies,
  listAllEmailedScreenshotRows,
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

const rows = await listAllEmailedScreenshotRows(() => false, db as never);
if (!rows) {
  console.error("email reference scan did not finish");
  process.exit(1);
}
const scoped = BUSINESS_ID ? rows.filter((row) => row.business_id === BUSINESS_ID) : rows;
console.log(
  `${APPLY ? "apply" : "dry-run"}: ${scoped.length} email row(s) still point at ${AIFLOW_SCREENSHOT_BUCKET}`
);

const summary = await applyEmailedScreenshotCopies({
  rows: scoped,
  apply: APPLY,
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

console.log(JSON.stringify({ apply: APPLY, ...summary }));

if (APPLY && summary.failed === 0) {
  await recordOneshotApplied(db as never, {
    scriptPath: process.argv[1] ?? "copy-emailed-aiflow-screenshots.ts",
    businessId: BUSINESS_ID,
    details: { ...summary, rows: scoped.length }
  });
}

if (summary.failed > 0) process.exit(1);
