/**
 * Supabase access for customer_memories + the SMS history input feed
 * the summarizer needs.
 *
 * Service-role only: every read/write goes through createSupabaseServiceClient.
 * Owner authorization is the caller's responsibility, these helpers
 * trust the (business_id, customer_e164) pair they're given. API routes
 * MUST call requireOwner() before invoking anything here, exactly like
 * the dashboard chat module.
 */

import { quotedIlikePattern } from "@/lib/dashboard/keyset";
import { connectorNamesByOutboundId } from "@/lib/mcp/connector-names";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import type {
  ContactNameSource,
  ContactType,
  CustomerMemoryChannel,
  CustomerMemoryRow,
  SmsReplyMode
} from "./types";
import { normalizeContactTags } from "./types";
import {
  ingestContact,
  ingestPinnedNote,
  retirePinnedNote
} from "@/lib/memory/graph-deterministic";
// The contact-key vocabulary lives in the Deno _shared tree so the AiFlow
// worker and this app share ONE definition (same direction as
// capture-contact.ts importing the flow engine).
//
// contactAliasOrFilter is "this key, or a number merged away into it" as a
// filter string. Number keys keep the alias-aware `.or()` every call site
// used before; an EMAIL key returns null and is matched with a plain `.eq()`
// instead, because `alias_e164s` only ever collects the NUMBERS a merge folded
// away (so the alias arm can never match an address) and an address is not
// worth interpolating into a comma-delimited filter string. The branch is
// spelled out at each call site rather than wrapped in a generic helper: a
// generic over the query builder blows TypeScript's instantiation depth.
import {
  contactAliasOrFilter,
  contactKeyEmail,
  emailContactKey
} from "../../../supabase/functions/_shared/contact_key";
import { logger } from "@/lib/logger";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const ALL_COLUMNS =
  "id,business_id,customer_e164,type,name_source,sms_reply_mode,display_name,email,summary_md,pinned_md," +
  "interaction_count,total_interaction_count,last_interaction_at," +
  "last_summarized_at,last_channel,alias_e164s,imported_phone_mismatches,tags,owner_employee_id,birthday,created_at,updated_at";

export async function getCustomerMemory(
  businessId: string,
  customerE164: string,
  client?: SupabaseClient
): Promise<CustomerMemoryRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  // Match the primary number OR any merged-away alias so a profile keeps
  // resolving from its old number after merge_customer_memories(). E.164 is
  // strictly `+digits`, so the value is safe inside the filter
  // string (no commas/dots/braces to escape). `cs` = array contains, served
  // by the GIN index on alias_e164s.
  const base = db.from("contacts").select(ALL_COLUMNS).eq("business_id", businessId);
  const filter = contactAliasOrFilter(customerE164);
  const { data, error } = await (filter
    ? base.or(filter)
    : base.eq("customer_e164", customerE164)
  ).maybeSingle();
  if (error) throw new Error(`getCustomerMemory: ${error.message}`);
  return (data as CustomerMemoryRow | null) ?? null;
}

export type CreateCustomerInput = {
  customerE164: string;
  displayName?: string | null;
  pinnedMd?: string | null;
  email?: string | null;
  /** Contact classification; defaults to 'customer' (the DB default) when omitted. */
  type?: ContactType;
  /** Birth date ("YYYY-MM-DD", placeholder year allowed) for the birthday trigger. */
  birthday?: string | null;
};

/** Unique-violation SQLSTATE, a profile already exists for this number. */
export const PG_UNIQUE_VIOLATION = "23505";

export class CustomerExistsError extends Error {
  constructor(public readonly customerE164: string) {
    super(`A customer profile already exists for ${customerE164}`);
    this.name = "CustomerExistsError";
  }
}

/**
 * Owner-driven manual customer creation (customers page "Add customer").
 * Unlike recordInteractionAndIncrement this does NOT fake an interaction,
 * counters start at 0 and last_channel stays null until the customer actually
 * texts/calls. Throws CustomerExistsError when a profile already exists for the
 * (business, number) pair so the caller can surface a friendly 409.
 */
