/**
 * cleanup-placeholder-phone-contact-pairs.ts: fold existing placeholder
 * contacts into the phone-keyed contact sharing their email.
 *
 * Background: before the contact-import merge, an import that matched an
 * existing contact by email but carried a new phone could create a second
 * row keyed `email:<addr>` next to the phone-keyed row. The merge now folds
 * those at import time; this script repairs the pairs already in the data
 * (about 38 in production per the NCPO).
 *
 * Each pair folds through the identity core's promote path
 * (foldEmailKeyedContactIntoPhone): the phone row keeps tags, memories,
 * interaction counts, and STOP, then the placeholder row is deleted after
 * its links are re-pointed. No raw SQL, no hand-rolled merge.
 *
 * Safety: dry run by default (prints what it WOULD do, writes nothing).
 * --apply requires --business <id> and never accepts --all. On apply the
 * affected pairs are written to a backup JSON file BEFORE any fold runs,
 * and a read-back after applying confirms each placeholder is gone and
 * each phone contact still stands. Ambiguous groups (one placeholder
 * shared by two phones, or two placeholders for one phone) are skipped
 * for owner review, never guessed at. Idempotent: a second run finds
 * nothing to do.
 *
 * Usage:
 *   set -a && source .env && set +a
 *   npx tsx scripts/oneshot/cleanup-placeholder-phone-contact-pairs.ts --business <id>
 *   npx tsx scripts/oneshot/cleanup-placeholder-phone-contact-pairs.ts --business <id> --apply
 *   npx tsx scripts/oneshot/cleanup-placeholder-phone-contact-pairs.ts --business <id> --apply --backup /tmp/pairs.json
 *
 * Never run with --apply against production without the NCPO's go-ahead.
 */
import fs from "node:fs";
import path from "node:path";

import { loadEnv } from "../../debug/_shared.ts";

loadEnv();

const { createSupabaseServiceClient } = await import("../../src/lib/supabase/server.ts");

/**
 * Fold an email-keyed placeholder into the phone-keyed contact that already
 * owns the number (same promote_email_contact_to_phone RPC the identity
 * email fold uses). Local to this oneshot: no production caller needs it.
 * Returns the surviving row, or null when the email key is already gone.
 */
async function foldEmailKeyedContactIntoPhone(
  db: Awaited<ReturnType<typeof createSupabaseServiceClient>>,
  businessId: string,
  emailKey: string,
  phone: string
): Promise<{ id: string; row: Record<string, unknown> } | null> {
  const { data, error } = await db.rpc("promote_email_contact_to_phone", {
    p_business_id: businessId,
    p_email_key: emailKey,
    p_phone: phone
  });
  if (error) {
    if (error.message.includes("not found")) return null;
    throw new Error(error.message);
  }
  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
  const id = typeof row?.id === "string" ? row.id : "";
  if (!row || !id) throw new Error("promote_email_contact_to_phone returned no contact");
  return { id, row };
}
import type {
  CleanupContactRow,
  FoldResult
} from "./cleanup-placeholder-phone-contact-pairs-definition.ts";

const {
  buildBackupPayload,
  findPlaceholderPhonePairs,
  formatReadBack,
  parseCleanupArgs
} = await import("./cleanup-placeholder-phone-contact-pairs-definition.ts");
const { recordOneshotApplied } = await import("./_ledger.ts");

