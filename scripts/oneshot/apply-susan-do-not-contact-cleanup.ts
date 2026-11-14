/**
 * apply-susan-do-not-contact-cleanup.ts: repair the Susan Nelson opt-out
 * that the Nov 4 SMS path promised but never stored.
 *
 * Background (audit item 9c, Amy Laidlaw Real Estate): on Nov 4, 2026,
 * Susan texted "I don't need a realtor. Please stop now." (inbound job
 * 8bb51e8c). The reply told her "I have removed you from our list..."
 * while a concurrent cadence run resumed BEFORE the do-not-contact
 * review, classified the reply as not_ready, and left
 * do_not_contact=false, no sms_opt_outs row, and the [Needs Follow Up,
 * Engaged] tags intact. The fixes in this PR (deterministic explicit-stop
 * handling, review retry, tag strip in the shared apply, lifecycle DNC
 * guard) stop it happening again. This script repairs the one contact it
 * already happened to, through the SAME production path the webhook now
 * uses, so the repair is what the live path would have done on Nov 4.
 *
 * What it does, in order:
 *   1. Reads the source job row for the ORIGINAL request time
 *      (sms_inbound_jobs.created_at) and the exact text that was sent.
 *   2. Persists the carrier opt-out (sms_set_opt_out RPC, kind "stop").
 *   3. Runs the shared idempotent applyDoNotContact (DNC flag, strip
 *      Needs Follow Up / Engaged, cancel pending/claimed runs and
 *      scheduled sends across aliases). A second run is a no-op.
 *   4. Reads the contact and the opt-out row back and refuses to report
 *      success unless the flag is set, the tags are gone, and the
 *      opt-out row exists.
 *   5. Records original request time + remediation time in the
 *      applied_oneshots ledger.
 *
 * What it does NOT do: it sends no message. The false removal reply
 * already went out on Nov 4; telling Susan again, unprompted, would be
 * a second unsolicited contact to someone who asked to stop. Whether
 * anyone tells her the record is now fixed is a human decision, not
 * this script's.
 *
 * SAFETY: dry-run by default. Refuses when the contact id and phone do
 * not match the same row, when the source job is missing (its created_at
 * is the provenance for the original request time), or when the job text
 * is not an explicit stop. Per scripts/oneshot/README.md, every
 * tenant-specific value rides argv (never hard-coded PII).
 *
 * Usage:
 *   set -a && source .env && set +a
 *   npx tsx scripts/oneshot/apply-susan-do-not-contact-cleanup.ts \
 *     --business <uuid> --contact 11c835de-2475-47b8-bd0c-59ff8e3b870a \
 *     --source-job 8bb51e8c-<rest-of-uuid> --phone +12088695815
 *   # land it:
 *   npx tsx scripts/oneshot/apply-susan-do-not-contact-cleanup.ts \
 *     --business <uuid> --contact 11c835de-2475-47b8-bd0c-59ff8e3b870a \
 *     --source-job 8bb51e8c-<rest-of-uuid> --phone +12088695815 --apply
 *
 * DO NOT RUN until this PR's gate is green (live e2e RED on main, GREEN
 * on the branch, plus the full non-live checks). Merge does not apply it.
 */
import { loadEnv } from "../../debug/_shared.ts";

loadEnv();

const APPLY = process.argv.includes("--apply");

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const BUSINESS_ID = argValue("--business") ?? "";
const CONTACT_ID = argValue("--contact") ?? "";
const SOURCE_JOB_ID = argValue("--source-job") ?? "";
const PHONE = (argValue("--phone") ?? "").trim();

if (!/^[0-9a-f-]{36}$/i.test(BUSINESS_ID)) {
  console.error("[oneshot] pass --business <uuid>");
  process.exit(1);
}
if (!/^[0-9a-f-]{36}$/i.test(CONTACT_ID)) {
  console.error("[oneshot] pass --contact <uuid>");
  process.exit(1);
}
if (!/^[0-9a-f-]{36}$/i.test(SOURCE_JOB_ID)) {
  console.error("[oneshot] pass --source-job <uuid> (the Nov 4 inbound job)");
  process.exit(1);
}
if (!/^\+\d{8,15}$/.test(PHONE)) {
  console.error("[oneshot] pass --phone <E.164> (e.g. +12088695815)");
  process.exit(1);
}

