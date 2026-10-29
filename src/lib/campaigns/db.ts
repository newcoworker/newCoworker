/**
 * Email campaigns, DB access.
 *
 * `email_campaigns` holds the campaign lifecycle (draft → scheduled →
 * sending → sent, or cancelled); `email_campaign_recipients` holds the
 * audience snapshot taken when sending starts. Both tables are
 * service-role-only (RLS on, no policies), every access flows through the
 * Next.js server after its own auth checks, matching business_documents.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { boardsFromStageRows, type AudienceBoard } from "./filter";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type EmailCampaignStatus = "draft" | "scheduled" | "sending" | "sent" | "cancelled";

export type EmailCampaignRow = {
  id: string;
  business_id: string;
  subject: string;
  body_md: string;
  audience_tag: string;
  /** Tag to leave OUT, applied after audience_tag. Blank = subtract nothing. */
  exclude_tag: string;
  /** False leaves out contacts at or past the won stage. */
  include_closed: boolean;
  status: EmailCampaignStatus;
  send_at: string | null;
  started_at: string | null;
  /** When the audience snapshot landed; null = promotion crashed pre-snapshot. */
  snapshotted_at: string | null;
  completed_at: string | null;
  recipients_total: number;
  recipients_sent: number;
  recipients_failed: number;
  /** Suppressed after snapshotting (late one-click unsubscribes). */
  recipients_skipped: number;
  created_at: string;
  updated_at: string;
};

export type CampaignRecipientStatus = "pending" | "sent" | "failed" | "skipped";

export type CampaignRecipientRow = {
  id: string;
  campaign_id: string;
  business_id: string;
  contact_id: string;
  email: string;
  status: CampaignRecipientStatus;
  error_detail: string | null;
  sent_at: string | null;
  /**
   * Resend's message id for this send. Null until the sweep stamps it,
   * and null when Resend returned no id.
   */
  provider_message_id: string | null;
  /** First open receipt. Engagement, not a delivery status. */
  opened_at: string | null;
  /** First click receipt. Engagement, not a delivery status. */
  clicked_at: string | null;
  /** Short code for the first-party open pixel. Null until the send embeds one. */
  open_code: string | null;
  created_at: string;
};

/** Per-campaign audience cap, abuse-safety, not a product tier. */
export const CAMPAIGN_MAX_RECIPIENTS = 2000;

export type CampaignEngagementCounts = { opened: number; clicked: number };

/**
 * Opened and clicked recipient totals per campaign. One database call,
 * so the dashboard list does not page through every recipient row.
 */
export async function listCampaignEngagementCounts(
  businessId: string,
  client?: SupabaseClient
): Promise<Map<string, CampaignEngagementCounts>> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db.rpc("campaign_engagement_counts", {
    p_business_id: businessId
  });
  if (error) throw new Error(`listCampaignEngagementCounts: ${error.message}`);
  const counts = new Map<string, CampaignEngagementCounts>();
  for (const row of (data ?? []) as Array<{
    campaign_id: string;
    opened: number | string;
    clicked: number | string;
  }>) {
    counts.set(row.campaign_id, {
      opened: Number(row.opened) || 0,
      clicked: Number(row.clicked) || 0
    });
  }
  return counts;
}

export async function listEmailCampaigns(
  businessId: string,
  client?: SupabaseClient
): Promise<EmailCampaignRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("email_campaigns")
    .select()
    .eq("business_id", businessId)
    .order("created_at", { ascending: false });
  if (error) throw new Error(`listEmailCampaigns: ${error.message}`);
  return (data ?? []) as EmailCampaignRow[];
}

export async function getEmailCampaign(
  businessId: string,
  campaignId: string,
  client?: SupabaseClient
): Promise<EmailCampaignRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("email_campaigns")
    .select()
    .eq("business_id", businessId)
    .eq("id", campaignId)
    .maybeSingle();
  if (error) throw new Error(`getEmailCampaign: ${error.message}`);
  return (data as EmailCampaignRow | null) ?? null;
}

export async function insertEmailCampaign(
  // The two subtractions are OPTIONAL on insert: both columns carry a DB
  // default (blank tag, closed customers excluded), so a caller that does not
  // care gets the safe reading without having to spell it out.
  row: Pick<EmailCampaignRow, "business_id" | "subject" | "body_md" | "audience_tag"> &
    Partial<Pick<EmailCampaignRow, "exclude_tag" | "include_closed">> &
    Partial<Pick<EmailCampaignRow, "status" | "send_at">>,
  client?: SupabaseClient
): Promise<EmailCampaignRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("email_campaigns")
    .insert({ ...row })
    .select()
    .single();
  if (error) throw new Error(`insertEmailCampaign: ${error.message}`);
  return data as EmailCampaignRow;
}

