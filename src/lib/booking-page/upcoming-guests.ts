/**
 * Guest labels for the Bookings dashboard lists (upcoming and recent).
 *
 * Each row shows a person's name and, when we can find that person in the
 * same business, links to their contact page. The label is resolved in
 * order: the linked contact's display name, the booking's own guest name,
 * an email, and only then the phone number.
 *
 * A linked contact is the row whose `customer_e164` is the contact key for
 * the attendee (a bare phone, or an `email:` key). When that misses, one
 * batched lookup tries the phone's merge aliases and then `contacts.email`.
 * No match leaves the label as plain text, with no link.
 *
 * `contacts` is kept on central on purpose, so this reads central (a box
 * copy would only be staler). Every query is scoped to the one business,
 * and a page of rows costs a few queries, not one per row.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { contactKeyFromAttendeeKey } from "@/lib/meetings/resolve-contact";
import {
  classifyContactKey,
  contactKeyEmail,
  emailContactKey,
  emailIlikePattern
} from "../../../supabase/functions/_shared/contact_key";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type UpcomingBookingGuestSource = {
  attendee_key: string;
  attendee_name?: string | null;
  attendee_email?: string | null;
};

export type UpcomingBookingGuestFields = {
  guest_label: string;
  /** Contact page path, or null when this business has no matching contact. */
  contact_href: string | null;
};

type ContactRow = {
  customer_e164: string;
  display_name: string | null;
  email: string | null;
  alias_e164s: string[] | null;
};

const COLUMNS = "customer_e164, display_name, email, alias_e164s";
/**
 * An unlimited select is capped at 1000 rows. A dashboard page is at most
 * 100 bookings, so naming the cap keeps a duplicate-email tie break from
 * losing the row it should have kept.
 */
const LOOKUP_LIMIT = 1000;

function rowsFrom(data: unknown, error: { message: string } | null): ContactRow[] {
  if (error) throw new Error(`upcoming booking guests: ${error.message}`);
  return (data as ContactRow[] | null) ?? [];
}

function isNumberKey(key: string): boolean {
  const kind = classifyContactKey(key);
  return kind === "phone" || kind === "short_code";
}

/** Addresses worth a lookup: valid, lowercased, column first then the key. */
function lookupEmails(row: UpcomingBookingGuestSource): string[] {
  const out: string[] = [];
  const fromColumn = contactKeyEmail(emailContactKey(row.attendee_email));
  if (fromColumn) out.push(fromColumn);
  const fromKey = contactKeyEmail(contactKeyFromAttendeeKey(row.attendee_key));
  if (fromKey && !out.includes(fromKey)) out.push(fromKey);
  return out;
}

function guestName(row: UpcomingBookingGuestSource): string | null {
  const column = row.attendee_name?.trim();
  if (column) return column;
  const key = row.attendee_key.trim();
  if (!key.startsWith("name:")) return null;
  const name = key.slice("name:".length).trim();
  return name || null;
}

function emailLabel(row: UpcomingBookingGuestSource): string | null {
  const column = row.attendee_email?.trim();
  if (column) return column;
  return contactKeyEmail(contactKeyFromAttendeeKey(row.attendee_key));
}

function phoneLabel(attendeeKey: string): string | null {
  const key = attendeeKey.trim();
  if (!key.startsWith("phone:")) return null;
  const phone = key.slice("phone:".length).trim();
  return phone || null;
}

function labelFor(row: UpcomingBookingGuestSource, contact: ContactRow | null): string {
  const fromContact = contact?.display_name?.trim();
  if (fromContact) return fromContact;
  const name = guestName(row);
  if (name) return name;
  const email = emailLabel(row);
  if (email) return email;
  const phone = phoneLabel(row.attendee_key);
  if (phone) return phone;
  const stripped = row.attendee_key.trim().replace(/^(phone|email|name):/, "").trim();
  return stripped || "Guest";
}

function contactHref(contact: ContactRow | null): string | null {
  if (!contact) return null;
  return `/dashboard/customers/${encodeURIComponent(contact.customer_e164)}`;
}

/**
 * Label one booking when the contact lookup did not run. Same order as a
 * successful lookup that found nobody: guest name, then email, then phone.
 * No link, because we do not know whether a contact exists.
 */
export function labelUpcomingGuestWithoutContact<T extends UpcomingBookingGuestSource>(
  row: T
): T & UpcomingBookingGuestFields {
  return {
    ...row,
    guest_label: labelFor(row, null),
    contact_href: null
  };
}