export async function createCustomerMemory(
  businessId: string,
  input: CreateCustomerInput,
  client?: SupabaseClient
): Promise<CustomerMemoryRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const trimmedName = input.displayName?.trim() || null;
  // An email-keyed contact MUST carry its address in `email` too. That is the
  // DB invariant (contacts_email_key_matches_email) that keeps every existing
  // email lookup working without a special case. Derive it from the key rather
  // than trusting the caller to pass both, and let the key win when they
  // disagree (the key is the identity; the column is the projection of it).
  const keyEmail = contactKeyEmail(input.customerE164);
  const email = keyEmail ?? input.email?.trim() ?? null;
  const { data, error } = await db
    .from("contacts")
    .insert({
      business_id: businessId,
      customer_e164: input.customerE164,
      display_name: trimmedName,
      // Owner-driven "Add customer": a name typed here is a deliberate label, so
      // it wins over the read-time owner/employee overlay (name_source='manual').
      // A nameless add stays 'auto' (the DB default), nothing to protect yet.
      ...(trimmedName ? { name_source: "manual" satisfies ContactNameSource } : {}),
      email: email || null,
      pinned_md: input.pinnedMd?.trim() || null,
      ...(input.type ? { type: input.type } : {}),
      ...(input.birthday ? { birthday: input.birthday } : {})
    })
    .select(ALL_COLUMNS)
    .single();
  if (error) {
    if (error.code === PG_UNIQUE_VIOLATION) {
      throw new CustomerExistsError(input.customerE164);
    }
    throw new Error(`createCustomerMemory: ${error.message}`);
  }
  // Knowledge graph (kg-source: contacts / kg-source: customer_pinned_notes):
  // named contacts become person nodes; a pinned note is an owner-authored
  // fact. Never-throws, mode-gated inside.
  await ingestContact(businessId, {
    displayName: trimmedName,
    e164: input.customerE164,
    email: email || null
  });
  if (input.pinnedMd?.trim()) {
    await ingestPinnedNote(businessId, {
      displayName: trimmedName,
      e164: input.customerE164,
      note: input.pinnedMd
    });
  }
  return data as unknown as CustomerMemoryRow;
}

export type EnsureEmailContactInput = {
  displayName?: string | null;
  /** Owner-authored sticky note, applied only when this call creates the row. */
  pinnedMd?: string | null;
  /** Classification for a NEWLY created row; defaults to the DB default ('customer'). */
  type?: ContactType;
  /** Tag stamped on a NEWLY created row only; an existing contact's tags are untouched. */
  sourceTag?: string;
  /** Birth date for a NEWLY created row; an existing contact's is untouched. */
  birthday?: string | null;
};

export type EnsureEmailContactResult = {
  row: CustomerMemoryRow;
  /** True when THIS call created the row (the caller fires contact_created). */
  created: boolean;
};

/**
 * Ensure a contact exists for an email address, keyed by that address.
 *
 * This is the entry point for a lead we only know by email: a ReferralExchange
 * or Realtor.com alert with an address and no number. Before this existed such
 * a lead had no contact row at all, so it could not be tagged, owned, listed,
 * or reached by any tag-triggered follow-up.
 *
 * Resolution order matters, and it is "reuse before create":
 *   1. An existing contact that already carries this address wins, WHATEVER
 *      its key. Usually that is a phone-keyed customer who told us their email
 *      earlier; creating a second, email-keyed row for the same person would
 *      split their history in half. This is the case that makes the whole
 *      feature safe to turn on for tenants who already link emails.
 *   2. Otherwise insert a fresh row keyed `email:<address>`.
 *
 * Throws only on an unexpected database error. A lost create race resolves to
 * the winner's row with created=false, so `contact_created` fires exactly once.
 */
export async function ensureEmailContact(
  businessId: string,
  email: string,
  input: EnsureEmailContactInput = {},
  client?: SupabaseClient
): Promise<EnsureEmailContactResult | null> {
  const key = emailContactKey(email);
  if (!key) return null;
  const address = contactKeyEmail(key) as string;
  const db = client ?? (await createSupabaseServiceClient());

  // 1) Reuse: does any contact already carry this address?
  const existingByEmail = await findCustomerByEmail(businessId, address, db);
  if (existingByEmail) {
    const row = await getCustomerMemory(businessId, existingByEmail.customerE164, db);
    if (row) return { row, created: false };
  }

  // 2) Create, keyed by the address.
  const trimmedName = input.displayName?.trim() || null;
  try {
    const row = await createCustomerMemory(
      businessId,
      {
        customerE164: key,
        displayName: trimmedName,
        email: address,
        pinnedMd: input.pinnedMd ?? null,
        ...(input.type ? { type: input.type } : {}),
        ...(input.birthday ? { birthday: input.birthday } : {})
      },
      db
    );
    const sourceTag = input.sourceTag?.trim();
    if (!sourceTag) return { row, created: true };
    // Origin tag on the NEW row only, mirroring ensureCapturedContact. Tagging
    // is a nice-to-have: a failure here must not turn a created contact into a
    // reported failure, so the row is returned either way.
    const { data: tagged } = await db
      .from("contacts")
      .update({ tags: [sourceTag], updated_at: new Date().toISOString() })
      .eq("id", row.id)
      .select(ALL_COLUMNS)
      .maybeSingle();
    return { row: (tagged as unknown as CustomerMemoryRow | null) ?? row, created: true };
  } catch (err) {
    if (!(err instanceof CustomerExistsError)) throw err;
    // Raced: a concurrent writer created the same key between our lookup and
    // our insert. Theirs is the creation; ours is a no-op read.
    const row = await getCustomerMemory(businessId, key, db);
    if (!row) throw err;
    return { row, created: false };
  }
}

