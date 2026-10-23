/**
 * Prospecting, suppression, the one path that must never half-succeed.
 *
 * A person who asks to stop hearing from us has to be stopped on BOTH axes,
 * because outreach and campaigns read different tables: the ledger row is what
 * stops any further outreach mail (and keeps the domain out of discovery), and
 * the contact row's marketing stamp is what keeps them out of every future
 * campaign audience. Stamping only the first would let a later campaign reach
 * someone who already opted out.
 *
 * Both writes are idempotent, and the contact stamp is best-effort: a prospect
 * is often not a contact at all (the outreach flow files them only when a phone
 * number is known), so a missing contact is the normal case rather than a
 * failure.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { normalizeContactTags } from "@/lib/customer-memory/types";
import { getProspect, patchProspect } from "./db";

const UNSUBSCRIBED_TAG = "Unsubscribed";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/**
 * Retire a prospect at their own request. `reason` distinguishes a clicked
 * unsubscribe link from a reply that asked us to stop, because both arrive and
 * the owner should be able to tell them apart.
 */
export async function suppressProspect(
  businessId: string,
  prospectId: string,
  client?: SupabaseClient,
  reason = "unsubscribed via link"
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const prospect = await getProspect(businessId, prospectId, db);
  // Nothing to stamp, and deliberately no error: the response to an
  // unsubscribe must not reveal whether the row exists.
  if (!prospect) return;
  await patchProspect(
    businessId,
    prospectId,
    {
      status: "unsubscribed",
      status_detail: reason,
      // The follow-up query treats a null replied_at as silence. A click on
      // the unsubscribe link used to leave that null, so keep the stamp the
      // reply path already writes, and set it here when the link got there
      // first. An existing reply time stays: the click is not a new reply.
      replied_at: prospect.replied_at ?? new Date().toISOString()
    },
    db
  );
  if (prospect.email) await suppressContactByEmail(businessId, prospect.email, db);
}

/**
 * Stamp the marketing opt-out on any contact of this business holding the
 * address, so campaign audiences exclude them too. Best-effort by contract.
 *
 * Equality on a lowercased address, the same convention the rest of the
 * codebase uses for contact lookups. ILIKE would read an underscore in the
 * local part as a wildcard and could suppress somebody else entirely.
 */
export async function suppressContactByEmail(
  businessId: string,
  email: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  try {
    const normalized = email.trim().toLowerCase();
    const { error } = await db
      .from("contacts")
      .update({ marketing_unsubscribed_at: new Date().toISOString() })
      .eq("business_id", businessId)
      .eq("email", normalized)
      .is("marketing_unsubscribed_at", null);
    if (error) {
      logger.warn("outreach: contact marketing stamp failed", {
        businessId,
        error: error.message
      });
    }
    await tagUnsubscribedContacts(db, businessId, normalized);
  } catch (err) {
    // The ledger row is already unsubscribed. A throwing contact client
    // must not fail the unsubscribe link or the reply that asked to stop.
    logger.warn("outreach: contact marketing stamp failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Append the Unsubscribed tag on contacts holding this address. Best-effort,
 * same as the marketing stamp: a missing contact is normal, and a failed tag
 * write must not undo the ledger row that already stopped the mail.
 */
async function tagUnsubscribedContacts(
  db: SupabaseClient,
  businessId: string,
  email: string
): Promise<void> {
  try {
    const { data, error } = await db
      .from("contacts")
      .select("id, tags")
      .eq("business_id", businessId)
      .eq("email", email);
    if (error) {
      logger.warn("outreach: contact tag read failed", { businessId, error: error.message });
      return;
    }
    if (!Array.isArray(data)) return;
    for (const row of data as Array<{ id?: string; tags?: unknown }>) {
      if (!row.id) continue;
      const current = Array.isArray(row.tags)
        ? row.tags.filter((tag): tag is string => typeof tag === "string")
        : [];
      if (current.some((tag) => tag.toLowerCase() === UNSUBSCRIBED_TAG.toLowerCase())) continue;
      const tags = normalizeContactTags([...current, UNSUBSCRIBED_TAG]);
      const { error: writeError } = await db
        .from("contacts")
        .update({ tags })
        .eq("business_id", businessId)
        .eq("id", row.id);
      if (writeError) {
        logger.warn("outreach: contact tag write failed", {
          businessId,
          error: writeError.message
        });
      }
    }
  } catch (err) {
    logger.warn("outreach: contact tag write failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}
