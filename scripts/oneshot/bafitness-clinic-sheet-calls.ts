/**
 * bafitness-clinic-sheet-calls.ts
 *
 * BA Fitness, 2026-09-23:
 *   - Turn OFF "Lead follow-up (white-glove build)". It was restored with
 *     stock "book a visit" SMS, which the owner had asked to remove, and the
 *     next Facebook lead would have been texted that line. Enabled is set
 *     false. The definition is left as it is.
 *   - Converge the clinic sheet flow onto the live row by id
 *     (4ad64fd1, "Partnered Clinic New Patient Outreach (Quinn Call +
 *     Text Automations)"): webhook source clinic_google_sheet. Welcome
 *     email when the row has an address, 7 minute wait, then an AI call
 *     inside 09:00-18:00 clinic time. One text if the call does not
 *     connect, and one text if they spoke but did not book. A Cal.com
 *     booking jumps the run to the appointment_booked goal and skips
 *     whatever is left. Dane is Pacific. Every other named clinic is
 *     Eastern. A blank clinic name, or the sentinel "none", notifies the
 *     owner and does not dial. The flow is enabled. It does not create
 *     a contact.
 *     The script never inserts a flow: if the id is not found for the
 *     business it fails instead of creating a second enabled flow on the
 *     same trigger. The dry run prints a definition diff plus the
 *     current definition as the rollback copy. --apply refuses to write
 *     when the diff removes any live step or branch arm, changes the
 *     body of any existing step or arm (deep bodies, not ids only),
 *     reorders steps or arms, or changes the trigger, options, or
 *     version: fold the live-only edit into the builder first. There is
 *     no force flag.
 *     The builder now reproduces the Weight Loss Champion arm added
 *     directly in HQ on 2026-11-16, so a converge no longer drops it.
 *     It also reproduces the live hand-edited copy verbatim (welcome
 *     email, call persona/voicemail/context, SMS bodies, flow options),
 *     so the builder output deep-equals the 2026-11-17 live snapshot
 *     and --apply against live writes no new definition: an empty diff
 *     skips the definition write instead of rewriting an identical
 *     definition. The run itself is not a no-op: it still disables the
 *     stock follow-up, relabels phone facts, and records that it ran.
 *   - Relabel bare `phone` memory facts whose number is the coworker DID
 *     or the forwarded business line, so personal / business / coworker
 *     stop collapsing into one predicate.
 *
 * Usage:
 *   npx tsx scripts/oneshot/bafitness-clinic-sheet-calls.ts --business <uuid>
 *   npx tsx scripts/oneshot/bafitness-clinic-sheet-calls.ts --business <uuid> --apply
 */
import { loadEnv } from "../../debug/_shared.ts";
import {
  BAFITNESS_CLINIC_FLOW_ID,
  BAFITNESS_STOCK_FOLLOWUP_NAME,
  buildBafitnessClinicSheetDefinition
} from "./bafitness-clinic-sheet-definition.ts";
import {
  applyBlockedByDiff,
  diffAiFlowDefinitions,
  diffIsEmpty,
  formatAiFlowDefinitionDiff
} from "./_ai-flow-definition-diff.ts";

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
const { recordOneshotApplied } = await import("./_ledger.ts");

const db = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "",
  process.env.SUPABASE_SERVICE_ROLE_KEY ?? "",
  { auth: { persistSession: false } }
);

const phoneArgIdx = process.argv.indexOf("--owner-phone");
const OWNER_ALERT_E164 =
  (phoneArgIdx !== -1 ? process.argv[phoneArgIdx + 1] : undefined) ??
  process.env.BAFITNESS_OWNER_ALERT_E164;
if (!OWNER_ALERT_E164 || !/^\+[1-9]\d{7,14}$/.test(OWNER_ALERT_E164)) {
  console.error("[oneshot] pass --owner-phone +E164 (or set BAFITNESS_OWNER_ALERT_E164)");
  process.exit(1);
}