const { createClient } = await import("@supabase/supabase-js");
const { recordOneshotApplied } = await import("./_ledger.ts");
const { applyDoNotContact, matchesExplicitStopRequest } = await import(
  "../../supabase/functions/_shared/do_not_contact.ts"
);
const { inboundSmsBody } = await import(
  "../../supabase/functions/_shared/telnyx_sms_compliance.ts"
);

const db = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "",
  process.env.SUPABASE_SERVICE_ROLE_KEY ?? "",
  { auth: { persistSession: false } }
);

type ContactRow = {
  id: string;
  customer_e164: string | null;
  alias_e164s: string[] | null;
  do_not_contact: boolean | null;
  tags: string[] | null;
  sms_reply_mode: string | null;
};

// --- Read the current state (no writes yet) -------------------------------
const { data: contact, error: contactErr } = await db
  .from("contacts")
  .select("id, customer_e164, alias_e164s, do_not_contact, tags, sms_reply_mode")
  .eq("id", CONTACT_ID)
  .maybeSingle<ContactRow>();
if (contactErr || !contact) {
  console.error(`[oneshot] contact ${CONTACT_ID} not found: ${contactErr?.message ?? "no row"}`);
  process.exit(1);
}
const aliases = [...(contact.alias_e164s ?? []), contact.customer_e164].filter(
  (p): p is string => typeof p === "string"
);
if (!aliases.includes(PHONE)) {
  console.error(
    `[oneshot] contact ${CONTACT_ID} does not carry ${PHONE} ` +
      `(customer_e164=${contact.customer_e164}, aliases=${JSON.stringify(contact.alias_e164s ?? [])}); refusing`
  );
  process.exit(1);
}

const { data: job, error: jobErr } = await db
  .from("sms_inbound_jobs")
  .select("id, business_id, payload, status, created_at")
  .eq("id", SOURCE_JOB_ID)
  .maybeSingle<{
    id: string;
    business_id: string;
    payload: Record<string, unknown>;
    status: string;
    created_at: string;
  }>();
if (jobErr || !job) {
  console.error(`[oneshot] source job ${SOURCE_JOB_ID} not found: ${jobErr?.message ?? "no row"}`);
  process.exit(1);
}
if (job.business_id !== BUSINESS_ID) {
  console.error(`[oneshot] source job belongs to business ${job.business_id}, not ${BUSINESS_ID}; refusing`);
  process.exit(1);
}
const originalRequestAt = job.created_at;
const jobText = inboundSmsBody(job.payload);
if (!matchesExplicitStopRequest(jobText)) {
  console.error(
    `[oneshot] source job text is not an explicit stop (got ${JSON.stringify(jobText)}); refusing`
  );
  process.exit(1);
}

const { data: optOut } = await db
  .from("sms_opt_outs")
  .select("business_id, sender_e164, kind, set_at")
  .eq("business_id", BUSINESS_ID)
  .eq("sender_e164", PHONE)
  .maybeSingle<{ business_id: string; sender_e164: string; kind: string; set_at: string }>();

const remediationAt = new Date().toISOString();
const alreadyFlagged = contact.do_not_contact === true;
const alreadyOptedOut = optOut?.kind === "stop";
const tagsLeft = (contact.tags ?? []).filter((t) =>
  ["needs follow up", "engaged"].includes(t.toLowerCase())
);

console.log(`[oneshot] contact ${CONTACT_ID} (${PHONE})`);
console.log(`[oneshot] original request: ${originalRequestAt} (job ${SOURCE_JOB_ID}, status ${job.status})`);
console.log(`[oneshot] remediation time: ${remediationAt}`);
console.log(
  `[oneshot] current state: do_not_contact=${contact.do_not_contact}, ` +
    `opt_out=${alreadyOptedOut ? `stop (set ${optOut!.set_at})` : "none"}, ` +
    `tags=${JSON.stringify(contact.tags ?? [])}, sms_reply_mode=${contact.sms_reply_mode ?? "null"}`
);

