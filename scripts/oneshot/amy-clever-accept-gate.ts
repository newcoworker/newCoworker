#!/usr/bin/env tsx
/**
 * One-shot: gate the Clever accept email on parsed name, address and price.
 *
 * Why. Dec 3 10:45 AM MST, Amy got "QT, Clever" with body "New Clever lead
 * accepted: () Address: Price: none". Run a6462eac (Clever Lead - Accept
 * ffb54048) step 3 browse_extract returned lead_name "", lead_address "",
 * price "none" on the agents-beta.listwithclever.com invitation page, yet
 * step 34 send_email qt_email went out. An accept email with no name, no
 * address and no price tells Amy nothing and looks like the lead was worked
 * when it was not read at all.
 *
 * The gate: qt_email sends only when lead_name is a real name AND
 * (lead_address is non-empty OR price is present). A blank, whitespace-only
 * or unset price counts as missing, and a placeholder name (none, unknown,
 * n/a) counts as missing. When details are missing the owner gets a
 * notify_owner alert saying the Clever lead details could not be read,
 * carrying the invitation link, instead of the empty email.
 *
 * Why the gate is three branches, not one. A `when` holds exactly one
 * condition (one var, one operator), so the OR forks qt_email into two
 * leaves: name+address (price "none") and name+price (no address). The
 * second leaf is a CLONE of the live qt_email step, id qt_email_no_address,
 * built from the live step at patch time so to/subject/body match exactly.
 * A later patch to qt_email's copy must be applied to the clone too; the
 * dossier entry for this script says so, and the test pins the two copies
 * identical except for the id. The original qt_email keeps its id and stays
 * on the common path (name + address present), so parked runs resuming at
 * qt_email find it where it was. The outer gate holds the four name checks
 * (blank plus the three placeholder values) as its arms, because a
 * placeholder name must alert whatever the address and price are: checked
 * after the address, a placeholder name with no address and a price would
 * have fallen through to the clone and emailed under a fake name. The
 * address check nests in the outer else, and the price gate nests under
 * the no-address arm with a second arm for a blank price (the first arm
 * only matched price equals "none", so a blank price fell through to the
 * clone and emailed with an empty Price). Each value needs its own alert
 * step because step ids are unique across the whole definition, and a
 * branch holds at most four arms.
 *
 * Known gap, not fixed here: a placeholder ADDRESS (none, unknown, n/a)
 * is not treated as missing. Fixing it would need the placeholder arms to
 * lead to the price gate, and step ids are unique, so each value would
 * need its own copy of the whole price-gate subtree; that is twelve new
 * steps for a case where the email still carries a real name and the
 * invitation link. The follow-up is an engine-level placeholder condition
 * operator, or accepting the gap. The lupe thread is told.
 *
 * Parked runs: a run already parked on qt_email never recorded the gate's
 * branch choice, so after patching isOnActivePath would skip it as
 * branch_not_taken and the email would never send. The script refuses to
 * patch while any run is parked on qt_email, even with --force; wait for
 * those runs to finish (or cancel them) and re-run. A parked run is found
 * by its __resume_step_id marker, falling back to the flat index for runs
 * parked before the marker existed.
 *
 * The beta page is NOT fixed here, and there is nothing in the codebase to
 * fix it with: agents-beta.listwithclever.com appears nowhere in the repo,
 * the render login is generic (form shape, not host), and there is no host
 * allowlist to add the beta host to. The empty parse is consistent with the
 * beta invitation page rendering a shell without the contact card (the
 * session the login hop sets on agents.listwithclever.com does not
 * necessarily carry to the beta host, or the single-use magic link was
 * already consumed; an expired magic link renders an empty list, not an
 * error). The gate is what makes that case safe whatever the cause: no
 * details, no accept email, an alert with the link instead.
 *
 * Deliberately out of scope: the team offer (`route`) still runs after the
 * alert and will carry the same empty fields. Gating the offer is a routing
 * decision for a separate change, not part of stopping the empty email.
 *
 * Read-modify-write, validated through parseAiFlowDefinition, idempotent,
 * and it aborts rather than guessing when the live shape has moved. Refuses
 * while a run is in flight unless --force, and always refuses while a run
 * is parked on qt_email, even with --force. A failed in-flight runs read
 * refuses too (exit 1), so a query error is never read as no runs in
 * flight. Dry-run by default, ledger-recorded. Enqueues nothing and sends
 * nothing.
 *
 * Usage:
 *   set -a && source .env && set +a
 *   npx tsx scripts/oneshot/amy-clever-accept-gate.ts --business <uuid>
 *   npx tsx scripts/oneshot/amy-clever-accept-gate.ts --business <uuid> --apply
 *   npx tsx scripts/oneshot/amy-clever-accept-gate.ts --business <uuid> --revert --apply
 */
