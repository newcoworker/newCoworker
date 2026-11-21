#!/usr/bin/env tsx
/**
 * One-shot: backfill contact_partner_links from past "ReferralExchange Lead"
 * intake runs, so the portal write-back sweep can post for leads whose
 * cadence already ended.
 *
 * Amy's ReferralExchange portal still promises "Will keep following up" for
 * leads the cadence already ended on. The cadence flow never had the lead
 * page URL, and the write-back only enqueues for transitions it sees from
 * here on, so past leads need their intake link recorded first. This script
 * reads the past 90 days of "ReferralExchange Lead" runs, takes each run's
 * stored lead URL, phone, email, lead type, and referral id, and upserts one
 * contact_partner_links row per contact (first run wins per contact, so a
 * lead referred twice keeps its earliest page).
 *
 * WHAT THIS WRITES. Only contact_partner_links rows (upsert on
 * business_id, contact_id, partner). It never touches flows, runs, or
 * portal_updates, never re-enrolls a lead, and never posts to a portal.
 * Buyer leads are skipped: the Nov 20 audit counted seller/both leads only.
 * A run with no lead URL or no contact key is skipped and listed.
 *
 * IDEMPOTENT: a second run upserts the same rows and exits 0.
 *
 * Usage:
 *   set -a && source .env && set +a
 *   npx tsx scripts/oneshot/portal-partner-links-backfill.ts                 # dry run
 *   npx tsx scripts/oneshot/portal-partner-links-backfill.ts --apply
 *   npx tsx scripts/oneshot/portal-partner-links-backfill.ts --apply --since 2026-08-22
 *   npx tsx scripts/oneshot/portal-partner-links-backfill.ts --apply --business-id <uuid>
 *   npx tsx scripts/oneshot/portal-partner-links-backfill.ts --apply --limit 100
 *   npx tsx scripts/oneshot/portal-partner-links-backfill.ts --apply --phones /tmp/phones.txt
 *
 * The phone list is capped (default 500, --limit overrides): the Nov 20
 * audit counted 71 seller/both leads, so 500 bounds a bad run while
 * leaving headroom. Rows past the cap are reported as over_limit and
 * nothing past it is written. --phones <file> limits the run to an exact
 * list instead: one phone per line, any format. Email-only runs never
 * match a phone list and are skipped as not_in_phone_list.
 *
 * Exit codes: 0 done / dry-run, 1 Supabase error, 2 bad env or shape.
 */
import { readFileSync } from "node:fs";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  parsePhoneList,
  planPartnerLinkBackfill,
  recordPartnerLink,
  type BackfillRunRow
} from "../../supabase/functions/_shared/portal_updates";
import { recordOneshotApplied } from "./_ledger";

const DEFAULT_BUSINESS_ID = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3"; // Amy Laidlaw Real Estate
const SCRIPT = "portal-partner-links-backfill.ts";

/** Exact live flow name. Matched case-insensitively but otherwise verbatim. */
const FLOW_NAME = "ReferralExchange Lead";

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;
const PAGE_SIZE = 1000;
/** Cap on the phone list this run writes; the audit counted 71. */
const DEFAULT_PHONE_LIMIT = 500;

function requireEnv(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback ?? "";
  if (!value) {
    console.error(`Missing ${name}`);
    process.exit(2);
  }
  return value;
}

function argValue(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
}

