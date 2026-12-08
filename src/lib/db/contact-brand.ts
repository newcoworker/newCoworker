/**
 * Contact brand signals: the evidence the brand resolver needs from the
 * contact row (`contacts.tags`, `contacts.lead_source`).
 *
 * Alias-aware, like the SMS worker and voice bridge: a number merged into
 * another profile (alias_e164s) resolves to the surviving row so the
 * merged contact's tags follow the texter. Returns null when there is no
 * contact row (fail-closed: the resolver treats that as no tag/lead
 * evidence) or when the read errors (a lookup blip degrades to the
 * primary brand instead of failing the turn). Also returns null, without
 * querying, when the value is not E.164: it is interpolated into the
 * PostgREST `.or()` filter, and on Messenger it comes from the
 * model-produced capture_lead phone argument, so commas, parentheses or
 * braces could add filter terms and steer which contact row is matched.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";

export type ContactBrandSignals = {
  /** The contact's tags (`contacts.tags`), possibly empty. */
  tags: string[];
  /** The contact's lead source (`contacts.lead_source`), if set. */
  leadSource: string | null;
};

export async function getContactBrandSignals(
  businessId: string,
  customerE164: string
): Promise<ContactBrandSignals | null> {
  if (!/^\+[1-9]\d{7,14}$/.test(customerE164)) return null;
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("contacts")
    .select("tags, lead_source")
    .eq("business_id", businessId)
    .or(`customer_e164.eq.${customerE164},alias_e164s.cs.{${customerE164}}`)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as { tags?: unknown; lead_source?: unknown };
  const tags = Array.isArray(row.tags)
    ? row.tags.filter((t): t is string => typeof t === "string")
    : [];
  const leadSource =
    typeof row.lead_source === "string" && row.lead_source.trim().length > 0
      ? row.lead_source
      : null;
  return { tags, leadSource };
}
