/**
 * Contacts CSV import/export (modeled on the BizBlasts /manage/csv surface).
 *
 * Export writes every column an owner could want back (including read-only
 * history columns); import recognizes only the owner-editable subset and
 * ignores everything else, so a previously exported file re-imports cleanly.
 *
 * Import semantics (row-by-row, never all-or-nothing):
 *   * A row is identified by `phone` OR `email`. `phone` is normalized like
 *     the Add-customer form (10-digit → +1…, `00`/`+` international, short
 *     codes allowed). A row with no usable number but a valid address is keyed
 *     by that address instead, which is also how a previously EXPORTED
 *     email-keyed contact round-trips (its `phone` cell holds the `email:` key).
 *   * Existing contact (primary number OR merged-away alias) → update, but
 *     only with non-empty cells, a blank cell means "leave as is", never
 *     "clear". A CSV name is a deliberate label (name_source='manual').
 *   * A `tags` column (comma-separated, the same shape the export writes)
 *     is merged in: new tags are added, tags already on the contact stay,
 *     and nothing is removed. Each newly added tag fires `tag_changed`.
 *   * New phone whose EMAIL matches exactly ONE existing customer profile →
 *     the same person (CustomerLinker-style email cross-conflict
 *     resolution). An email-keyed profile is rekeyed so the phone is the
 *     primary key and the address stays in email. A phone-keyed profile
 *     with a DIFFERENT real phone is a phone mismatch: the established
 *     phone is kept, the imported number is recorded on the profile for
 *     owner review (never as an alias, so no flow ever texts it), and
 *     the row is flagged in the summary. A short-code profile has no real
 *     phone, so a new number still folds in as its alias. Ambiguous
 *     emails (2+ matches) or non-customer matches fall through to a
 *     plain create.
 *   * Same phone, different email → the current behavior (the row's email
 *     wins on the existing contact), reported in the summary.
 *   * No contact yet → create.
 *   * Bad rows are reported with their 1-based file row number and skipped;
 *     good rows still apply.
 *
 * Service-role only. Owner authorization is the API route's job
 * (requireOwner before any call here), same trust model as customer-memory/db.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { normalizeContactNumber } from "@/lib/telnyx/format";
import {
  CONTACT_TYPES,
  SMS_REPLY_MODES,
  normalizeContactTags,
  type ContactType,
  type CustomerMemoryRow,
  type SmsReplyMode
} from "@/lib/customer-memory/types";
import { fireContactEvent } from "@/lib/ai-flows/contact-event-hooks";
import {
  upsertContactIdentity,
  type EmailChangeDetail,
  type PhoneMismatchDetail
} from "@/lib/contacts/identity";
import {
  contactKeyEmail,
  emailContactKey
} from "../../../supabase/functions/_shared/contact_key";
import { isPlausibleEmail } from "../../../supabase/functions/_shared/email_shape";
import { parseBirthdayInput } from "../../../supabase/functions/_shared/birthday_input";
import { parseCsv, serializeCsv } from "./csv";
import { CONTACTS_EXPORT_HEADERS } from "./contacts-export-shape";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export const MAX_IMPORT_ROWS = 2000;

export type CsvImportError = { row: number; message: string };

export type CsvImportSummary = {
  totalRows: number;
  created: number;
  updated: number;
  skipped: number;
  errors: CsvImportError[];
  /** Rows merged into an existing contact by email (not mismatches). */
  merged: number;
  /** Rows whose email matched a contact with a different real phone. */
  mismatched: number;
  /** One entry per mismatched row, for the owner to review. */
  mismatches: PhoneMismatchDetail[];
  /** Rows that changed the email on an existing contact (same phone). */
  emailChanged: number;
  /** One entry per email-changed row. */
  emailChanges: EmailChangeDetail[];
  /**
   * Non-fatal per-row problems: the row WAS applied, one field was not.
   * Today that is a birthday cell that did not parse (the stored birthday
   * is left unchanged); the row is counted created/updated, never skipped.
   */
  warnings: CsvImportError[];
};

// Column contract shared with the client-side selected-rows export; the
// list lives in contacts-export-shape.ts (client-safe, no service client)
// and is re-exported here for the server-side consumers.
export { CONTACTS_EXPORT_HEADERS };

const CONTACT_COLUMNS =
  "id,customer_e164,display_name,type,email,sms_reply_mode,pinned_md,tags," +
  "alias_e164s,last_channel,last_interaction_at,total_interaction_count,created_at,birthday";

