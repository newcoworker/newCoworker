/**
 * bafitness-connect-calendar.ts
 *
 * BA Fitness live-flow patch. Does not replace a flow with a builder.
 *
 * Morning Connect (BA Fitness and T3 Body): the title filter becomes
 * "contains Connect", the greeting uses the first name from the title,
 * the reminder is written as Brett, and the no-phone email sends from
 * that calendar's mailbox.
 *
 * Outreach (clinic sheet, Facebook leads, Jersey promo, Holiday Head
 * Start): a check_calendar step looks 14 days ahead and skips booking
 * outreach when the person is already scheduled.
 *
 * Clinic sheet: a missed, unplaced, or failed call texts the patient as
 * Quinn. The misspelled strategy-call slug is removed from memory.
 *
 * Dry-run by default.
 *   npx tsx scripts/oneshot/bafitness-connect-calendar.ts --business <uuid>
 *   npx tsx scripts/oneshot/bafitness-connect-calendar.ts --business <uuid> --apply
 */
import { loadEnv } from "../../debug/_shared.ts";

loadEnv();

const APPLY = process.argv.includes("--apply");
const businessArgIdx = process.argv.indexOf("--business");
const BUSINESS_ID =
  (businessArgIdx !== -1 ? process.argv[businessArgIdx + 1] : undefined) ??
  process.env.BAFITNESS_BUSINESS_ID;
if (!BUSINESS_ID || !/^[0-9a-f-]{36}$/i.test(BUSINESS_ID)) {
  console.error("[oneshot] pass --business <uuid> (or set BAFITNESS_BUSINESS_ID)");
  process.exit(1);
}

const { createClient } = await import("@supabase/supabase-js");
const { parseAiFlowDefinition, AiFlowValidationError } = await import(
  "../../src/lib/ai-flows/schema.ts"
);
const {
  BAFITNESS_MORNING_CONNECT_NAMES,
  BAFITNESS_OUTREACH_FLOW_NAMES,
  MISSPELLED_BOOKING_SLUG,
  patchBaFitnessFlow,
  stripMisspelledBookingLink,
  textHasMisspelledBookingLink
} = await import("../../src/lib/ai-flows/bafitness-flow-patch.ts");
const { recordOneshotApplied } = await import("./_ledger.ts");

const db = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "",
  process.env.SUPABASE_SERVICE_ROLE_KEY ?? "",
  { auth: { persistSession: false } }
);

const NAMES = [...BAFITNESS_MORNING_CONNECT_NAMES, ...BAFITNESS_OUTREACH_FLOW_NAMES];

const { data: flows, error: flowErr } = await db
  .from("ai_flows")
  .select("id, name, definition")
  .eq("business_id", BUSINESS_ID)
  .in("name", NAMES);

if (flowErr) {
  console.error("[oneshot] flow read failed:", flowErr.message);
  process.exit(1);
}

const updatedFlows: string[] = [];
for (const row of flows ?? []) {
  const patched = patchBaFitnessFlow(row.name, row.definition);
  if (!patched) continue;
  try {
    parseAiFlowDefinition(patched);
  } catch (err) {
    const issues = err instanceof AiFlowValidationError ? err.issues.join("; ") : String(err);
    console.error(`[oneshot] ${row.name} failed validation:`, issues);
    process.exit(1);
  }
  const before = JSON.stringify(row.definition);
  const after = JSON.stringify(patched);
  if (before === after) {
    console.log(`[oneshot] ${row.name}: unchanged`);
    continue;
  }
  console.log(`[oneshot] ${row.name}: update`);
  updatedFlows.push(row.name);
  if (!APPLY) continue;
  const { data: written, error: writeErr } = await db
    .from("ai_flows")
    .update({ definition: patched })
    .eq("id", row.id)
    .eq("business_id", BUSINESS_ID)
    .select("id");
  if (writeErr || !written || written.length === 0) {
    console.error(`[oneshot] ${row.name} write failed:`, writeErr?.message ?? "no row updated");
    process.exit(1);
  }
}

const { data: config, error: configErr } = await db
  .from("business_configs")
  .select("memory_md")
  .eq("business_id", BUSINESS_ID)
  .maybeSingle();
if (configErr) {
  console.error("[oneshot] memory read failed:", configErr.message);
  process.exit(1);
}
let memoryUpdated = false;
const memory = typeof config?.memory_md === "string" ? config.memory_md : "";
if (textHasMisspelledBookingLink(memory)) {
  memoryUpdated = true;
  console.log("[oneshot] memory_md: remove misspelled booking link");
  if (APPLY) {
    const { data: written, error: writeErr } = await db
      .from("business_configs")
      .update({ memory_md: stripMisspelledBookingLink(memory) })
      .eq("business_id", BUSINESS_ID)
      .select("business_id");
    if (writeErr || !written || written.length === 0) {
      console.error("[oneshot] memory write failed:", writeErr?.message ?? "no row updated");
      process.exit(1);
    }
  }
} else {
  console.log("[oneshot] memory_md: unchanged");
}

const { data: facts, error: factErr } = await db
  .from("memory_facts")
  .select("id, source_text, object_value")
  .eq("business_id", BUSINESS_ID)
  .eq("active", true)
  .or(
    `source_text.ilike.%${MISSPELLED_BOOKING_SLUG}%,object_value.ilike.%${MISSPELLED_BOOKING_SLUG}%`
  );
if (factErr) {
  console.error("[oneshot] memory fact read failed:", factErr.message);
  process.exit(1);
}
const factIds: string[] = [];
for (const fact of facts ?? []) {
  const source = typeof fact.source_text === "string" ? fact.source_text : "";
  const objectValue = typeof fact.object_value === "string" ? fact.object_value : "";
  if (!textHasMisspelledBookingLink(source) && !textHasMisspelledBookingLink(objectValue)) {
    continue;
  }
  factIds.push(fact.id);
  if (!APPLY) continue;
  const nextSource = stripMisspelledBookingLink(source).trim();
  const nextObject = textHasMisspelledBookingLink(objectValue)
    ? stripMisspelledBookingLink(objectValue).trim()
    : objectValue;
  // A fact whose only text was the bad slug is turned off. A fact that
  // still has a corrected sentence stays active.
  const patch = nextSource
    ? { source_text: nextSource, object_value: nextObject }
    : nextObject
      ? { object_value: nextObject }
      : { active: false };
  const { data: written, error: writeErr } = await db
    .from("memory_facts")
    .update(patch)
    .eq("id", fact.id)
    .eq("business_id", BUSINESS_ID)
    .select("id");
  if (writeErr || !written || written.length === 0) {
    console.error("[oneshot] memory fact write failed:", writeErr?.message ?? fact.id);
    process.exit(1);
  }
}
console.log(
  `[oneshot] memory facts with the misspelled link: ${factIds.length}` +
    (APPLY ? " updated" : " (dry run)")
);

if (!APPLY) {
  console.log("[oneshot] dry run. Re-run with --apply to write.");
  process.exit(0);
}

await recordOneshotApplied(db, {
  scriptPath: process.argv[1] ?? "bafitness-connect-calendar.ts",
  businessId: BUSINESS_ID,
  details: {
    flows: updatedFlows,
    memory_updated: memoryUpdated,
    facts: factIds.length
  }
});
console.log("[oneshot] applied");
