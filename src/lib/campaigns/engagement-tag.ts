/**
 * Add one campaign engagement tag to a contact.
 *
 * Shared by the click redirect and the open pixel. The write matches the
 * contact row we just read, so a concurrent tag edit is kept and read
 * again instead of overwritten. A contact already carrying the tag, or
 * already at the tag cap, is left alone.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { MAX_CONTACT_TAGS, normalizeContactTags } from "@/lib/customer-memory/types";
import { fireTagChangeEvents } from "@/lib/contacts/edit-events";
import { logger } from "@/lib/logger";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const TAG_WRITE_ATTEMPTS = 3;

/** First 8 hex chars of the campaign id, so the tag fits the 40-char cap. */
function campaignShortId(campaignId: string): string {
  return campaignId.replace(/-/g, "").toLowerCase().slice(0, 8);
}

/** `campaign:<short id>:clicked` or `campaign:<short id>:opened`. */
export function campaignEngagementTag(
  campaignId: string,
  kind: "clicked" | "opened"
): string {
  return `campaign:${campaignShortId(campaignId)}:${kind}`;
}

type ContactTagRow = {
  customer_e164: string;
  tags: string[] | null;
  alias_e164s: string[] | null;
  updated_at: string | null;
};

async function loadCampaignContact(
  db: SupabaseClient,
  businessId: string,
  contactId: string
): Promise<ContactTagRow | null> {
  const { data, error } = await db
    .from("contacts")
    .select("customer_e164, tags, alias_e164s, updated_at")
    .eq("id", contactId)
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(`addCampaignContactTag: ${error.message}`);
  return (data as ContactTagRow | null) ?? null;
}

/**
 * Write the tag only if the row is still the one we just read. A concurrent
 * owner edit bumps updated_at, this update matches nothing, and the caller
 * reads again instead of replacing the tags they just saved.
 */
async function writeTagIfUnchanged(
  db: SupabaseClient,
  businessId: string,
  contactId: string,
  contact: ContactTagRow,
  nextTags: string[]
): Promise<boolean> {
  let query = db
    .from("contacts")
    .update({ tags: nextTags, updated_at: new Date().toISOString() })
    .eq("id", contactId)
    .eq("business_id", businessId);
  query = contact.updated_at
    ? query.eq("updated_at", contact.updated_at)
    : query.is("updated_at", null);
  const { data, error } = await query.select("id");
  if (error) throw new Error(`addCampaignContactTag: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

export async function addCampaignContactTag(
  db: SupabaseClient,
  input: { businessId: string; contactId: string; campaignId: string; tag: string }
): Promise<void> {
  for (let attempt = 0; attempt < TAG_WRITE_ATTEMPTS; attempt += 1) {
    const contact = await loadCampaignContact(db, input.businessId, input.contactId);
    if (!contact) return;
    const previousTags = contact.tags ?? [];
    if (previousTags.some((t) => t.trim().toLowerCase() === input.tag.toLowerCase())) return;
    if (normalizeContactTags(previousTags).length >= MAX_CONTACT_TAGS) {
      logger.warn("campaign tag skipped, contact is at the tag cap", {
        contactId: input.contactId,
        campaignId: input.campaignId
      });
      return;
    }
    const nextTags = normalizeContactTags([...previousTags, input.tag]);
    const won = await writeTagIfUnchanged(db, input.businessId, input.contactId, contact, nextTags);
    if (!won) continue;
    await fireTagChangeEvents(input.businessId, {
      canonicalE164: contact.customer_e164,
      aliasE164s: contact.alias_e164s ?? [],
      previousTags,
      nextTags
    });
    return;
  }
  throw new Error("addCampaignContactTag: tag write lost a concurrent edit");
}