import { CLEVER_FLOW_NAME, walkSteps } from "./amy-clever-lead-type";
import {
  RESUME_STEP_ID_VAR,
  flattenSteps
} from "../../supabase/functions/_shared/ai_flows/branching";
import type { FlowStep } from "../../supabase/functions/_shared/ai_flows/types";

export { CLEVER_FLOW_NAME };

/** The branch that gates the accept email, and the price branch inside it. */
export const GATE_STEP_ID = "clever_details_gate";
export const PRICE_GATE_STEP_ID = "clever_price_gate";

/** The branch that checks the address, nested in the outer else. */
export const ADDRESS_GATE_STEP_ID = "clever_address_gate";

/**
 * Placeholder lead names the gate treats as missing. The engine's
 * PLACEHOLDER_LEAD_NAMES set is larger, but each value costs its own alert
 * step (step ids are unique across the whole definition) and a branch holds
 * at most four arms, so the gate covers the three the lupe review named.
 */
export const SENTINEL_NAME_VALUES = ["none", "unknown", "n/a"] as const;

/** The step being gated, and its clone for the price-only leaf. */
export const QT_EMAIL_STEP_ID = "qt_email";
export const QT_EMAIL_NO_ADDRESS_STEP_ID = "qt_email_no_address";

/** The alert steps, one per missing-details case. */
export const ALERT_NO_NAME_STEP_ID = "clever_details_alert";
export const ALERT_NO_ADDRESS_PRICE_STEP_ID = "clever_details_alert_no_address_price";

/** The alert steps for the placeholder-name arms, one per value. */
export const ALERT_NO_NAME_NONE_STEP_ID = "clever_details_alert_name_none";
export const ALERT_NO_NAME_UNKNOWN_STEP_ID = "clever_details_alert_name_unknown";
export const ALERT_NO_NAME_NA_STEP_ID = "clever_details_alert_name_na";

/** The alert step for a blank price on the no-address path. */
export const ALERT_NO_ADDRESS_PRICE_BLANK_STEP_ID =
  "clever_details_alert_no_address_price_blank";

/** Which details are missing, for the alert copy. */
export type MissingDetails = "no_name" | "no_address_price";

/**
 * The alert copy. Names what is missing and carries the invitation link
 * (the trigger URL, held in the var the flow's extract_url step saves).
 * No em dash: owner texts stay plain.
 */
export function alertMessage(urlVar: string, missing: MissingDetails): string {
  const what =
    missing === "no_name" ? "no lead name" : "no address and no price";
  return (
    "Clever lead details could not be read, so no accept email was sent. " +
    `The invitation page gave ${what}. ` +
    `Invitation link: {{vars.${urlVar}}}`
  );
}

/** A notify_owner alert step for one missing-details case. */
export function alertStep(id: string, urlVar: string, missing: MissingDetails): AnyStep {
  return { id, type: "notify_owner", message: alertMessage(urlVar, missing) };
}

type AnyStep = Record<string, unknown> & { id?: unknown; type?: unknown };
type AnyDef = { steps?: unknown } & Record<string, unknown>;

/** Has this definition already been gated? */
export function alreadyPatched(def: AnyDef): boolean {
  const ids = walkSteps(def.steps).map((s) => s.id);
  return ids.includes(GATE_STEP_ID) && ids.includes(PRICE_GATE_STEP_ID);
}

/** A run row as the in-flight check reads it (id, status, position, vars). */
export type ParkedRunRow = {
  id: string;
  status?: string;
  current_step?: number;
  context?: { vars?: Record<string, unknown> } | null;
};

