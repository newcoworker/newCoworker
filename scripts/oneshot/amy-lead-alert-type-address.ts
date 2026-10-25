#!/usr/bin/env tsx
/**
 * Add a lead-type line and a full-address line to Amy's $1M+ owner template
 * and to every "no agent claimed" template on ReferralExchange Lead and
 * New Lead Intake.
 *
 * The platform header already injects those facts at send time. This keeps
 * the stored templates honest so a test-mode preview and a hand-edited
 * reading of the flow show the same two lines.
 *
 * Idempotent. Dry-run by default. Does not enqueue a run and does not text
 * anyone.
 *
 *   set -a && source .env && set +a
 *   npx tsx scripts/oneshot/amy-lead-alert-type-address.ts --business <uuid>
 *   npx tsx scripts/oneshot/amy-lead-alert-type-address.ts --business <uuid> --apply
 */
import { pathToFileURL } from "node:url";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { AiFlowValidationError, parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { recordOneshotApplied } from "./_ledger";

export const LEAD_ALERT_FLOW_NAMES = ["ReferralExchange Lead", "New Lead Intake"] as const;

const LEAD_TYPE_LINE = "Lead type: {{vars.lead_type}}";
const ADDRESS_LINE = "Address: {{vars.lead_address}}";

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

export function ensureLeadTypeAndAddressLines(template: string): string {
  const hasType = /lead type\s*:/i.test(template) || template.includes("{{vars.lead_type}}");
  const hasAddress = /^address\s*:/im.test(template) || template.includes("{{vars.lead_address}}");
  const insert: string[] = [];
  if (!hasType) insert.push(LEAD_TYPE_LINE);
  if (!hasAddress) insert.push(ADDRESS_LINE);
  if (insert.length === 0) return template;
  const lines = template.split("\n");
  lines.splice(1, 0, ...insert);
  return lines.join("\n");
}

function shouldPatch(key: string, value: string): boolean {
  return key === "ownerDirectTemplate" || /no agent claimed/i.test(value);
}

export function patchLeadAlertTemplates(
  definition: unknown,
  flowName: string
): { definition: unknown; changedKeys: string[] } {
  const changedKeys: string[] = [];
  if (!LEAD_ALERT_FLOW_NAMES.includes(flowName as (typeof LEAD_ALERT_FLOW_NAMES)[number])) {
    return { definition, changedKeys };
  }
  return { definition: walk(definition, changedKeys, ""), changedKeys };
}

function walk(node: unknown, changedKeys: string[], path: string): unknown {
  if (Array.isArray(node)) {
    return node.map((item, index) => walk(item, changedKeys, `${path}[${index}]`));
  }
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    const here = path ? `${path}.${key}` : key;
    if (typeof value === "string" && shouldPatch(key, value)) {
      const next = ensureLeadTypeAndAddressLines(value);
      if (next !== value) changedKeys.push(here);
      out[key] = next;
    } else {
      out[key] = walk(value, changedKeys, here);
    }
  }
  return out;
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
    .from("ai_flows")
    .select("id, name, definition")
    .eq("business_id", args.businessId)
    .in("name", [...LEAD_ALERT_FLOW_NAMES]);
  if (error) {
    console.error(`Read failed: ${error.message}`);
    process.exit(1);
  }
  const patched: { id: string; name: string; keys: string[] }[] = [];
  for (const row of (data ?? []) as { id: string; name: string; definition: unknown }[]) {
    const result = patchLeadAlertTemplates(row.definition, row.name);
    if (result.changedKeys.length === 0) {
      console.log(`${row.name} (${row.id}): already has the lines`);
      continue;
    }
    try {
      parseAiFlowDefinition(result.definition);
    } catch (err) {
      console.error(`${row.name} (${row.id}) would become invalid, not writing.`);
      if (err instanceof AiFlowValidationError) for (const issue of err.issues) console.error(`  - ${issue}`);
      else console.error(err);
      process.exit(2);
    }
    console.log(`${row.name} (${row.id}): ${result.changedKeys.join(", ")}`);
    if (!args.apply) continue;
    const { error: upErr } = await db
      .from("ai_flows")
      .update({ definition: result.definition })
      .eq("id", row.id);
    if (upErr) {
      console.error(`Update failed for ${row.id}: ${upErr.message}`);
      process.exit(1);
    }
    patched.push({ id: row.id, name: row.name, keys: result.changedKeys });
  }
  if (!args.apply) {
    console.log("[dry-run] Re-run with --apply to write. No text was sent.");
    return;
  }
  await recordOneshotApplied(db as SupabaseClient, {
    scriptPath: process.argv[1] ?? "amy-lead-alert-type-address.ts",
    businessId: args.businessId,
    details: { patched }
  });
  console.log(`Applied to ${patched.length} flow(s). No text was sent.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
