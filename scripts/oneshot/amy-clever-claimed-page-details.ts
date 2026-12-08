#!/usr/bin/env tsx
/**
 * One-shot: read a Clever lead's details from the page the claim leaves, not
 * from a second visit to the invitation link.
 *
 * Why. Clever moved its referral pages to a new portal (agents-beta.
 * listwithclever.com, first seen in Amy's texts Dec 3 2026). On the new page,
 * a claimed referral no longer carries the contact card: once the claim has
 * landed, opening the invitation link again shows only "You have already
 * claimed this one ... Open the portal to see the client's details". The
 * contact card (name, Call/Text/Email buttons, phone, email, address and "Home
 * value") is on the screen the CLAIM click leaves behind, "You just accepted a
 * Clever referral", which appears in place a moment after the click.
 *
 * "Clever Lead - Accept" (ffb54048) read the details in a second step that
 * re-opened the link (read_details), which worked on the old portal and now
 * returns an empty name, phone, email, address and price. Dec 3 (run a6462eac)
 * and Dec 8 (runs 52cc9651 at 8:00 AM, dbde4c27 at 9:59 AM MST) all ran blank,
 * and the flow went on to text "NOBODY claimed the unreachable Clever lead"
 * with every field empty.
 *
 * What this changes, all on the live flow's own steps (no step id is added,
 * removed or moved, so a run parked on any step resumes where it was):
 *   - accept: reads the details in the SAME credentialed pass as the claim
 *     (browse_action `fields`, the same eight as read_details), after waiting
 *     for the claimed screen to show ("You just accepted", expectText). It also
 *     keeps a screenshot of that screen, which is the QT image Amy forwards.
 *     "You just accepted" matches the old portal's confirmation too, so
 *     continueWhenText now uses it, and a referral Amy already holds ("You have
 *     already claimed this one") ends the run instead of failing the click.
 *   - read_details: becomes the FALLBACK. It fills only what the claim pass
 *     left empty (fillOnlyEmpty; "none" counts as empty) and no longer takes a
 *     screenshot, so a re-read of the "already claimed" card can neither
 *     overwrite the claimed-screen values nor the QT image. It carries failWhenBlank: when name, phone, email
 *     and address are ALL still blank the run stops and the owner and team get
 *     the lead link ("A referral run failed: ... Get their contact from the
 *     portal"), instead of an empty alert that looks like a real lead.
 *   - read_type: also reads the city from the referral text, so that alert can
 *     say where the lead is.
 *
 * Needs the failWhenBlank engine support (browse_action / browse_extract) on the
 * platform first: apply this only after that build is live, because the flow
 * validator rejects the field before then.
 *
 * Read-modify-write, validated through parseAiFlowDefinition, idempotent, and
 * it aborts rather than guessing when the live shape has moved. Dry-run by
 * default, ledger-recorded. Enqueues nothing, runs nothing, sends nothing.
 *
 * Usage:
 *   set -a && source .env && set +a
 *   npx tsx scripts/oneshot/amy-clever-claimed-page-details.ts --business <uuid>
 *   npx tsx scripts/oneshot/amy-clever-claimed-page-details.ts --business <uuid> --apply
 *   npx tsx scripts/oneshot/amy-clever-claimed-page-details.ts --business <uuid> --revert --apply
 */
import { CLEVER_FLOW_NAME } from "./amy-clever-lead-type";

export { CLEVER_FLOW_NAME };

export const ACCEPT_STEP_ID = "accept";
export const READ_DETAILS_STEP_ID = "read_details";
export const READ_TYPE_STEP_ID = "read_type";

/** The marker the claimed screen shows, on the new portal and the old one. */
export const CLAIMED_SCREEN_TEXT = "You just accepted";

/** What the page says when this agent already holds the referral. */
export const ALREADY_YOURS_TEXT = "You have already claimed this one";

/** The contact vars whose joint blankness means the page gave nothing. */
export const BLANK_GUARD_FIELDS = [
  "lead_name",
  "lead_phone",
  "lead_email",
  "lead_address",
] as const;

export const CITY_FIELD = {
  name: "city",
  description:
    "The city of the property from the referral text, for example Phoenix for " +
    '"Phoenix, AZ (85016)". Answer exactly: none when the text gives no city.',
};

/** What the accept step carried before this patch, for --revert. */
const PREVIOUS_CONTINUE_WHEN = "you just accepted your";

type AnyStep = Record<string, unknown> & { id?: unknown; type?: unknown };
type AnyDef = { steps?: unknown } & Record<string, unknown>;

