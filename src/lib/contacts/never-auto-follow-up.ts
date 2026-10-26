/**
 * Owner-controlled "never auto follow up" marker on a contact.
 *
 * Call-end follow-up reads this and skips the person. It is not a carrier
 * STOP and it is not do_not_contact: a conversation they start is still
 * answered. The contact page is the writer.
 */

import { isDialableContactKey } from "../../../supabase/functions/_shared/contact_key";

// Structural client. The supabase builder type is too deep to name here.
type Client = any;

export type NeverAutoFollowUpWrite =
  | { ok: true }
  | { ok: false; reason: "bad_phone" | "not_found" | "write_failed" };

/** True, false, or null when the row could not be read. */
export async function readNeverAutoFollowUp(
  db: Client,
  businessId: string,
  phoneE164: string
): Promise<boolean | null> {
  const phone = phoneE164.trim();
  if (!isDialableContactKey(phone)) return null;
  try {
    const { data, error } = await db
      .from("contacts")
      .select("never_auto_follow_up")
      .eq("business_id", businessId)
      .eq("customer_e164", phone)
      .maybeSingle();
    if (error) return null;
    const row = data as { never_auto_follow_up?: boolean | null } | null;
    if (!row) return null;
    return row.never_auto_follow_up === true;
  } catch {
    return null;
  }
}

export async function setNeverAutoFollowUp(
  db: Client,
  businessId: string,
  phoneE164: string,
  enabled: boolean
): Promise<NeverAutoFollowUpWrite> {
  const phone = phoneE164.trim();
  if (!isDialableContactKey(phone)) return { ok: false, reason: "bad_phone" };
  try {
    const { data, error } = (await db
      .from("contacts")
      .update({
        never_auto_follow_up: enabled,
        updated_at: new Date().toISOString()
      })
      .eq("business_id", businessId)
      .eq("customer_e164", phone)
      .select("customer_e164, never_auto_follow_up")) as {
      data: unknown;
      error: { message: string } | null;
    };
    if (error) return { ok: false, reason: "write_failed" };
    const rows = (Array.isArray(data) ? data : data ? [data] : []) as Array<{
      never_auto_follow_up?: boolean;
    }>;
    if (rows.length === 0) return { ok: false, reason: "not_found" };
    if (rows[0]?.never_auto_follow_up !== enabled) return { ok: false, reason: "write_failed" };
    return { ok: true };
  } catch {
    return { ok: false, reason: "write_failed" };
  }
}
