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
 *
 * Identity resolution (resolveLeadIdentityForInherit), in order, failing
 * open on any read error: (a) vars.lead_phone (last 10 digits) and/or
 * vars.lead_email (lowercased); (b) vars.__lead_contact_id, the contacts
 * row for the same business, its customer_e164 and email; (c) contact
 * event triggers only (tag_changed, contact_created, owner_assigned), the
 * contacts row for trigger.from (alias-aware) or trigger.contact_email,
 * else the raw trigger values; (d) never trigger.from on any other
 * channel (SMS, partner). Each step only fills blanks.
 *
 * The prior-run query filters in the database by this lead's identity
 * (context->vars->>lead_phone on the E.164 and 10-digit stored forms, or
 * context->vars->>lead_email case-insensitively), so the 20-row limit
 * applies per lead, not per tenant. Expected plan: index scan on
 * ai_flow_runs_business_id_idx (business_id, created_at desc) with the
 * JSONB filter applied per row, stopping after 20 matches; no new index,
 * because the per-lead filter is a filter rather than an index condition
 * and the in-memory match below is the exact gate.
 */

import { isCoarsePostalAddress } from "./referral_identity.ts";
import { readLeadAddress } from "./lead_alert_header.ts";
import {
  contactAliasOrFilter,
  emailIlikePattern,
  isEmailContactKey,
  isFilterSafeEmail
} from "../contact_key.ts";
import { e164LookupValues, normalizeE164 } from "../normalize_e164.ts";

// deno-lint-ignore no-explicit-any
type AnyClient = any;

/** How many prior runs to scan for a street. Newest first. */
const PRIOR_RUN_SCAN = 20;

type PriorRunRow = {
  id?: string;
  context?: {
    trigger?: Record<string, unknown> | null;
    vars?: Record<string, unknown> | null;
  } | null;
};

/** The lead identity inherit matches on: last-10 phone, E.164 phone, lowercased email. Any arm may be "". */
export type LeadIdentity = {
  phone10: string;
  phoneE164: string;
  email: string;
};

const EMPTY_IDENTITY: LeadIdentity = { phone10: "", phoneE164: "", email: "" };

/** Trigger channels whose trigger.from and trigger.contact_email name the lead. */
const CONTACT_EVENT_CHANNELS = new Set(["tag_changed", "contact_created", "owner_assigned"]);

function isContactEventTrigger(trigger: Record<string, unknown> | null | undefined): boolean {
  const channel = typeof trigger?.channel === "string" ? trigger.channel : "";
  return CONTACT_EVENT_CHANNELS.has(channel);
}

/** Fill the blanks of an identity from a contacts row (customer_e164 and email). An email-keyed customer_e164 is never a phone: its digits would otherwise read as one. */
function fillIdentityFromContactRow(
  identity: LeadIdentity,
  row: { customer_e164?: unknown; email?: unknown } | null
): void {
  if (!row) return;
  if (
    !identity.phone10 &&
    typeof row.customer_e164 === "string" &&
    !isEmailContactKey(row.customer_e164)
  ) {
    identity.phone10 = phoneKey(row.customer_e164);
    const rowE164 = normalizeE164(row.customer_e164);
    if (rowE164) identity.phoneE164 = rowE164;
  }
  if (!identity.email && typeof row.email === "string") {
    identity.email = emailKey(row.email);
  }
}

/**
 * Resolve the lead identity inherit matches on, in NCPO's order, failing
 * open on any read error: (a) vars.lead_phone and/or vars.lead_email;
 * (b) vars.__lead_contact_id, the contacts row for the same business;
 * (c) contact-event triggers only, the contacts row for trigger.from or
 * trigger.contact_email, else the raw trigger values; (d) never
 * trigger.from on any other channel. Each step only fills blanks.
 */
