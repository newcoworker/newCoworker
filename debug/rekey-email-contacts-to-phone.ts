#!/usr/bin/env tsx
/**
 * Rekey email-keyed contacts that already have a usable phone alias.
 *
 * The phone becomes customer_e164 via promote_email_contact_to_phone (the
 * same function import and inbound SMS/voice use). The address stays in
 * email. A second contact already keyed by that phone is merged in, and
 * STOP / do-not-contact state is kept. Email-only contacts with no dialable
 * alias are left alone.
 *
 * This does not run on deploy. Dry-run is the default. --apply refuses to
 * run without --tenant so a fleet-wide write cannot happen by accident.
 *
 * Usage:
 *   tsx debug/rekey-email-contacts-to-phone.ts --tenant "BA Fitness"
 *   tsx debug/rekey-email-contacts-to-phone.ts --tenant <business-uuid> --apply
 *   tsx debug/rekey-email-contacts-to-phone.ts --dry-run
 *
 * --apply refuses when the dry-run prediction shows any merges, unless
 * --allow-merge is passed. --expect <n> aborts before writing when the
 * candidate count differs from n, so a condition like "same N contacts and
 * 0 merges" is enforced at write time, not just by whoever runs it.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { emailIlikePattern } from "../supabase/functions/_shared/contact_key.ts";
import { usablePhoneAlias } from "../src/lib/contacts/phone-primary.ts";
import { loadEnv } from "./_shared.ts";

// loadEnv() runs inside main(), not at module scope: this module is
// imported by the unit suite, and a module-scope call would re-read the
// repo .env and put the live credentials back after tests/setup-env.ts
// stripped them (see debug/audit-account.ts for the same pattern).
// The loader is an injectable parameter so the unit suite can pass a
// no-op: main() must never re-read the repo .env under test, or it would
// write back every credential the setup stripped (Bugbot mQDo). The CLI
// entry below calls main() with the default, so production behavior is
// unchanged.

type Candidate = {
  id: string;
  business_id: string;
  customer_e164: string;
  email: string | null;
  display_name: string | null;
  alias_e164s: string[] | null;
  do_not_contact: boolean | null;
  phone: string;
};

const PAGE = 1000;

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1]!.startsWith("--")
    ? process.argv[i + 1]!
    : null;
}

/**
 * Strict --expect parsing: only "--expect N" and "--expect=N" with digits
 * only. Any other --expect form is a usage error, exit 2, before any
 * Supabase connection: the loose arg() helper returned null for a valueless
 * --expect, for --expect followed by another flag, and for "--expect=5"
 * (never seen at all), so expect stayed null and the guard was silently
 * skipped while --apply wrote.
 */
function parseExpect(): number | null {
  for (let i = 0; i < process.argv.length; i++) {
    const token = process.argv[i]!;
    if (token === "--expect") {
      const value = process.argv[i + 1];
      if (value === undefined || !/^\d+$/.test(value)) {
        fail("--expect takes a non-negative integer: pass --expect <n> or --expect=<n>.", 2);
      }
      return Number(value);
    }
    if (token.startsWith("--expect=")) {
      const value = token.slice("--expect=".length);
      if (!/^\d+$/.test(value)) {
        fail("--expect takes a non-negative integer: pass --expect <n> or --expect=<n>.", 2);
      }
      return Number(value);
    }
  }
  return null;
}

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

export async function resolveTenant(db: SupabaseClient, raw: string): Promise<{ id: string; name: string }> {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (uuid.test(raw)) {
    const { data, error } = await db.from("businesses").select("id, name").eq("id", raw).maybeSingle();
    if (error) fail(`tenant lookup: ${error.message}`);
    if (!data) fail(`no business with id ${raw}`, 2);
    return data as { id: string; name: string };
  }
  // Exact name match first, with .eq, NOT ilike: PostgREST translates `*`
  // to `%` while parsing a like/ilike pattern, before SQL ever sees it, so
  // a business name containing `*` cannot be escaped (see the
  // isEmailKeyAddress comment in contact_key.ts, which refuses `*` in email
  // keys for this reason). An ilike exact step would let "Zq*Escape Gym"
  // match "ZqXEscape Gym" and rekey the WRONG tenant's contacts. `%` and
  // `_` are still escaped by emailIlikePattern for the fuzzy step below.
  const exact = await db.from("businesses").select("id, name").eq("name", raw);
  if (exact.error) fail(`tenant lookup: ${exact.error.message}`);
  let rows = (exact.data ?? []) as Array<{ id: string; name: string }>;
  if (rows.length === 0) {
    if (raw.includes("*")) {
      fail(
        `no business named exactly "${raw}", and the name contains "*" which cannot be used in a pattern match; use the exact business name or the business UUID`,
        2
      );
    }
    const escaped = emailIlikePattern(raw);
    const fuzzy = await db.from("businesses").select("id, name").ilike("name", `%${escaped}%`);
    if (fuzzy.error) fail(`tenant lookup: ${fuzzy.error.message}`);
    rows = (fuzzy.data ?? []) as Array<{ id: string; name: string }>;
  }
  if (rows.length !== 1) {
    const listed = rows.map((row) => `${row.name} ${row.id}`).join("; ") || "(none)";
    fail(`expected exactly one business matching "${raw}", found ${rows.length}: ${listed}`, 2);
  }
  return rows[0]!;
}

