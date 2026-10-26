#!/usr/bin/env tsx
/**
 * Point HQ's "Demo caller follow-up (HQ)" at inbound_call_completed, and
 * set never_auto_follow_up on one contact.
 *
 * Does not enroll past callers. Does not rewrite the flow's steps.
 * Dry-run by default. Re-running converges: a flow already on the new
 * trigger keeps the owner's day window, and a contact already marked is
 * left as-is.
 *
 * Usage:
 *   npx tsx scripts/oneshot/switch-hq-demo-caller-followup.ts --phone +1...
 *   npx tsx scripts/oneshot/switch-hq-demo-caller-followup.ts --phone +1... --apply
 *   npx tsx scripts/oneshot/switch-hq-demo-caller-followup.ts --business <uuid> --phone +1... --apply
 */
import { loadEnv } from "../../debug/_shared.ts";

loadEnv();

const { HQ_BUSINESS_ID } = await import("../../src/lib/vps/shared-hardware.ts");
const { switchDemoCallerFollowup, DEMO_CALLER_FOLLOWUP_NAME } = await import(
  "./demo-caller-inbound-trigger.ts"
);
const { recordOneshotApplied } = await import("./_ledger.ts");
const { createSupabaseServiceClient } = await import("../../src/lib/supabase/server.ts");

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  if (i === -1) return null;
  const value = process.argv[i + 1];
  if (!value || value.startsWith("--")) return null;
  return value;
}

const APPLY = process.argv.includes("--apply");
const businessId = arg("--business") ?? HQ_BUSINESS_ID;
const phone = arg("--phone");

if (!phone || !/^\+[1-9]\d{7,14}$/.test(phone)) {
  console.error("[switch-hq-demo-caller] pass --phone +E164 (no default).");
  process.exit(1);
}

const db = await createSupabaseServiceClient();

const { data: flows, error: flowErr } = await db
  .from("ai_flows")
  .select("id, name, definition, enabled")
  .eq("business_id", businessId)
  .eq("name", DEMO_CALLER_FOLLOWUP_NAME)
  .is("deleted_at", null);
if (flowErr) {
  console.error("[switch-hq-demo-caller] flow lookup", flowErr.message);
  process.exit(1);
}
const flowRows = (flows ?? []) as Array<{
  id: string;
  name: string;
  definition: unknown;
  enabled: boolean;
}>;
if (flowRows.length !== 1) {
  console.error(
    `[switch-hq-demo-caller] expected 1 flow named ${DEMO_CALLER_FOLLOWUP_NAME}, found ${flowRows.length}.`
  );
  process.exit(1);
}
const flow = flowRows[0];
const switched = switchDemoCallerFollowup(flow.definition);
if (!switched.ok) {
  console.error("[switch-hq-demo-caller] definition", switched.reason);
  process.exit(1);
}

const { data: contact, error: contactErr } = await db
  .from("contacts")
  .select("id, never_auto_follow_up")
  .eq("business_id", businessId)
  .eq("customer_e164", phone)
  .maybeSingle();
if (contactErr) {
  console.error("[switch-hq-demo-caller] contact lookup", contactErr.message);
  process.exit(1);
}
if (!contact) {
  console.error("[switch-hq-demo-caller] no contact for that phone on this business. Not creating one.");
  process.exit(1);
}
const alreadyMarked = (contact as { never_auto_follow_up?: boolean }).never_auto_follow_up === true;

console.log("[switch-hq-demo-caller]", {
  businessId,
  flowId: flow.id,
  enabled: flow.enabled,
  triggerBefore: (flow.definition as { trigger?: unknown } | null)?.trigger ?? null,
  triggerAfter: (switched.definition as { trigger?: unknown }).trigger ?? null,
  flowChanged: switched.changed,
  contactId: (contact as { id: string }).id,
  neverAutoFollowUpBefore: alreadyMarked,
  neverAutoFollowUpAfter: true
});

if (!switched.changed && alreadyMarked) {
  console.log("[switch-hq-demo-caller] already set, nothing to do.");
  process.exit(0);
}

if (!APPLY) {
  console.log("[switch-hq-demo-caller] dry run. Re-run with --apply to write.");
  process.exit(0);
}

if (switched.changed) {
  const { data: saved, error: saveErr } = await db
    .from("ai_flows")
    .update({ definition: switched.definition })
    .eq("id", flow.id)
    .eq("business_id", businessId)
    .select("id, definition")
    .maybeSingle();
  if (saveErr || !saved) {
    console.error("[switch-hq-demo-caller] flow update", saveErr?.message ?? "no row");
    process.exit(1);
  }
  const savedTrigger = (saved as { definition?: { trigger?: { channel?: string } } }).definition
    ?.trigger?.channel;
  if (savedTrigger !== "inbound_call_completed") {
    console.error("[switch-hq-demo-caller] flow update did not land", savedTrigger);
    process.exit(1);
  }
}

if (!alreadyMarked) {
  const { data: marked, error: markErr } = await db
    .from("contacts")
    .update({ never_auto_follow_up: true, updated_at: new Date().toISOString() })
    .eq("id", (contact as { id: string }).id)
    .eq("business_id", businessId)
    .select("id, never_auto_follow_up")
    .maybeSingle();
  if (markErr || !marked || (marked as { never_auto_follow_up?: boolean }).never_auto_follow_up !== true) {
    console.error("[switch-hq-demo-caller] contact update", markErr?.message ?? "flag did not land");
    process.exit(1);
  }
}

await recordOneshotApplied(db, {
  scriptPath: process.argv[1] ?? "switch-hq-demo-caller-followup.ts",
  businessId,
  details: {
    flowId: flow.id,
    flowChanged: switched.changed,
    contactMarked: !alreadyMarked
  }
});
console.log("[switch-hq-demo-caller] applied and ledger recorded. No past callers were enrolled.");
process.exit(0);