/**
 * Owner-driven profile merge: folds `fromE164` into `intoE164` (concatenated
 * summary/pinned, summed counters, alias recorded) and deletes the from-row.
 * All field semantics live in the merge_customer_memories RPC.
 *
 * Options (rekey path only, PR #2320 lupe data-loss round): `carried` is the
 * old profile's fields the RPC does not copy, as a flat object keyed by
 * column name (plus imported_phone_mismatches for the remaining pending
 * numbers); `repointLinked` re-points the linked rows (deals, notes, todos
 * and the rest) to the survivor. Both run inside the RPC's transaction, so
 * a failure rolls the merge back with them instead of leaving a bare
 * survivor or orphaned rows. Callers that pass no options get exactly the
 * old 3-arg behavior.
 */
export async function mergeCustomerMemories(
  businessId: string,
  fromE164: string,
  intoE164: string,
  client?: SupabaseClient,
  options?: { carried?: Record<string, unknown>; repointLinked?: boolean }
): Promise<CustomerMemoryRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.rpc("merge_customer_memories", {
    p_business_id: businessId,
    p_from_e164: fromE164,
    p_into_e164: intoE164,
    ...(options?.carried !== undefined ? { p_carried: options.carried } : {}),
    ...(options?.repointLinked ? { p_repoint_linked: true } : {})
  });
  if (error) throw new Error(`mergeCustomerMemories: ${error.message}`);
  const row = (data as CustomerMemoryRow[] | CustomerMemoryRow | null) ?? null;
  if (!row) throw new Error("mergeCustomerMemories: rpc returned no row");
  return Array.isArray(row) ? row[0] : row;
}

/**
 * Find a customer profile by its linked email (case-insensitive), scoped to
 * the business. Powers inbound-email recognition: when mail arrives from an
 * address an owner has linked to a customer, we roll it up to that profile.
 * Returns the minimal identity the caller needs; null when no profile matches.
 */
export async function findCustomerByEmail(
  businessId: string,
  email: string,
  client?: SupabaseClient
): Promise<{ customerE164: string; displayName: string | null } | null> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return null;
  const db = client ?? (await createSupabaseServiceClient());
  // Escape LIKE metacharacters so a local-part like `joe_smith` can't match
  // `joeXsmith`; then re-verify exact (case-insensitive) equality in JS so the
  // result is never a wildcard false positive.
  const pattern = normalized.replace(/[%_\\]/g, (m) => `\\${m}`);
  const { data, error } = await db
    .from("contacts")
    .select("customer_e164, display_name, email")
    .eq("business_id", businessId)
    .ilike("email", pattern)
    // Deterministic tie-break: if two profiles share an address (no per-business
    // uniqueness on email), always resolve to the same one rather than letting
    // the client return rows in an arbitrary order.
    .order("customer_e164", { ascending: true })
    .limit(5);
  if (error) throw new Error(`findCustomerByEmail: ${error.message}`);
  const row = ((data as Array<{
    customer_e164: string;
    display_name: string | null;
    email: string | null;
  }> | null) ?? []).find((r) => (r.email ?? "").trim().toLowerCase() === normalized);
  if (!row) return null;
  return { customerE164: row.customer_e164, displayName: row.display_name };
}

/**
 * Best-effort: attach an email to a customer's cross-channel profile so future
 * inbound mail from that address rolls up to the same contact (and the
 * summarizer can fold the correspondence in). Used when a caller/texter shares
 * their email with the assistant.
 *
 * Precedence: never clobber an address the OWNER already set on the profile.
 * We only fill an empty `email`; if the row already has one (owner edit, lead
 * backfill, an earlier capture), we leave it untouched. Creates a minimal
 * profile when none exists yet, counters/last_channel stay at their defaults
 * (the inbound recorder owns those), so this can't fake an interaction.
 */
