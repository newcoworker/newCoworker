/**
 * Owner review of imported phone mismatches (PR #2320 item 3).
 *
 * An import that matches a contact by email but carries a different real
 * phone records the imported number on the contact's
 * imported_phone_mismatches for owner review (src/lib/contacts/identity.ts).
 * The number is review-only: never an alias, never a send target, until the
 * owner picks one of three actions:
 *
 *   * "use"    rekey the contact onto the imported number, keeping history
 *              (bare temp row + the merge_customer_memories RPC, the same
 *              fold pattern the email-fold path uses, so summary, pinned
 *              notes, counters and documents carry over and the old number
 *              becomes an alias). Refuses when the number is opted out
 *              (sms_opt_outs via checkSmsOptOut) or on do-not-contact, and
 *              when another contact already owns the number. Fail-closed:
 *              an opt-out read error refuses too.
 *   * "alias"  add the number to alias_e164s, so texts/calls from it land
 *              on this profile. No rekey, no merge.
 *   * "dismiss" drop only that number from the review list.
 *
 * Service-role only. Authorization is the API route's job before any call
 * here, same trust model as the CSV importer.
 */

import type { createSupabaseServiceClient } from "@/lib/supabase/server";
import { PG_UNIQUE_VIOLATION, mergeCustomerMemories } from "@/lib/customer-memory/db";
import { checkSmsOptOut } from "@/lib/sms/opt-outs";
import { readDoNotContactFlag } from "../../../supabase/functions/_shared/do_not_contact";
import { contactAliasOrFilter } from "../../../supabase/functions/_shared/contact_key";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const E164 = /^\+[1-9]\d{6,15}$/;

export type PhoneMismatchAction = "use" | "alias" | "dismiss";

export type MismatchRefusalReason =
  | "opted_out"
  | "do_not_contact"
  | "already_exists"
  | "not_found"
  | "not_pending";

/**
 * A refusal to act on a mismatched number. The route maps this to a 409
 * with the message, and the number stays on the review list.
 */
export class MismatchRefusedError extends Error {
  constructor(
    public readonly reason: MismatchRefusalReason,
    message: string
  ) {
    super(message);
    this.name = "MismatchRefusedError";
  }
}

export type MismatchContact = {
  id: string;
  customer_e164: string;
  imported_phone_mismatches: string[];
  alias_e164s: string[];
};

export type PendingMismatchContact = {
  customerE164: string;
  displayName: string | null;
  mismatches: string[];
};

function requireE164(phone: string): string {
  const trimmed = phone.trim();
  if (!E164.test(trimmed)) throw new Error(`Not an E.164 phone number: ${phone}`);
  return trimmed;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? (value as string[]) : [];
}

/**
 * The contact behind a customer key, with the columns the review actions
 * need. Alias-aware like getCustomerMemory, so a merged-away number still
 * resolves to its surviving profile.
 */
async function loadMismatchContact(
  db: SupabaseClient,
  businessId: string,
  customerE164: string
): Promise<MismatchContact | null> {
  const base = db
    .from("contacts")
    .select("id,customer_e164,display_name,imported_phone_mismatches,alias_e164s")
    .eq("business_id", businessId);
  const filter = contactAliasOrFilter(customerE164);
  const { data, error } = await (filter
    ? base.or(filter)
    : base.eq("customer_e164", customerE164)
  ).maybeSingle();
  if (error) throw new Error(`loadMismatchContact: ${error.message}`);
  const row = data as unknown as Record<string, unknown> | null;
  if (!row || typeof row.id !== "string") return null;
  return {
    id: row.id,
    customer_e164: typeof row.customer_e164 === "string" ? row.customer_e164 : customerE164,
    imported_phone_mismatches: asStringArray(row.imported_phone_mismatches),
    alias_e164s: asStringArray(row.alias_e164s)
  };
}

async function loadPendingContact(
  db: SupabaseClient,
  businessId: string,
  customerE164: string,
  phone: string
): Promise<{ contact: MismatchContact; remaining: string[] }> {
  const contact = await loadMismatchContact(db, businessId, customerE164);
  if (!contact) {
    throw new MismatchRefusedError("not_found", `No customer profile found for ${customerE164}`);
  }
  if (!contact.imported_phone_mismatches.includes(phone)) {
    throw new MismatchRefusedError(
      "not_pending",
      `${phone} is not waiting for review on this contact.`
    );
  }
  return {
    contact,
    remaining: contact.imported_phone_mismatches.filter((n) => n !== phone)
  };
}

/**
 * Contacts with at least one number waiting for review. Reads the contacts
 * table directly (the column lives there); the customer_memories VIEW never
 * selects it. The `.neq(..., "{}")` non-empty-array filter is the same
 * pattern src/lib/contacts/lookup.ts uses for tags.
 */
export async function listContactsWithPhoneMismatches(
  db: SupabaseClient,
  businessId: string
): Promise<PendingMismatchContact[]> {
  const { data, error } = await db
    .from("contacts")
    .select("customer_e164,display_name,imported_phone_mismatches")
    .eq("business_id", businessId)
    .neq("imported_phone_mismatches", "{}")
    .order("updated_at", { ascending: false });
  if (error) throw new Error(`listContactsWithPhoneMismatches: ${error.message}`);
  const rows = (data ?? []) as unknown as Array<Record<string, unknown>>;
  return rows
    .map((row) => ({
      customerE164: typeof row.customer_e164 === "string" ? row.customer_e164 : "",
      displayName: typeof row.display_name === "string" ? row.display_name : null,
      mismatches: asStringArray(row.imported_phone_mismatches)
    }))
    .filter((row) => row.customerE164 && row.mismatches.length > 0);
}

