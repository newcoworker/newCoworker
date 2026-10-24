#!/usr/bin/env tsx
/**
 * One-shot: HomeLight contact details come from the portal Contact Details
 * panel after the claim is confirmed. The team and the owner get the portal
 * link as soon as the lead arrives. The notification email is still read and
 * does not block that alert. See homelight-portal-contact-definition.ts.
 *
 * Idempotent, validated through parseAiFlowDefinition before writing, dry-run
 * by default, ledger-recorded with the previous definition stored for
 * `--revert`. This script only updates flow definitions. It does not touch
 * runs and it does not send messages.
 *
 * Usage:
 *   npx tsx scripts/oneshot/homelight-portal-contact.ts                 # dry run, Amy
 *   npx tsx scripts/oneshot/homelight-portal-contact.ts --all           # dry run, every tenant
 *   npx tsx scripts/oneshot/homelight-portal-contact.ts --apply
 *   npx tsx scripts/oneshot/homelight-portal-contact.ts --all --apply
 *   npx tsx scripts/oneshot/homelight-portal-contact.ts --revert --apply
 *
 * Required env: NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL), SUPABASE_SERVICE_ROLE_KEY.
 * Business id: --business-id <uuid>, or the default (Amy Laidlaw Real Estate).
 * --all ignores --business-id and patches every HomeLight Referral flow.
 *
 * The Contact Details clicks use click_selector and click_text, which the
 * running renderer already performs. The claim-click timestamp
 * (actionStartedAt) is a separate renderer field. Until aiflow-render is
 * redeployed, a completed claim click is anchored when the render was sent,
 * which still includes login.
 *
 * Exit codes: 0 patched / no-op / dry-run, 1 Supabase error, 2 bad env or shape.
 */
import { pathToFileURL } from "node:url";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  AiFlowValidationError,
  parseAiFlowDefinition,
  type AiFlowDefinition
} from "@/lib/ai-flows/schema";
import { loadEnv } from "../../debug/_shared.ts";
import { recordOneshotApplied } from "./_ledger";
import { patchDefinition } from "./homelight-portal-contact-definition";

loadEnv();

const DEFAULT_BUSINESS_ID = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3"; // Amy Laidlaw Real Estate
const SCRIPT = "homelight-portal-contact.ts";
const FLOW_NAME = "HomeLight Referral";

const ACTIVE_RUN_STATUSES = [
  "queued",
  "running",
  "awaiting_approval",
  "awaiting_agent",
  "awaiting_reply",
  "awaiting_call"
] as const;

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

type FlowRow = {
  id: string;
  name: string;
  enabled: boolean;
  business_id: string;
  definition: AiFlowDefinition;
};

function trunkIds(def: { steps?: Array<{ id?: string }> }): string[] {
  return (def.steps ?? []).map((step) => String(step.id));
}

async function revert(db: SupabaseClient, businessId: string, apply: boolean): Promise<void> {
  const { data, error } = await db
    .from("applied_oneshots")
    .select("details,applied_at")
    .eq("business_id", businessId)
    .eq("script", SCRIPT)
    .order("applied_at", { ascending: false });
  if (error) {
    console.error(`Ledger read failed: ${error.message}`);
    process.exit(1);
  }
  const row = (data ?? []).find((item) => {
    const details = item.details as { flows?: unknown } | null;
    return Array.isArray(details?.flows);
  });
  const flows =
    (row?.details as { flows?: Array<{ id: string; name: string; previous: AiFlowDefinition }> } | null)
      ?.flows ?? [];
  if (!row || flows.length === 0) {
    console.error("No applied portal-contact ledger row with a stored definition.");
    process.exit(2);
  }
  console.log(`Reverting ${flows.length} flow(s) from ${row.applied_at}.`);
  if (!apply) {
    console.log("[dry-run] Nothing written. Re-run with --revert --apply.");
    return;
  }
  for (const flow of flows) {
    const { error: upErr } = await db
      .from("ai_flows")
      .update({
        definition: flow.previous,
        edit_source: "oneshot",
        edit_actor: SCRIPT
      })
      .eq("id", flow.id);
    if (upErr) {
      console.error(`Revert of ${flow.name} failed: ${upErr.message}`);
      process.exit(1);
    }
  }
  await recordOneshotApplied(db, {
    scriptPath: process.argv[1] ?? SCRIPT,
    businessId,
    details: { reverted: true, flow_ids: flows.map((flow) => flow.id) }
  });
  console.log("\nReverted.");
}