/**
 * What linking an email did. `invalidEmail` is the flag the capture tools
 * surface to the model: the address failed the shape check (the same gate
 * the AiFlow filing path uses, a dot in the domain and no filter
 * metacharacters), so nothing was saved and nobody should guess a
 * correction. The coworker asks the person to repeat the address instead.
 * The raw address is never logged: the warn carries the business id only.
 */
export type LinkCustomerEmailResult = {
  /** True when this call wrote the address (update or insert). */
  linked: boolean;
  /** True when the supplied address was refused as invalid. */
  invalidEmail: boolean;
};

export async function linkCustomerEmail(
  businessId: string,
  customerE164: string,
  email: string,
  client?: SupabaseClient
): Promise<LinkCustomerEmailResult> {
  const normalized = email.trim();
  if (!normalized) return { linked: false, invalidEmail: false };
  // A model-heard address like "carollibby49@ioud" (no dot in the domain)
  // is not an address at all: refuse it here, the single choke point for
  // every capture surface, instead of saving it onto the contact. The
  // worker's filing path already gates on the same shape, so a refused
  // address never becomes a contact email anywhere.
  if (emailContactKey(normalized) === null) {
    logger.warn("customer-memory: refusing to link an invalid email", {
      businessId
    });
    return { linked: false, invalidEmail: true };
  }
  const db = client ?? (await createSupabaseServiceClient());
  // 1) Resolve the contact ALIAS-AWARE: after a profile merge the caller's
  //    number lives in `alias_e164s` on the surviving row, not as
  //    `customer_e164`. Matching only the raw number would miss that row and
  //    (below) insert a duplicate profile, splitting voice/SMS identity from
  //    the email rollup. Mirror getCustomerMemory's (e164 OR alias) filter.
  const lookup = db.from("contacts").select("id, email").eq("business_id", businessId);
  const filter = contactAliasOrFilter(customerE164);
  const { data: existing, error: selErr } = await (filter
    ? lookup.or(filter)
    : lookup.eq("customer_e164", customerE164)
  ).maybeSingle();
  if (selErr) throw new Error(`linkCustomerEmail: ${selErr.message}`);
  if (existing) {
    // Never clobber an address the OWNER (or an earlier capture) already set.
    if (existing.email) return { linked: false, invalidEmail: false };
    const { error: updErr } = await db
      .from("contacts")
      .update({ email: normalized, updated_at: new Date().toISOString() })
      .eq("id", existing.id);
    if (updErr) throw new Error(`linkCustomerEmail: ${updErr.message}`);
    return { linked: true, invalidEmail: false };
  }
  // 2) No profile exists yet for this number. Insert a minimal one.
  const { error: insErr } = await db.from("contacts").insert({
    business_id: businessId,
    customer_e164: customerE164,
    email: normalized
  });
  if (!insErr) return { linked: true, invalidEmail: false };
  if (insErr.code !== PG_UNIQUE_VIOLATION) {
    throw new Error(`linkCustomerEmail: ${insErr.message}`);
  }
  // Unique violation: a concurrent writer (e.g. record_customer_interaction)
  // created the profile between our SELECT and INSERT, almost certainly with
  // a null email. Don't drop the captured address: fill it now, alias-aware,
  // but only while still empty so we never clobber an owner-set value.
  const raceUpdate = db
    .from("contacts")
    .update({ email: normalized, updated_at: new Date().toISOString() })
    .eq("business_id", businessId);
  const { error: raceErr } = await (filter
    ? raceUpdate.or(filter)
    : raceUpdate.eq("customer_e164", customerE164)
  ).is("email", null);
  if (raceErr) throw new Error(`linkCustomerEmail: ${raceErr.message}`);
  return { linked: true, invalidEmail: false };
}

export type ListCustomerMemoriesOptions = {
  limit?: number;
  /** Filter by display_name, phone, or email substring (case-insensitive). */
  search?: string;
};

export const DEFAULT_LIST_LIMIT = 50;
/**
 * Raised from 200 for Smart Lists: the Contacts directory page loads up to
 * this many rows so saved-segment chip counts (and the overdue/never-
 * contacted lists especially) evaluate over the whole directory for typical
 * tenants, not just the 50 most recently active. Rows are light (one select,
 * no joins); the page notes when a tenant exceeds the cap.
 */
export const MAX_LIST_LIMIT = 1000;

