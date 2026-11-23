/**
 * Dry-run report: contacts created today that duplicate an existing contact
 * by email (same business, same email, a different phone).
 *
 * Read-only. Lists the groups the contact-import merge would have caught
 * (placeholder merge or phone mismatch) so the owner can see what the new
 * import behavior changes before trusting it. Prints nothing when there
 * are no duplicates.
 *
 * Usage: tsx debug/contact-import-duplicates-report.ts [businessId]
 */
import { loadEnv } from "./_shared.ts";

loadEnv();

const { createSupabaseServiceClient } = await import("../src/lib/supabase/server.ts");

const businessId = process.argv[2] ?? null;
const todayUtc = new Date().toISOString().slice(0, 10);
const since = `${todayUtc}T00:00:00.000Z`;

const db = await createSupabaseServiceClient();

type ContactRow = {
  id: string;
  business_id: string;
  customer_e164: string;
  email: string | null;
  created_at: string;
};

const PAGE = 1000;
const rows: ContactRow[] = [];
for (let page = 0; ; page++) {
  let query = db
    .from("contacts")
    .select("id, business_id, customer_e164, email, created_at")
    .gte("created_at", since)
    .order("created_at", { ascending: true })
    .range(page * PAGE, page * PAGE + PAGE - 1);
  if (businessId) query = query.eq("business_id", businessId);
  const { data, error } = await query;
  if (error) throw new Error(`contacts read: ${error.message}`);
  const batch = (data ?? []) as ContactRow[];
  rows.push(...batch);
  if (batch.length < PAGE) break;
}

const groups = new Map<string, ContactRow[]>();
for (const row of rows) {
  const email = (row.email ?? "").trim().toLowerCase();
  if (!email) continue;
  const key = `${row.business_id}|${email}`;
  const group = groups.get(key) ?? [];
  group.push(row);
  groups.set(key, group);
}

let duplicateGroups = 0;
let duplicateContacts = 0;
for (const [key, group] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  const phones = new Set(group.map((r) => r.customer_e164));
  if (group.length < 2 || phones.size < 2) continue;
  duplicateGroups += 1;
  duplicateContacts += group.length;
  const [biz, email] = key.split("|");
  console.log(`\n${biz} ${email} (${group.length} contacts):`);
  for (const row of group) {
    console.log(`  ${row.customer_e164}  id=${row.id}  created=${row.created_at}`);
  }
}

console.log(
  `\n${rows.length} contacts created since ${since}; ${duplicateGroups} duplicate email groups (${duplicateContacts} contacts).`
);