function indexIdentity(
  contacts: ContactRow[],
  phones: ReadonlySet<string>
): { byPrimary: Map<string, ContactRow>; byAlias: Map<string, ContactRow> } {
  const byPrimary = new Map<string, ContactRow>();
  const byAlias = new Map<string, ContactRow>();
  for (const row of contacts) {
    if (!byPrimary.has(row.customer_e164)) byPrimary.set(row.customer_e164, row);
    for (const alias of row.alias_e164s ?? []) {
      if (!phones.has(alias)) continue;
      const prev = byAlias.get(alias);
      if (!prev || row.customer_e164 < prev.customer_e164) byAlias.set(alias, row);
    }
  }
  return { byPrimary, byAlias };
}

function indexEmails(contacts: ContactRow[], wanted: ReadonlySet<string>): Map<string, ContactRow> {
  const byEmail = new Map<string, ContactRow>();
  for (const row of contacts) {
    const addr = (row.email ?? "").trim().toLowerCase();
    if (!wanted.has(addr)) continue;
    const prev = byEmail.get(addr);
    if (!prev || row.customer_e164 < prev.customer_e164) byEmail.set(addr, row);
  }
  return byEmail;
}

function pickLinked(
  row: UpcomingBookingGuestSource,
  byPrimary: Map<string, ContactRow>,
  byAlias: Map<string, ContactRow>
): ContactRow | null {
  const key = contactKeyFromAttendeeKey(row.attendee_key);
  if (!key || !classifyContactKey(key)) return null;
  return byPrimary.get(key) ?? byAlias.get(key) ?? null;
}

function pickByEmail(
  row: UpcomingBookingGuestSource,
  byEmail: Map<string, ContactRow>
): ContactRow | null {
  for (const addr of lookupEmails(row)) {
    const found = byEmail.get(addr);
    if (found) return found;
  }
  return null;
}

/**
 * Attach `guest_label` and `contact_href` to one page of upcoming bookings.
 * Pass a client in tests; otherwise the service-role client is used.
 */
export async function resolveUpcomingBookingGuests<T extends UpcomingBookingGuestSource>(
  businessId: string,
  rows: readonly T[],
  client?: SupabaseClient
): Promise<Array<T & UpcomingBookingGuestFields>> {
  if (rows.length === 0) return [];
  const db = client ?? (await createSupabaseServiceClient());

  const keys: string[] = [];
  for (const row of rows) {
    const key = contactKeyFromAttendeeKey(row.attendee_key);
    if (key && classifyContactKey(key)) keys.push(key);
  }
  const phones = [...new Set(keys.filter(isNumberKey))].sort();
  const emailKeys = [...new Set(keys.filter((key) => classifyContactKey(key) === "email"))].sort();

  const identity: ContactRow[] = [];
  if (phones.length > 0 || emailKeys.length > 0) {
    const jobs: Array<PromiseLike<{ data: unknown; error: { message: string } | null }>> = [];
    if (phones.length > 0) {
      const list = phones.join(",");
      jobs.push(
        db
          .from("contacts")
          .select(COLUMNS)
          .eq("business_id", businessId)
          .or(`customer_e164.in.(${list}),alias_e164s.ov.{${list}}`)
          .limit(LOOKUP_LIMIT)
      );
    }
    if (emailKeys.length > 0) {
      jobs.push(
        db
          .from("contacts")
          .select(COLUMNS)
          .eq("business_id", businessId)
          .in("customer_e164", emailKeys)
          .limit(LOOKUP_LIMIT)
      );
    }
    for (const result of await Promise.all(jobs)) {
      identity.push(...rowsFrom(result.data, result.error));
    }
  }

  const phoneSet = new Set(phones);
  const { byPrimary, byAlias } = indexIdentity(identity, phoneSet);
  const linked = rows.map((row) => pickLinked(row, byPrimary, byAlias));

  const emailsNeeded = new Set<string>();
  rows.forEach((row, i) => {
    if (linked[i]) return;
    for (const addr of lookupEmails(row)) emailsNeeded.add(addr);
  });

  let byEmail = new Map<string, ContactRow>();
  if (emailsNeeded.size > 0) {
    const filter = [...emailsNeeded].sort().map((addr) => `email.ilike.${emailIlikePattern(addr)}`).join(",");
    const result = await db
      .from("contacts")
      .select(COLUMNS)
      .eq("business_id", businessId)
      .or(filter)
      .limit(LOOKUP_LIMIT);
    byEmail = indexEmails(rowsFrom(result.data, result.error), emailsNeeded);
  }

  return rows.map((row, i) => {
    const contact = linked[i] ?? pickByEmail(row, byEmail);
    return {
      ...row,
      guest_label: labelFor(row, contact),
      contact_href: contactHref(contact)
    };
  });
}
