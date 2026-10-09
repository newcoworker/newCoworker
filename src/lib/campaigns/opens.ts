/**
 * Per-recipient open pixel for campaign email.
 *
 * The sweep stores a short code on the recipient and appends
 * `<app>/o/<code>` as a 1x1 image. The public route always returns that
 * image. The first human GET stamps `opened_at` and adds
 * `campaign:<short id>:opened`. Preview-scanner user agents and HEAD
 * requests do not count, the same rule as the click redirect, so a
 * security prefetch does not text the contact. A failed write still
 * returns the image.
 *
 * Opens stay approximate: some mail apps fetch images before the person
 * reads the message. This does not use the email provider's open
 * tracking.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { escapeAttr } from "@/lib/email/branded-html";
import { addCampaignContactTag, campaignEngagementTag } from "@/lib/campaigns/engagement-tag";
import { isLinkPreviewBot } from "@/lib/sms/link-preview-bots";
import { logger } from "@/lib/logger";
import { generateShortCode, type RandomBytes } from "../../../supabase/functions/_shared/sms_short_links";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const CODE_RE = /^[a-z0-9]{8}$/;
const UNIQUE_VIOLATION = "23505";
const MAX_CODE_ATTEMPTS = 3;

/** 1x1 transparent GIF. Stable bytes so every response is the same image. */
export const CAMPAIGN_OPEN_GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64"
);

type OpenRecipient = {
  id: string;
  campaign_id: string;
  contact_id: string;
  business_id: string;
};

function campaignOpenedTag(campaignId: string): string {
  return campaignEngagementTag(campaignId, "opened");
}

export function campaignOpenPixelUrl(baseUrl: string, code: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/o/${code}`;
}

/** Insert the pixel before `</body>`. No URL leaves the HTML unchanged. */
export function appendCampaignOpenPixel(html: string, pixelUrl: string | null): string {
  if (!pixelUrl) return html;
  const img = `<img src="${escapeAttr(pixelUrl)}" width="1" height="1" alt="" style="display:block;border:0;outline:none;height:1px;width:1px;">`;
  const marker = "</body>";
  const at = html.lastIndexOf(marker);
  if (at < 0) return `${html}${img}`;
  return `${html.slice(0, at)}${img}${html.slice(at)}`;
}

async function readOpenCode(db: SupabaseClient, recipientId: string): Promise<string | null> {
  const { data, error } = await db
    .from("email_campaign_recipients")
    .select("open_code")
    .eq("id", recipientId)
    .maybeSingle();
  if (error || !data) return null;
  const code = (data as { open_code: string | null }).open_code;
  return code && CODE_RE.test(code) ? code : null;
}

/**
 * Store a fresh code, or reuse one already on the row. Any failure
 * returns null so the send goes out without a pixel.
 */
export async function assignCampaignOpenCode(
  db: SupabaseClient,
  recipientId: string,
  randomBytes?: RandomBytes
): Promise<string | null> {
  for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt += 1) {
    const code = generateShortCode(randomBytes);
    try {
      const { data, error } = await db
        .from("email_campaign_recipients")
        .update({ open_code: code })
        .eq("id", recipientId)
        .is("open_code", null)
        .select("id");
      if (!error && Array.isArray(data) && data.length > 0) return code;
      const dbError = error as { message: string; code?: string } | null;
      if (dbError?.code === UNIQUE_VIOLATION) continue;
      if (dbError) {
        logger.warn("campaign open code was not saved", { recipientId, error: dbError.message });
        return null;
      }
      return await readOpenCode(db, recipientId);
    } catch (err) {
      logger.warn("campaign open code was not saved", {
        recipientId,
        error: err instanceof Error ? err.message : String(err)
      });
      return null;
    }
  }
  return null;
}

async function clearCampaignOpenStamp(db: SupabaseClient, recipientId: string): Promise<void> {
  const { data, error } = await db
    .from("email_campaign_recipients")
    .update({ opened_at: null })
    .eq("id", recipientId)
    .select("id");
  if (error) throw new Error(`clearCampaignOpenStamp: ${error.message}`);
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(`clearCampaignOpenStamp: no row for ${recipientId}`);
  }
}

async function recordCampaignOpen(db: SupabaseClient, row: OpenRecipient): Promise<void> {
  const { data, error } = await db
    .from("email_campaign_recipients")
    .update({ opened_at: new Date().toISOString() })
    .eq("id", row.id)
    .is("opened_at", null)
    .select("id");
  if (error) throw new Error(`recordCampaignOpen: ${error.message}`);
  if (!Array.isArray(data) || data.length === 0) return;
  try {
    await addCampaignContactTag(db, {
      businessId: row.business_id,
      contactId: row.contact_id,
      campaignId: row.campaign_id,
      tag: campaignOpenedTag(row.campaign_id)
    });
  } catch (err) {
    try {
      await clearCampaignOpenStamp(db, row.id);
    } catch (clearErr) {
      logger.warn("campaign open tag failed and the stamp could not be cleared", {
        recipientId: row.id,
        error: clearErr instanceof Error ? clearErr.message : String(clearErr)
      });
    }
    throw err;
  }
}

/**
 * Count a human GET. Never throws: the route returns the GIF either way.
 * Unknown codes, bots, and HEAD requests are a no-op.
 */
export async function recordCampaignOpenBeacon(
  db: SupabaseClient,
  input: { code: string; method: string; userAgent: string | null }
): Promise<void> {
  try {
    if (!CODE_RE.test(input.code)) return;
    const { data, error } = await db
      .from("email_campaign_recipients")
      .select("id, campaign_id, contact_id, business_id")
      .eq("open_code", input.code)
      .maybeSingle();
    if (error) {
      logger.warn("campaign open lookup failed", { code: input.code, error: error.message });
      return;
    }
    const row = (data as OpenRecipient | null) ?? null;
    if (!row) return;
    if (input.method === "HEAD" || isLinkPreviewBot(input.userAgent)) return;
    await recordCampaignOpen(db, row);
  } catch (err) {
    logger.warn("campaign open was not recorded", {
      code: input.code,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}
