/**
 * patch-hq-meta-lead-cadence.ts
 *
 * Point HQ's Meta lead flow at the keep-following-up schedule and save that
 * schedule on the business. Dry-run by default. CI does not run this.
 * Review the wording before --apply.
 *
 *   npx tsx scripts/oneshot/patch-hq-meta-lead-cadence.ts
 *   npx tsx scripts/oneshot/patch-hq-meta-lead-cadence.ts --apply
 */
import { loadEnv } from "../../debug/_shared.ts";

loadEnv();

const APPLY = process.argv.includes("--apply");
const HQ_BUSINESS_ID = "8f3a5c21-7e94-4b6a-9d02-c4e8b1f6a37d";
const FLOW_ID = "9686a395-fc10-48da-a201-436983ee0650";

const { createClient } = await import("@supabase/supabase-js");
const { patchHqMetaLeadDefinition } = await import("../../src/lib/follow-up/hq-meta-lead.ts");
const { hqDecayCadence, HQ_QUIET_HOURS, HQ_SIGNUP_PATH, HQ_QUESTIONNAIRE_PATH } = await import("../../src/lib/follow-up/cadence.ts");
const { siteUrl } = await import("../../src/lib/marketing/site-url.ts");
const { patchBusinessConfig } = await import("../../src/lib/db/configs.ts");
const { recordOneshotApplied } = await import("./_ledger.ts");
const { parseAiFlowDefinition } = await import("../../src/lib/ai-flows/schema.ts");

const db = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "",
  process.env.SUPABASE_SERVICE_ROLE_KEY ?? "",
  { auth: { persistSession: false } }
);

const { data: row, error: readError } = await db
  .from("ai_flows")
  .select("id, name, business_id, definition")
  .eq("id", FLOW_ID)
  .maybeSingle();
if (readError) throw new Error(`read ai_flows: ${readError.message}`);
if (!row || row.business_id !== HQ_BUSINESS_ID) {
  throw new Error("Refusing: the Meta lead flow row is missing or is not HQ's.");
}

const definition = parseAiFlowDefinition(row.definition);
const patched = patchHqMetaLeadDefinition(definition);
const cadence = hqDecayCadence(HQ_QUIET_HOURS);

const { data: config, error: configError } = await db
  .from("business_configs")
  .select("lead_follow_up_cadence")
  .eq("business_id", HQ_BUSINESS_ID)
  .maybeSingle();
if (configError) throw new Error(`read business_configs: ${configError.message}`);

const cadenceSame = JSON.stringify(config?.lead_follow_up_cadence ?? null) === JSON.stringify(cadence);
const flowSame = !patched.changed;

console.log(
  `${row.name}: flow ${flowSame ? "already matches" : "would change"}, ` +
    `schedule ${cadenceSame ? "already saved" : "would save"} ` +
    `(${cadence.touches.length} touches after the opening text, ` +
    `quiet hours ${cadence.quietHours.resumeAt}-${cadence.quietHours.noSendAfter} ${cadence.quietHours.timezone}, ` +
    `signup ${siteUrl(HQ_SIGNUP_PATH)}, questionnaire ${siteUrl(HQ_QUESTIONNAIRE_PATH)}).`
);

if (flowSame && cadenceSame) {
  console.log("Nothing to do.");
  process.exit(0);
}

if (!APPLY) {
  console.log("Dry run. Re-run with --apply to write the flow and the schedule.");
  process.exit(0);
}

if (!flowSame) {
  const { data: updated, error: writeError } = await db
    .from("ai_flows")
    .update({ definition: patched.definition })
    .eq("id", FLOW_ID)
    .eq("business_id", HQ_BUSINESS_ID)
    .select("id");
  if (writeError) throw new Error(`update ai_flows: ${writeError.message}`);
  if (!updated || updated.length === 0) {
    throw new Error("update ai_flows matched no row");
  }
}

await patchBusinessConfig(HQ_BUSINESS_ID, { lead_follow_up_cadence: cadence }, db as never);
await recordOneshotApplied(db, {
  scriptPath: process.argv[1] ?? "patch-hq-meta-lead-cadence.ts",
  businessId: HQ_BUSINESS_ID,
  details: { flowId: FLOW_ID, flowChanged: !flowSame, cadenceTouches: cadence.touches.length }
});
console.log("Applied.");