export type EmailCampaignPatch = Partial<
  Pick<
    EmailCampaignRow,
    | "subject"
    | "body_md"
    | "audience_tag"
    | "exclude_tag"
    | "include_closed"
    | "status"
    | "send_at"
    | "started_at"
    | "snapshotted_at"
    | "completed_at"
    | "recipients_total"
    | "recipients_sent"
    | "recipients_failed"
    | "recipients_skipped"
  >
>;

export async function patchEmailCampaign(
  businessId: string,
  campaignId: string,
  patch: EmailCampaignPatch,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("email_campaigns")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("business_id", businessId)
    .eq("id", campaignId);
  if (error) throw new Error(`patchEmailCampaign: ${error.message}`);
}

/**
 * Guarded lifecycle transition: applies `patch` only while the campaign is
 * still in `fromStatus`. Returns whether a row actually moved, the sweep's
 * scheduled→sending promotion and the owner's cancel both race through
 * here, and the loser must see "no rows" instead of clobbering.
 */
export async function transitionEmailCampaign(
  businessId: string,
  campaignId: string,
  fromStatus: EmailCampaignStatus,
  patch: EmailCampaignPatch,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("email_campaigns")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("business_id", businessId)
    .eq("id", campaignId)
    .eq("status", fromStatus)
    .select("id");
  if (error) throw new Error(`transitionEmailCampaign: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

/**
 * Delete a campaign, guarded so a row the sweep just promoted to
 * `sending` survives (deleting it would cascade-drop the recipient
 * snapshot mid-send). Returns whether a row was actually deleted.
 */
export async function deleteEmailCampaign(
  businessId: string,
  campaignId: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("email_campaigns")
    .delete()
    .eq("business_id", businessId)
    .eq("id", campaignId)
    .neq("status", "sending")
    .select("id");
  if (error) throw new Error(`deleteEmailCampaign: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

/**
 * Campaigns whose send time has passed, oldest first (sweep promotion).
 *
 * `businessId` scopes the scan to one tenant. A per-tenant VPS worker
 * passes its own BUSINESS_ID so its sweep never touches another tenant's
 * campaigns; the central sweep passes nothing (all businesses). Without
 * the filter, one tenant with 20+ due campaigns occupies the whole page
 * on every pass and starves every other tenant.
 */
export async function listDueScheduledCampaigns(
  nowIso: string,
  client?: SupabaseClient,
  businessId?: string | null
): Promise<EmailCampaignRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const base = db.from("email_campaigns").select().eq("status", "scheduled").lte("send_at", nowIso);
  // Conditional expression (not a bare `if` reassignment): v8 branch
  // coverage never attributes the fall-through of the bare-`if` form in
  // this function, which failed CI's 100% branch threshold even with
  // both directions tested. Both ternary arms execute in tests.
  const query = businessId ? base.eq("business_id", businessId) : base;
  const { data, error } = await query.order("send_at", { ascending: true }).limit(20);
  if (error) throw new Error(`listDueScheduledCampaigns: ${error.message}`);
  return (data ?? []) as EmailCampaignRow[];
}

/**
 * Campaigns mid-send (the sweep drains their pending recipients).
 * `businessId` scopes the scan to one tenant; see listDueScheduledCampaigns.
 */
export async function listSendingCampaigns(
  client?: SupabaseClient,
  businessId?: string | null
): Promise<EmailCampaignRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const base = db.from("email_campaigns").select().eq("status", "sending");
  // Conditional expression, not a bare-`if` reassignment: see
  // listDueScheduledCampaigns for why the `if` form breaks the branch
  // threshold here.
  const query = businessId ? base.eq("business_id", businessId) : base;
  const { data, error } = await query.order("started_at", { ascending: true }).limit(20);
  if (error) throw new Error(`listSendingCampaigns: ${error.message}`);
  return (data ?? []) as EmailCampaignRow[];
}

/**
 * Clear a campaign's UNSENT snapshot rows (sent/failed/skipped history is
 * kept). Called before re-snapshotting a still-scheduled campaign so a
 * prior partial snapshot can't leave stale pending rows, contacts who
 * unsubscribed or lost the audience tag since must not be drained later.
 */
export async function deletePendingRecipients(
  campaignId: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("email_campaign_recipients")
    .delete()
    .eq("campaign_id", campaignId)
    .eq("status", "pending");
  if (error) throw new Error(`deletePendingRecipients: ${error.message}`);
}

/** Insert the audience snapshot (idempotent per contact via the unique key). */
export async function insertCampaignRecipients(
  rows: Array<Pick<CampaignRecipientRow, "campaign_id" | "business_id" | "contact_id" | "email">>,
  client?: SupabaseClient
): Promise<void> {
  if (rows.length === 0) return;
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("email_campaign_recipients")
    .upsert(rows, { onConflict: "campaign_id,contact_id", ignoreDuplicates: true });
  if (error) throw new Error(`insertCampaignRecipients: ${error.message}`);
}

