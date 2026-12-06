/**
 * Clinic welcome email guard.
 *
 * The clinic-sheet flow sends Brett's 10-Day Jumpstart letter as its first
 * step, before the branch that notices a blank clinic name. On 2026-11-16
 * five Weight Loss Champion rows ran before WLC was a target, took the
 * "Clinic name missing" arm, and four welcome emails still went out with a
 * blank clinic name. Two guards, enforced in sendEmailStep before any send:
 *
 *   1. Never send when the clinic name is blank or an extraction
 *      placeholder ("none", "n/a", ...).
 *   2. Never send twice to the same patient: skip when this business
 *      already sent a clinic welcome email to the same email address, or
 *      on a prior run of the same flow for the same phone. The flow's only
 *      send_email step is the welcome email, so scoping the email_log
 *      lookup to this flow id is what makes a row "a clinic welcome
 *      email", on either transport (both log through logFlowEmail). The
 *      address match is case-insensitive (an address is one identity
 *      however it was typed), and the phone is normalized to E.164 with
 *      the shared lead-phone helper before the prior-run scan, so a
 *      re-run carrying the same number formatted differently still finds
 *      the earlier run.
 *
 * email_log is a residency-purged table, so the lookup goes box-ward for a
 * vps tenant (edgeReadMovedRowsOrNull) and central otherwise; a central
 * read would silently miss a vps tenant's prior welcomes. A lookup failure
 * throws so the run retries instead of risking a second welcome. The
 * residency mode itself is resolved strictly (edgeResidencyModeStrict):
 * a failed mode lookup throws rather than defaulting to central, which
 * would route the check to the wrong store. A
 * deferred welcome is recoverable; a duplicate is not.
 */
import {
  edgeReadMovedRowsOrNull,
  edgeResidencyModeStrict
} from "../residency.ts";
import { emailIlikePattern } from "../contact_key.ts";
import { coerceDialableE164 } from "./engine.ts";
import { isEmptyExtracted } from "./referral_identity.ts";

// Minimal structural client (matches the _shared convention).
// deno-lint-ignore no-explicit-any
type AnyClient = any;

export const CLINIC_SHEET_SOURCE = "clinic_google_sheet";

/** Cap on the prior-run scan for the phone match. */
const PRIOR_RUN_SCAN = 10;

export type ClinicWelcomeEmailIdentity = {
  businessId: string;
  flowId: string;
  phone: string;
  email: string;
};

/** True when this run came from a clinic sheet row. */
export function isClinicSheetRun(trigger: Record<string, unknown> | null | undefined): boolean {
  return trigger?.from === CLINIC_SHEET_SOURCE;
}

/** True when the clinic name is blank or an extraction placeholder. */
export function clinicNameUnresolved(clinicName: unknown): boolean {
  return isEmptyExtracted(clinicName);
}

function lookupFailed(table: string): Error {
  return new Error(`clinic welcome email lookup failed (${table})`);
}

/**
 * One email_log existence check, routed box-ward for a vps tenant and
 * central otherwise. A box read that fails answers null, which throws here
 * so the run retries rather than sending on an unknown history. The
 * address match is case-insensitive: emailIlikePattern escapes the LIKE
 * wildcards (% and _) so the pattern matches the address literally,
 * modulo case.
 */
async function priorWelcomeEmail(
  supabase: AnyClient,
  businessId: string,
  flowId: string,
  match: { toEmail: string } | { runIds: string[] },
  vps: boolean
): Promise<boolean> {
  if (vps) {
    const rows = await edgeReadMovedRowsOrNull<{ id: string }>(supabase, businessId, {
      table: "email_log",
      columns: ["id"],
      filters: [
        { column: "business_id", op: "eq", value: businessId },
        { column: "direction", op: "eq", value: "outbound" },
        { column: "flow_id", op: "eq", value: flowId },
        "toEmail" in match
          ? { column: "to_email", op: "ilike", value: emailIlikePattern(match.toEmail) }
          : { column: "run_id", op: "in", value: match.runIds }
      ],
      limit: 1
    });
    if (rows === null) {
      console.error("clinic welcome email: box lookup failed");
      throw lookupFailed("email_log");
    }
    return rows.length > 0;
  }
  const query = supabase
    .from("email_log")
    .select("id")
    .eq("business_id", businessId)
    .eq("direction", "outbound")
    .eq("flow_id", flowId);
  if ("toEmail" in match) {
    query.ilike("to_email", emailIlikePattern(match.toEmail));
  } else {
    query.in("run_id", match.runIds);
  }
  const { data, error } = await query.limit(1);
  if (error) {
    console.error("clinic welcome email: email lookup", error);
    throw lookupFailed("email_log");
  }
  return (data ?? []).length > 0;
}

/**
 * True when this business already sent the clinic welcome email to this
 * patient: same flow, outbound, same email address (matched
 * case-insensitively), or sent on a prior run of the same flow for the
 * same phone. An exact address match is enough: a re-run reads the same
 * sheet row, so the address is the same string. The phone is normalized
 * to E.164 with the shared lead-phone helper before the prior-run scan,
 * so a re-run carrying the same number formatted differently ("(480)
 * 555-0100" vs "+14805550100") still finds the earlier run. A value the
 * helper cannot normalize falls back to the raw string, so the match
 * degrades to the old exact behavior instead of matching nothing.
 */
export async function clinicWelcomeEmailAlreadySent(
  supabase: AnyClient,
  identity: ClinicWelcomeEmailIdentity
): Promise<boolean> {
  const rawPhone = identity.phone.trim();
  const email = identity.email.trim();
  const phone = rawPhone ? (coerceDialableE164(rawPhone) ?? rawPhone) : "";
  if (!phone && !email) return false;
  // Strict mode resolution: the mode lookup must throw on failure, never
  // fall back to central. A fallback would route a vps tenant's email_log
  // read to central, where residency purging leaves no rows, so the guard
  // would report "not sent" and a duplicate welcome would go out. The
  // throw makes the run retry instead (see module doc).
  let vps: boolean;
  try {
    vps = (await edgeResidencyModeStrict(supabase, identity.businessId)) === "vps";
  } catch {
    console.error("clinic welcome email: residency mode lookup failed");
    throw lookupFailed("businesses");
  }

  if (email) {
    const sent = await priorWelcomeEmail(
      supabase,
      identity.businessId,
      identity.flowId,
      { toEmail: email },
      vps
    );
    if (sent) return true;
  }

  if (!phone) return false;

  // ai_flow_runs is not a moved table, so this read stays central for
  // every tenant.
  const { data: runs, error: runsError } = await supabase
    .from("ai_flow_runs")
    .select("id")
    .eq("business_id", identity.businessId)
    .eq("flow_id", identity.flowId)
    .filter("context->vars->>lead_phone", "eq", phone)
    .limit(PRIOR_RUN_SCAN);
  if (runsError) {
    console.error("clinic welcome email: prior-run lookup", runsError);
    throw lookupFailed("ai_flow_runs");
  }
  const runIds = ((runs ?? []) as Array<{ id?: unknown }>)
    .map((row) => row.id)
    .filter((id): id is string => typeof id === "string");
  if (runIds.length === 0) return false;

  return priorWelcomeEmail(
    supabase,
    identity.businessId,
    identity.flowId,
    { runIds },
    vps
  );
}