export async function listCustomerMemories(
  businessId: string,
  options: ListCustomerMemoriesOptions = {},
  client?: SupabaseClient
): Promise<CustomerMemoryRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const limit = Math.min(
    Math.max(1, options.limit ?? DEFAULT_LIST_LIMIT),
    MAX_LIST_LIMIT
  );
  let query = db
    .from("contacts")
    .select(ALL_COLUMNS)
    .eq("business_id", businessId)
    .order("last_interaction_at", { ascending: false, nullsFirst: false })
    .limit(limit);
  const search = options.search?.trim();
  if (search) {
    // quotedIlikePattern quotes the value and LIKE-escapes `%` / `_`.
    // A search for "Smith, LLC" or "100%" must stay one literal, not a
    // split filter or a wildcard (PR #74).
    const pattern = quotedIlikePattern(search);
    // Match the display name, the phone key, or the email. Owners search
    // by whichever of those they remember.
    query = query.or(
      `display_name.ilike.${pattern},customer_e164.ilike.${pattern},email.ilike.${pattern}`
    );
  }
  const { data, error } = await query;
  if (error) throw new Error(`listCustomerMemories: ${error.message}`);
  // `.or()` widens the query result type to include
  // `GenericStringError`, so go through unknown to apply the row
  // shape we control via the explicit ALL_COLUMNS select.
  return (data ?? []) as unknown as CustomerMemoryRow[];
}

/**
 * Atomically: ensure a customer_memories row exists for
 * (businessId, customerE164), bump both counters, set the timestamp
 * + channel. Returns the post-update row so the caller can branch on
 * `interaction_count >= 3` without a separate read.
 *
 * Why a single query: this runs on the hot inbound path (every SMS,
 * every voice call). Two round-trips (insert-then-update) would add
 * ~150-300ms RTT on a slow Supabase day, doubled for the cross-region
 * Vercel→Supabase hop.
 */
export async function recordInteractionAndIncrement(
  businessId: string,
  customerE164: string,
  channel: CustomerMemoryChannel,
  options: { displayName?: string | null } = {},
  client?: SupabaseClient
): Promise<CustomerMemoryRow> {
  const db = client ?? (await createSupabaseServiceClient());
  // Single-statement upsert: insert with counters at 1 OR collide and
  // run the UPDATE branch which increments. The database `excluded.*`
  // refers to the row we tried to insert; the persisted columns are
  // already in the target row.
  const { data, error } = await db.rpc("record_customer_interaction", {
    p_business_id: businessId,
    p_customer_e164: customerE164,
    p_channel: channel,
    p_display_name: options.displayName ?? null
  });
  if (error) throw new Error(`recordInteractionAndIncrement: ${error.message}`);
  const row = (data as CustomerMemoryRow[] | CustomerMemoryRow | null) ?? null;
  if (!row) {
    throw new Error("recordInteractionAndIncrement: rpc returned no row");
  }
  return Array.isArray(row) ? row[0] : row;
}

export type UpdateSummaryInput = {
  summaryMd: string;
  /** Reset interaction_count to 0, required when the summary just absorbed everything. */
  resetCounter: true;
};