/**
 * "Use this number": rekey the contact onto the imported number, keeping
 * history. The old number becomes an alias via the merge RPC, so texts and
 * calls from it keep landing on the profile. Any other pending mismatches
 * are carried onto the surviving row (the merge deletes the old row, and
 * the bare temp row carries none of them).
 */
export async function applyMismatchNumber(
  db: SupabaseClient,
  businessId: string,
  customerE164: string,
  rawPhone: string
): Promise<{ newE164: string; remaining: string[] }> {
  const phone = requireE164(rawPhone);
  const { contact, remaining } = await loadPendingContact(db, businessId, customerE164, phone);

  // Opt-outs and do-not-contact are checked FIRST, before any write, and
  // refuse the rekey. The number stays on the review list.
  const optOut = await checkSmsOptOut(businessId, phone, db);
  if (!optOut.ok) {
    throw new Error(`Could not verify opt-out status for ${phone}: ${optOut.error}`);
  }
  if (optOut.optedOut) {
    throw new MismatchRefusedError(
      "opted_out",
      `${phone} opted out of SMS, so it cannot become this contact's number. The number stays on the review list until the customer texts START.`
    );
  }
  const dnc = await readDoNotContactFlag(db, businessId, phone);
  if (dnc) {
    throw new MismatchRefusedError(
      "do_not_contact",
      `${phone} is flagged do-not-contact${dnc.quote ? ` ("${dnc.quote}")` : ""}, so it cannot become this contact's number. The number stays on the review list.`
    );
  }

  // Another contact already owns the number: rekeying onto it would
  // collide, refuse rather than merging two people.
  const ownerFilter = contactAliasOrFilter(phone);
  const ownerBase = db
    .from("contacts")
    .select("id")
    .eq("business_id", businessId);
  const { data: owner, error: ownerErr } = await (ownerFilter
    ? ownerBase.or(ownerFilter)
    : ownerBase.eq("customer_e164", phone)
  ).maybeSingle();
  if (ownerErr) throw new Error(`applyMismatchNumber: ${ownerErr.message}`);
  if (owner) {
    throw new MismatchRefusedError(
      "already_exists",
      `${phone} already belongs to another contact, so this contact cannot be rekeyed onto it.`
    );
  }

  // The merge RPC needs a target row: insert the number bare first (the
  // email-fold path does the same), then fold the old profile into it.
  const { error: insErr } = await db
    .from("contacts")
    .insert({ business_id: businessId, customer_e164: phone })
    .select("id");
  if (insErr) {
    if (insErr.code === PG_UNIQUE_VIOLATION) {
      throw new MismatchRefusedError(
        "already_exists",
        `${phone} already belongs to another contact, so this contact cannot be rekeyed onto it.`
      );
    }
    throw new Error(`applyMismatchNumber: ${insErr.message}`);
  }
  let survivor;
  try {
    survivor = await mergeCustomerMemories(businessId, contact.customer_e164, phone, db);
  } catch (err) {
    // The merge failed after the bare row landed: remove it again, so a
    // retry does not trip over a half-created contact. Best-effort: the
    // merge failure is the error worth surfacing.
    try {
      await db
        .from("contacts")
        .delete()
        .eq("business_id", businessId)
        .eq("customer_e164", phone);
    } catch {
      // Best-effort cleanup only.
    }
    throw err;
  }
  // The bare row carried no mismatches, so the survivor lost the OTHER
  // pending numbers with the deleted old row; put them back.
  const { error: carryErr } = await db
    .from("contacts")
    .update({ imported_phone_mismatches: remaining })
    .eq("id", survivor.id);
  if (carryErr) throw new Error(`applyMismatchNumber: ${carryErr.message}`);
  return { newE164: phone, remaining };
}

/**
 * "Add as second number": record the imported number as an alias of this
 * profile (same meaning as a merged-in number: texts and calls from it land
 * here) and clear it from the review list. No rekey, no merge.
 */
export async function addMismatchAsAlias(
  db: SupabaseClient,
  businessId: string,
  customerE164: string,
  rawPhone: string
): Promise<{ aliases: string[]; remaining: string[] }> {
  const phone = requireE164(rawPhone);
  const { contact, remaining } = await loadPendingContact(db, businessId, customerE164, phone);
  const aliases = contact.alias_e164s.includes(phone)
    ? contact.alias_e164s
    : [...contact.alias_e164s, phone];
  const { error } = await db
    .from("contacts")
    .update({ alias_e164s: aliases, imported_phone_mismatches: remaining })
    .eq("id", contact.id);
  if (error) throw new Error(`addMismatchAsAlias: ${error.message}`);
  return { aliases, remaining };
}

/**
 * "Dismiss": drop only that number from the review list. Other pending
 * numbers on the same contact are untouched.
 */
export async function dismissMismatchPhone(
  db: SupabaseClient,
  businessId: string,
  customerE164: string,
  rawPhone: string
): Promise<string[]> {
  const phone = requireE164(rawPhone);
  const { contact, remaining } = await loadPendingContact(db, businessId, customerE164, phone);
  const { error } = await db
    .from("contacts")
    .update({ imported_phone_mismatches: remaining })
    .eq("id", contact.id);
  if (error) throw new Error(`dismissMismatchPhone: ${error.message}`);
  return remaining;
}