async function loadInFlight(
  db: SupabaseClient,
  flowId: string
): Promise<Array<{ id: string; status: string; resume: string | null }>> {
  const { data, error } = await db
    .from("ai_flow_runs")
    .select("id, status, context")
    .eq("flow_id", flowId)
    .in("status", [...ACTIVE_RUN_STATUSES]);
  if (error) {
    console.error(`Run check failed: ${error.message}`);
    process.exit(1);
  }
  return (
    (data ?? []) as Array<{
      id: string;
      status: string;
      context: { vars?: Record<string, unknown> } | null;
    }>
  ).map((row) => {
    const marker = row.context?.vars?.["__resume_step_id"];
    return {
      id: row.id,
      status: row.status,
      resume: typeof marker === "string" && marker.length > 0 ? marker : null
    };
  });
}

async function patchFlow(
  db: SupabaseClient,
  flow: FlowRow,
  apply: boolean,
  force: boolean
): Promise<"patched" | "noop" | "dry"> {
  const inFlight = await loadInFlight(db, flow.id);
  const unmarked = inFlight.filter((row) => row.resume === null);
  if (inFlight.length > 0) {
    console.log(`${flow.name}: ${inFlight.length} run(s) in flight (${unmarked.length} without a resume marker).`);
  }
  const previous = JSON.parse(JSON.stringify(flow.definition)) as AiFlowDefinition;
  const next = JSON.parse(JSON.stringify(flow.definition)) as AiFlowDefinition;
  let edits: string[];
  try {
    edits = patchDefinition(next);
  } catch (err) {
    console.error(
      `Unexpected shape for "${flow.name}" (${flow.id}): ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(2);
  }
  if (edits.length === 0) {
    console.log(`${flow.name} (${flow.id}): already patched.`);
    return "noop";
  }
  try {
    parseAiFlowDefinition(next);
  } catch (err) {
    console.error(`"${flow.name}" would become INVALID, aborting before any write:`);
    if (err instanceof AiFlowValidationError) for (const issue of err.issues) console.error(`  - ${issue}`);
    else console.error(err);
    process.exit(2);
  }
  console.log(`\n${flow.name} (${flow.id}) business ${flow.business_id}`);
  console.log(`Before: ${trunkIds(flow.definition).join(" -> ")}`);
  console.log(`After:  ${trunkIds(next).join(" -> ")}`);
  for (const edit of edits) console.log(`  - ${edit}`);
  if (!apply) return "dry";
  if (unmarked.length > 0 && !force) {
    console.error(
      `Refusing to apply: ${unmarked.length} in-flight run(s) lack __resume_step_id. Re-run after they settle, or --force.`
    );
    process.exit(2);
  }
  const { error: upErr } = await db
    .from("ai_flows")
    .update({ definition: next, edit_source: "oneshot", edit_actor: SCRIPT })
    .eq("id", flow.id);
  if (upErr) {
    console.error(`Update of ${flow.name} failed: ${upErr.message}`);
    process.exit(1);
  }
  await recordOneshotApplied(db, {
    scriptPath: process.argv[1] ?? SCRIPT,
    businessId: flow.business_id,
    details: { flows: [{ id: flow.id, name: flow.name, previous }] }
  });
  console.log("Applied.");
  return "patched";
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const isRevert = process.argv.includes("--revert");
  const force = process.argv.includes("--force");
  const all = process.argv.includes("--all");
  const businessId = argValue("business-id", DEFAULT_BUSINESS_ID);

  const db = createClient(
    requireEnv("NEXT_PUBLIC_SUPABASE_URL", process.env.SUPABASE_URL),
    requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
    { auth: { persistSession: false } }
  );

  if (isRevert) {
    if (all) {
      console.error("--revert restores one business. Pass --business-id, or omit --all.");
      process.exit(2);
    }
    return await revert(db, businessId, apply);
  }

  let query = db.from("ai_flows").select("id,name,enabled,definition,business_id");
  if (!all) query = query.eq("business_id", businessId);
  const { data, error } = await query;
  if (error) {
    console.error(`Read failed: ${error.message}`);
    process.exit(1);
  }
  const flows = ((data ?? []) as FlowRow[]).filter(
    (flow) => flow.name.trim().toLowerCase() === FLOW_NAME.toLowerCase()
  );
  if (!all && flows.length !== 1) {
    console.error(`Expected exactly one flow named "${FLOW_NAME}", found ${flows.length}.`);
    process.exit(2);
  }
  if (flows.length === 0) {
    console.log("No HomeLight Referral flows to patch.");
    return;
  }
  console.log(`${flows.length} HomeLight Referral flow(s). ${apply ? "APPLY" : "dry-run"}.`);
  for (const flow of flows) {
    await patchFlow(db, flow, apply, force);
  }
  if (!apply) console.log("\n[dry-run] Nothing written. Re-run with --apply.");
}

const isDirect = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirect) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
