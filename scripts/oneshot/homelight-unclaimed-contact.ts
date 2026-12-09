#!/usr/bin/env tsx
/**
 * One-shot: the HomeLight "still not claimed" owner notice carries the lead's
 * full name, phone, email, address, and price (Amy Laidlaw, 2026-12-08).
 *
 * Read-modify-write against the LIVE HomeLight Referral definition, validated
 * through parseAiFlowDefinition. Dry-run by default; idempotent.
 * Apply only after the worker with lead_full_name is deployed.
 *
 * Usage:
 *   npx tsx scripts/oneshot/homelight-unclaimed-contact.ts            # dry run
 *   npx tsx scripts/oneshot/homelight-unclaimed-contact.ts --apply
 *
 * Required env: NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL), SUPABASE_SERVICE_ROLE_KEY.
 * Business id: --business-id <uuid> (defaults to Amy's).
 */
import { loadEnv } from "../../debug/_shared.ts";

loadEnv();

const { createClient } = await import("@supabase/supabase-js");
const { parseAiFlowDefinition, AiFlowValidationError } = await import(
  "../../src/lib/ai-flows/schema.ts"
);
const { recordOneshotApplied } = await import("./_ledger.ts");
const { patchDefinition } = await import("./homelight-unclaimed-contact-definition.ts");
import type { Definition } from "./homelight-unclaimed-contact-definition.ts";

const APPLY = process.argv.includes("--apply");
const bizFlag = process.argv.indexOf("--business-id");
const BUSINESS_ID =
  (bizFlag >= 0 ? process.argv[bizFlag + 1] : undefined) ?? "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const FLOW_NAME = "HomeLight Referral";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "";
const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
if (!url || !key) {
  console.error("Missing NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY");
  process.exit(2);
}
const db = createClient(url, key, { auth: { persistSession: false } });

async function main(): Promise<void> {
  const { data, error } = await db
    .from("ai_flows")
    .select("id,name,enabled,definition")
    .eq("business_id", BUSINESS_ID)
    .eq("name", FLOW_NAME)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) throw new Error(`read "${FLOW_NAME}": ${error.message}`);
  if (!data) {
    console.error(`"${FLOW_NAME}" not found for ${BUSINESS_ID}`);
    process.exit(2);
  }
  const row = data as { id: string; name: string; definition: unknown };
  const current = JSON.parse(JSON.stringify(row.definition)) as Definition;
  const changed = patchDefinition(current);
  if (changed.length === 0) {
    console.log("Already in the desired state. Nothing to do.");
    return;
  }
  try {
    parseAiFlowDefinition(current);
  } catch (err) {
    if (err instanceof AiFlowValidationError) {
      console.error("Patched definition failed validation:");
      for (const issue of err.issues) console.error(`  ${issue}`);
      process.exit(2);
    }
    throw err;
  }
  console.log(`${row.name} (id=${row.id}): would change ${changed.join(", ")}`);
  if (!APPLY) {
    console.log("[dry-run] Re-run with --apply.");
    return;
  }
  const { error: updErr } = await db
    .from("ai_flows")
    .update({ definition: parseAiFlowDefinition(current) })
    .eq("id", row.id);
  if (updErr) throw new Error(`update failed: ${updErr.message}`);
  await recordOneshotApplied(db, {
    scriptPath: process.argv[1] ?? "homelight-unclaimed-contact.ts",
    businessId: BUSINESS_ID,
    details: { steps: changed }
  });
  console.log("Applied.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