function topStep(def: AnyDef, id: string): AnyStep | undefined {
  const steps = Array.isArray(def.steps) ? (def.steps as AnyStep[]) : [];
  return steps.find((s) => s.id === id);
}

function asList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  return typeof value === "string" && value ? [value] : [];
}

/** Has this definition already been patched? */
export function alreadyPatched(def: AnyDef): boolean {
  const accept = topStep(def, ACCEPT_STEP_ID);
  const fields = Array.isArray(accept?.fields) ? (accept?.fields as unknown[]) : [];
  return fields.length > 0 && typeof accept?.expectText === "string";
}

/**
 * Patch the live definition in place. Returns what changed, or the problems
 * that stopped it (the live shape is not what this script expects).
 */
export function patchClaimedPageDetails(def: AnyDef): {
  changed: string[];
  problems: string[];
} {
  const changed: string[] = [];
  const problems: string[] = [];
  const accept = topStep(def, ACCEPT_STEP_ID);
  const readDetails = topStep(def, READ_DETAILS_STEP_ID);
  const readType = topStep(def, READ_TYPE_STEP_ID);
  if (!accept || accept.type !== "browse_action") {
    problems.push(`no browse_action step "${ACCEPT_STEP_ID}" on the trunk`);
  }
  if (!readDetails || readDetails.type !== "browse_extract") {
    problems.push(`no browse_extract step "${READ_DETAILS_STEP_ID}" on the trunk`);
  }
  if (!readType || readType.type !== "extract_text") {
    problems.push(`no extract_text step "${READ_TYPE_STEP_ID}" on the trunk`);
  }
  const detailFields = Array.isArray(readDetails?.fields)
    ? (readDetails?.fields as Array<{ name?: unknown }>)
    : [];
  for (const name of BLANK_GUARD_FIELDS) {
    if (!detailFields.some((f) => f.name === name)) {
      problems.push(`${READ_DETAILS_STEP_ID} has no "${name}" field`);
    }
  }
  if (problems.length > 0 || !accept || !readDetails || !readType) return { changed, problems };
  if (alreadyPatched(def)) return { changed, problems };

  // accept: read the claimed screen in the same pass.
  accept.fields = JSON.parse(JSON.stringify(readDetails.fields));
  accept.expectText = CLAIMED_SCREEN_TEXT;
  accept.screenshot = true;
  accept.continueWhenText = CLAIMED_SCREEN_TEXT.toLowerCase();
  const skip = asList(accept.skipWhenText);
  if (!skip.some((s) => s.toLowerCase() === ALREADY_YOURS_TEXT.toLowerCase())) {
    skip.push(ALREADY_YOURS_TEXT);
  }
  accept.skipWhenText = skip;
  changed.push(
    `${ACCEPT_STEP_ID}: reads name, phone, email, address and price from the claimed screen in the same pass (expectText "${CLAIMED_SCREEN_TEXT}", screenshot kept)`,
  );
  changed.push(
    `${ACCEPT_STEP_ID}: continueWhenText "${CLAIMED_SCREEN_TEXT.toLowerCase()}"; a referral Amy already holds ends the run`,
  );

  // read_details: fallback only, with the blank guard.
  readDetails.fillOnlyEmpty = true;
  delete readDetails.screenshot;
  readDetails.failWhenBlank = [...BLANK_GUARD_FIELDS];
  changed.push(
    `${READ_DETAILS_STEP_ID}: fills only what the claim pass left empty and takes no screenshot of the "already claimed" card; stops the run and pages the team when name, phone, email and address are all blank`,
  );

  // read_type: city for the alert.
  const typeFields = Array.isArray(readType.fields)
    ? (readType.fields as Array<{ name?: unknown }>)
    : [];
  if (!typeFields.some((f) => f.name === CITY_FIELD.name)) {
    typeFields.push({ ...CITY_FIELD });
    readType.fields = typeFields;
    changed.push(`${READ_TYPE_STEP_ID}: also reads the city`);
  }
  return { changed, problems };
}