async function loadCandidates(db: SupabaseClient, businessId: string | null): Promise<Candidate[]> {
  const found: Candidate[] = [];
  let afterId = "";
  for (;;) {
    let query = db
      .from("contacts")
      .select("id, business_id, customer_e164, email, display_name, alias_e164s, do_not_contact")
      .like("customer_e164", "email:%")
      .order("id", { ascending: true })
      .limit(PAGE);
    if (businessId) query = query.eq("business_id", businessId);
    if (afterId) query = query.gt("id", afterId);
    const { data, error } = await query;
    if (error) fail(`contact scan: ${error.message}`);
    const page = (data ?? []) as Array<Omit<Candidate, "phone">>;
    for (const row of page) {
      const phone = usablePhoneAlias(row.alias_e164s);
      if (!phone) continue;
      found.push({ ...row, phone });
    }
    if (page.length < PAGE) break;
    afterId = page[page.length - 1]!.id;
  }
  return found;
}

function sampleOf(rows: Candidate[]): unknown[] {
  return rows.slice(0, 8).map((row) => ({
    id: row.id,
    business_id: row.business_id,
    email_key: row.customer_e164,
    email: row.email,
    name: row.display_name,
    phone: row.phone,
    aliases: row.alias_e164s,
    do_not_contact: row.do_not_contact === true
  }));
}

/**
 * Per-tenant dry-run counts, from the pre-apply candidates plus the set of
 * phone keys that already exist as contacts.
 *
 * predictedMerge is the dry-run prediction of the apply-time "merged"
 * count: a candidate merges when a phone-keyed contact with its phone
 * already exists in the same business, or when an earlier candidate in the
 * same business already claimed that phone (at apply time the first one
 * promotes in place and the later ones fold into it). Pure, so the report
 * math is unit-testable without a database.
 */
export function byTenantReport(
  rows: Array<Pick<Candidate, "business_id" | "phone" | "do_not_contact">>,
  existingPhoneKeys: ReadonlySet<string>
): Array<{ business_id: string; count: number; doNotContact: number; predictedMerge: number }> {
  const seenPhones = new Set<string>();
  const byId = new Map<
    string,
    { business_id: string; count: number; doNotContact: number; predictedMerge: number }
  >();
  for (const row of rows) {
    const key = `${row.business_id}:${row.phone}`;
    const entry = byId.get(row.business_id) ?? {
      business_id: row.business_id,
      count: 0,
      doNotContact: 0,
      predictedMerge: 0
    };
    entry.count += 1;
    if (row.do_not_contact === true) entry.doNotContact += 1;
    if (existingPhoneKeys.has(key) || seenPhones.has(key)) entry.predictedMerge += 1;
    seenPhones.add(key);
    byId.set(row.business_id, entry);
  }
  return [...byId.values()].sort((a, b) => b.count - a.count);
}

export type ApplyGuardOptions = { allowMerge: boolean; expect: number | null };

/**
 * The pre-write guard for --apply: refuse when the dry-run prediction shows
 * any merges (unless --allow-merge was passed), and refuse when --expect <n>
 * does not match the candidate count, so a condition like "same N contacts
 * and 0 merges" is enforced at write time, not just by whoever runs it.
 * Returns the refusal message, or null when the write may proceed. Pure, so
 * the refusal math is unit-testable without a database.
 */
export function checkApplyGuard(
  before: number,
  byTenant: Array<{ predictedMerge: number }>,
  opts: ApplyGuardOptions
): string | null {
  if (opts.expect !== null && before !== opts.expect) {
    return `Refusing --apply: --expect ${opts.expect} does not match ${before} candidate(s).`;
  }
  const predictedMerges = byTenant.reduce((n, entry) => n + entry.predictedMerge, 0);
  if (predictedMerges > 0 && !opts.allowMerge) {
    return `Refusing --apply: ${predictedMerges} merge(s) predicted. Pass --allow-merge to proceed.`;
  }
  return null;
}

/**
 * The phone keys that already exist as contacts for the candidates' phones,
 * as "business_id:phone". A candidate whose phone is in this set would merge
 * into the existing phone-keyed contact instead of promoting in place.
 *
 * Exported for the unit suite (see the pagination tests): the scan pages
 * within each 500-phone chunk because PostgREST caps a single response at
 * 1000 rows, and without --tenant the same phone can exist in many
 * businesses, so one unpaged select would silently truncate the result.
 */
