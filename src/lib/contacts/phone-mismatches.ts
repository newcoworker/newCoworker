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
        "do_not_contact_source,do_not_contact_source_id"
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
    do_not_contact_source_id: asNullableString(row.do_not_contact_source_id)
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
 * survivor after the merge. Only meaningful values are included, so a
 * contact with none of them set carries just the remaining mismatches.
 * (Bugbot round 3, item 1.)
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
  return carried;
}

/**
 * Contact-id rows the merge RPC does not re-point (it only moves
 * business_documents). Captured before the merge and re-pointed to the
 * survivor after it; without the re-point the merge's delete of the old
 * row orphans them (the FKs are ON DELETE SET NULL). Business-scoped
 * where the table carries business_id, matching the email-fold migration.
 * (Bugbot round 3, item 1.)
 */
const REPOINT_TABLES: Array<{ table: string; businessScoped: boolean }> = [
  { table: "deals", businessScoped: true },
  { table: "contact_notes", businessScoped: true },
  { table: "todos", businessScoped: false },
  { table: "zoom_transcript_imports", businessScoped: false },
  { table: "custom_table_rows", businessScoped: false },
  { table: "outreach_prospects", businessScoped: true },
  { table: "email_campaign_recipients", businessScoped: false },
  { table: "email_campaign_links", businessScoped: true }
];

async function captureLinkedRowIds(
  db: SupabaseClient,
  businessId: string,
  contactId: string
): Promise<Array<{ table: string; ids: string[] }>> {
  const captured: Array<{ table: string; ids: string[] }> = [];
  for (const { table, businessScoped } of REPOINT_TABLES) {
    const query = db.from(table).select("id").eq("contact_id", contactId);
    if (businessScoped) query.eq("business_id", businessId);
    const { data, error } = await query;
    if (error) throw new Error(`applyMismatchNumber: ${error.message}`);
    const ids = ((data ?? []) as Array<Record<string, unknown>>)
      .map((row) => row.id)
      .filter((id): id is string => typeof id === "string");
    captured.push({ table, ids });
  }
  return captured;
}

async function repointLinkedRows(
  db: SupabaseClient,
  survivorId: string,
  captured: Array<{ table: string; ids: string[] }>
): Promise<void> {
  for (const { table, ids } of captured) {
    if (ids.length === 0) continue;
    const { error } = await db
      .from(table)
      .update({ contact_id: survivorId })
      .in("id", ids);
    if (error) throw new Error(`applyMismatchNumber: ${error.message}`);
  }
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
  let linked: Array<{ table: string; ids: string[] }> = [];
  try {
    // Capture the old profile's linked rows before the merge: the merge
    // deletes the old row, and its FKs are ON DELETE SET NULL, so
    // anything not re-pointed afterwards is orphaned.
    linked = await captureLinkedRowIds(db, businessId, contact.id);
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
  // pending numbers with the deleted old row; put them back, along with
  // the profile fields the merge RPC does not copy (tags, owner,
  // birthday, reply mode, language, lead source, never_auto_follow_up,
  // and the do-not-contact flags), which would otherwise sit at the bare
  // row's defaults.
  const { error: carryErr } = await db
    .from("contacts")
    .update({ ...carriedFields(contact), imported_phone_mismatches: remaining })
    .eq("id", survivor.id);
  if (carryErr) throw new Error(`applyMismatchNumber: ${carryErr.message}`);
  // Re-point the linked rows captured above onto the survivor.
  await repointLinkedRows(db, survivor.id, linked);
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
