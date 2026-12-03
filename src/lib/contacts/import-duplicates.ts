/**
 * Shared logic for debug/contact-import-duplicates-report.ts: the --since
 * date validation and the duplicate-email grouping, kept pure so the
 * report's rules are testable without a live database.
 *
 * A duplicate email group is two or more contacts in one business sharing
 * one email (case-insensitive) with at least two distinct contact keys.
 * That covers the two shapes the contact-import merge handles:
 *
 *   * two phone-keyed contacts sharing an email (phone mismatch), and
 *   * a placeholder-plus-phone pair: one email-keyed placeholder contact
 *     (customer_e164 `email:<addr>`) and one phone-keyed contact sharing
 *     the email (the phone that should have folded into the placeholder).
 *
 * A group counts only when at least one of its contacts was created or
 * updated at or after the since date, so an old placeholder still shows
 * up next to the phone contact that arrived later.
 */

import { isEmailContactKey } from "../../../supabase/functions/_shared/contact_key";
import { quoteFilterLiteral } from "@/lib/dashboard/keyset";
import type { createSupabaseServiceClient } from "@/lib/supabase/server";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type DuplicateReportRow = {
  id: string;
  business_id: string;
  customer_e164: string;
  email: string | null;
  created_at: string;
  updated_at: string | null;
};

export type DuplicateEmailGroup = {
  businessId: string;
  email: string;
  rows: DuplicateReportRow[];
  /** True when one member is an email-keyed placeholder contact. */
  hasPlaceholder: boolean;
};

/**
 * Validate a --since value and normalize it to an ISO timestamp. Accepts
 * a date (YYYY-MM-DD, read as UTC midnight) or a full ISO timestamp.
 * Throws on anything else: garbage, impossible months/days, or an empty
 * value. The caller prints the message and exits non-zero.
 */
export function parseReportSince(value: string | undefined, fallbackIso: string): string {
  if (value === undefined) return fallbackIso;
  const trimmed = value.trim();
  const datePart = trimmed.slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datePart);
  if (!match) {
    throw new Error(`--since must be a valid date (YYYY-MM-DD or ISO timestamp), got "${value}"`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth) {
    throw new Error(`--since must be a valid date (YYYY-MM-DD or ISO timestamp), got "${value}"`);
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`--since must be a valid date (YYYY-MM-DD or ISO timestamp), got "${value}"`);
  }
  return new Date(parsed).toISOString();
}

/** Group rows into duplicate-email groups changed at or after sinceIso. */
export function findDuplicateEmailGroups(
  rows: DuplicateReportRow[],
  sinceIso: string
): DuplicateEmailGroup[] {
  const sinceMs = Date.parse(sinceIso);
  const byKey = new Map<string, DuplicateReportRow[]>();
  for (const row of rows) {
    const email = (row.email ?? "").trim().toLowerCase();
    if (!email) continue;
    const key = `${row.business_id}|${email}`;
    const group = byKey.get(key) ?? [];
    group.push(row);
    byKey.set(key, group);
  }
  const groups: DuplicateEmailGroup[] = [];
  for (const [key, group] of [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const keys = new Set(group.map((r) => r.customer_e164));
    if (group.length < 2 || keys.size < 2) continue;
    const changedSince = group.some(
      (r) =>
        Date.parse(r.created_at) >= sinceMs ||
        Date.parse(r.updated_at ?? r.created_at) >= sinceMs
    );
    if (!changedSince) continue;
    const [businessId, email] = key.split("|");
    groups.push({
      businessId,
      email,
      rows: group,
      hasPlaceholder: group.some((r) => isEmailContactKey(r.customer_e164))
    });
  }
  return groups;
}

/**
 * Load the rows the duplicates report groups: contacts changed at or after
 * sinceIso, plus every email-keyed placeholder contact regardless of date.
 * The date filter alone never fetches an old placeholder, so a
 * placeholder-plus-phone pair drops to one row and is never grouped;
 * the placeholder fetch fixes that (Bugbot round 3, item 3). Rows are
 * deduped by id, so a placeholder that also changed since --since appears
 * once. changedCount is the changed-since count only, for the summary line.
 */
export async function loadDuplicateReportRows(
  db: SupabaseClient,
  businessId: string | null,
  sinceIso: string,
  pageSize = 1000
): Promise<{ rows: DuplicateReportRow[]; changedCount: number }> {
  const rows: DuplicateReportRow[] = [];
  const seen = new Set<string>();
  const pushBatch = (batch: DuplicateReportRow[]) => {
    for (const row of batch) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
  };
  for (let page = 0; ; page++) {
    // Quote the ISO value: PostgREST treats `.` and `:` as reserved in the
    // .or() grammar, so an unquoted timestamp breaks the read (Bugbot
    // round 4, Ewmo). Same helper the rest of the codebase uses in .or()
    // filters (src/lib/dashboard/keyset).
    let query = db
      .from("contacts")
      .select("id, business_id, customer_e164, email, created_at, updated_at")
      .or(
        `created_at.gte.${quoteFilterLiteral(sinceIso)},updated_at.gte.${quoteFilterLiteral(sinceIso)}`
      )
      .order("created_at", { ascending: true })
      .range(page * pageSize, page * pageSize + pageSize - 1);
    if (businessId) query = query.eq("business_id", businessId);
    const { data, error } = await query;
    if (error) throw new Error(`loadDuplicateReportRows: ${error.message}`);
    const batch = (data ?? []) as DuplicateReportRow[];
    pushBatch(batch);
    if (batch.length < pageSize) break;
  }
  const changedCount = rows.length;
  for (let page = 0; ; page++) {
    let query = db
      .from("contacts")
      .select("id, business_id, customer_e164, email, created_at, updated_at")
      .like("customer_e164", "email:%")
      .order("created_at", { ascending: true })
      .range(page * pageSize, page * pageSize + pageSize - 1);
    if (businessId) query = query.eq("business_id", businessId);
    const { data, error } = await query;
    if (error) throw new Error(`loadDuplicateReportRows: ${error.message}`);
    const batch = (data ?? []) as DuplicateReportRow[];
    pushBatch(batch);
    if (batch.length < pageSize) break;
  }
  return { rows, changedCount };
}
