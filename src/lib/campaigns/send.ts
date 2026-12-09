/**
 * Email campaigns, the sending engine behind the per-minute
 * email-campaign-sweep (pg_cron → Edge → /api/internal/email-campaign-sweep
 * → here).
 *
 * One pass:
 *   1. Promote due scheduled campaigns to `sending` (guarded transition,
 *      an owner cancel racing the promotion wins cleanly) and snapshot
 *      their audience into email_campaign_recipients: customer contacts
 *      with an email, not marketing-unsubscribed, carrying the audience
 *      tag when one is set. The snapshot is capped and idempotent.
 *   2. Drain each sending campaign's pending recipients in a bounded batch
 *      via Resend, FROM the tenant's AI mailbox address, with the RFC 8058
 *      one-click unsubscribe headers + footer pointing at the per-contact
 *      marketing unsubscribe URL. Reply-To is the owner's email so replies
 *      reach a human. The Resend message id is stamped on the recipient
 *      row so a later open or click can find it.
 *   3. A campaign with no pending recipients left completes to `sent`.
 *
 * Compliance is structural: suppressed contacts are never snapshotted, and
 * every mail carries a working one-click unsubscribe for the CUSTOMER
 * (distinct from the owner-notification unsubscribe).
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { sendOwnerEmail } from "@/lib/email/client";
import { buildBrandedEmailHtml } from "@/lib/email/branded-html";
import { ensureTenantMailbox, tenantMailboxAddress } from "@/lib/email/tenant-mailbox";
import { getBusiness } from "@/lib/db/businesses";
import {
  MARKETING_AUTOMATION_UPGRADE_MESSAGE,
  marketingAutomationAllowedForTier
} from "@/lib/plans/marketing-automation";
import { logger } from "@/lib/logger";
import {
  CAMPAIGN_MAX_RECIPIENTS,
  listCampaignAudienceBoards,
  claimRecipient,
  countRecipientsByStatus,
  deletePendingRecipients,
  insertCampaignRecipients,
  listDueScheduledCampaigns,
  listPendingRecipients,
  listSendingCampaigns,
  markRecipient,
  patchEmailCampaign,
  stampRecipientProviderMessageId,
  skipAllPendingRecipients,
  transitionEmailCampaign,
  type CampaignRecipientRow,
  type EmailCampaignRow
} from "./db";
import { selectCampaignAudience } from "./filter";
import { tagsHaveDncTag } from "../../../supabase/functions/_shared/do_not_contact";
import { campaignBodyBlocks, trackCampaignLinks } from "./links";
import { appendCampaignOpenPixel, assignCampaignOpenCode, campaignOpenPixelUrl } from "./opens";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Sends per campaign per sweep pass, the pace lever. */
export const CAMPAIGN_BATCH_PER_SWEEP = 50;

/* c8 ignore next 2 -- key presence is environment wiring */
const signingSecret = (): string =>
  process.env.INTEGRATIONS_ENCRYPTION_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";

/**
 * Per-contact unsubscribe token: HMAC over business + contact ids so a
 * link can only unsubscribe the person it was minted for.
 */
export function marketingUnsubscribeToken(businessId: string, contactId: string): string {
  return createHmac("sha256", signingSecret())
    .update(`marketing-unsub:${businessId}:${contactId}`)
    .digest("hex")
    .slice(0, 32);
}