const next = buildBafitnessClinicSheetDefinition({ ownerAlertE164: OWNER_ALERT_E164 });
try {
  parseAiFlowDefinition(next);
} catch (err) {
  if (err instanceof AiFlowValidationError) {
    console.error(`[oneshot] built definition failed schema validation: ${err.message}`);
    process.exit(1);
  }
  throw err;
}

function last10(value: string): string {
  const digits = value.replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : "";
}

const { data: stock, error: stockErr } = await db
  .from("ai_flows")
  .select("id, name, enabled, deleted_at")
  .eq("business_id", BUSINESS_ID)
  .eq("name", BAFITNESS_STOCK_FOLLOWUP_NAME)
  .is("deleted_at", null)
  .maybeSingle();
if (stockErr) {
  console.error(`[oneshot] stock flow fetch failed: ${stockErr.message}`);
  process.exit(1);
}

const { data: clinic, error: clinicErr } = await db
  .from("ai_flows")
  .select("id, name, enabled, definition")
  .eq("id", BAFITNESS_CLINIC_FLOW_ID)
  .eq("business_id", BUSINESS_ID)
  .is("deleted_at", null)
  .maybeSingle();
if (clinicErr) {
  console.error(`[oneshot] clinic flow fetch failed: ${clinicErr.message}`);
  process.exit(1);
}
if (!clinic) {
  console.error(
    `[oneshot] clinic flow ${BAFITNESS_CLINIC_FLOW_ID} not found for business ${BUSINESS_ID} (deleted or never created). This script never inserts a flow: check the id and the business, do not re-create it by name.`
  );
  process.exit(1);
}

const { data: route, error: routeErr } = await db
  .from("telnyx_voice_routes")
  .select("to_e164")
  .eq("business_id", BUSINESS_ID)
  .limit(1)
  .maybeSingle();
if (routeErr) {
  console.error(`[oneshot] voice route fetch failed: ${routeErr.message}`);
  process.exit(1);
}
const { data: settings, error: settingsErr } = await db
  .from("business_telnyx_settings")
  .select("forward_to_e164")
  .eq("business_id", BUSINESS_ID)
  .maybeSingle();
if (settingsErr) {
  console.error(`[oneshot] telnyx settings fetch failed: ${settingsErr.message}`);
  process.exit(1);
}

const did10 = last10(typeof route?.to_e164 === "string" ? route.to_e164 : "");
const forward10 = last10(
  typeof settings?.forward_to_e164 === "string" ? settings.forward_to_e164 : ""
);

const { data: phoneFacts, error: factsErr } = await db
  .from("memory_facts")
  .select("id, predicate, object_value")
  .eq("business_id", BUSINESS_ID)
  .eq("predicate", "phone")
  .eq("active", true);
if (factsErr) {
  console.error(`[oneshot] memory fact fetch failed: ${factsErr.message}`);
  process.exit(1);
}

const relabel: Array<{ id: string; predicate: string }> = [];
for (const fact of phoneFacts ?? []) {
  const value = typeof fact.object_value === "string" ? fact.object_value : "";
  const key = last10(value);
  if (!key) continue;
  if (did10 && key === did10) relabel.push({ id: fact.id, predicate: "coworker_phone" });
  else if (forward10 && key === forward10) relabel.push({ id: fact.id, predicate: "business_phone" });
}

const definitionDiff = diffAiFlowDefinitions(clinic.definition, next);
console.log(
  `[oneshot] stock follow-up ${stock ? `${stock.id} enabled=${stock.enabled}` : "not found"}`
);
console.log(
  `[oneshot] clinic call ${clinic.id} "${clinic.name}" enabled=${clinic.enabled} (will converge)`
);
console.log(`[oneshot] phone facts to relabel: ${relabel.length}`);
console.log(formatAiFlowDefinitionDiff(definitionDiff));
if (definitionDiff.removedStepIds.length > 0 || definitionDiff.removedArmIds.length > 0) {
  console.log(
    "[oneshot] WARNING: the new definition drops steps or branch arms that exist live. Read the CURRENT definition below before applying: a live-only arm (for example a hand edit in HQ) is wiped by an update."
  );
}
if (definitionDiff.changedStepIds.length > 0 || definitionDiff.changedArmIds.length > 0) {
  console.log(
    "[oneshot] WARNING: the new definition changes the body of live steps or branch arms. Read the CURRENT definition below before applying: an update rewrites that live wording, hours, or copy."
  );
}
if (definitionDiff.reorderedStepIds.length > 0 || definitionDiff.reorderedArmIds.length > 0) {
  console.log(
    "[oneshot] WARNING: the new definition reorders live steps or branch arms. Read the CURRENT definition below before applying: arm order decides which arm wins, and step order is execution order."
  );
}
if (definitionDiff.changedTopLevelFields.length > 0) {
  console.log(
    "[oneshot] WARNING: the new definition changes live top-level fields. Read the CURRENT definition below before applying: an update reverts that live trigger, options, or version."
  );
}
console.log("[oneshot] CURRENT clinic definition (rollback copy):");
console.log(JSON.stringify(clinic.definition));
console.log("[oneshot] NEW clinic definition:");
console.log(JSON.stringify(next));