export async function updateCustomerSummary(
  businessId: string,
  customerE164: string,
  input: UpdateSummaryInput,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("contacts")
    .update({
      summary_md: input.summaryMd,
      interaction_count: 0,
      last_summarized_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
    .eq("business_id", businessId)
    .eq("customer_e164", customerE164);
  if (error) throw new Error(`updateCustomerSummary: ${error.message}`);
}

/**
 * Stamp last_summarized_at WITHOUT writing a summary or resetting the
 * interaction counter. Used when the summarizer looked and decided there is
 * nothing to summarize (e.g. no customer-authored content yet), the stamp
 * rotates the contact to the back of the nightly sweep's oldest-first queue
 * so permanent skips can't starve other contacts of their sweep slot.
 */
export async function touchLastSummarizedAt(
  businessId: string,
  customerE164: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("contacts")
    .update({
      last_summarized_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
    .eq("business_id", businessId)
    .eq("customer_e164", customerE164);
  if (error) throw new Error(`touchLastSummarizedAt: ${error.message}`);
}

export type CustomerOwnerEdit = {
  displayName?: string | null;
  pinnedMd?: string | null;
  email?: string | null;
  /** Re-classify the contact (customer/tester/service/other/...). */
  type?: ContactType;
  /** Default-reply behavior for this contact's inbound SMS. */
  smsReplyMode?: SmsReplyMode;
  /** Replace the tag set (normalized via normalizeContactTags before write). */
  tags?: string[];
  /** Assign/clear the owning roster member (null = release to unowned). */
  ownerEmployeeId?: string | null;
  /** Set/clear the birth date ("YYYY-MM-DD"; null clears). */
  birthday?: string | null;
  /**
   * Provenance to stamp on display_name. The dashboard owner-edit passes
   * 'manual' (the name should stick over the owner/employee overlay); the
   * agent-discovered path (setCustomerDisplayName) omits it so the captured
   * name stays 'auto'. Only meaningful alongside `displayName`.
   */
  nameSource?: ContactNameSource;
};

/**
 * Thrown when an edit would change the address an email-keyed contact IS.
 *
 * For a phone-keyed contact `email` is a linked detail the owner may edit or
 * clear freely. For an email-keyed one it is the identity: the DB invariant
 * contacts_email_key_matches_email ties the column to the key, so a "clear the
 * email" save would come back as a raw constraint violation. This is the
 * controlled refusal instead, and it says what to do (the address a contact is
 * keyed by changes by adding the new contact, not by editing the old one).
 */
export class EmailKeyedContactError extends Error {
  constructor(public readonly customerE164: string) {
    super(
      "This contact is identified by their email address, so the address cannot be changed or " +
        "removed here. Add a contact with the new address instead."
    );
    this.name = "EmailKeyedContactError";
  }
}

/** Owner-driven edit (contacts page). Only writes the fields the owner controls. */
export async function updateCustomerOwnerFields(
  businessId: string,
  customerE164: string,
  edit: CustomerOwnerEdit,
  client?: SupabaseClient
): Promise<void> {
  // The key's own address is the one email value that is not editable. A save
  // that merely re-sends the SAME address (the edit form posts every field) is
  // a no-op, not a refusal.
  const keyEmail = contactKeyEmail(customerE164);
  if (keyEmail && "email" in edit && (edit.email ?? "").trim().toLowerCase() !== keyEmail) {
    throw new EmailKeyedContactError(customerE164);
  }
  const db = client ?? (await createSupabaseServiceClient());
  const patch: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
    ...("displayName" in edit ? { display_name: edit.displayName } : {}),
    ...("nameSource" in edit && edit.nameSource ? { name_source: edit.nameSource } : {}),
    ...("pinnedMd" in edit ? { pinned_md: edit.pinnedMd } : {}),
    ...("email" in edit ? { email: edit.email } : {}),
    ...("type" in edit && edit.type ? { type: edit.type } : {}),
    ...("smsReplyMode" in edit && edit.smsReplyMode
      ? { sms_reply_mode: edit.smsReplyMode }
      : {}),
    ...("tags" in edit && edit.tags ? { tags: normalizeContactTags(edit.tags) } : {}),
    ...("ownerEmployeeId" in edit ? { owner_employee_id: edit.ownerEmployeeId ?? null } : {}),
    ...("birthday" in edit ? { birthday: edit.birthday ?? null } : {})
  };
  const { error } = await db
    .from("contacts")
    .update(patch)
    .eq("business_id", businessId)
    .eq("customer_e164", customerE164);
  if (error) throw new Error(`updateCustomerOwnerFields: ${error.message}`);

  // Knowledge graph: only identity-bearing edits touch it (this helper also
  // carries high-frequency knobs like tags/reply-mode that say nothing
  // entity-shaped). The graph gets the row's FULL post-update identity,
  // read back after the write, never just the edited fields: an email-only
  // save must still carry the stored name, and a name-only save must still
  // carry the stored email (Bugbot #874, both directions). A nameless
  // contact ingests as a number-named node (booking/lead convention).
  if ("displayName" in edit || "email" in edit) {
    const { data } = await db
      .from("contacts")
      .select("display_name, email")
      .eq("business_id", businessId)
      .eq("customer_e164", customerE164)
      .maybeSingle();
    const row = data as { display_name?: string | null; email?: string | null } | null;
    // A failed/rowless read-back falls back to the values just WRITTEN,
    // an edit the DB accepted must never be dropped from the graph because
    // a follow-up read blipped.
    await ingestContact(businessId, {
      displayName: row?.display_name ?? ("displayName" in edit ? (edit.displayName ?? null) : null),
      e164: customerE164,
      email: row?.email ?? ("email" in edit ? (edit.email ?? null) : null)
    });
  }
  if ("pinnedMd" in edit) {
    if (edit.pinnedMd?.trim()) {
      await ingestPinnedNote(businessId, {
        displayName: "displayName" in edit ? edit.displayName ?? null : null,
        e164: customerE164,
        note: edit.pinnedMd
      });
    } else {
      // Cleared note → retire the graph's owner_note facts, or prompts
      // would keep treating removed content as current owner knowledge.
      await retirePinnedNote(businessId, customerE164);
    }
  }
}

/**
 * Fill a contact's birthday only while it is still empty. The
 * `birthday IS NULL` predicate makes the write atomic against a
 * concurrent owner/CSV/booking/tool save: whichever lands first wins
 * and the loser updates zero rows instead of overwriting. Returns
 * whether this call wrote the birthday.
 */
export async function setCustomerBirthdayIfEmpty(
  businessId: string,
  customerE164: string,
  birthday: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("contacts")
    .update({ birthday, updated_at: new Date().toISOString() })
    .eq("business_id", businessId)
    .eq("customer_e164", customerE164)
    .is("birthday", null)
    .select("customer_e164");
  if (error) throw new Error(`setCustomerBirthdayIfEmpty: ${error.message}`);
  return (data ?? []).length > 0;
}

/**
 * Set a contact's SMS reply mode, creating a minimal contact row when none
 * exists yet. The SMS-thread page offers the toggle for any number with
 * message history, including senders that never got an auto-created profile
 * (e.g. AiFlow-suppressed lead sources), so this must not 404 on a missing
 * row. Alias-aware on the update path, mirroring getCustomerMemory.
 */
export async function setContactSmsReplyMode(
  businessId: string,
  customerE164: string,
  mode: SmsReplyMode,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const filter = contactAliasOrFilter(customerE164);
  const modeUpdate = db
    .from("contacts")
    .update({ sms_reply_mode: mode, updated_at: new Date().toISOString() })
    .eq("business_id", businessId);
  const { data: updated, error: updErr } = await (filter
    ? modeUpdate.or(filter)
    : modeUpdate.eq("customer_e164", customerE164)
  ).select("id");
  if (updErr) throw new Error(`setContactSmsReplyMode: ${updErr.message}`);
  if ((updated ?? []).length > 0) return;
  const { error: insErr } = await db.from("contacts").insert({
    business_id: businessId,
    customer_e164: customerE164,
    sms_reply_mode: mode
  });
  if (insErr && insErr.code !== PG_UNIQUE_VIOLATION) {
    throw new Error(`setContactSmsReplyMode: ${insErr.message}`);
  }
  if (insErr) {
    // Raced by a concurrent profile create, apply the mode to the winner.
    const raceUpdate = db
      .from("contacts")
      .update({ sms_reply_mode: mode, updated_at: new Date().toISOString() })
      .eq("business_id", businessId);
    const { error: raceErr } = await (filter
      ? raceUpdate.or(filter)
      : raceUpdate.eq("customer_e164", customerE164));
    if (raceErr) throw new Error(`setContactSmsReplyMode: ${raceErr.message}`);
  }
}

export async function deleteCustomerMemory(
  businessId: string,
  customerE164: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("contacts")
    .delete()
    .eq("business_id", businessId)
    .eq("customer_e164", customerE164);
  if (error) throw new Error(`deleteCustomerMemory: ${error.message}`);
}

/**
 * Recent SMS turns for this customer, oldest first. Each row is one
 * inbound message (`sms_inbound_jobs`) plus the assistant reply that
 * Rowboat produced for it. Used by the summarizer (Phase 2) AND the
 * customers page conversation viewer (Phase 4).
 */
export type SmsHistoryEntry = {
  jobId: string;
  inboundText: string;
  assistantReply: string | null;
  receivedAt: string;
  /**
   * Set for sends logged in `sms_outbound_log`; those rows have no inbound
   * side and `assistantReply` carries the outbound body. Values mirror the
   * `sms_outbound_log_source_check` constraint and are NOT all AI-authored:
   * `owner_manual` / `owner_scheduled` are owner-typed, so render sites must
   * label by value (see `smsSourceLabel`), never treat "has a source" as
   * "sent by a flow".
   */
  source?: string;
  /** OAuth client name for an MCP send. See SmsMessage.connectorClientName. */
  connectorClientName?: string;
};

const DEFAULT_SMS_HISTORY_LIMIT = 30;

export async function listSmsHistoryForCustomer(
  businessId: string,
  customerE164: string,
  options: { limit?: number; aliases?: string[] } = {},
  client?: SupabaseClient
): Promise<SmsHistoryEntry[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const limit = Math.min(
    Math.max(1, options.limit ?? DEFAULT_SMS_HISTORY_LIMIT),
    100
  );
  // After a profile merge the old number's SMS rows keep their original
  // customer_e164 (history is immutable); pass the profile's alias_e164s so
  // the merged conversation reads as one thread.
  const numbers = [customerE164, ...(options.aliases ?? [])];
  const { data, error } = await db
    .from("sms_inbound_jobs")
    .select("id, payload, assistant_reply_text, rowboat_reply_cached, created_at")
    .eq("business_id", businessId)
    .in("customer_e164", numbers)
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`listSmsHistoryForCustomer: ${error.message}`);
  // Worker-initiated sends (AiFlow lead intros, offers) live in
  // `sms_outbound_log` with no inbound job, without them a lead the flow
  // texted first shows "No SMS history" on the profile even though the
  // thread page renders the message.
  const { data: outboundData, error: outboundError } = await db
    .from("sms_outbound_log")
    .select("id, body, source, created_at")
    .eq("business_id", businessId)
    .in("to_e164", numbers)
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (outboundError) {
    throw new Error(`listSmsHistoryForCustomer: ${outboundError.message}`);
  }
  const outboundRows =
    (outboundData as Array<{
      id: string;
      body: string;
      source: string;
      created_at: string;
    }> | null) ?? [];
  const connectorIds = outboundRows
    .filter((row) => row.source === "mcp" || row.source === "mcp_chatgpt")
    .map((row) => row.id);
  const connectorNames = await connectorNamesByOutboundId(db, businessId, connectorIds);
  // Returned newest-first by the planner (cheaper to LIMIT against
  // the desc index); flip to chronological so the summarizer prompt
  // reads in conversation order.
  const rows = ((data as Array<{
    id: string;
    payload: Record<string, unknown>;
    assistant_reply_text: string | null;
    rowboat_reply_cached: string | null;
    created_at: string;
  }> | null) ?? []).slice().reverse();
  // Prefer the durable `assistant_reply_text` (never cleared); fall back to the
  // transient `rowboat_reply_cached` for legacy rows whose reply was already
  // wiped after a successful send.
  const resolveReply = (durable: string | null, cached: string | null): string | null => {
    if (typeof durable === "string" && durable.trim().length > 0) return durable;
    if (typeof cached === "string" && cached.trim().length > 0) return cached;
    return null;
  };
  const entries: SmsHistoryEntry[] = rows.map((r) => ({
    jobId: r.id,
    inboundText: extractInboundText(r.payload),
    assistantReply: resolveReply(r.assistant_reply_text, r.rowboat_reply_cached),
    receivedAt: r.created_at
  }));
  for (const r of outboundRows) {
    const connectorClientName = connectorNames.get(r.id);
    entries.push({
      jobId: r.id,
      inboundText: "",
      assistantReply: r.body,
      receivedAt: r.created_at,
      source: r.source,
      ...(connectorClientName ? { connectorClientName } : {})
    });
  }
  // Merge both sources chronologically and keep the most recent `limit`.
  entries.sort((a, b) =>
    a.receivedAt < b.receivedAt ? -1 : a.receivedAt > b.receivedAt ? 1 : 0
  );
  return entries.slice(-limit);
}

function extractInboundText(payload: Record<string, unknown>): string {
  // Telnyx envelope: { data: { payload: { text | body: string, ... } } }.
  // Tolerant of both keys (different Telnyx API versions over time).
  const data = (payload as { data?: { payload?: Record<string, unknown> } }).data;
  const inner = data?.payload ?? {};
  const t = inner["text"];
  if (typeof t === "string") return t;
  const b = inner["body"];
  if (typeof b === "string") return b;
  // RCS inbound nests content under a body OBJECT: `body.text` for typed
  // messages, `body.suggestion_response.text` for tapped suggested replies.
  // Mirrors inboundTextFromPayload in src/lib/db/sms-history.ts, without
  // this, an RCS-only customer read as "no customer content" and the
  // summarizer skipped (and the summary prompt dropped their messages).
  if (b && typeof b === "object" && !Array.isArray(b)) {
    const body = b as Record<string, unknown>;
    if (typeof body["text"] === "string") return body["text"];
    const suggestion = body["suggestion_response"];
    if (suggestion && typeof suggestion === "object") {
      const st = (suggestion as Record<string, unknown>)["text"];
      if (typeof st === "string") return st;
    }
  }
  return "";
}
