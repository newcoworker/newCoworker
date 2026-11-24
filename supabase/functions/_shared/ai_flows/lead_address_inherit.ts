/**
 * Follow-up cadence calls inherit the intake street address.
 *
 * A follow-up cadence run for a portal lead is a fresh run: its vars carry
 * lead_address "not given" because the cadence flow never extracted a
 * street, while the intake run for the same lead already holds one. The
 * owner call summary then prints no Address line, even though the business
 * knows the property. Tenant A rule: the full property address belongs on
 * every alert for these leads.
 *
 * At run start, a run whose flow places calls or runs a follow-up cadence
 * and whose vars hold no real street inherits the street from the newest
 * prior non-test run for the same lead (same phone or email). Only a real
 * street is inherited, never a coarse city and ZIP, never a sentinel, never
 * a test fixture. A read failure fails open to no inheritance, so a DB
 * blip costs an Address line, never the run. A run that already has a
 * street is never touched, so a later run for a different property keeps
 * its own extraction.
 *
 * Contacts carry no street column, so the intake run is the source, not
 * the contact row. The inherited value lands in scope.vars, which
 * buildContext persists, so the call briefing, the cadence texts, and the
 * voice-bridge owner summary (which reads the live run vars at hangup)
 * all see it. Live flow definitions are unchanged.
 */

import { isCoarsePostalAddress } from "./referral_identity.ts";
import { readLeadAddress } from "./lead_alert_header.ts";

/** How many prior runs to scan for a street. Newest first. */
const PRIOR_RUN_SCAN = 20;

type PriorRunRow = {
  id?: string;
  context?: {
    trigger?: Record<string, unknown> | null;
    vars?: Record<string, unknown> | null;
  } | null;
};

/** Last 10 digits of a phone, or "" when it is not a usable number. */
function phoneKey(value: unknown): string {
  if (typeof value !== "string") return "";
  const digits = value.replace(/\D/g, "");
  if (digits.length < 10) return "";
  return digits.slice(-10);
}

function emailKey(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase();
}

/** True when the vars hold a real street (not a sentinel, not a coarse city and ZIP). */
export function hasRealStreetAddress(vars: Record<string, unknown> | null | undefined): boolean {
  if (!vars) return false;
  const address = readLeadAddress(vars);
  return address !== "" && !isCoarsePostalAddress(address);
}

/** True when a run still needs a street inherited. */
export function runNeedsLeadAddress(vars: Record<string, unknown> | null | undefined): boolean {
  return !hasRealStreetAddress(vars);
}

/**
 * The street to inherit, or "". Rows are newest first. A row matches when
 * its lead phone or email is the same lead, it is not a test run, and it
 * holds a real street. A matching row with no street does not block an
 * older row that has one.
 */
export function findInheritedStreetAddress(
  vars: Record<string, unknown> | null | undefined,
  priorRows: readonly PriorRunRow[]
): string {
  if (!runNeedsLeadAddress(vars)) return "";
  const phone = phoneKey(vars?.lead_phone);
  const email = emailKey(vars?.lead_email);
  if (!phone && !email) return "";
  for (const row of priorRows) {
    const trigger = row.context?.trigger;
    if (trigger && (trigger as Record<string, unknown>).test_mode === true) continue;
    const priorVars = row.context?.vars;
    if (!priorVars) continue;
    const samePhone = phone !== "" && phoneKey(priorVars.lead_phone) === phone;
    const sameEmail = email !== "" && emailKey(priorVars.lead_email) === email;
    if (!samePhone && !sameEmail) continue;
    const street = readLeadAddress(priorVars);
    if (street !== "" && !isCoarsePostalAddress(street)) return street;
  }
  return "";
}

/** True when the flow places calls or runs a follow-up cadence. */
export function flowHasFollowUpCall(definition: unknown): boolean {
  const steps = (definition as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps)) return false;
  return steps.some((step) => {
    const type = (step as { type?: unknown } | null)?.type;
    return type === "follow_up_cadence" || type === "place_ai_call";
  });
}

type PriorRunQuery = {
  from: (table: string) => {
    select: (columns: string) => {
      eq: (column: string, value: string) => {
        neq: (column: string, value: string) => {
          order: (column: string, opts: { ascending: boolean }) => {
            limit: (n: number) => Promise<{ data: PriorRunRow[] | null; error: { message?: string } | null }>;
          };
        };
      };
    };
  };
};

/**
 * Query the newest prior runs for the business and return the street to
 * inherit, or "". Never throws: a read failure logs and returns "".
 */
export async function inheritLeadAddressFromPriorRuns(
  supabase: PriorRunQuery,
  businessId: string,
  runId: string,
  vars: Record<string, unknown> | null | undefined
): Promise<string> {
  if (!runNeedsLeadAddress(vars)) return "";
  try {
    const { data, error } = await supabase
      .from("ai_flow_runs")
      .select("id, context")
      .eq("business_id", businessId)
      .neq("id", runId)
      .order("created_at", { ascending: false })
      .limit(PRIOR_RUN_SCAN);
    if (error) {
      console.error("lead address inherit: prior run lookup", error);
      return "";
    }
    return findInheritedStreetAddress(vars, (data ?? []) as PriorRunRow[]);
  } catch (e) {
    console.error("lead address inherit: prior run lookup", e);
    return "";
  }
}