/**
 * The in-flight runs parked on one step id, in the LIVE definition. A run
 * is parked on the step when its __resume_step_id marker says so; runs
 * parked before the marker existed have no marker, so fall back to the
 * flat index the worker resumes from. The marker wins when the two
 * disagree: a stale index must not overrule what the worker stamped.
 */
export function runsParkedOnStep(
  def: AnyDef,
  stepId: string,
  runs: ParkedRunRow[]
): ParkedRunRow[] {
  const steps = Array.isArray(def.steps) ? (def.steps as FlowStep[]) : [];
  const flat = flattenSteps(steps);
  return runs.filter((run) => {
    const marker = run.context?.vars?.[RESUME_STEP_ID_VAR];
    if (typeof marker === "string") return marker === stepId;
    if (typeof run.current_step !== "number") return false;
    return flat[run.current_step]?.step.id === stepId;
  });
}

/**
 * Resolve the ai_flow_runs in-flight query or throw. A failed read must
 * never be read as "no runs in flight": both the parked-on-qt_email
 * refusal and the --force in-flight refusal pass on an empty list, so a
 * dropped error would let --apply wrap qt_email while a run is parked
 * on it. (lupe 8Wdw)
 */
export function inFlightRunsOrThrow(result: {
  data: ParkedRunRow[] | null;
  error: { message: string } | null;
}): ParkedRunRow[] {
  if (result.error) {
    throw new Error(`in-flight runs read failed: ${result.error.message}`);
  }
  return result.data ?? [];
}

/**
 * Wrap qt_email in the details gate. Returns `problems` rather than throwing
 * so the caller can refuse to write at all instead of half-patching a live
 * lead flow.
 */
