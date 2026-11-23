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
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { emailIlikePattern } from "../supabase/functions/_shared/contact_key.ts";
import { usablePhoneAlias } from "../src/lib/contacts/phone-primary.ts";
import { loadEnv } from "./_shared.ts";

loadEnv();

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

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

async function resolveTenant(db: SupabaseClient, raw: string): Promise<{ id: string; name: string }> {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (uuid.test(raw)) {
    const { data, error } = await db.from("businesses").select("id, name").eq("id", raw).maybeSingle();
    if (error) fail(`tenant lookup: ${error.message}`);
    if (!data) fail(`no business with id ${raw}`, 2);
    return data as { id: string; name: string };
  }
  // Escape ilike wildcards so a business name containing % or _ matches
  // literally instead of matching other tenants.
  const escaped = emailIlikePattern(raw);
  const exact = await db.from("businesses").select("id, name").ilike("name", escaped);
  if (exact.error) fail(`tenant lookup: ${exact.error.message}`);
  let rows = (exact.data ?? []) as Array<{ id: string; name: string }>;
  if (rows.length === 0) {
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

function byTenantCounts(rows: Candidate[]): Array<{ business_id: string; count: number }> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.business_id, (counts.get(row.business_id) ?? 0) + 1);
  return [...counts.entries()]
    .map(([business_id, count]) => ({ business_id, count }))
    .sort((a, b) => b.count - a.count);
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const dryFlag = process.argv.includes("--dry-run");
  if (apply && dryFlag) fail("Pass only one of --dry-run or --apply.", 2);
  const tenantArg = arg("tenant");
  if (apply && !tenantArg) {
    fail("--apply requires --tenant <uuid or business name>. Refusing a fleet-wide write.", 2);
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!url || !key) fail("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY required in .env", 2);
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

  const tenant = tenantArg ? await resolveTenant(db, tenantArg) : null;
  const before = await loadCandidates(db, tenant?.id ?? null);
  const report: Record<string, unknown> = {
    mode: apply ? "apply" : "dry-run",
    tenant: tenant ? { id: tenant.id, name: tenant.name } : "all",
    before: before.length,
    byTenant: byTenantCounts(before),
    sample: sampleOf(before)
  };

  if (!apply) {
    console.log(JSON.stringify(report, null, 2));
    if (before.length > 0) console.log("\nRe-run with --apply --tenant <name or uuid> to write.");
    return;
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

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
