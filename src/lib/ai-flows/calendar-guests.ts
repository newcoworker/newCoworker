/**
 * Guests on a calendar event, resolved to the business's contacts.
 *
 * A calendar trigger can run once per guest (`perGuest: true`). Each guest is
 * an attendee who is not the organizer and not one of the business's own
 * connected accounts. The contact lookup is by email. A dialable phone becomes
 * `guest_phone`; anything else (no contact, an email-keyed contact, a short
 * code) is the sentinel "none", so the flow can text when there is a phone
 * and email when there is not.
 *
 * Multiple guests are not one run. `perGuest` enqueues one run per guest,
 * each with its own `guest_email` / `guest_name` / `guest_phone`. Without
 * `perGuest`, a calendar event still enqueues a single run and these vars
 * stay empty / "none", which is what existing flows already do.
 */

import { findContactsByEmails } from "@/lib/db/contact-emails";
import { isDialableContactKey } from "../../../supabase/functions/_shared/contact_key.ts";

/** How many guest runs one event may enqueue. The rest wait for a later edit. */
export const CALENDAR_GUEST_FANOUT_MAX = 25;

const ATTENDEE_EMAIL_RE = /[^\s<>,;]+@[^\s<>,;]+/;

export type CalendarGuest = {
  email: string;
  displayName: string;
};

export type ResolvedCalendarGuest = {
  email: string;
  name: string;
  /** E.164 when the contact's key is dialable, otherwise "none". */
  phone: string;
};

function normalizeEmail(raw: string | null | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

/**
 * Attendee strings are "Name <email>" or a bare email (Google and Microsoft
 * both normalize to that before the poller sees them). No address means the
 * attendee cannot be looked up and is skipped.
 */
export function parseCalendarAttendee(raw: string): CalendarGuest | null {
  const match = raw.match(ATTENDEE_EMAIL_RE);
  if (!match) return null;
  const email = normalizeEmail(match[0]);
  const displayName = raw
    .replace(match[0], "")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return { email, displayName };
}

/**
 * Guests the flow may message: attendees minus the organizer and the
 * business's own account addresses. First occurrence of an address wins.
 */
export function selectCalendarGuests(input: {
  attendees?: readonly string[];
  organizerEmail?: string;
  ownEmails?: readonly string[];
}): CalendarGuest[] {
  const blocked = new Set<string>();
  const organizer = normalizeEmail(input.organizerEmail);
  if (organizer.includes("@")) blocked.add(organizer);
  for (const own of input.ownEmails ?? []) {
    const email = normalizeEmail(own);
    if (email.includes("@")) blocked.add(email);
  }
  const out: CalendarGuest[] = [];
  const seen = new Set<string>();
  for (const raw of input.attendees ?? []) {
    const guest = parseCalendarAttendee(raw);
    if (!guest || blocked.has(guest.email) || seen.has(guest.email)) continue;
    seen.add(guest.email);
    out.push(guest);
  }
  return out;
}

/** Dialable contact key, or "none" so a `when` can take the email branch. */
export function guestPhoneFromContact(customerE164: string | null | undefined): string {
  const key = (customerE164 ?? "").trim();
  return isDialableContactKey(key) ? key : "none";
}

export function guestDisplayName(
  contactName: string | null | undefined,
  attendeeName: string
): string {
  const fromContact = (contactName ?? "").trim();
  if (fromContact.length > 0) return fromContact.slice(0, 200);
  return attendeeName.trim().slice(0, 200);
}

export function calendarGuestDedupeKey(base: string, email: string): string {
  return `${base}:guest:${email}`;
}

/**
 * Look each selected guest up by email. Missing contacts still return a row
 * with phone "none" and the name from the invite, so the flow can email them.
 */
export async function resolveCalendarGuests(args: {
  businessId: string;
  attendees?: readonly string[];
  organizerEmail?: string;
  ownEmails?: readonly string[];
  findByEmails?: typeof findContactsByEmails;
}): Promise<ResolvedCalendarGuest[]> {
  const guests = selectCalendarGuests(args);
  if (guests.length === 0) return [];
  const findByEmails = args.findByEmails ?? findContactsByEmails;
  const found = await findByEmails(
    args.businessId,
    guests.map((guest) => guest.email)
  );
  return guests.map((guest) => {
    const link = found.get(guest.email);
    return {
      email: guest.email,
      name: guestDisplayName(link?.displayName, guest.displayName),
      phone: guestPhoneFromContact(link?.customerE164)
    };
  });
}