export function patchAcceptGate(def: AnyDef): { changed: string[]; problems: string[] } {
  const changed: string[] = [];
  const problems: string[] = [];
  const trunk = Array.isArray(def.steps) ? (def.steps as AnyStep[]) : null;
  if (!trunk) {
    problems.push("definition has no steps array");
    return { changed, problems };
  }
  if (alreadyPatched(def)) return { changed, problems };
  const all = walkSteps(def.steps);

  // The invitation link the alert carries: the var the extract_url step saves.
  const urlStep = all.find(
    (s) => s.type === "extract_url" && typeof s.saveAs === "string"
  ) as (AnyStep & { saveAs?: string }) | undefined;
  if (!urlStep || typeof urlStep.saveAs !== "string") {
    problems.push(
      "no extract_url step, so the alert has no invitation link to carry"
    );
    return { changed, problems };
  }
  const urlVar = urlStep.saveAs;

  // The details reader: the browse_extract that pulls lead_name. The gate
  // reads its three vars, so all three must be extracted there; a missing
  // price field would leave the price check reading an unset var, and the
  // name-only case would email instead of alerting.
  const reader = all.find(
    (s) =>
      s.type === "browse_extract" &&
      Array.isArray(s.fields) &&
      (s.fields as Array<{ name?: unknown }>).some((f) => f?.name === "lead_name")
  ) as (AnyStep & { fields?: Array<{ name?: unknown }> }) | undefined;
  if (!reader) {
    problems.push("no browse_extract step reads lead_name");
    return { changed, problems };
  }
  const fieldNames = new Set(
    (reader.fields ?? []).map((f) => (typeof f?.name === "string" ? f.name : ""))
  );
  const missingFields = ["lead_address", "price"].filter((f) => !fieldNames.has(f));
  if (missingFields.length > 0) {
    problems.push(
      `"${String(reader.id)}" does not extract ${missingFields.join(" and ")}, ` +
        "so the gate cannot tell a priced lead from an empty page"
    );
    return { changed, problems };
  }

  // qt_email must still be a TRUNK step for this to be a wrap rather than a
  // duplication; if a previous edit already nested it, say so instead of
  // creating a second copy.
  const qtIndex = trunk.findIndex((s) => s.id === QT_EMAIL_STEP_ID);
  if (qtIndex < 0) {
    problems.push(
      walkSteps(def.steps).some((s) => s.id === QT_EMAIL_STEP_ID)
        ? `"${QT_EMAIL_STEP_ID}" is no longer a trunk step, so this script cannot wrap it`
        : `"${QT_EMAIL_STEP_ID}" is missing from the flow`
    );
    return { changed, problems };
  }
  const qtEmail = trunk[qtIndex];
  if (qtEmail.type !== "send_email") {
    problems.push(`"${QT_EMAIL_STEP_ID}" is no longer a send_email step`);
    return { changed, problems };
  }

  // The price-only leaf is a clone of the live qt_email, so the two copies
  // cannot drift on to/subject/body at patch time. Only the id differs.
  const qtEmailClone = JSON.parse(JSON.stringify(qtEmail)) as AnyStep;
  qtEmailClone.id = QT_EMAIL_NO_ADDRESS_STEP_ID;

  trunk.splice(qtIndex, 1, {
    id: GATE_STEP_ID,
    type: "branch",
    question: "Did the invitation page give us a real lead name?",
    branches: [
      {
        id: "clever_dg_no_name",
        label: "No name: alert, do not email",
        condition: { var: "lead_name", blank: true },
        steps: [alertStep(ALERT_NO_NAME_STEP_ID, urlVar, "no_name")]
      },
      {
        id: "clever_dg_name_none",
        label: "Name is none: alert, do not email",
        condition: { var: "lead_name", equals: "none" },
        steps: [alertStep(ALERT_NO_NAME_NONE_STEP_ID, urlVar, "no_name")]
      },
      {
        id: "clever_dg_name_unknown",
        label: "Name is unknown: alert, do not email",
        condition: { var: "lead_name", equals: "unknown" },
        steps: [alertStep(ALERT_NO_NAME_UNKNOWN_STEP_ID, urlVar, "no_name")]
      },
      {
        id: "clever_dg_name_na",
        label: "Name is n/a: alert, do not email",
        condition: { var: "lead_name", equals: "n/a" },
        steps: [alertStep(ALERT_NO_NAME_NA_STEP_ID, urlVar, "no_name")]
      }
    ],
    // The name is real: check the address, then the price.
    else: [
      {
        id: ADDRESS_GATE_STEP_ID,
        type: "branch",
        question: "Is there an address, or a price to email about?",
        branches: [
          {
            id: "clever_dg_no_address",
            label: "No address: check the price first",
            condition: { var: "lead_address", blank: true },
            steps: [
              {
                id: PRICE_GATE_STEP_ID,
                type: "branch",
                question: "No address on the page: is there a price to email about?",
                branches: [
                  {
                    id: "clever_pg_no_price_blank",
                    label: "Price is blank: alert, do not email",
                    condition: { var: "price", blank: true },
                    steps: [
                      alertStep(
                        ALERT_NO_ADDRESS_PRICE_BLANK_STEP_ID,
                        urlVar,
                        "no_address_price"
                      )
                    ]
                  },
                  {
                    id: "clever_pg_no_price",
                    label: "Price is none: alert, do not email",
                    condition: { var: "price", equals: "none" },
                    steps: [
                      alertStep(ALERT_NO_ADDRESS_PRICE_STEP_ID, urlVar, "no_address_price")
                    ]
                  }
                ],
                // Name plus price, no address: still worth emailing.
                else: [qtEmailClone]
              }
            ]
          }
        ],
        // The common path, name plus address: the original qt_email, untouched.
        else: [qtEmail]
      }
    ]
  });
  changed.push(`${GATE_STEP_ID}: wraps ${QT_EMAIL_STEP_ID} on name, address and price`);
  changed.push(
    `${QT_EMAIL_NO_ADDRESS_STEP_ID}: clone of ${QT_EMAIL_STEP_ID} for the name-plus-price leaf`
  );
  changed.push(`${ALERT_NO_NAME_STEP_ID}: owner alert when the page gives no lead name`);
  changed.push(
    `${ALERT_NO_ADDRESS_PRICE_STEP_ID}: owner alert when the page gives no address and no price`
  );
  changed.push(
    `${ALERT_NO_ADDRESS_PRICE_BLANK_STEP_ID}: owner alert when the price is blank and there is no address`
  );
  changed.push(
    `${ADDRESS_GATE_STEP_ID}: placeholder names (${SENTINEL_NAME_VALUES.join(", ")}) alert instead of emailing`
  );
  return { changed, problems };
}

