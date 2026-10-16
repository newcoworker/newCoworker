/**
 * Which of a reply's phone numbers already belong to this business.
 *
 * A test-number correction may only name a phone that is not a stored
 * contact, an employee, or a calendar guest (a booking attendee). The
 * lookup throws on a query error. The caller logs it and continues with
 * no known phones, so a genuine wrong test number is still corrected.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";

function digits(value: string): string {
  return value.replace(/\D/g, "");
}

function last10(value: string): string {
  const d = digits(value);
  return d.length >= 10 ? d.slice(-10) : "";
}

/** E.164 key we can match against stored rows, or null when it is too short. */
export function phoneLookupKey(raw: string): string | null {
  const d = digits(raw);
  if (d.length < 10) return null;
  if (d.length === 10) return `+1${d}`;
  return `+${d}`;
}

function contactOrFilter(keys: string[]): string {
  return keys
    .map((key) => `customer_e164.eq.${key},alias_e164s.cs.{${key}}`)
    .join(",");
}

/**
 * The subset of `candidates` that match a contact (including an alias),
 * an employee roster phone, or a calendar booking attendee for the business.
 */
export async function resolveKnownClaimPhones(
  businessId: string,
  candidates: readonly string[]
): Promise<string[]> {
  const wanted = candidates.filter((phone) => last10(phone));
  if (wanted.length === 0) return [];
  // wanted is already 10+ digits, so phoneLookupKey cannot miss.
  const keys = [...new Set(wanted.map((phone) => phoneLookupKey(phone) as string))];
  const db = await createSupabaseServiceClient();
  const [contacts, employees, bookings] = await Promise.all([
    db
      .from("contacts")
      .select("customer_e164, alias_e164s")
      .eq("business_id", businessId)
      .or(contactOrFilter(keys)),
    db
      .from("ai_flow_team_members")
      .select("phone_e164")
      .eq("business_id", businessId)
      .in("phone_e164", keys),
    db
      .from("calendar_booking_dedupe")
      .select("attendee_key")
      .eq("business_id", businessId)
      .in(
        "attendee_key",
        keys.map((key) => `phone:${key}`)
      )
  ]);
  if (contacts.error) throw new Error(`contacts: ${contacts.error.message}`);
  if (employees.error) throw new Error(`employees: ${employees.error.message}`);
  if (bookings.error) throw new Error(`bookings: ${bookings.error.message}`);

  const known = new Set<string>();
  const remember = (value: unknown) => {
    if (typeof value !== "string") return;
    const tail = last10(value);
    if (tail) known.add(tail);
  };
  for (const row of (contacts.data ?? []) as Array<{
    customer_e164?: unknown;
    alias_e164s?: unknown;
  }>) {
    remember(row.customer_e164);
    if (Array.isArray(row.alias_e164s)) {
      for (const alias of row.alias_e164s) remember(alias);
    }
  }
  for (const row of (employees.data ?? []) as Array<{ phone_e164?: unknown }>) {
    remember(row.phone_e164);
  }
  for (const row of (bookings.data ?? []) as Array<{ attendee_key?: unknown }>) {
    remember(row.attendee_key);
  }
  return wanted.filter((phone) => known.has(last10(phone)));
}