/** The next batch of unsent recipients for a campaign. */
export async function listPendingRecipients(
  campaignId: string,
  limit: number,
  client?: SupabaseClient
): Promise<CampaignRecipientRow[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("email_campaign_recipients")
    .select()
    .eq("campaign_id", campaignId)
    .eq("status", "pending")
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) throw new Error(`listPendingRecipients: ${error.message}`);
  return (data ?? []) as CampaignRecipientRow[];
}

/**
 * Atomically claim a pending recipient by optimistically marking it sent
 * (conditional on `status = 'pending'`). Returns whether THIS caller won
 * the claim, overlapping sweeps and post-crash retries lose cleanly, so a
 * recipient can never receive the campaign twice. The at-most-once bias is
 * deliberate for marketing mail: a duplicate is a spam complaint, a rare
 * crash-window loss is harmless.
 */
export async function claimRecipient(
  recipientId: string,
  client?: SupabaseClient
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("email_campaign_recipients")
    .update({ status: "sent", sent_at: new Date().toISOString() })
    .eq("id", recipientId)
    .eq("status", "pending")
    .select("id");
  if (error) throw new Error(`claimRecipient: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

/**
 * Record Resend's message id on a recipient whose send was accepted.
 * Read the updated row back. A write that matches nothing comes back
 * with no error, so an empty result fails here instead of looking saved.
 * The caller logs a stamp failure without downgrading the recipient:
 * the mail already went out.
 */
export async function stampRecipientProviderMessageId(
  recipientId: string,
  providerMessageId: string,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("email_campaign_recipients")
    .update({ provider_message_id: providerMessageId })
    .eq("id", recipientId)
    .select("id");
  if (error) throw new Error(`stampRecipientProviderMessageId: ${error.message}`);
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(`stampRecipientProviderMessageId: no row for ${recipientId}`);
  }
}

/** Outcome stamp for one recipient (downgrades a claimed row on failure/skip). */
export async function markRecipient(
  recipientId: string,
  status: "sent" | "failed" | "skipped",
  errorDetail: string | null,
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const { error } = await db
    .from("email_campaign_recipients")
    .update({
      status,
      error_detail: errorDetail,
      sent_at: status === "sent" ? new Date().toISOString() : null
    })
    .eq("id", recipientId);
  if (error) throw new Error(`markRecipient: ${error.message}`);
}

/**
 * Skip every still-pending recipient for a campaign (status-guarded so a
 * concurrent claim/send cannot be overwritten to skipped).
 */
export async function skipAllPendingRecipients(
  campaignId: string,
  errorDetail: string,
  client?: SupabaseClient
): Promise<number> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("email_campaign_recipients")
    .update({
      status: "skipped",
      error_detail: errorDetail,
      sent_at: null
    })
    .eq("campaign_id", campaignId)
    .eq("status", "pending")
    .select("id");
  if (error) throw new Error(`skipAllPendingRecipients: ${error.message}`);
  return Array.isArray(data) ? data.length : 0;
}

/**
 * Convergent counters: derive sent/failed from the recipient rows instead
 * of read-modify-write increments on the campaign row (which drift under
 * concurrent sweeps).
 */
export async function countRecipientsByStatus(
  campaignId: string,
  status: CampaignRecipientStatus,
  client?: SupabaseClient
): Promise<number> {
  const db = client ?? (await createSupabaseServiceClient());
  const { count, error } = await db
    .from("email_campaign_recipients")
    .select("id", { count: "exact", head: true })
    .eq("campaign_id", campaignId)
    .eq("status", status);
  if (error) throw new Error(`countRecipientsByStatus: ${error.message}`);
  return count ?? 0;
}

/**
 * The business's pipeline boards, for the campaign audience's
 * closed-customer rule. One indexed select, and the fast path for the many
 * tenants with no board is an empty array.
 *
 * A read error answers "no boards", so the closed rule cannot apply and the
 * audience is the tag rules alone. That is fail-OPEN on purpose, and
 * deliberately the opposite of the outreach nudge's posture, because the
 * stakes invert. There, silence decides whether a machine mails a stranger,
 * so uncertainty must suppress. Here an owner wrote the mail, chose the
 * audience and read the recipient count, and quietly mailing FEWER people
 * than the preview promised would break the approval that count represents.
 */
export async function listCampaignAudienceBoards(
  businessId: string,
  client?: SupabaseClient
): Promise<AudienceBoard[]> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("pipeline_stages")
    .select("id, pipeline_id, name, position")
    .eq("business_id", businessId)
    .order("position", { ascending: true });
  if (error) return [];
  return boardsFromStageRows(
    (data ?? []) as Array<{
      id: string;
      pipeline_id: string;
      name: string;
      position: number;
    }>
  );
}
