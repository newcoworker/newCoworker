/**
 * File a lead contact the moment a run knows who they are.
 *
 * HomeLight (and other referral flows) keep the phone, email, and name in
 * run vars for a long time before an upsert_customer step, and that step
 * often sits on a late branch. Patrick Dobbs (Oct 31 2026) had a name, a
 * phone, and an email at 16:02 and no contact row until 18:16, so "F,
 * Patrick Dobbs" could not find him.
 *
 * This writes one business-scoped contact and records its id on the run.
 * It does not text, email, tag, or start a flow. A second caller for the
 * same phone hits the unique (business_id, customer_e164) key and keeps
 * the row that won.
 */

import {
  contactAliasOrFilter,
  emailContactKey,
  isEmailContactKey,
  isFilterSafeEmail
} from "../contact_key.ts";
import { coerceDialableE164, extractLeadIdentity } from "./engine.ts";
import { isEmptyExtracted } from "./referral_identity.ts";
import { referralDisplayNameUpgrade } from "./follow_up_reply.ts";

// deno-lint-ignore no-explicit-any
type AnyClient = any;

/** Run var that holds the contact id once this lead has been filed. */
const LEAD_CONTACT_ID_VAR = "__lead_contact_id";

/**
 * Phone we already refused because it belongs to the team. A later var
 * with a different number is tried again.
 */
const STAFF_PHONE_VAR = "__lead_contact_staff_phone";

export type LeadSightIdentity = {
  name: string;
  phone: string;
  email: string;
  key: string;
};

export type LeadSightResult =
  | { kind: "waiting" }
  | { kind: "already"; contactId: string }
  | { kind: "skipped"; reason: "staff" }
  | {
      kind: "saved";
      contactId: string;
      name: string;
      phone: string;
      email: string;
      tags: string[];
    }
  | { kind: "error"; message: string };

type ContactRow = {
  id?: string;
  display_name?: string | null;
  customer_e164?: string | null;
  email?: string | null;
  tags?: string[] | null;
  type?: string | null;
  name_source?: string | null;
};

const COLUMNS = "id, display_name, customer_e164, email, tags, type, name_source";

/**
 * Lead phones. Not claimed_agent_phone or group_lead_phone: those are our
 * side of the conversation. The name and email lists live on extractLeadIdentity.
 */
const SIGHT_PHONE_KEYS = [
  "lead_phone",
  "invitee_phone",
  "guest_phone",
  "prospect_phone",
  "call_phone",
  "subscriber_phone",
  "seller_phone",
  "buyer_phone",
  "customer_phone",
  "patient_phone",
  "attendee_phone",
  "contact_phone"
] as const;

function realName(vars: Record<string, unknown>): string {
  const found = extractLeadIdentity(vars).name;
  if (!found || isEmptyExtracted(found)) return "";
  const name = found.trim().replace(/\s+/g, " ");
  const letters = name.replace(/[^A-Za-z]/g, "");
  return letters.length >= 2 ? name : "";
}

function realPhone(vars: Record<string, unknown>): string {
  for (const key of SIGHT_PHONE_KEYS) {
    const raw = vars[key];
    if (typeof raw !== "string" || isEmptyExtracted(raw)) continue;
    const phone = coerceDialableE164(raw.trim());
    if (phone) return phone;
  }
  return "";
}

function realEmail(vars: Record<string, unknown>): string {
  const found = extractLeadIdentity(vars).email;
  if (!found || isEmptyExtracted(found)) return "";
  const email = found.trim().toLowerCase();
  if (!isFilterSafeEmail(email)) return "";
  return email;
}

/**
 * A lead we can file: a real name, plus a dialable phone or a real email.
 * Placeholders and a one-letter name are not enough.
 */
function leadSightIdentity(vars: Record<string, unknown>): LeadSightIdentity | null {
  const name = realName(vars);
  if (!name) return null;
  const phone = realPhone(vars);
  const email = realEmail(vars);
  const key = phone || emailContactKey(email) || "";
  if (!key) return null;
  return { name, phone, email, key };
}

