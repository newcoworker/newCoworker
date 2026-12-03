/**
 * Dry-run report: contacts changed since a date that duplicate an existing
 * contact by email (same business, same email, a different phone).
 *
 * Read-only. Lists the groups the contact-import merge would have caught
 * (placeholder merge or phone mismatch) so the owner can see what the new
 * import behavior changes before trusting it. Prints nothing when there
 * are no duplicates.
 *
 * A group counts when at least one member was created or updated at or
 * after --since, so an old email-keyed placeholder still shows up next to
 * the phone contact that arrived later (placeholder-plus-phone pair).
 *
 * Usage: tsx debug/contact-import-duplicates-report.ts [--since <date>] [businessId]
 *   --since accepts YYYY-MM-DD (UTC midnight) or a full ISO timestamp;
 *   without it, defaults to today at UTC midnight. Garbage dates refuse.
 */
import { loadEnv } from "./_shared.ts";

loadEnv();

const { createSupabaseServiceClient } = await import("../src/lib/supabase/server.ts");
const { findDuplicateEmailGroups, loadDuplicateReportRows, parseReportSince } =
  await import("../src/lib/contacts/import-duplicates.ts");
const { isEmailContactKey } = await import("../supabase/functions/_shared/contact_key.ts");

const argv = process.argv.slice(2);
let sinceArg: string | undefined;
let businessId: string | null = null;
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i] as string;
  if (arg === "--since") {
    sinceArg = argv[++i];
    if (!sinceArg) {
      console.error("--since needs a date value (YYYY-MM-DD or ISO timestamp).");
      process.exit(1);
    }
  } else if (arg.startsWith("--since=")) {
    sinceArg = arg.slice("--since=".length);
  } else if (arg.startsWith("--")) {
    console.error(`Unknown option: ${arg}`);
    process.exit(1);
  } else if (!businessId) {
    businessId = arg;
  } else {
    console.error(`Unexpected argument: ${arg}`);
    process.exit(1);
  }
}

const todayUtc = new Date().toISOString().slice(0, 10);
let since: string;
try {
  since = parseReportSince(sinceArg, `${todayUtc}T00:00:00.000Z`);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

const db = await createSupabaseServiceClient();

// Changed-since rows plus every old email-keyed placeholder (the loader
// fetches placeholders regardless of date, so a placeholder-plus-phone
// pair is grouped instead of dropping to one row).
const { rows, changedCount } = await loadDuplicateReportRows(db, businessId, since);

const groups = findDuplicateEmailGroups(rows, since);

let duplicateContacts = 0;
for (const group of groups) {
  duplicateContacts += group.rows.length;
  const label = group.hasPlaceholder ? " (includes placeholder)" : "";
  console.log(`\n${group.businessId} ${group.email} (${group.rows.length} contacts)${label}:`);
  for (const row of group.rows) {
    const marker = isEmailContactKey(row.customer_e164) ? " (placeholder)" : "";
    console.log(`  ${row.customer_e164}  id=${row.id}  created=${row.created_at}${marker}`);
  }
}

console.log(
  `\n${changedCount} contacts changed since ${since}; ${groups.length} duplicate email groups (${duplicateContacts} contacts).`
);
