/**
 * Copy recipient for place_ai_call's `copySummaryToAssignedAgent` option:
 * the contact's assigned agent (contacts.owner_employee_id).
 *
 * The copy is best-effort, never load-bearing: every failure below returns
 * null and the call still places with the primary summary intact. The owner
 * still always gets the summary through the primary notify number; this
 * module only ever ADDS a second recipient, never replaces the first.
 *
 * Resolution, in order:
 *   1. the dialed contact, found by the callee's primary number or an alias;
 *   2. that contact's owner_employee_id, then the ACTIVE roster row's phone;
 *   3. the same availability check the handoff ladders use
 *      (`filterRosterByAvailability` via `availableHandoffTargets`): time
 *      off and off-hours skip the copy, as does a named-routing opt-out;
 *   4. dedupe against the primary notify number: an agent who already gets
 *      the summary as the primary recipient gets no second text.
 *
 * There is deliberately no fallback to the business owner here (unlike the
 * urgent-alert ladder in contact_owner_target.ts): the owner already gets
 * the summary, so falling back would just double-text them.
 */
import { normalizeE164 } from "../normalize_e164.ts";
import {
  availableHandoffTargets,
  type RosterAvailability
} from "./roster_availability.ts";

// Minimal structural client (the _shared convention).
// deno-lint-ignore no-explicit-any
type AnyClient = any;

export type AssignedAgentCopyInput = {
  /** The callee's number (the place_ai_call step's resolved `to`). */
  calleeE164: string | null | undefined;
  /** The already-final primary summary recipient. The copy dedupes against it. */
  notifyE164: string | null | undefined;
  /** Roster, time off, and clock the worker already loaded for this call. */
  availability: RosterAvailability;
};

/**
 * Resolve the assigned-agent copy number, or null when there is no copy to
 * send. Never throws: a lookup failure reads as "no copy", because a copy
 * must never fail a call the owner summary still covers.
 */
export async function resolveAssignedAgentCopy(
  supabase: AnyClient,
  businessId: string,
  input: AssignedAgentCopyInput
): Promise<string | null> {
  const callee = normalizeE164((input.calleeE164 ?? "").trim() || undefined);
  if (!callee) return null;
  const primary = normalizeE164((input.notifyE164 ?? "").trim() || undefined);

  let contact: { owner_employee_id?: string | null } | null = null;
  try {
    const { data, error } = await supabase
      .from("contacts")
      .select("owner_employee_id")
      .eq("business_id", businessId)
      .or(`customer_e164.eq.${callee},alias_e164s.cs.{${callee}}`)
      .maybeSingle();
    if (error) {
      console.error("assigned_agent_copy: contact lookup", error);
      return null;
    }
    contact = (data as { owner_employee_id?: string | null } | null) ?? null;
  } catch (e) {
    console.error("assigned_agent_copy: contact lookup threw", e);
    return null;
  }
  const ownerId = (contact?.owner_employee_id ?? "").trim();
  if (!ownerId) return null;

  let member: { id?: string | null; phone_e164?: string | null; active?: boolean | null } | null =
    null;
  try {
    const { data, error } = await supabase
      .from("ai_flow_team_members")
      .select("id, phone_e164, active")
      .eq("business_id", businessId)
      .eq("id", ownerId)
      .maybeSingle();
    if (error) {
      console.error("assigned_agent_copy: member lookup", error);
      return null;
    }
    member =
      (data as { id?: string | null; phone_e164?: string | null; active?: boolean | null } | null) ??
      null;
  } catch (e) {
    console.error("assigned_agent_copy: member lookup threw", e);
    return null;
  }
  if (!member || member.active !== true) return null;
  const phone = normalizeE164((member.phone_e164 ?? "").trim() || undefined);
  if (!phone) return null;
  if (primary && phone === primary) return null;

  const { roster, offIds, clock } = input.availability;
  const kept = availableHandoffTargets(
    [{ memberId: ownerId, e164: phone }],
    roster,
    offIds,
    clock
  );
  if (kept.length === 0) return null;
  return phone;
}