/** Constant-time token check. */
export function verifyMarketingUnsubscribeToken(
  businessId: string,
  contactId: string,
  token: string
): boolean {
  const expected = marketingUnsubscribeToken(businessId, contactId);
  const a = Buffer.from(expected);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function buildMarketingUnsubscribeUrl(
  appUrl: string,
  businessId: string,
  contactId: string
): string {
  const base = appUrl.replace(/\/+$/, "");
  const token = marketingUnsubscribeToken(businessId, contactId);
  return `${base}/api/marketing/unsubscribe?bid=${encodeURIComponent(businessId)}&c=${encodeURIComponent(contactId)}&t=${token}`;
}

export type CampaignSweepResult = {
  promoted: number;
  sent: number;
  failed: number;
  completed: number;
  errors: Array<{ campaignId: string; message: string }>;
};

export type CampaignSweepDeps = {
  client?: SupabaseClient;
  sendEmail?: typeof sendOwnerEmail;
  now?: () => Date;
  /**
   * Scope the sweep to one tenant. A per-tenant VPS worker passes its own
   * BUSINESS_ID; the central sweep omits it (all businesses). See
   * listDueScheduledCampaigns in ./db.
   */
  businessId?: string | null;
};

/** Directory scan bound for the audience snapshot (pre-tag-filter). */
export const CAMPAIGN_AUDIENCE_SCAN_LIMIT = 5000;

/**
 * Snapshot the audience for a due campaign. The tag filter runs in JS,
 * case-insensitively, because contact-tag normalization preserves the
 * owner's original casing, a campaign targeting "vip" must reach a
 * contact tagged "VIP".
 */
async function snapshotRecipients(
  db: SupabaseClient,
  campaign: EmailCampaignRow
): Promise<number> {
  // Deterministic oldest-first ordering: without an ORDER BY the limit
  // returns an arbitrary subset, so a big directory could silently omit a
  // different set of eligible customers every campaign.
  const { data, error } = await db
    .from("contacts")
    .select("id, email, tags, do_not_contact")
    .eq("business_id", campaign.business_id)
    .eq("type", "customer")
    .not("email", "is", null)
    .is("marketing_unsubscribed_at", null)
    .order("created_at", { ascending: true })
    .limit(CAMPAIGN_AUDIENCE_SCAN_LIMIT);
  if (error) throw new Error(`snapshotRecipients: ${error.message}`);
  const emailable = (
    (
      data as Array<{
        id: string;
        email: string | null;
        tags: string[] | null;
        do_not_contact?: boolean | null;
      }> | null
    ) ?? []
  ).filter(
    (c): c is { id: string; email: string; tags: string[] | null } =>
      Boolean(c.email && c.email.includes("@")) &&
      c.do_not_contact !== true &&
      !tagsHaveDncTag(c.tags)
  );
  // The audience rules and the de-dupe are the SHARED implementation the
  // composer previewed, so what goes out is the count the owner approved.
  const rows = selectCampaignAudience(emailable, {
    audienceTag: campaign.audience_tag,
    excludeTag: campaign.exclude_tag,
    includeClosed: campaign.include_closed,
    boards: await listCampaignAudienceBoards(campaign.business_id, db)
  })
    .slice(0, CAMPAIGN_MAX_RECIPIENTS)
    .map((c) => ({
      campaign_id: campaign.id,
      business_id: campaign.business_id,
      contact_id: c.id,
      email: c.email.trim()
    }));
  // Clear any UNSENT rows from an earlier partial snapshot first, so stale
  // pendings for since-unsubscribed / since-untagged contacts never survive
  // into the send. Only the claim winner (or a snapshot retry on a campaign
  // whose snapshot never landed) reaches this, an overlapping sweep loses
  // the guarded transition before it could touch a live queue.
  await deletePendingRecipients(campaign.id, db);
  await insertCampaignRecipients(rows, db);
  return rows.length;
}

/**
 * Contacts in this batch suppressed AFTER the snapshot (late one-click
 * unsubscribes, or a flag or DNC tag set after the snapshot). Fails open on
 * a lookup error, the snapshot already filtered, this is the last-mile
 * re-check.
 */
async function suppressedContactIds(
  db: SupabaseClient,
  recipients: CampaignRecipientRow[]
): Promise<{ unsubscribed: Set<string>; doNotContact: Set<string> }> {
  const ids = recipients.map((r) => r.contact_id);
  // Two reads: the unsubscribed re-check keeps its SQL filter (the shape
  // the existing tests pin), and the DNC half reads flag + tags, which
  // cannot be filtered in SQL. A tag-only contact lands in doNotContact
  // even when the same row also answers the unsubscribed read; the caller
  // checks DNC first so the skip reason names the tag.
  const [unsub, dnc] = await Promise.all([
    db
      .from("contacts")
      .select("id")
      .in("id", ids)
      .not("marketing_unsubscribed_at", "is", null),
    db.from("contacts").select("id, do_not_contact, tags").in("id", ids)
  ]);
  if (unsub.error) throw new Error(`suppressedContactIds: ${unsub.error.message}`);
  if (dnc.error) throw new Error(`suppressedContactIds: ${dnc.error.message}`);
  return {
    unsubscribed: new Set(
      ((unsub.data as Array<{ id: string }> | null) ?? []).map((r) => r.id)
    ),
    doNotContact: new Set(
      (
        (dnc.data as Array<{
          id: string;
          do_not_contact?: boolean | null;
          tags?: string[] | null;
        }> | null) ?? []
      )
        .filter((r) => r.do_not_contact === true || tagsHaveDncTag(r.tags))
        .map((r) => r.id)
    )
  };
}

/** Derive the campaign's outcome counters from its recipient rows. */
async function deriveCounters(
  db: SupabaseClient,
  campaignId: string
): Promise<{ recipients_sent: number; recipients_failed: number; recipients_skipped: number }> {
  const [sent, failed, skipped] = await Promise.all([
    countRecipientsByStatus(campaignId, "sent", db),
    countRecipientsByStatus(campaignId, "failed", db),
    countRecipientsByStatus(campaignId, "skipped", db)
  ]);
  return { recipients_sent: sent, recipients_failed: failed, recipients_skipped: skipped };
}

/**
 * One sweep pass. Per-campaign errors are collected and the sweep
 * continues; every step is idempotent (guarded transitions, snapshot
 * upsert, per-recipient stamps) so the next minute converges.
 */
export async function processCampaignSweep(
  deps: CampaignSweepDeps = {}
): Promise<CampaignSweepResult> {
  /* c8 ignore start -- production defaults; tests inject */
  const db = deps.client ?? (await createSupabaseServiceClient());
  const sendEmail = deps.sendEmail ?? sendOwnerEmail;
  /* c8 ignore stop */
  const now = (deps.now ?? (() => new Date()))();
  const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
  const apiKey = process.env.RESEND_API_KEY ?? "";

  const result: CampaignSweepResult = { promoted: 0, sent: 0, failed: 0, completed: 0, errors: [] };

  // 1) CLAIM-FIRST promotion: the guarded scheduled→sending transition is
  //    the single-writer lock, exactly one sweep (and never a racing
  //    cancel loser) proceeds to snapshot, so an overlapping sweep working
  //    from a stale due-list can never touch a live campaign's recipient
  //    rows. Only the claim winner snapshots, then stamps snapshotted_at +
  //    recipients_total. A snapshot failure AFTER the claim leaves
  //    snapshotted_at NULL, the drain phase below retries the snapshot
  //    (idempotent) instead of completing the campaign empty.
  const businessId = deps.businessId ?? null;
  const due = await listDueScheduledCampaigns(now.toISOString(), db, businessId);
  for (const campaign of due) {
    try {
      // A null lookup is a transient blip (getBusiness collapses errors to
      // null): leave the row for the next pass. Only a KNOWN Starter tier
      // may unschedule, or a blip would silently unschedule a paying tenant.
      const business = await getBusiness(campaign.business_id, db);
      if (!business) continue;
      if (!marketingAutomationAllowedForTier(business.tier)) {
        // Downgrade-safe, and head-of-line-safe. listDueScheduledCampaigns
        // is `.lte(send_at, now) ORDER BY send_at LIMIT 20` with no lower
        // bound, so a row left `scheduled` here stayed permanently due: one
        // downgraded tenant with 20+ past-due campaigns occupied the whole
        // page on every pass and starved every other tenant. It also
        // detonated months-stale content within a minute of an upgrade.
        // Unschedule instead: back to draft with send_at cleared, so
        // re-sending after an upgrade is a deliberate act.
        const unscheduled = await transitionEmailCampaign(
          campaign.business_id,
          campaign.id,
          "scheduled",
          { status: "draft", send_at: null },
          db
        );
        if (unscheduled) {
          logger.info("email-campaign-sweep: unscheduled tier-blocked campaign", {
            campaignId: campaign.id,
            businessId: campaign.business_id
          });
        }
        continue;
      }

      const moved = await transitionEmailCampaign(
        campaign.business_id,
        campaign.id,
        "scheduled",
        { status: "sending", started_at: now.toISOString() },
        db
      );
      if (!moved) continue; // cancelled (or promoted) under us, their win
      result.promoted += 1;
      const total = await snapshotRecipients(db, campaign);
      await patchEmailCampaign(
        campaign.business_id,
        campaign.id,
        { snapshotted_at: now.toISOString(), recipients_total: total },
        db
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      result.errors.push({ campaignId: campaign.id, message });
      logger.warn("email-campaign-sweep: promotion failed; continuing", {
        campaignId: campaign.id,
        error: message
      });
    }
  }

  // 2) Drain each sending campaign's pending recipients in a bounded batch.
  const sending = await listSendingCampaigns(db, businessId);
  for (const campaign of sending) {
    try {
      const business = await getBusiness(campaign.business_id, db);
      // Only abort when tier is known. A null lookup is a transient DB blip
      // (getBusiness collapses errors to null), leave the campaign for the
      // next pass instead of skipping recipients / closing as sent.
      if (!business) continue;
      if (!marketingAutomationAllowedForTier(business.tier)) {
        // Mid-send downgrade: status-guarded skip of leftover pending rows,
        // then close so the campaign cannot sit in `sending` forever.
        await skipAllPendingRecipients(
          campaign.id,
          MARKETING_AUTOMATION_UPGRADE_MESSAGE,
          db
        );
        const completed = await transitionEmailCampaign(
          campaign.business_id,
          campaign.id,
          "sending",
          {
            status: "sent",
            completed_at: now.toISOString(),
            ...(await deriveCounters(db, campaign.id))
          },
          db
        );
        if (completed) result.completed += 1;
        continue;
      }

      // A `sending` campaign without a landed snapshot crashed between its
      // claim and the snapshot, retry the (idempotent) snapshot now so
      // the empty-pending check below can never complete it unsent.
      if (!campaign.snapshotted_at) {
        const total = await snapshotRecipients(db, campaign);
        await patchEmailCampaign(
          campaign.business_id,
          campaign.id,
          { snapshotted_at: now.toISOString(), recipients_total: total },
          db
        );
      }
      const batch = await listPendingRecipients(campaign.id, CAMPAIGN_BATCH_PER_SWEEP, db);
      if (batch.length === 0) {
        // Completion carries freshly derived counters, a prior batch that
        // crashed between sending and its counter patch must not close the
        // campaign with stale zeros. Counted only when the guarded
        // transition actually moved the row (a racing sweep's completion
        // is theirs to report).
        const completed = await transitionEmailCampaign(
          campaign.business_id,
          campaign.id,
          "sending",
          {
            status: "sent",
            completed_at: now.toISOString(),
            ...(await deriveCounters(db, campaign.id))
          },
          db
        );
        if (completed) result.completed += 1;
        continue;
      }

      const mailbox = await ensureTenantMailbox(campaign.business_id, db);
      const fromAddress = tenantMailboxAddress(mailbox.local_part);
      const businessName = business?.name?.trim() || "New Coworker";
      const from = `${businessName.replace(/[<>"]/g, "")} <${fromAddress}>`;
      const replyTo = business?.owner_email?.trim() || undefined;

      // Last-mile suppression re-check: a one-click unsubscribe AFTER the
      // snapshot must stop the remaining batches, not just future campaigns.
      const suppressed = await suppressedContactIds(db, batch);

      for (const recipient of batch) {
        // Atomic claim (pending → sent) BEFORE the send: an overlapping
        // sweep or post-crash retry loses the claim and skips, so nobody
        // gets the campaign twice. A send failure downgrades the claim.
        const claimed = await claimRecipient(recipient.id, db);
        if (!claimed) continue;
        if (suppressed.doNotContact.has(recipient.contact_id)) {
          await markRecipient(recipient.id, "skipped", "do_not_contact", db);
          continue;
        }
        if (suppressed.unsubscribed.has(recipient.contact_id)) {
          await markRecipient(recipient.id, "skipped", "unsubscribed after scheduling", db);
          continue;
        }
        const unsubscribeUrl = buildMarketingUnsubscribeUrl(
          appUrl,
          campaign.business_id,
          recipient.contact_id
        );
        try {
          // Per-recipient short links. A tracking failure leaves the
          // owner's URLs in place and the send still goes out.
          const tracked = await trackCampaignLinks({
            db,
            baseUrl: appUrl,
            businessId: campaign.business_id,
            campaignId: campaign.id,
            recipientId: recipient.id,
            contactId: recipient.contact_id,
            text: campaign.body_md,
            unsubscribeUrl
          });
          const openCode = await assignCampaignOpenCode(db, recipient.id);
          const html = appendCampaignOpenPixel(
            buildBrandedEmailHtml({
              siteUrl: appUrl,
              documentTitle: campaign.subject,
              heading: campaign.subject,
              bodyBlocks: campaignBodyBlocks(campaign.body_md, tracked.replacements),
              unsubscribeUrl,
              recipientEmail: recipient.email,
              // Campaign mail goes out under the TENANT's identity (coworker
              // mailbox From), never show the platform team signature here.
              platformSignature: false
            }),
            openCode ? campaignOpenPixelUrl(appUrl, openCode) : null
          );
          const providerMessageId = await sendEmail(apiKey, recipient.email, campaign.subject, {
            text: tracked.text,
            html,
            from,
            unsubscribeUrl,
            ...(replyTo ? { replyTo } : {})
          });
          // The mail is already accepted. A missing id, or a stamp that
          // fails, must not downgrade the recipient to failed: that would
          // count a delivered send as a failure and never retry it (failed
          // is terminal). Log the miss so the id can be backfilled.
          if (providerMessageId) {
            try {
              await stampRecipientProviderMessageId(recipient.id, providerMessageId, db);
            } catch (stampErr) {
              const stampMessage = stampErr instanceof Error ? stampErr.message : String(stampErr);
              result.errors.push({
                campaignId: campaign.id,
                message: `recipient ${recipient.id} sent but provider message id was not saved: ${stampMessage}`
              });
              logger.warn("email-campaign-sweep: provider message id stamp failed", {
                campaignId: campaign.id,
                recipientId: recipient.id,
                providerMessageId,
                error: stampMessage
              });
            }
          }
          result.sent += 1;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // The downgrade must never be skipped by its own failure, a
          // claimed row left `sent` would read as delivered and never
          // retry. If even the downgrade write fails, record it loudly.
          try {
            await markRecipient(recipient.id, "failed", message.slice(0, 300), db);
          } catch (markErr) {
            const markMessage = markErr instanceof Error ? markErr.message : String(markErr);
            result.errors.push({
              campaignId: campaign.id,
              message: `recipient ${recipient.id} failed to send AND to downgrade (may read as sent): ${markMessage}`
            });
            logger.error("email-campaign-sweep: failed-send downgrade failed", {
              campaignId: campaign.id,
              recipientId: recipient.id,
              sendError: message,
              markError: markMessage
            });
          }
          result.failed += 1;
        }
      }
      // Convergent counters derived from the recipient rows, immune to
      // concurrent-sweep read-modify-write drift.
      await patchEmailCampaign(
        campaign.business_id,
        campaign.id,
        await deriveCounters(db, campaign.id),
        db
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      result.errors.push({ campaignId: campaign.id, message });
      logger.warn("email-campaign-sweep: campaign batch failed; continuing", {
        campaignId: campaign.id,
        error: message
      });
    }
  }

  return result;
}
