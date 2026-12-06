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
 *              becomes an alias). The profile fields the RPC does not copy
 *              (tags, owner, DNC flags and the rest) and the linked-row
 *              re-point ride inside the RPC as p_carried / p_repoint_linked,
 *              so a successful merge cannot leave a bare survivor or
 *              orphaned rows (lupe data-loss round). Refuses when the number
 *              is opted out (sms_opt_outs via checkSmsOptOut) or on
 *              do-not-contact, and when another contact already owns the
 *              number. Fail-closed: an opt-out read error refuses too.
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

type MismatchContact = {
  id: string;
  customer_e164: string;
  imported_phone_mismatches: string[];
  alias_e164s: string[];
  // Fields the merge RPC does not copy: applyMismatchNumber carries them
  // to the survivor after the merge (Bugbot round 3, item 1).
  tags: string[];
  owner_employee_id: string | null;
  birthday: string | null;
  sms_reply_mode: string | null;
  preferred_language: string | null;
  language_source: string | null;
  lead_source: string | null;
  never_auto_follow_up: boolean;
  do_not_contact: boolean;
  do_not_contact_at: string | null;
  do_not_contact_reason: string | null;
  do_not_contact_quote: string | null;
  do_not_contact_source: string | null;
  do_not_contact_source_id: string | null;
  // Marketing suppression stamp, carried with the DNC flags (Bugbot
  // round 4, Ewm3): without it a contact who unsubscribed from campaigns
  // is treated as subscribed again after Use this number.
  marketing_unsubscribed_at: string | null;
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

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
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
    .select(
      "id,customer_e164,display_name,imported_phone_mismatches,alias_e164s," +
        "tags,owner_employee_id,birthday,sms_reply_mode,preferred_language," +
        "language_source,lead_source,never_auto_follow_up,do_not_contact," +
        "do_not_contact_at,do_not_contact_reason,do_not_contact_quote," +
        "do_not_contact_source,do_not_contact_source_id,marketing_unsubscribed_at"
    )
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
    alias_e164s: asStringArray(row.alias_e164s),
    tags: asStringArray(row.tags),
    owner_employee_id: asNullableString(row.owner_employee_id),
    birthday: asNullableString(row.birthday),
    sms_reply_mode: asNullableString(row.sms_reply_mode),
    preferred_language: asNullableString(row.preferred_language),
    language_source: asNullableString(row.language_source),
    lead_source: asNullableString(row.lead_source),
    never_auto_follow_up: row.never_auto_follow_up === true,
    do_not_contact: row.do_not_contact === true,
    do_not_contact_at: asNullableString(row.do_not_contact_at),
    do_not_contact_reason: asNullableString(row.do_not_contact_reason),
    do_not_contact_quote: asNullableString(row.do_not_contact_quote),
    do_not_contact_source: asNullableString(row.do_not_contact_source),
    do_not_contact_source_id: asNullableString(row.do_not_contact_source_id),
    marketing_unsubscribed_at: asNullableString(row.marketing_unsubscribed_at)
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
 * The old profile's fields the merge RPC does not copy, carried onto the
 * survivor inside the merge (as p_carried). Only meaningful values are
 * included, so a contact with none of them set carries just the remaining
 * mismatches. The RPC applies them in the same transaction as the merge,
 * so a failure rolls the merge back with them instead of leaving a bare
 * survivor. (Bugbot round 3, item 1; made atomic in the lupe data-loss
 * round.)
 */
function carriedFields(contact: MismatchContact): Record<string, unknown> {
  const carried: Record<string, unknown> = {};
  if (contact.tags.length > 0) carried.tags = contact.tags;
  if (contact.owner_employee_id) carried.owner_employee_id = contact.owner_employee_id;
  if (contact.birthday) carried.birthday = contact.birthday;
  if (contact.sms_reply_mode) carried.sms_reply_mode = contact.sms_reply_mode;
  if (contact.preferred_language) carried.preferred_language = contact.preferred_language;
  if (contact.language_source) carried.language_source = contact.language_source;
  if (contact.lead_source) carried.lead_source = contact.lead_source;
  if (contact.never_auto_follow_up) carried.never_auto_follow_up = true;
  if (contact.do_not_contact) carried.do_not_contact = true;
  if (contact.do_not_contact_at) carried.do_not_contact_at = contact.do_not_contact_at;
  if (contact.do_not_contact_reason) {
    carried.do_not_contact_reason = contact.do_not_contact_reason;
  }
  if (contact.do_not_contact_quote) {
    carried.do_not_contact_quote = contact.do_not_contact_quote;
  }
  if (contact.do_not_contact_source) {
    carried.do_not_contact_source = contact.do_not_contact_source;
  }
  if (contact.do_not_contact_source_id) {
    carried.do_not_contact_source_id = contact.do_not_contact_source_id;
  }
  if (contact.marketing_unsubscribed_at) {
    carried.marketing_unsubscribed_at = contact.marketing_unsubscribed_at;
  }
  return carried;
}

/**
 * "Use this number": rekey the contact onto the imported number, keeping
 * history. The old number becomes an alias via the merge RPC, so texts and
 * calls from it keep landing on the profile. Any other pending mismatches
 * are carried onto the surviving row inside the merge (the merge deletes
 * the old row, and the bare temp row carries none of them), along with the
 * profile fields the merge RPC does not copy and the linked-row re-point,
 * all in the RPC's transaction.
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
  // collide, refuse rather than merging two people. The filter is
  // provably non-null here: phone passed requireE164 above, and the
  // filter is null only for email keys.
  const ownerFilter = contactAliasOrFilter(phone)!;
  const ownerBase = db
    .from("contacts")
    .select("id")
    .eq("business_id", businessId);
  const { data: owner, error: ownerErr } = await ownerBase
    .or(ownerFilter)
    .maybeSingle();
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
    // The carry (profile fields + remaining mismatches) and the linked-row
    // re-point ride inside the merge RPC, in its transaction: if the RPC
    // fails, the merge rolls back with them, so no bare survivor and no
    // orphaned rows are left behind, and a retry can still run the carry
    // (the number is still pending on the intact old contact).
    survivor = await mergeCustomerMemories(businessId, contact.customer_e164, phone, db, {
      carried: { ...carriedFields(contact), imported_phone_mismatches: remaining },
      repointLinked: true
    });
  } catch (err) {
    // The merge failed after the bare row landed: remove it again, so a
    // retry does not trip over a half-created contact. Best-effort: the
    // merge failure is the error worth surfacing. supabase-js returns
    // { error } instead of throwing, so a failed delete (SSYI: RLS
    // denied 42501 leaves the empty contact owning the number) must be
    // read and included in the thrown error, with the merge error
    // staying primary.
    let cleanupNote = "";
    try {
      const { error: delErr } = await db
        .from("contacts")
        .delete()
        .eq("business_id", businessId)
        .eq("customer_e164", phone);
      if (delErr) {
        cleanupNote = ` (bare-row cleanup also failed: ${delErr.message})`;
      }
    } catch {
      // Best-effort cleanup only.
    }
    if (cleanupNote) {
      // Append the cleanup failure to the merge error's message (the
      // merge error stays primary, first in the message). The original
      // error object (and its stack) is preserved.
      (err as Error).message += cleanupNote;
    }
    throw err;
  }
  // The merge RPC derives the remaining mismatches from the live from-list
  // under its row lock (SSYT), so the survivor's list is the live one: a
  // number appended concurrently is kept, not lost.
  return { newE164: phone, remaining: asStringArray(survivor.imported_phone_mismatches) };
}

/**
 * Atomically remove one number from a contact's imported_phone_mismatches
 * (SSYT): the remove_imported_phone_mismatch RPC locks the row and applies
 * array_remove to the live list, so a number appended concurrently via
 * append_imported_phone_mismatch survives. Returns the live list after the
 * removal. A read-modify-write from the loaded snapshot would lose the
 * concurrent append.
 */
async function removeMismatchFromList(
  db: SupabaseClient,
  businessId: string,
  contactId: string,
  phone: string,
  caller: string
): Promise<string[]> {
  const { data, error } = await db.rpc("remove_imported_phone_mismatch", {
    p_business_id: businessId,
    p_contact_id: contactId,
    p_phone: phone
  });
  if (error) throw new Error(`${caller}: ${error.message}`);
  return asStringArray(data);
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
  const { contact } = await loadPendingContact(db, businessId, customerE164, phone);
  // Another contact already owns the number as a primary or as an alias:
  // adding it here would let two contacts share one number. Refuse, and
  // leave the number on the review list. The same contact owning it
  // already (its own alias) is fine. (Bugbot round 3, item 2.)
  const ownerFilter = contactAliasOrFilter(phone)!;
  const { data: owner, error: ownerErr } = await db
    .from("contacts")
    .select("id")
    .eq("business_id", businessId)
    .or(ownerFilter)
    .maybeSingle();
  if (ownerErr) throw new Error(`addMismatchAsAlias: ${ownerErr.message}`);
  const ownerId = (owner as { id?: unknown } | null)?.id;
  if (owner && ownerId !== contact.id) {
    throw new MismatchRefusedError(
      "already_exists",
      `${phone} already belongs to another contact, so it cannot be added as an alias here.`
    );
  }
  const aliases = contact.alias_e164s.includes(phone)
    ? contact.alias_e164s
    : [...contact.alias_e164s, phone];
  // The alias write touches only alias_e164s: the mismatch list is
  // removed atomically below, so a number appended concurrently is not
  // overwritten by the stale snapshot (SSYT). The alias update goes
  // first, so a failure there leaves the number on the review list.
  const { error: aliasErr } = await db
    .from("contacts")
    .update({ alias_e164s: aliases })
    .eq("id", contact.id);
  if (aliasErr) throw new Error(`addMismatchAsAlias: ${aliasErr.message}`);
  const remaining = await removeMismatchFromList(
    db,
    businessId,
    contact.id,
    phone,
    "addMismatchAsAlias"
  );
  return { aliases, remaining };
}

/**
 * "Dismiss": drop only that number from the review list. Other pending
 * numbers on the same contact are untouched. The removal is atomic
 * (SSYT): the RPC locks the row and applies array_remove to the live
 * list, so a number appended concurrently survives.
 */
export async function dismissMismatchPhone(
  db: SupabaseClient,
  businessId: string,
  customerE164: string,
  rawPhone: string
): Promise<string[]> {
  const phone = requireE164(rawPhone);
  const { contact } = await loadPendingContact(db, businessId, customerE164, phone);
  return removeMismatchFromList(db, businessId, contact.id, phone, "dismissMismatchPhone");
}