type ExportRow = Pick<
  CustomerMemoryRow,
  | "id"
  | "customer_e164"
  | "display_name"
  | "type"
  | "email"
  | "sms_reply_mode"
  | "pinned_md"
  | "tags"
  | "alias_e164s"
  | "last_channel"
  | "last_interaction_at"
  | "total_interaction_count"
  | "created_at"
  | "birthday"
>;

const EXPORT_PAGE_SIZE = 1000;

/** Full contact directory as CSV text (paginated read, no row cap). */
export async function exportContactsCsv(
  businessId: string,
  client?: SupabaseClient
): Promise<string> {
  const db = client ?? (await createSupabaseServiceClient());
  const rows: ExportRow[] = [];
  for (let page = 0; ; page++) {
    const { data, error } = await db
      .from("contacts")
      .select(CONTACT_COLUMNS)
      .eq("business_id", businessId)
      .order("created_at", { ascending: true })
      .range(page * EXPORT_PAGE_SIZE, page * EXPORT_PAGE_SIZE + EXPORT_PAGE_SIZE - 1);
    if (error) throw new Error(`exportContactsCsv: ${error.message}`);
    const batch = (data ?? []) as unknown as ExportRow[];
    rows.push(...batch);
    if (batch.length < EXPORT_PAGE_SIZE) break;
  }
  return serializeCsv([
    [...CONTACTS_EXPORT_HEADERS],
    ...rows.map((r) => [
      r.customer_e164,
      r.display_name ?? "",
      r.type,
      r.email ?? "",
      r.sms_reply_mode,
      r.pinned_md ?? "",
      (r.tags ?? []).join(", "),
      (r.alias_e164s ?? []).join(" "),
      r.last_channel ?? "",
      r.last_interaction_at ?? "",
      r.total_interaction_count,
      r.created_at,
      // DATE column: PostgREST hands back YYYY-MM-DD, blank when unset.
      r.birthday ? r.birthday.slice(0, 10) : ""
    ])
  ]);
}

/**
 * Header + example rows showing the importable columns. Two rows, because the
 * second one is the discoverable part: a contact identified only by an email
 * address, with the phone cell left blank.
 */
export function contactsCsvTemplate(): string {
  return serializeCsv([
    ["phone", "name", "type", "email", "sms_reply_mode", "pinned_notes", "tags", "birthday"],
    [
      "+16025550121",
      "Jane Doe",
      "customer",
      "jane@example.com",
      "auto",
      "Prefers texts over calls",
      "Member, VIP",
      "1990-03-05"
    ],
    ["", "Sam Okoye", "customer", "sam@example.com", "auto", "Email only, no number yet", "", "03/05"]
  ]);
}

/**
 * Import a contacts CSV. Applies row-by-row (good rows land even when others
 * fail) and returns the per-row outcome summary.
 */