export async function resolveLeadIdentityForInherit(
  supabase: AnyClient,
  businessId: string,
  vars: Record<string, unknown> | null | undefined,
  trigger?: Record<string, unknown> | null
): Promise<LeadIdentity> {
  const identity: LeadIdentity = { ...EMPTY_IDENTITY };
  // (a) Vars first.
  const varsPhone = typeof vars?.lead_phone === "string" ? vars.lead_phone : "";
  const varsEmail = typeof vars?.lead_email === "string" ? vars.lead_email : "";
  identity.phone10 = phoneKey(varsPhone);
  const varsE164 = normalizeE164(varsPhone);
  if (varsE164) identity.phoneE164 = varsE164;
  identity.email = emailKey(varsEmail);
  // (b) The filed contact row, when the run already knows its id.
  const contactId =
    typeof vars?.__lead_contact_id === "string" ? vars.__lead_contact_id.trim() : "";
  if (contactId && (!identity.phone10 || !identity.email)) {
    try {
      const { data } = await supabase
        .from("contacts")
        .select("customer_e164, email")
        .eq("business_id", businessId)
        .eq("id", contactId)
        .maybeSingle();
      fillIdentityFromContactRow(
        identity,
        (data ?? null) as { customer_e164?: unknown; email?: unknown } | null
      );
    } catch (e) {
      console.error("lead address inherit: contact id lookup", e);
    }
  }
  // (c) Contact-event triggers only: the trigger names the contact.
  if (isContactEventTrigger(trigger) && (!identity.phone10 || !identity.email)) {
    const from = typeof trigger?.from === "string" ? trigger.from.trim() : "";
    const contactEmail =
      typeof trigger?.contact_email === "string" ? trigger.contact_email.trim() : "";
    // The contacts row for trigger.from (alias-aware). An email key cannot
    // use the alias filter, so it falls back to a plain customer_e164 match,
    // which still finds the row and fills the email from it.
    if (!identity.phone10 && from) {
      try {
        const base = supabase
          .from("contacts")
          .select("customer_e164, email")
          .eq("business_id", businessId);
        const filter = contactAliasOrFilter(from);
        const { data } = await (filter
          ? base.or(filter)
          : base.eq("customer_e164", from)
        ).maybeSingle();
        fillIdentityFromContactRow(
          identity,
          (data ?? null) as { customer_e164?: unknown; email?: unknown } | null
        );
      } catch (e) {
        console.error("lead address inherit: trigger contact lookup", e);
      }
    }
    // The contacts row for trigger.contact_email.
    if (!identity.email && contactEmail) {
      try {
        const { data } = await supabase
          .from("contacts")
          .select("customer_e164, email")
          .eq("business_id", businessId)
          .ilike("email", emailIlikePattern(emailKey(contactEmail)))
          .order("customer_e164", { ascending: true })
          .limit(5);
        const rows = (data ?? []) as Array<{ customer_e164?: unknown; email?: unknown }>;
        const row = rows.find(
          (candidate) => emailKey(candidate.email) === emailKey(contactEmail)
        );
        fillIdentityFromContactRow(identity, row ?? null);
      } catch (e) {
        console.error("lead address inherit: trigger email lookup", e);
      }
    }
    // Fallbacks: the raw trigger values.
    if (!identity.phone10 && from && !isEmailContactKey(from)) {
      identity.phone10 = phoneKey(from);
      const fromE164 = normalizeE164(from);
      if (fromE164) identity.phoneE164 = fromE164;
    }
    if (!identity.email && contactEmail) identity.email = emailKey(contactEmail);
  }
  return identity;
}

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
 * older row that has one. When identity is given it is the match key
 * (the trigger-resolved identity, which vars alone cannot hold); without
 * it, the identity is derived from vars.
 */
export function findInheritedStreetAddress(
  vars: Record<string, unknown> | null | undefined,
  priorRows: readonly PriorRunRow[],
  identity?: LeadIdentity
): string {
  if (!runNeedsLeadAddress(vars)) return "";
  const id: LeadIdentity = identity ?? {
    phone10: phoneKey(vars?.lead_phone),
    phoneE164: normalizeE164(typeof vars?.lead_phone === "string" ? vars.lead_phone : "") ?? "",
    email: emailKey(vars?.lead_email)
  };
  if (!id.phone10 && !id.email) return "";
  for (const row of priorRows) {
    const trigger = row.context?.trigger;
    if (trigger && (trigger as Record<string, unknown>).test_mode === true) continue;
    const priorVars = row.context?.vars;
    if (!priorVars) continue;
    const samePhone = id.phone10 !== "" && phoneKey(priorVars.lead_phone) === id.phone10;
    const sameEmail = id.email !== "" && emailKey(priorVars.lead_email) === id.email;
    if (!samePhone && !sameEmail) continue;
    const street = readLeadAddress(priorVars);
    if (street !== "" && !isCoarsePostalAddress(street)) return street;
  }
  return "";
}