/** Unwrap: qt_email returns to the trunk, the gate and the clone are dropped. */
export function revertAcceptGate(def: AnyDef): string[] {
  const trunk = Array.isArray(def.steps) ? (def.steps as AnyStep[]) : [];
  const gateIndex = trunk.findIndex((s) => s.id === GATE_STEP_ID);
  if (gateIndex < 0) return [];
  const gate = trunk[gateIndex];
  // The original lives under the gate (in the nested name gate's else), so
  // walk the whole gate subtree for it rather than reading gate.else.
  const original = walkSteps([gate]).filter((s) => s.id === QT_EMAIL_STEP_ID);
  trunk.splice(gateIndex, 1, ...original);
  return [`${GATE_STEP_ID}: removed, ${QT_EMAIL_STEP_ID} back on the trunk`];
}

/* c8 ignore start -- the IO shell; the pure patch above is tested */

if (import.meta.url === `file://${process.argv[1]}`) {
  const { loadEnv } = await import("../../debug/_shared.ts");
  loadEnv();
  const { createClient } = await import("@supabase/supabase-js");
  const { parseAiFlowDefinition, summarizeDefinition } = await import(
    "../../src/lib/ai-flows/schema.ts"
  );
  const { recordOneshotApplied } = await import("./_ledger.ts");

  const argOf = (name: string): string | null => {
    const i = process.argv.indexOf(`--${name}`);
    const v = i >= 0 ? process.argv[i + 1] : undefined;
    return v && !v.startsWith("--") ? v : null;
  };
  const APPLY = process.argv.includes("--apply");
  const REVERT = process.argv.includes("--revert");
  const FORCE = process.argv.includes("--force");
  const BUSINESS_ID = argOf("business");
  if (!BUSINESS_ID) {
    console.error(
      "Usage: tsx scripts/oneshot/amy-clever-accept-gate.ts --business <uuid> [--apply] [--revert] [--force]"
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

  const { data: live, error: liveErr } = await db
    .from("ai_flow_runs")
    .select("id,status,current_step,context")
    .eq("flow_id", row.id)
    .not("status", "in", '("done","failed","canceled")');
  // A failed read refuses (exit 1) instead of reading as "no runs in
  // flight": both refusals below pass on an empty list. (lupe 8Wdw)
  let inFlight: ParkedRunRow[];
  try {
    inFlight = inFlightRunsOrThrow({ data: live, error: liveErr });
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  // A run parked on qt_email never recorded the gate's branch choice, so
  // patching would skip its email as branch_not_taken. Refuse even with
  // --force; wait for those runs to finish (or cancel them) and re-run.
  // Reverting is safe for a parked run: qt_email returns to the trunk, so
  // the marker still resolves.
  if (!REVERT) {
    const parked = runsParkedOnStep(row.definition, QT_EMAIL_STEP_ID, inFlight);
    if (parked.length > 0) {
      console.error(`${parked.length} run(s) parked on ${QT_EMAIL_STEP_ID}:`);
      for (const r of parked) console.error(`  ${r.id} (${r.status})`);
      console.error(
        "Patching would move qt_email under the gate, and a parked run never recorded the gate's branch choice, so its email would be skipped as branch_not_taken. Wait for these runs to finish (or cancel them) and re-run; --force does not bypass this."
      );
      process.exit(2);
    }
  }
  if (inFlight.length > 0 && !FORCE) {
    console.error(`${inFlight.length} run(s) still in flight on this flow:`);
    for (const r of inFlight) console.error(`  ${r.id} (${r.status})`);
    console.error(
      "Re-run with --force to patch anyway (resume is by step id, and no id is removed; but a run parked on qt_email still blocks the patch, because it never recorded the gate's branch choice and would skip the email as branch_not_taken)."
    );
    process.exit(2);
  }

  const next = JSON.parse(JSON.stringify(row.definition)) as AnyDef;
  const { changed, problems } = REVERT
    ? { changed: revertAcceptGate(next), problems: [] as string[] }
    : patchAcceptGate(next);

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
    scriptPath: process.argv[1] ?? "amy-clever-accept-gate.ts",
    businessId: BUSINESS_ID,
    details: { flow_id: row.id, reverted: REVERT }
  });
  console.log(
    REVERT
      ? "\nReverted. The accept email goes out ungated again."
      : "\nDone. The accept email now sends only when the page gave a name and an address or a price; otherwise Amy gets an alert with the invitation link."
  );
}

/* c8 ignore stop */