export async function loadExistingPhoneKeys(
  db: SupabaseClient,
  businessId: string | null,
  candidates: Candidate[]
): Promise<Set<string>> {
  const phones = [...new Set(candidates.map((row) => row.phone))];
  const keys = new Set<string>();
  for (let i = 0; i < phones.length; i += 500) {
    const chunk = phones.slice(i, i + 500);
    // Page within the chunk: PostgREST caps a single response at 1000
    // rows, and without --tenant the same phone can exist in many
    // businesses, so one unpaged select would silently truncate the
    // result and undercount predictedMerge. A full page just fetches the
    // next range; the loop ends only on a short page (including empty),
    // so no truncation is possible and no fail-loudly guard is needed.
    // The order is deterministic and total, (business_id, customer_e164)
    // is unique per contact, so offset pages can neither skip nor repeat
    // rows across requests.
    for (let offset = 0; ; offset += PAGE) {
      let query = db
        .from("contacts")
        .select("business_id, customer_e164")
        .in("customer_e164", chunk)
        .order("business_id")
        .order("customer_e164");
      if (businessId) query = query.eq("business_id", businessId);
      const { data, error } = await query.range(offset, offset + PAGE - 1);
      if (error) fail(`phone key scan: ${error.message}`);
      const page = (data ?? []) as Array<{ business_id: string; customer_e164: string }>;
      for (const row of page) {
        keys.add(`${row.business_id}:${row.customer_e164}`);
      }
      if (page.length < PAGE) break;
    }
  }
  return keys;
}

export async function main(loadEnvFn: () => void = loadEnv): Promise<void> {
  loadEnvFn();
  const apply = process.argv.includes("--apply");
  const dryFlag = process.argv.includes("--dry-run");
  if (apply && dryFlag) fail("Pass only one of --dry-run or --apply.", 2);
  const tenantArg = arg("tenant");
  if (apply && !tenantArg) {
    fail("--apply requires --tenant <uuid or business name>. Refusing a fleet-wide write.", 2);
  }
  const allowMerge = process.argv.includes("--allow-merge");
  const expect = parseExpect();

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!url || !key) fail("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY required in .env", 2);
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

  const tenant = tenantArg ? await resolveTenant(db, tenantArg) : null;
  const before = await loadCandidates(db, tenant?.id ?? null);
  const existingPhoneKeys = await loadExistingPhoneKeys(db, tenant?.id ?? null, before);
  const tenantReport = byTenantReport(before, existingPhoneKeys);
  const report: Record<string, unknown> = {
    mode: apply ? "apply" : "dry-run",
    tenant: tenant ? { id: tenant.id, name: tenant.name } : "all",
    before: before.length,
    byTenant: tenantReport,
    sample: sampleOf(before)
  };

  if (!apply) {
    console.log(JSON.stringify(report, null, 2));
    if (before.length > 0) console.log("\nRe-run with --apply --tenant <name or uuid> to write.");
    return;
  }

  // Pre-write guard, before any rpc call: refuse on predicted merges unless
  // --allow-merge, and refuse when --expect does not match the candidate
  // count. The report is printed first so the operator sees the prediction
  // behind the refusal.
  const guard = checkApplyGuard(before.length, tenantReport, { allowMerge, expect });
  if (guard) {
    console.log(JSON.stringify(report, null, 2));
    fail(guard);
  }

  let promoted = 0;
  let merged = 0;
  const failures: string[] = [];
  for (const row of before) {
    const { data, error } = await db.rpc("promote_email_contact_to_phone", {
      p_business_id: row.business_id,
      p_email_key: row.customer_e164,
      p_phone: row.phone
    });
    if (error) {
      failures.push(`${row.id} ${row.customer_e164} -> ${row.phone}: ${error.message}`);
      continue;
    }
    const survivor = (Array.isArray(data) ? data[0] : data) as { id?: string; customer_e164?: string } | null;
    if (!survivor?.id) {
      failures.push(`${row.id} ${row.customer_e164} -> ${row.phone}: rpc returned no contact`);
      continue;
    }
    if (survivor.customer_e164 !== row.phone) {
      failures.push(
        `${row.id} promoted key is ${String(survivor.customer_e164)}, expected ${row.phone}`
      );
      continue;
    }
    if (survivor.id === row.id) promoted += 1;
    else merged += 1;
  }

  const after = await loadCandidates(db, tenant?.id ?? null);
  report.promoted = promoted;
  report.merged = merged;
  report.failed = failures.length;
  report.failures = failures.slice(0, 20);
  report.after = after.length;
  console.log(JSON.stringify(report, null, 2));
  if (failures.length > 0) process.exit(1);
}

if (process.argv[1] && process.argv[1].endsWith("rekey-email-contacts-to-phone.ts")) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