export async function importContactsCsv(
  businessId: string,
  csvText: string,
  client?: SupabaseClient
): Promise<CsvImportSummary> {
  const summary: CsvImportSummary = {
    totalRows: 0,
    created: 0,
    updated: 0,
    skipped: 0,
    errors: [],
    merged: 0,
    mismatched: 0,
    mismatches: [],
    emailChanged: 0,
    emailChanges: [],
    warnings: []
  };
  const parsed = parseCsv(csvText);
  if (!parsed.ok) {
    summary.errors.push({ row: 0, message: parsed.error });
    return summary;
  }
  // Either identity column is enough. A file with only addresses is the shape
  // a lead source exports when it never had numbers to give.
  if (!parsed.headers.includes("phone") && !parsed.headers.includes("email")) {
    summary.errors.push({ row: 1, message: 'Missing required column: "phone" or "email".' });
    return summary;
  }
  if (parsed.rows.length > MAX_IMPORT_ROWS) {
    summary.errors.push({
      row: 0,
      message: `Too many rows (${parsed.rows.length}); the limit is ${MAX_IMPORT_ROWS} per file.`
    });
    return summary;
  }
  summary.totalRows = parsed.rows.length;
  const db = client ?? (await createSupabaseServiceClient());

  for (let i = 0; i < parsed.rows.length; i++) {
    const row = parsed.rows[i];
    // 1-based file row: +1 for the header line, +1 for 0-index.
    const fileRow = i + 2;
    const name = (row.name ?? "").trim();
    const email = (row.email ?? "").trim();
    const type = (row.type ?? "").trim().toLowerCase();
    const replyMode = (row.sms_reply_mode ?? "").trim().toLowerCase();
    const pinned = (row.pinned_notes ?? "").trim();
    // Absent column, or a blank cell: leave the contact's tags alone.
    // Present and non-blank: merge these tags in (never remove).
    const tagCell = parsed.headers.includes("tags") ? row.tags : "";
    const importedTags = tagCell ? normalizeContactTags(tagCell.split(",")) : [];
    // Birthday under its own name or a common alias. First non-blank wins.
    // A bad value is NON-FATAL (see warnings): the row still applies and
    // the stored birthday is left unchanged, because one mistyped date in
    // a 2,000-row file must not drop the whole contact.
    const birthdayCell = ["birthday", "birth_date", "birthdate", "dob", "date_of_birth"]
      .map((h) => (row[h] ?? "").trim())
      .find((v) => v.length > 0);
    let birthday: string | null = null;
    let birthdayWarning: string | null = null;
    if (birthdayCell) {
      const parsedBirthday = parseBirthdayInput(birthdayCell);
      if (parsedBirthday.ok) {
        birthday = parsedBirthday.iso;
      } else {
        // Held until the row actually applies below: a row skipped for a
        // bad phone must not also report a birthday warning.
        birthdayWarning =
          parsedBirthday.reason === "future"
            ? `birthday: "${birthdayCell}" is in the future, so it was not saved.`
            : `birthday: "${birthdayCell}" is not a valid date, so it was not saved.`;
      }
    }

    // Address validation runs FIRST because the address can be the row's
    // identity, not just one of its fields.
    if (email && !isPlausibleEmail(email)) {
      summary.errors.push({ row: fileRow, message: `email: "${email}" is not a valid address.` });
      summary.skipped += 1;
      continue;
    }

    // The row's contact key: a number when the phone cell holds one, otherwise
    // an address. The phone cell is also checked for an address so a file we
    // exported (whose phone column carries the `email:` key of an email-keyed
    // contact) re-imports as the same contact rather than as an error row.
    const phoneCell = (row.phone ?? "").trim();
    const normalized = normalizeContactNumber(phoneCell);
    // The address to key by when the phone cell holds no number: the phone cell
    // itself (already an `email:` key from an export, or a bare address someone
    // typed into the wrong column), else the email column.
    const addressKey =
      emailContactKey(contactKeyEmail(phoneCell) ?? phoneCell) ?? emailContactKey(email);
    if (!normalized.ok && !addressKey) {
      summary.errors.push({
        row: fileRow,
        message: phoneCell
          ? `phone: ${normalized.reason}`
          : "phone: missing, and no email address to identify this contact by."
      });
      summary.skipped += 1;
      continue;
    }
    const phone = normalized.ok ? normalized.value : (addressKey as string);
    // An email-keyed row must carry its address in `email` too (the DB
    // constraint contacts_email_key_matches_email), whatever the file said.
    const keyEmail = contactKeyEmail(phone);
    const rowEmail = keyEmail ?? email;
    if (type && !(CONTACT_TYPES as readonly string[]).includes(type)) {
      summary.errors.push({
        row: fileRow,
        message: `type: "${type}" is not one of ${CONTACT_TYPES.join(", ")}.`
      });
      summary.skipped += 1;
      continue;
    }
    if (replyMode && !(SMS_REPLY_MODES as readonly string[]).includes(replyMode)) {
      summary.errors.push({
        row: fileRow,
        message: `sms_reply_mode: "${replyMode}" is not one of ${SMS_REPLY_MODES.join(", ")}.`
      });
      summary.skipped += 1;
      continue;
    }

    try {
      // Only write cells the file actually provided, blank means keep.
      const patch: Record<string, unknown> = {
        updated_at: new Date().toISOString(),
        ...(name ? { display_name: name, name_source: "manual" } : {}),
        ...(rowEmail ? { email: rowEmail } : {}),
        ...(type ? { type: type as ContactType } : {}),
        ...(replyMode ? { sms_reply_mode: replyMode as SmsReplyMode } : {}),
        ...(pinned ? { pinned_md: pinned } : {}),
        ...(birthday ? { birthday } : {})
      };

      // The alias-aware update / email-fold / create decision lives in the
      // shared identity core (upsertContactIdentity), which the Follow Up
      // Boss importer reuses; this caller only owns the row shapes and the
      // created-contact event. `email` is always read back so a same-phone
      // row that changes the contact's address can be reported.
      const result = await upsertContactIdentity(db, businessId, {
        key: phone,
        email: rowEmail || null,
        patch,
        insert: {
          display_name: name || null,
          ...(name ? { name_source: "manual" } : {}),
          email: rowEmail || null,
          ...(type ? { type: type as ContactType } : {}),
          ...(replyMode ? { sms_reply_mode: replyMode as SmsReplyMode } : {}),
          pinned_md: pinned || null,
          ...(birthday ? { birthday } : {}),
          ...(importedTags.length > 0 ? { tags: importedTags } : {})
        },
        declaredType: type,
        readColumns: importedTags.length > 0 ? ["tags", "email"] : ["email"]
      });

      if (birthdayWarning) {
        summary.warnings.push({ row: fileRow, message: birthdayWarning });
      }

      // Events and flow enrollments address the ESTABLISHED number on a
      // phone mismatch, never the imported one: the imported number is
      // review-only, and no text may ever go to it.
      const eventKey = result.mismatch?.establishedPhone ?? phone;
      // A mismatch is an update that also flags the row.
      if (result.via === "phone_mismatch" && result.mismatch) {
        summary.mismatched += 1;
        summary.mismatches.push({
          row: fileRow,
          contactId: result.mismatch.contactId,
          email: rowEmail,
          establishedPhone: result.mismatch.establishedPhone,
          importedPhone: result.mismatch.importedPhone
        });
      } else if (
        result.via === "fold_patch" ||
        result.via === "phone_promoted" ||
        result.via === "fold_merge"
      ) {
        summary.merged += 1;
      }
      // Same phone, different email: the row's email wins on the existing
      // contact (current behavior), reported here.
      const beforeEmail =
        typeof result.before?.email === "string" ? (result.before.email as string) : "";
      if (
        result.kind === "updated" &&
        rowEmail &&
        beforeEmail &&
        beforeEmail.toLowerCase() !== rowEmail.toLowerCase()
      ) {
        summary.emailChanged += 1;
        summary.emailChanges.push({ row: fileRow, from: beforeEmail, to: rowEmail });
      }

      const beforeTags = Array.isArray(result.before?.tags)
        ? (result.before.tags as string[])
        : [];
      const mergedTags = normalizeContactTags([...beforeTags, ...importedTags]);
      const beforeLower = new Set(normalizeContactTags(beforeTags).map((t) => t.toLowerCase()));
      const addedTags = mergedTags.filter((t) => !beforeLower.has(t.toLowerCase()));
      // A plain insert already stored the tags. An update, or a create that
      // landed on an existing profile, merges them in afterwards.
      const tagsAlreadyInserted = result.kind === "created" && result.via === "insert";
      if (!tagsAlreadyInserted && addedTags.length > 0 && result.contactId) {
        const { error: tagErr } = await db
          .from("contacts")
          .update({ tags: mergedTags, updated_at: new Date().toISOString() })
          .eq("id", result.contactId);
        if (tagErr) throw new Error(`tag update: ${tagErr.message}`);
      }

      if (result.kind === "created") {
        summary.created += 1;
        // contact_created triggers: an import-created contact may start
        // flows watching for new contacts (drip pacing spaces bulk
        // enrollments out). Best-effort inside fireContactEvent, a
        // trigger failure never fails the row. Timestamped like the
        // dashboard add: a re-imported number after a delete is a NEW
        // creation and must refire.
        const createdTags = tagsAlreadyInserted ? importedTags : mergedTags;
        await fireContactEvent(businessId, {
          kind: "contact_created",
          contact: {
            e164: eventKey,
            ...(name ? { name } : {}),
            ...(rowEmail ? { email: rowEmail } : {}),
            ...(createdTags.length > 0 ? { tags: createdTags } : {})
          },
          dedupeKey: `ce:created:${eventKey}:${Date.now()}`
        });
      } else {
        summary.updated += 1;
        // tag_changed per newly added tag, the dashboard tag-edit
        // convention, so a flow watching one of these tags runs.
        for (const tag of addedTags) {
          await fireContactEvent(businessId, {
            kind: "tag_changed",
            contact: { e164: eventKey, tags: mergedTags },
            tag,
            change: "added",
            dedupeKey: `ce:tag:${eventKey}:${tag.toLowerCase()}:added:${Date.now()}`
          });
        }
      }
    } catch (e) {
      summary.errors.push({
        row: fileRow,
        message: e instanceof Error ? e.message : "Unexpected error"
      });
      summary.skipped += 1;
    }
  }
  return summary;
}