/**
 * True when the flow places calls or runs a follow-up cadence. The walk
 * is recursive, the way flowIsLeadFollowUp walks it: the call or cadence
 * step can sit inside a branch arm or an else, and a top-level-only scan
 * would miss the flow entirely.
 */
export function flowHasFollowUpCall(definition: unknown): boolean {
  const isFollowUpStep = (step: Record<string, unknown>): boolean => {
    const type = step.type;
    return type === "follow_up_cadence" || type === "place_ai_call";
  };
  const walk = (steps: unknown): boolean => {
    if (!Array.isArray(steps)) return false;
    for (const step of steps as Array<Record<string, unknown>>) {
      if (!step || typeof step !== "object") continue;
      if (isFollowUpStep(step)) return true;
      if (step.type === "branch") {
        const arms = Array.isArray(step.branches) ? step.branches : [];
        for (const arm of arms as Array<Record<string, unknown>>) {
          if (!arm || typeof arm !== "object") continue;
          if (walk(arm.steps)) return true;
        }
        if (walk(step.else)) return true;
      }
    }
    return false;
  };
  return walk((definition as { steps?: unknown } | null)?.steps);
}

/**
 * Query the newest prior runs for this lead and return the street to
 * inherit, or "". The database filter uses the canonical stored forms
 * (E.164 and 10-digit for the phone, lowercased email), so the 20-row
 * limit applies per lead: a matching intake older than 20 newer
 * unrelated runs still comes back. When the filter finds no street, the
 * lookup falls back to the old unfiltered newest-20 query and the
 * in-memory match: an extraction can store lead_phone formatted
 * ("(480) 555-1212"), which no canonical-form .eq. arm ever matches,
 * so the filter alone would miss that intake. The in-memory match
 * normalizes both sides with phoneKey, so the formatted row still
 * matches. The fallback only runs when the phone identity exists and
 * the filtered lookup found no street; an email-only identity needs
 * none, because the email arm is already case-insensitive. Never throws: a read failure logs
 * and returns "". The client is untyped on purpose: the real PostgREST
 * chain returns a filter builder, not a Promise, so a structural query
 * type never matches it (the same reason readLeadSourceDisplayNames
 * takes AnyClient).
 */
export async function inheritLeadAddressFromPriorRuns(
  supabase: AnyClient,
  businessId: string,
  runId: string,
  vars: Record<string, unknown> | null | undefined,
  identity: LeadIdentity
): Promise<string> {
  if (!runNeedsLeadAddress(vars)) return "";
  if (!identity.phone10 && !identity.email) return "";
  try {
    const arms: string[] = [];
    const phoneForms = new Set<string>([
      ...e164LookupValues(identity.phoneE164),
      ...(identity.phone10 ? [identity.phone10] : [])
    ]);
    for (const form of phoneForms) {
      arms.push(`context->vars->>lead_phone.eq.${form}`);
    }
    if (identity.email && isFilterSafeEmail(identity.email)) {
      arms.push(`context->vars->>lead_email.ilike.${emailIlikePattern(identity.email)}`);
    }
    if (arms.length === 0) return "";
    const { data, error } = await supabase
      .from("ai_flow_runs")
      .select("id, context")
      .eq("business_id", businessId)
      .neq("id", runId)
      .or(arms.join(","))
      .order("created_at", { ascending: false })
      .limit(PRIOR_RUN_SCAN);
    if (error) {
      console.error("lead address inherit: prior run lookup", error);
      return "";
    }
    const filtered = findInheritedStreetAddress(vars, (data ?? []) as PriorRunRow[], identity);
    if (filtered !== "") return filtered;
    // A formatted stored lead_phone evades every canonical-form arm
    // above, so a miss here does not mean no intake exists. Fall back
    // to the old unfiltered newest-20 query; the in-memory match is
    // the exact gate, and phoneKey normalizes both sides.
    if (!identity.phone10) return "";
    const { data: unfiltered, error: unfilteredError } = await supabase
      .from("ai_flow_runs")
      .select("id, context")
      .eq("business_id", businessId)
      .neq("id", runId)
      .order("created_at", { ascending: false })
      .limit(PRIOR_RUN_SCAN);
    if (unfilteredError) {
      console.error("lead address inherit: prior run fallback lookup", unfilteredError);
      return "";
    }
    return findInheritedStreetAddress(vars, (unfiltered ?? []) as PriorRunRow[], identity);
  } catch (e) {
    console.error("lead address inherit: prior run lookup", e);
    return "";
  }
}