/** Undo the patch. Leaves any other edit to these steps alone. */
export function revertClaimedPageDetails(def: AnyDef): string[] {
  const changed: string[] = [];
  const accept = topStep(def, ACCEPT_STEP_ID);
  const readDetails = topStep(def, READ_DETAILS_STEP_ID);
  const readType = topStep(def, READ_TYPE_STEP_ID);
  if (accept && alreadyPatched(def)) {
    delete accept.fields;
    delete accept.expectText;
    delete accept.screenshot;
    accept.continueWhenText = PREVIOUS_CONTINUE_WHEN;
    const skip = asList(accept.skipWhenText).filter(
      (s) => s.toLowerCase() !== ALREADY_YOURS_TEXT.toLowerCase(),
    );
    if (skip.length > 0) accept.skipWhenText = skip;
    else delete accept.skipWhenText;
    changed.push(`${ACCEPT_STEP_ID}: back to click-only`);
  }
  if (readDetails && readDetails.failWhenBlank) {
    delete readDetails.failWhenBlank;
    delete readDetails.fillOnlyEmpty;
    readDetails.screenshot = true;
    changed.push(`${READ_DETAILS_STEP_ID}: back to an unconditional read`);
  }
  if (readType && Array.isArray(readType.fields)) {
    const kept = (readType.fields as Array<{ name?: unknown }>).filter(
      (f) => f.name !== CITY_FIELD.name,
    );
    if (kept.length !== (readType.fields as unknown[]).length) {
      readType.fields = kept;
      changed.push(`${READ_TYPE_STEP_ID}: city field removed`);
    }
  }
  return changed;
}

/* c8 ignore start -- the IO shell; the pure patch above is tested */

if (import.meta.url === `file://${process.argv[1]}`) {
  const { loadEnv } = await import("../../debug/_shared.ts");
  loadEnv();
  const { createClient } = await import("@supabase/supabase-js");
  const { parseAiFlowDefinition, summarizeDefinition } =
    await import("../../src/lib/ai-flows/schema.ts");
  const { recordOneshotApplied } = await import("./_ledger.ts");

  const argOf = (name: string): string | null => {
    const i = process.argv.indexOf(`--${name}`);
    const v = i >= 0 ? process.argv[i + 1] : undefined;
    return v && !v.startsWith("--") ? v : null;
  };
  const APPLY = process.argv.includes("--apply");
  const REVERT = process.argv.includes("--revert");
  const BUSINESS_ID = argOf("business");
  if (!BUSINESS_ID) {
    console.error(
      "Usage: tsx scripts/oneshot/amy-clever-claimed-page-details.ts --business <uuid> [--apply] [--revert]",
    );
    process.exit(2);
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!url || !key) {
    console.error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY required in .env");
    process.exit(2);
  }
  const db = createClient(url, key, { auth: { persistSession: false } });

  const { data: row, error } = await db
    .from("ai_flows")
    .select("id,name,enabled,definition")
    .eq("business_id", BUSINESS_ID)
    .eq("name", CLEVER_FLOW_NAME)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) {
    console.error(`flow read failed: ${error.message}`);
    process.exit(1);
  }
  if (!row) {
    console.error(`"${CLEVER_FLOW_NAME}" not found on business ${BUSINESS_ID}.`);
    process.exit(2);
  }

  const next = JSON.parse(JSON.stringify(row.definition)) as AnyDef;
  const { changed, problems } = REVERT
    ? { changed: revertClaimedPageDetails(next), problems: [] as string[] }
    : patchClaimedPageDetails(next);
  if (problems.length > 0) {
    console.error("\nThe live definition is not what this script expects, so nothing was written:");
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(2);
  }

  console.log(`=== ${row.name} (id=${row.id}, enabled=${row.enabled}) ===`);
  if (changed.length === 0) {
    console.log(REVERT ? "  nothing to revert" : "  already patched, no changes");
    process.exit(0);
  }
  for (const c of changed) console.log(`  - ${c}`);

  let validated;
  try {
    validated = parseAiFlowDefinition(next);
  } catch (e) {
    console.error(`\nwould not validate after patching: ${String(e)}`);
    process.exit(1);
  }
  console.log(`  after: ${summarizeDefinition(validated)}`);

  if (!APPLY) {
    console.log("\n[dry-run] Not writing. Re-run with --apply.");
    process.exit(0);
  }

  const { data: updated, error: upErr } = await db
    .from("ai_flows")
    .update({ definition: validated })
    .eq("id", row.id)
    .eq("business_id", BUSINESS_ID)
    .select("id");
  if (upErr) {
    console.error(`update failed: ${upErr.message}`);
    process.exit(1);
  }
  if ((updated ?? []).length !== 1) {
    console.error(`update matched ${(updated ?? []).length} rows; NOT written.`);
    process.exit(1);
  }
  await recordOneshotApplied(db, {
    scriptPath: process.argv[1] ?? "amy-clever-claimed-page-details.ts",
    businessId: BUSINESS_ID,
    details: { flow_id: row.id, reverted: REVERT },
  });
  console.log(
    REVERT
      ? "\nReverted. The accept step is click-only again and read_details reads unconditionally."
      : "\nDone. The accept step now reads the claimed screen; a blank read stops the run and pages the team.",
  );
}

/* c8 ignore stop */