function asRow(data: unknown): ContactRow | null {
  if (!data || typeof data !== "object") return null;
  const row = data as ContactRow;
  return row.id ? row : null;
}

function tagsOf(row: ContactRow): string[] {
  return Array.isArray(row.tags) ? row.tags.filter((tag) => typeof tag === "string") : [];
}

function savedFrom(row: ContactRow & { id: string }, fallbackName: string): LeadSightResult {
  return {
    kind: "saved",
    contactId: row.id,
    name: (row.display_name ?? "").trim() || fallbackName,
    phone: (row.customer_e164 ?? "").trim(),
    email: (row.email ?? "").trim(),
    tags: tagsOf(row)
  };
}

async function findByPhone(
  supabase: AnyClient,
  businessId: string,
  phone: string
): Promise<ContactRow | null> {
  const filter = contactAliasOrFilter(phone);
  // A dialable lead phone is a number key. contactAliasOrFilter returns null
  // only for an email key, which this lookup never receives.
  /* c8 ignore next */
  if (!filter) return null;
  const { data, error } = await supabase
    .from("contacts")
    .select(COLUMNS)
    .eq("business_id", businessId)
    .or(filter)
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return asRow(data);
}

async function findByEmail(
  supabase: AnyClient,
  businessId: string,
  email: string
): Promise<ContactRow | null> {
  // identity.email is already filter-safe, so the email: key exists.
  const key = emailContactKey(email);
  const keyed = await supabase
    .from("contacts")
    .select(COLUMNS)
    .eq("business_id", businessId)
    .eq("customer_e164", key)
    .maybeSingle();
  if (keyed.error) throw keyed.error;
  if (asRow(keyed.data)) return asRow(keyed.data);
  const { data, error } = await supabase.rpc("find_contact_by_lower_email", {
    p_business_id: businessId,
    p_email: email
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  return asRow(row);
}

function isStaffType(row: ContactRow): boolean {
  const type = (row.type ?? "").trim().toLowerCase();
  return type === "owner" || type === "employee";
}

/**
 * Move an email-keyed (or keyless) contact onto the dialable phone, so a
 * later upsert finds it by phone instead of filing a second contact. A
 * dialable phone key and a short code are never overwritten. An email-keyed
 * row goes through promote_email_contact_to_phone, which also merges when
 * another contact already holds the number. A keyless row is a direct
 * update; a unique violation there leaves the row alone.
 * Returns the survivor when the write landed, null when nothing changed.
 */
async function fillPhoneIfEmailKeyed(
  supabase: AnyClient,
  businessId: string,
  row: ContactRow,
  phone: string
): Promise<{ phone: string; contactId: string } | null> {
  const id = row.id;
  // The caller already skipped a staff row and a row with no id.
  /* c8 ignore next */
  if (!id || isStaffType(row) || !phone) return null;
  const current = (row.customer_e164 ?? "").trim();
  if (current === phone) return null;
  if (current && !isEmailContactKey(current)) return null;
  if (isEmailContactKey(current)) {
    const { data, error } = await supabase.rpc("promote_email_contact_to_phone", {
      p_business_id: businessId,
      p_email_key: current,
      p_phone: phone
    });
    if (error) {
      const message =
        error instanceof Error
          ? error.message
          : String((error as { message?: string }).message || "promote_email_contact_to_phone failed");
      throw new Error(message);
    }
    const value = (Array.isArray(data) ? data[0] : data) as
      | { id?: string; customer_e164?: string }
      | null;
    const contactId = value && typeof value.id === "string" ? value.id : "";
    if (!contactId) throw new Error("promote_email_contact_to_phone returned no contact");
    const nextPhone =
      value && typeof value.customer_e164 === "string" && value.customer_e164.trim()
        ? value.customer_e164.trim()
        : phone;
    return { phone: nextPhone, contactId };
  }
  const { error } = await supabase
    .from("contacts")
    .update({ customer_e164: phone, updated_at: new Date().toISOString() })
    .eq("id", id)
    .eq("business_id", businessId);
  if (error) {
    if ((error as { code?: string }).code === "23505") return null;
    throw error;
  }
  return { phone, contactId: id };
}

/**
 * Fill a blank email, and replace an automatic abbreviation with the full
 * name. A name the owner typed (name_source manual) is left alone, and so
 * is an email that is already set. An email-keyed row also takes the
 * dialable phone when one is now known, so the contact stays dialable.
 */
async function fillEmptyFields(
  supabase: AnyClient,
  businessId: string,
  row: ContactRow,
  identity: LeadSightIdentity
): Promise<ContactRow & { id: string }> {
  const id = row.id;
  // The caller already skipped a staff row and a row with no id.
  // isStaffType takes the row, so TypeScript will not keep the id narrowing
  // on the parameter. The local id does stay narrowed.
  /* c8 ignore next */
  if (!id || isStaffType(row)) return { ...row, id: id ?? "" };
  const patch: Record<string, string> = {};
  const manual = (row.name_source ?? "").trim().toLowerCase() === "manual";
  const current = (row.display_name ?? "").trim();
  if (!manual) {
    const upgraded = referralDisplayNameUpgrade(current, identity.name);
    if (upgraded) patch.display_name = upgraded;
    else if (!current) patch.display_name = identity.name;
  }
  if (!(row.email ?? "").trim() && identity.email) patch.email = identity.email;
  let filled: ContactRow & { id: string } = { ...row, id };
  if (Object.keys(patch).length > 0) {
    const { error } = await supabase
      .from("contacts")
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("business_id", businessId);
    if (error) throw error;
    filled = {
      ...row,
      id,
      display_name: patch.display_name ?? row.display_name,
      email: patch.email ?? row.email
    };
  }
  const promoted = await fillPhoneIfEmailKeyed(supabase, businessId, filled, identity.phone);
  if (promoted) filled = { ...filled, id: promoted.contactId, customer_e164: promoted.phone };
  return filled;
}

/**
 * A lead filed email-only on an earlier step can learn a phone later, but
 * saveLeadOnFirstSight returns "already" once __lead_contact_id is set, so
 * that phone would never land. Fill it onto the filed contact, scoped to
 * this business: a row id from another business is never updated. A
 * backfill failure never fails the run, the lead is already filed, and a
 * staff number is never attached to the lead contact.
 */
async function backfillPhoneOnFiledContact(
  supabase: AnyClient,
  businessId: string,
  contactId: string,
  vars: Record<string, unknown>,
  isStaff: (phone: string) => Promise<boolean>
): Promise<string | null> {
  try {
    const identity = leadSightIdentity(vars);
    if (!identity?.phone) return null;
    const { data, error } = await supabase
      .from("contacts")
      .select(COLUMNS)
      .eq("id", contactId)
      .eq("business_id", businessId)
      .maybeSingle();
    if (error) return null;
    const row = asRow(data);
    if (!row || isStaffType(row)) return null;
    const current = (row.customer_e164 ?? "").trim();
    if (current === identity.phone) return null;
    if (current && !isEmailContactKey(current)) return null;
    const remembered =
      typeof vars[STAFF_PHONE_VAR] === "string" ? vars[STAFF_PHONE_VAR].trim() : "";
    if (remembered === identity.phone) return null;
    if (await isStaff(identity.phone)) {
      vars[STAFF_PHONE_VAR] = identity.phone;
      return null;
    }
    const promoted = await fillPhoneIfEmailKeyed(supabase, businessId, row, identity.phone);
    return promoted?.contactId ?? null;
  } catch {
    return null;
  }
}

async function insertContact(
  supabase: AnyClient,
  businessId: string,
  identity: LeadSightIdentity
): Promise<{ row: ContactRow | null; raced: boolean }> {
  const { data, error } = await supabase
    .from("contacts")
    .insert({
      business_id: businessId,
      customer_e164: identity.key,
      display_name: identity.name,
      email: identity.email || null,
      type: "customer",
      name_source: "auto"
    })
    .select(COLUMNS)
    .maybeSingle();
  if (!error) return { row: asRow(data), raced: false };
  if ((error as { code?: string }).code === "23505") return { row: null, raced: true };
  throw error;
}

/**
 * Idempotently file this run's lead on this business.
 *
 * `isStaff` is asked only for a dialable phone. A thrown lookup is not
 * treated as "not staff": the caller retries on the next step. A staff
 * phone is remembered on the run so the same number is not checked again.
 */
export async function saveLeadOnFirstSight(
  supabase: AnyClient,
  args: {
    businessId: string;
    vars: Record<string, unknown>;
    isStaff: (phone: string) => Promise<boolean>;
  }
): Promise<LeadSightResult> {
  const vars = args.vars ?? {};
  const existing =
    typeof vars[LEAD_CONTACT_ID_VAR] === "string" ? vars[LEAD_CONTACT_ID_VAR].trim() : "";
  if (existing) {
    const survivor = await backfillPhoneOnFiledContact(
      supabase,
      args.businessId,
      existing,
      vars,
      args.isStaff
    );
    const contactId = survivor || existing;
    if (survivor) vars[LEAD_CONTACT_ID_VAR] = survivor;
    return { kind: "already", contactId };
  }

  const identity = leadSightIdentity(vars);
  if (!identity) return { kind: "waiting" };

  if (identity.phone) {
    const remembered =
      typeof vars[STAFF_PHONE_VAR] === "string" ? vars[STAFF_PHONE_VAR].trim() : "";
    if (remembered === identity.phone) return { kind: "skipped", reason: "staff" };
    if (await args.isStaff(identity.phone)) {
      vars[STAFF_PHONE_VAR] = identity.phone;
      return { kind: "skipped", reason: "staff" };
    }
  }

  try {
    let row: ContactRow | null = null;
    if (identity.phone) row = await findByPhone(supabase, args.businessId, identity.phone);
    if (!row && identity.email) row = await findByEmail(supabase, args.businessId, identity.email);

    if (row && isStaffType(row)) {
      if (identity.phone) vars[STAFF_PHONE_VAR] = identity.phone;
      return { kind: "skipped", reason: "staff" };
    }

    if (!row) {
      const inserted = await insertContact(supabase, args.businessId, identity);
      if (inserted.raced) {
        row = identity.phone
          ? await findByPhone(supabase, args.businessId, identity.phone)
          : null;
        if (!row && identity.email) row = await findByEmail(supabase, args.businessId, identity.email);
      } else {
        row = inserted.row;
      }
    }

    if (!row?.id) return { kind: "error", message: "contact was not saved" };
    if (isStaffType(row)) {
      if (identity.phone) vars[STAFF_PHONE_VAR] = identity.phone;
      return { kind: "skipped", reason: "staff" };
    }

    const filled = await fillEmptyFields(supabase, args.businessId, row, identity);
    vars[LEAD_CONTACT_ID_VAR] = filled.id;
    return savedFrom(filled, identity.name);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { kind: "error", message };
  }
}

/**
 * Fill a pasted name and a missing email onto one business's contact.
 * The business id is part of the write: an id from another business is not
 * updated, even if the caller already loaded that row.
 */
export async function applyPastedContactIdentity(
  supabase: AnyClient,
  args: {
    businessId: string;
    row: ContactRow;
    name: string;
    email: string;
  }
): Promise<{ contactId: string; name: string; phone: string; tags: string[] }> {
  const current = (args.row.display_name ?? "").trim();
  const manual = (args.row.name_source ?? "").trim().toLowerCase() === "manual";
  const upgraded = manual ? null : referralDisplayNameUpgrade(current, args.name);
  const nextName = upgraded || current || args.name;
  const patch: Record<string, string> = {};
  if (!manual && upgraded) patch.display_name = upgraded;
  else if (!manual && !current && args.name) patch.display_name = args.name;
  const email = args.email.trim().toLowerCase();
  if (!(args.row.email ?? "").trim() && email && isFilterSafeEmail(email)) patch.email = email;
  if (args.row.id && Object.keys(patch).length > 0) {
    const { error } = await supabase
      .from("contacts")
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq("id", args.row.id)
      .eq("business_id", args.businessId);
    if (error) throw error;
  }
  return {
    contactId: args.row.id ?? "",
    name: nextName,
    phone: (args.row.customer_e164 ?? "").trim(),
    tags: tagsOf(args.row)
  };
}
