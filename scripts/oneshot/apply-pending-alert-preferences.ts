#!/usr/bin/env tsx
/**
 * Turn open owner_sms_deferred_asks that are standing lead-alert
 * instructions into owner_standing_preferences rows, and stamp consumed_at
 * on those asks. Asks that are not alert instructions stay open for the
 * next owner turn. Does not send a text.
 *
 *   set -a && source .env && set +a
 *   npx tsx scripts/oneshot/apply-pending-alert-preferences.ts
 *   npx tsx scripts/oneshot/apply-pending-alert-preferences.ts --business <uuid> --apply
 */
import { pathToFileURL } from "node:url";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { applyDeferredAlertAsks } from "../../supabase/functions/_shared/owner_alert_preferences";
import { recordOneshotApplied } from "./_ledger";

type Args = { apply: boolean; businessId: string | null };

function parseArgs(argv: readonly string[]): Args {
  const args: Args = { apply: false, businessId: null };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") args.apply = true;
    else if (arg === "--business") args.businessId = argv[++i] ?? null;
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return args;
}

function requireEnv(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) {
    console.error(`Missing required env: ${name}`);
    process.exit(2);
  }
  return value;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);
  const db = createClient(requireEnv("NEXT_PUBLIC_SUPABASE_URL", process.env.SUPABASE_URL), requireEnv("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { persistSession: false }
  });
  let query = db
    .from("owner_sms_deferred_asks")
    .select("id, business_id, ask_text")
    .is("consumed_at", null)
    .order("created_at", { ascending: true })
    .limit(500);
  if (args.businessId) query = query.eq("business_id", args.businessId);
  const { data, error } = await query;
  if (error) {
    console.error(`Read failed: ${error.message}`);
    process.exit(1);
  }
  const rows = (data ?? []) as { id: string; business_id: string; ask_text: string }[];
  console.log(`Open deferred asks: ${rows.length}`);
  if (!args.apply) {
    console.log("[dry-run] Re-run with --apply to save preferences. No text was sent.");
    return;
  }
  const result = await applyDeferredAlertAsks(db as never, rows);
  console.log(`Saved ${result.savedIds.length}. Left open ${result.skippedIds.length}.`);
  await recordOneshotApplied(db as SupabaseClient, {
    scriptPath: process.argv[1] ?? "apply-pending-alert-preferences.ts",
    businessId: args.businessId,
    details: { saved: result.savedIds.length, leftOpen: result.skippedIds.length }
  });
  console.log("No text was sent.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
