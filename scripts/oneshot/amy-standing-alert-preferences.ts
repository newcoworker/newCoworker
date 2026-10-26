#!/usr/bin/env tsx
/**
 * Persist two standing lead-alert preferences for one business.
 *
 * Every lead alert says Buyer or Seller. RealEstateAgents.com leads and
 * $1M+ lead alerts include the full property address.
 *
 * Idempotent. Dry-run by default. Does not enqueue a run and does not text
 * anyone. Requires --business. Merge does not apply it.
 *
 *   set -a && source .env && set +a
 *   npx tsx scripts/oneshot/amy-standing-alert-preferences.ts --business <uuid>
 *   npx tsx scripts/oneshot/amy-standing-alert-preferences.ts --business <uuid> --apply
 */
import { pathToFileURL } from "node:url";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  saveStandingAlertPreference,
  type AlertField
} from "../../supabase/functions/_shared/owner_alert_preferences";
import { recordOneshotApplied } from "./_ledger";

export const AMY_ALERT_LEAD_TYPE_LINE = "Every lead alert says Buyer or Seller.";
export const AMY_ALERT_ADDRESS_LINE =
  "RealEstateAgents.com leads and $1M+ lead alerts include the full property address.";
export const AMY_STANDING_ALERT_FIELDS: readonly AlertField[] = ["lead_type", "address"];

type Args = { apply: boolean; businessId: string | null };

export function amyStandingPreferenceNeedsWrite(
  existing: { instruction: string; fields: readonly string[] } | null
): boolean {
  if (!existing) return true;
  if (!existing.instruction.includes(AMY_ALERT_LEAD_TYPE_LINE)) return true;
  if (!existing.instruction.includes(AMY_ALERT_ADDRESS_LINE)) return true;
  if (!existing.fields.includes("lead_type")) return true;
  if (!existing.fields.includes("address")) return true;
  return false;
}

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
  if (!args.businessId) {
    console.error("Missing --business <uuid>");
    process.exit(2);
  }
  const db = createClient(requireEnv("NEXT_PUBLIC_SUPABASE_URL", process.env.SUPABASE_URL), requireEnv("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { persistSession: false }
  });
  const { data, error } = await db
    .from("owner_standing_preferences")
    .select("instruction, fields")
    .eq("business_id", args.businessId)
    .eq("active", true)
    .eq("kind", "alert_fields")
    .maybeSingle();
  if (error) {
    console.error(`Read failed: ${error.message}`);
    process.exit(1);
  }
  const existing = data as { instruction: string; fields: string[] } | null;
  const needsWrite = amyStandingPreferenceNeedsWrite(existing);
  console.log(AMY_ALERT_LEAD_TYPE_LINE);
  console.log(AMY_ALERT_ADDRESS_LINE);
  console.log(`Fields: ${AMY_STANDING_ALERT_FIELDS.join(", ")}`);
  if (!needsWrite) {
    console.log("Already saved.");
  }
  if (!args.apply) {
    console.log("[dry-run] Re-run with --apply to write. No text was sent.");
    return;
  }
  if (needsWrite) {
    const saved = await saveStandingAlertPreference(db as never, {
      businessId: args.businessId,
      instruction: `${AMY_ALERT_LEAD_TYPE_LINE}\n${AMY_ALERT_ADDRESS_LINE}`,
      fields: AMY_STANDING_ALERT_FIELDS,
      source: "deferred_ask"
    });
    if (!saved.saved) {
      console.error("Save failed. Nothing was recorded as applied.");
      process.exit(1);
    }
  }
  await recordOneshotApplied(db as SupabaseClient, {
    scriptPath: process.argv[1] ?? "amy-standing-alert-preferences.ts",
    businessId: args.businessId,
    details: { wrote: needsWrite, fields: [...AMY_STANDING_ALERT_FIELDS] }
  });
  console.log(needsWrite ? "Saved. No text was sent." : "No change. No text was sent.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