/** Pick exactly one flow by name, or fail loudly rather than guess. */
async function pickFlowId(db: SupabaseClient, businessId: string): Promise<string> {
  const { data, error } = await db
    .from("ai_flows")
    .select("id,name")
    .eq("business_id", businessId);
  if (error) {
    console.error(`Flow read failed: ${error.message}`);
    process.exit(1);
  }
  const rows = (data ?? []) as Array<{ id: string; name: string }>;
  const matches = rows.filter((r) => r.name.trim().toLowerCase() === FLOW_NAME.toLowerCase());
  if (matches.length !== 1) {
    console.error(
      `Expected exactly one flow named "${FLOW_NAME}", found ${matches.length}. ` +
        `Flows present: ${rows
          .filter((r) => /referral/i.test(r.name))
          .map((r) => `"${r.name}"`)
          .join(", ")}`
    );
    process.exit(2);
  }
  return matches[0].id;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** One run's intake vars, as the backfill planner reads them. */
function runRow(
  run: { id: string; context: unknown },
  businessId: string
): BackfillRunRow {
  const vars = (
    run.context as { vars?: Record<string, unknown> } | null
  )?.vars ?? {};
  return {
    runId: run.id,
    businessId,
    leadUrl: asString(vars.leadUrl ?? vars.lead_url),
    leadPhone: asString(vars.lead_phone ?? vars.phone),
    leadEmail: asString(vars.lead_email ?? vars.email),
    leadType: asString(vars.phone_lead_type ?? vars.lead_type),
    referralId: asString(vars.referral_id)
  };
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const businessId = argValue("business-id", DEFAULT_BUSINESS_ID);
  const since =
    argValue("since", "") || new Date(Date.now() - NINETY_DAYS_MS).toISOString();
  const phoneLimitRaw = argValue("limit", String(DEFAULT_PHONE_LIMIT));
  const phoneLimit = Number(phoneLimitRaw);
  if (!Number.isInteger(phoneLimit) || phoneLimit < 1) {
    console.error(`--limit must be a positive integer, got "${phoneLimitRaw}"`);
    process.exit(2);
  }
  const phonesPath = argValue("phones", "");
  if (process.argv.includes("--phones") && !phonesPath) {
    console.error("--phones needs a file path");
    process.exit(2);
  }
  let phones: Set<string> | undefined;
  if (phonesPath) {
    try {
      phones = parsePhoneList(readFileSync(phonesPath, "utf8"));
    } catch {
      console.error(`--phones file unreadable: ${phonesPath}`);
      process.exit(2);
    }
    if (phones.size === 0) {
      console.error(`--phones file has no usable phone numbers: ${phonesPath}`);
      process.exit(2);
    }
  }

  const db = createClient(
    requireEnv("NEXT_PUBLIC_SUPABASE_URL", process.env.SUPABASE_URL),
    requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
    { auth: { persistSession: false } }
  );

  const flowId = await pickFlowId(db, businessId);

  const rows: BackfillRunRow[] = [];
  let page = 0;
  for (;;) {
    const { data, error } = await db
      .from("ai_flow_runs")
      .select("id,context")
      .eq("flow_id", flowId)
      .eq("business_id", businessId)
      .gte("created_at", since)
      .order("created_at", { ascending: true })
      .range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1);
    if (error) {
      console.error(`Run read failed: ${error.message}`);
      process.exit(1);
    }
    const batch = (data ?? []) as Array<{ id: string; context: unknown }>;
    for (const run of batch) rows.push(runRow(run, businessId));
    if (batch.length < PAGE_SIZE) break;
    page += 1;
  }

  const plan = planPartnerLinkBackfill(rows, { limit: phoneLimit, phones });
  const skippedByReason = new Map<string, number>();
  for (const s of plan.skipped) {
    skippedByReason.set(s.reason, (skippedByReason.get(s.reason) ?? 0) + 1);
  }

  console.log(
    `\n"${FLOW_NAME}" runs since ${since}: ${rows.length} read, ` +
      `${plan.links.length} links to write, ${plan.skipped.length} skipped ` +
      `(${[...skippedByReason.entries()].map(([r, n]) => `${r}: ${n}`).join(", ") || "none"}).` +
      (phoneLimit < Number.POSITIVE_INFINITY && plan.links.length >= phoneLimit
        ? ` Phone-list limit ${phoneLimit} reached; the rest are over_limit.`
        : "") +
      (phones ? ` Limited to ${phones.size} phone(s) from ${phonesPath}.` : "")
  );
  for (const link of plan.links) {
    console.log(`  ${link.contactKey} -> ${link.leadUrl}`);
  }
  if (plan.skipped.length > 0) {
    console.log("Skipped runs:");
    for (const s of plan.skipped) console.log(`  ${s.runId}: ${s.reason}`);
  }

  if (!apply) {
    console.log("\n[dry-run] Nothing written. Re-run with --apply.");
    return;
  }

  let written = 0;
  let failed = 0;
  for (const link of plan.links) {
    const isEmail = link.contactKey.startsWith("email:");
    const out = await recordPartnerLink(db, {
      businessId: link.businessId,
      partner: link.partner,
      leadUrl: link.leadUrl,
      externalId: link.externalId ?? "",
      phone: isEmail ? null : link.contactKey,
      email: isEmail ? link.contactKey.slice("email:".length) : null
    });
    if (out.written) {
      written += 1;
    } else {
      failed += 1;
      console.error(`  ${link.contactKey}: ${out.reason ?? "unknown"}`);
    }
  }
  console.log(`\nWrote ${written} link(s), ${failed} failed.`);

  await recordOneshotApplied(db, {
    scriptPath: process.argv[1] ?? SCRIPT,
    businessId,
    details: {
      flow_id: flowId,
      since,
      phone_limit: phoneLimit,
      phones_count: phones?.size ?? null,
      runs_read: rows.length,
      links_planned: plan.links.length,
      links_written: written,
      links_failed: failed,
      skipped: Object.fromEntries(skippedByReason)
    }
  });
  console.log("Ledger recorded.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