let args;
try {
  args = parseCleanupArgs(process.argv.slice(2));
} catch (err) {
  console.error(`[oneshot] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

if (!args.businessId) {
  console.error("[oneshot] --business <id> is required: this cleanup never runs tenant-wide.");
  process.exit(1);
}
const businessId: string = args.businessId;

const db = await createSupabaseServiceClient();

const PAGE = 1000;
const rows: CleanupContactRow[] = [];
for (let page = 0; ; page++) {
  const { data, error } = await db
    .from("contacts")
    .select("id, business_id, customer_e164, email, created_at, updated_at")
    .eq("business_id", businessId)
    .not("email", "is", null)
    .order("created_at", { ascending: true })
    .range(page * PAGE, page * PAGE + PAGE - 1);
  if (error) {
    console.error(`[oneshot] contacts read: ${error.message}`);
    process.exit(1);
  }
  const batch = (data ?? []) as CleanupContactRow[];
  rows.push(...batch);
  if (batch.length < PAGE) break;
}

const { pairs, skipped } = findPlaceholderPhonePairs(rows);

for (const pair of pairs) {
  console.log(
    `[oneshot] fold   ${pair.placeholder.customer_e164} (id=${pair.placeholder.id}) ` +
      `into ${pair.phone.customer_e164} (id=${pair.phone.id}) [${pair.email}]`
  );
}
for (const skip of skipped) {
  console.log(`[oneshot] skip   ${skip.email}: ${skip.reason}`);
}

if (pairs.length === 0) {
  console.log("[oneshot] nothing to do.");
  process.exit(0);
}

if (!args.apply) {
  console.log(
    `[oneshot] dry run complete (${pairs.length} pair(s), ${skipped.length} skipped). ` +
      `Re-run with --apply --business ${businessId} to write.`
  );
  process.exit(0);
}

// --- Apply: backup first, before any write ---------------------------------

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupPath =
  args.backupPath ??
  path.join(
    process.cwd(),
    "scripts",
    "oneshot",
    "backups",
    `cleanup-placeholder-phone-pairs-${businessId}-${stamp}.json`
  );
try {
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  fs.writeFileSync(
    backupPath,
    JSON.stringify(buildBackupPayload(businessId, pairs, new Date().toISOString()), null, 2) + "\n"
  );
} catch (err) {
  console.error(
    `[oneshot] backup write failed, refusing to fold: ${err instanceof Error ? err.message : String(err)}`
  );
  process.exit(1);
}
console.log(`[oneshot] backup written to ${backupPath} (${pairs.length} pair(s))`);

// --- Fold ------------------------------------------------------------------

const results: FoldResult[] = [];
for (const pair of pairs) {
  try {
    const folded = await foldEmailKeyedContactIntoPhone(
      db,
      businessId,
      pair.placeholder.customer_e164,
      pair.phone.customer_e164
    );
    if (!folded) {
      console.log(`[oneshot] gone    ${pair.placeholder.customer_e164}: already folded elsewhere`);
      results.push({
        email: pair.email,
        placeholderKey: pair.placeholder.customer_e164,
        placeholderId: pair.placeholder.id,
        phoneKey: pair.phone.customer_e164,
        phoneId: pair.phone.id,
        status: "already_gone"
      });
      continue;
    }
    console.log(`[oneshot] folded  ${pair.placeholder.customer_e164} into ${pair.phone.customer_e164}`);
    results.push({
      email: pair.email,
      placeholderKey: pair.placeholder.customer_e164,
      placeholderId: pair.placeholder.id,
      phoneKey: pair.phone.customer_e164,
      phoneId: pair.phone.id,
      status: "folded"
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[oneshot] failed  ${pair.placeholder.customer_e164}: ${message}`);
    results.push({
      email: pair.email,
      placeholderKey: pair.placeholder.customer_e164,
      placeholderId: pair.placeholder.id,
      phoneKey: pair.phone.customer_e164,
      phoneId: pair.phone.id,
      status: "failed",
      detail: message
    });
  }
}

// --- Read-back: confirm each placeholder is gone, each phone stands --------

const allIds = results.flatMap((r) => [r.placeholderId, r.phoneId]);
const { data: surviving, error: readBackErr } = await db
  .from("contacts")
  .select("id")
  .in("id", allIds);
if (readBackErr) {
  console.error(`[oneshot] read-back failed: ${readBackErr.message}`);
  process.exit(1);
}
const survivingIds = new Set(((surviving ?? []) as Array<{ id: string }>).map((r) => r.id));
const verified: FoldResult[] = results.map((r) => {
  if (r.status === "failed") return r;
  if (survivingIds.has(r.placeholderId)) {
    return { ...r, status: "failed", detail: "placeholder still present after fold" };
  }
  if (!survivingIds.has(r.phoneId)) {
    return { ...r, status: "failed", detail: "phone contact missing after fold" };
  }
  return r;
});
console.log(formatReadBack(verified));

await recordOneshotApplied(db, {
  scriptPath: process.argv[1] ?? "cleanup-placeholder-phone-contact-pairs.ts",
  businessId,
  details: {
    backup_path: backupPath,
    folded: verified.filter((r) => r.status === "folded").map((r) => r.email),
    already_gone: verified.filter((r) => r.status === "already_gone").map((r) => r.email),
    failed: verified.filter((r) => r.status === "failed").map((r) => r.email)
  }
});

const failedCount = verified.filter((r) => r.status === "failed").length;
if (failedCount > 0) {
  console.error(`[oneshot] applied with ${failedCount} failure(s); see the read-back above.`);
  process.exit(1);
}
console.log("[oneshot] applied.");