if (!APPLY) {
  console.log("[oneshot] DRY RUN (no writes). With --apply this would:");
  if (!alreadyOptedOut) console.log("  - insert sms_opt_outs (kind stop) via sms_set_opt_out");
  else console.log("  - sms_opt_outs already present, no-op");
  if (!alreadyFlagged) console.log("  - set contacts.do_not_contact = true");
  else console.log("  - do_not_contact already true, no-op");
  if (tagsLeft.length > 0) console.log(`  - strip tags ${JSON.stringify(tagsLeft)}`);
  else console.log("  - follow-up tags already gone, no-op");
  console.log("  - cancel pending/claimed runs and scheduled sends for the contact (idempotent)");
  console.log("  - read the contact and opt-out rows back and verify before reporting success");
  console.log("  - record the remediation in applied_oneshots");
  process.exit(0);
}

// --- Apply, through the same production path the webhook now uses --------
const { error: optErr } = await db.rpc("sms_set_opt_out", {
  p_business_id: BUSINESS_ID,
  p_sender_e164: PHONE,
  p_kind: "stop"
});
if (optErr) {
  console.error(`[oneshot] sms_set_opt_out failed, aborting before any flag write: ${optErr.message}`);
  process.exit(1);
}

const applied = await applyDoNotContact(db as never, {
  businessId: BUSINESS_ID,
  phoneE164: PHONE,
  source: "sms",
  sourceId: SOURCE_JOB_ID,
  quote: jobText,
  reason: "asked not to be contacted"
});
if (!applied.ok) {
  console.error(`[oneshot] applyDoNotContact failed (${applied.reason}); opt-out row stands, flag not confirmed`);
  process.exit(1);
}

// --- Read back and refuse to report success unless it landed -------------
const { data: after, error: afterErr } = await db
  .from("contacts")
  .select("id, do_not_contact, tags")
  .eq("id", CONTACT_ID)
  .maybeSingle<{ id: string; do_not_contact: boolean | null; tags: string[] | null }>();
const { data: optOutAfter } = await db
  .from("sms_opt_outs")
  .select("kind, set_at")
  .eq("business_id", BUSINESS_ID)
  .eq("sender_e164", PHONE)
  .maybeSingle<{ kind: string; set_at: string }>();
if (afterErr || !after || after.do_not_contact !== true) {
  console.error(`[oneshot] readback FAILED: do_not_contact=${after?.do_not_contact}; not reporting success`);
  process.exit(1);
}
const tagsStillThere = (after.tags ?? []).filter((t) =>
  ["needs follow up", "engaged"].includes(t.toLowerCase())
);
if (tagsStillThere.length > 0) {
  console.error(`[oneshot] readback FAILED: follow-up tags still present: ${JSON.stringify(tagsStillThere)}`);
  process.exit(1);
}
if (optOutAfter?.kind !== "stop") {
  console.error("[oneshot] readback FAILED: no sms_opt_outs stop row after apply");
  process.exit(1);
}

console.log(
  `[oneshot] APPLIED: do_not_contact=true, opt_out stop (set ${optOutAfter.set_at}), ` +
    `stripped_tags=${JSON.stringify(applied.strippedTags ?? [])}, ` +
    `canceled_runs=${applied.canceledRuns ?? 0}, ` +
    `canceled_scheduled=${applied.canceledScheduled ?? 0}, ` +
    `stopped_flows=${JSON.stringify(applied.stoppedFlowNames ?? [])}`
);
await recordOneshotApplied(db, {
  scriptPath: process.argv[1] ?? "apply-susan-do-not-contact-cleanup.ts",
  businessId: BUSINESS_ID,
  details: {
    contact_id: CONTACT_ID,
    source_job_id: SOURCE_JOB_ID,
    phone_e164: PHONE,
    original_request_at: originalRequestAt,
    remediation_at: remediationAt,
    already_flagged: applied.already ?? false,
    stripped_tags: applied.strippedTags ?? [],
    canceled_runs: applied.canceledRuns ?? 0,
    canceled_scheduled: applied.canceledScheduled ?? 0,
    stopped_flow_names: applied.stoppedFlowNames ?? []
  }
});
console.log("[oneshot] remediation recorded in applied_oneshots.");