if (APPLY && applyBlockedByDiff(definitionDiff)) {
  console.error(
    "[oneshot] refusing to apply: the new definition removes, changes, or reorders live steps or arms, or changes the trigger, options, or version. Fold the live-only edits into the builder first; there is no force flag."
  );
  process.exit(1);
}

if (!APPLY) {
  console.log("[oneshot] dry-run only. Re-run with --apply to write.");
  process.exit(0);
}

const now = new Date().toISOString();

if (stock?.enabled) {
  const { data: disabled, error: disableErr } = await db
    .from("ai_flows")
    .update({
      enabled: false,
      enabled_changed_at: now,
      updated_at: now,
      edit_source: "oneshot",
      edit_actor: "bafitness-clinic-sheet-calls.ts"
    })
    .eq("id", stock.id)
    .eq("business_id", BUSINESS_ID)
    .eq("enabled", true)
    .select("id");
  if (disableErr) {
    console.error(`[oneshot] disable failed: ${disableErr.message}`);
    process.exit(1);
  }
  if (!disabled || disabled.length !== 1) {
    console.error("[oneshot] disable matched no row");
    process.exit(1);
  }
  console.log(`[oneshot] disabled ${stock.id}`);
} else {
  console.log("[oneshot] stock follow-up already off or absent");
}

const clinicId = clinic.id;
if (diffIsEmpty(definitionDiff)) {
  // Builder and live already agree on every step and arm: rewriting the
  // identical definition would only touch updated_at, so skip the write.
  console.log("[oneshot] clinic definition already matches the builder; no definition write.");
} else {
  const { data: updated, error: updateErr } = await db
    .from("ai_flows")
    .update({
      definition: next,
      updated_at: now,
      edit_source: "oneshot",
      edit_actor: "bafitness-clinic-sheet-calls.ts"
    })
    .eq("id", clinic.id)
    .eq("business_id", BUSINESS_ID)
    .select("id");
  if (updateErr) {
    console.error(`[oneshot] clinic update failed: ${updateErr.message}`);
    process.exit(1);
  }
  if (!updated || updated.length !== 1) {
    console.error("[oneshot] clinic update matched no row");
    process.exit(1);
  }
  console.log(`[oneshot] updated ${clinic.id}`);
}

for (const fact of relabel) {
  const { data: changed, error: relabelErr } = await db
    .from("memory_facts")
    .update({ predicate: fact.predicate })
    .eq("id", fact.id)
    .eq("business_id", BUSINESS_ID)
    .eq("predicate", "phone")
    .select("id");
  if (relabelErr || !changed || changed.length !== 1) {
    console.error(`[oneshot] phone relabel failed for ${fact.id}: ${relabelErr?.message ?? "no row"}`);
    process.exit(1);
  }
}

await recordOneshotApplied(db, {
  scriptPath: process.argv[1],
  businessId: BUSINESS_ID,
  details: {
    stockFlowId: stock?.id ?? null,
    stockDisabled: Boolean(stock?.enabled),
    clinicFlowId: clinicId,
    clinicFlowName: clinic.name,
    phoneFactsRelabeled: relabel.length
  }
});
console.log("[oneshot] applied.");
