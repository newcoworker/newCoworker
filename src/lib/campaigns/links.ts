/**
 * Per-recipient click tracking for campaign email.
 *
 * The sweep rewrites each http(s) URL in the body to `<app>/c/<code>`,
 * one code per recipient so a click names the person. The public route
 * looks the code up, stamps `clicked_at` on the first human click, adds
 * `campaign:<short id>:clicked`, and redirects. A failed stamp never
 * blocks the redirect: the reader already asked to leave.
 *
 * Unsubscribe URLs are left alone. Preview-scanner user agents and HEAD
 * requests redirect without counting, the same rule as `/s/<code>`.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { escapeAttr, escapeHtml, type BrandedBodyBlock } from "@/lib/email/branded-html";
import { SITE_URL } from "@/lib/marketing/site-url";
import { MAX_CONTACT_TAGS, normalizeContactTags } from "@/lib/customer-memory/types";
import { fireTagChangeEvents } from "@/lib/contacts/edit-events";
import { isLinkPreviewBot } from "@/lib/sms/link-preview-bots";
import { logger } from "@/lib/logger";
import {
  generateShortCode,
  trimTrailingUrlPunctuation,
  type RandomBytes
} from "../../../supabase/functions/_shared/sms_short_links";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const CODE_RE = /^[a-z0-9]{8}$/;
const HTTP_URL_RE = /https?:\/\/[^\s<>"']+/gi;
const UNIQUE_VIOLATION = "23505";
const MAX_CODE_ATTEMPTS = 3;
const TAG_WRITE_ATTEMPTS = 3;

/** First 8 hex chars of the campaign id, so the tag fits the 40-char cap. */
function campaignShortId(campaignId: string): string {
  return campaignId.replace(/-/g, "").toLowerCase().slice(0, 8);
}

/** Tag a `tag_changed` flow selects to text someone who clicked. */
function campaignClickedTag(campaignId: string): string {
  return `campaign:${campaignShortId(campaignId)}:clicked`;
}

function campaignClickUrl(baseUrl: string, code: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/c/${code}`;
}

function isOwnClickLink(url: string, baseUrl: string): boolean {
  const strip = (value: string) =>
    value.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/+$/, "").toLowerCase();
  return strip(url).startsWith(`${strip(baseUrl)}/c/`);
}

/**
 * Distinct http(s) URLs in a campaign body, longest first.
 * The unsubscribe URL is never tracked. Our own `/c/` links are not
 * wrapped again.
 */
function extractCampaignUrls(
  text: string,
  unsubscribeUrl: string | null | undefined,
  baseUrl: string
): string[] {
  const skip = (unsubscribeUrl ?? "").trim();
  const seen = new Set<string>();
  for (const match of text.matchAll(HTTP_URL_RE)) {
    const url = trimTrailingUrlPunctuation(match[0]);
    if (url === skip) continue;
    if (isOwnClickLink(url, baseUrl)) continue;
    seen.add(url);
  }
  return [...seen].sort((a, b) => b.length - a.length);
}

/** Plain-text body with each tracked URL replaced by its short link. */
function rewriteCampaignText(text: string, replacements: ReadonlyMap<string, string>): string {
  let out = text;
  const urls = [...replacements.keys()].sort((a, b) => b.length - a.length);
  for (const url of urls) {
    out = out.split(url).join(replacements.get(url) as string);
  }
  return out;
}

/**
 * One paragraph as HTML. URLs in `replacements` become anchors whose href
 * is the short link and whose visible text is the original URL. Everything
 * else is escaped.
 */
function linkifyCampaignParagraph(
  paragraph: string,
  replacements: ReadonlyMap<string, string>
): string {
  const urls = [...replacements.keys()].sort((a, b) => b.length - a.length);
  let html = "";
  let rest = paragraph;
  while (rest.length > 0) {
    let earliest: { url: string; at: number } | null = null;
    for (const url of urls) {
      const at = rest.indexOf(url);
      if (at < 0) continue;
      if (
        earliest === null ||
        at < earliest.at ||
        (at === earliest.at && url.length > earliest.url.length)
      ) {
        earliest = { url, at };
      }
    }
    if (!earliest) {
      html += escapeHtml(rest).replace(/\n/g, "<br>");
      break;
    }
    html += escapeHtml(rest.slice(0, earliest.at)).replace(/\n/g, "<br>");
    const short = replacements.get(earliest.url) as string;
    html += `<a href="${escapeAttr(short)}" style="color:#2EC4B6;text-decoration:underline;">${escapeHtml(earliest.url)}</a>`;
    rest = rest.slice(earliest.at + earliest.url.length);
  }
  return html;
}

/** Body blocks for the branded HTML. Paragraphs with no tracked URL stay text. */
export function campaignBodyBlocks(
  body: string,
  replacements: ReadonlyMap<string, string>
): BrandedBodyBlock[] {
  return body
    .split(/\n\n+/)
    .filter(Boolean)
    .map((paragraph) => {
      const linked = [...replacements.keys()].some((url) => paragraph.includes(url));
      if (!linked) return { kind: "text" as const, text: paragraph };
      return { kind: "html" as const, html: linkifyCampaignParagraph(paragraph, replacements) };
    });
}

type CampaignLinkRewrite = {
  text: string;
  replacements: Map<string, string>;
};

type DbError = { message: string; code?: string } | null;

async function insertCampaignLink(
  db: SupabaseClient,
  row: {
    businessId: string;
    campaignId: string;
    recipientId: string;
    contactId: string;
    originalUrl: string;
  },
  randomBytes?: RandomBytes
): Promise<string | null> {
  for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt += 1) {
    const code = generateShortCode(randomBytes);
    try {
      const { data, error } = await db
        .from("email_campaign_links")
        .insert({
          business_id: row.businessId,
          campaign_id: row.campaignId,
          recipient_id: row.recipientId,
          contact_id: row.contactId,
          short_code: code,
          original_url: row.originalUrl
        })
        .select("id");
      if (!error && Array.isArray(data) && data.length > 0) return code;
      const dbError = error as DbError;
      // A unique short-code collision mints another code. Any other
      // outcome (a real write error, or a write that matched nothing)
      // leaves this URL untracked.
      if (!dbError || dbError.code !== UNIQUE_VIOLATION) return null;
    } catch (err) {
      logger.warn("campaign link insert threw, leaving the URL untracked", {
        error: err instanceof Error ? err.message : String(err)
      });
      return null;
    }
  }
  return null;
}

type TrackCampaignLinksInput = {
  db: SupabaseClient;
  baseUrl: string;
  businessId: string;
  campaignId: string;
  recipientId: string;
  contactId: string;
  text: string;
  unsubscribeUrl?: string | null;
  randomBytes?: RandomBytes;
};

/**
 * Mint one short link per URL and rewrite the plain-text body.
 * Any failure leaves that URL as the owner wrote it. Tracking must not
 * stop the send.
 */
export async function trackCampaignLinks(input: TrackCampaignLinksInput): Promise<CampaignLinkRewrite> {
  const baseUrl = input.baseUrl.trim();
  if (!baseUrl) return { text: input.text, replacements: new Map() };
  const urls = extractCampaignUrls(input.text, input.unsubscribeUrl, baseUrl);
  const replacements = new Map<string, string>();
  for (const url of urls) {
    const code = await insertCampaignLink(
      input.db,
      {
        businessId: input.businessId,
        campaignId: input.campaignId,
        recipientId: input.recipientId,
        contactId: input.contactId,
        originalUrl: url
      },
      input.randomBytes
    );
    if (code) replacements.set(url, campaignClickUrl(baseUrl, code));
  }
  return { text: rewriteCampaignText(input.text, replacements), replacements };
}

type CampaignLinkRow = {
  original_url: string;
  recipient_id: string;
  campaign_id: string;
  contact_id: string;
  business_id: string;
};

function isSafeHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

type ContactTagRow = {
  customer_e164: string;
  tags: string[] | null;
  alias_e164s: string[] | null;
  updated_at: string | null;
};

async function loadCampaignContact(
  db: SupabaseClient,
  link: CampaignLinkRow
): Promise<ContactTagRow | null> {
  const { data, error } = await db
    .from("contacts")
    .select("customer_e164, tags, alias_e164s, updated_at")
    .eq("id", link.contact_id)
    .eq("business_id", link.business_id)
    .maybeSingle();
  if (error) throw new Error(`addCampaignClickedTag: ${error.message}`);
  return (data as ContactTagRow | null) ?? null;
}

/**
 * Write the tag only if the row is still the one we just read. A concurrent
 * owner edit bumps updated_at, this update matches nothing, and the caller
 * reads again instead of replacing the tags they just saved.
 */
async function writeClickTagIfUnchanged(
  db: SupabaseClient,
  link: CampaignLinkRow,
  contact: ContactTagRow,
  nextTags: string[]
): Promise<boolean> {
  let query = db
    .from("contacts")
    .update({ tags: nextTags, updated_at: new Date().toISOString() })
    .eq("id", link.contact_id)
    .eq("business_id", link.business_id);
  query = contact.updated_at
    ? query.eq("updated_at", contact.updated_at)
    : query.is("updated_at", null);
  const { data, error } = await query.select("id");
  if (error) throw new Error(`addCampaignClickedTag: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

async function addCampaignClickedTag(db: SupabaseClient, link: CampaignLinkRow): Promise<void> {
  const tag = campaignClickedTag(link.campaign_id);
  for (let attempt = 0; attempt < TAG_WRITE_ATTEMPTS; attempt += 1) {
    const contact = await loadCampaignContact(db, link);
    if (!contact) return;
    const previousTags = contact.tags ?? [];
    if (previousTags.some((t) => t.trim().toLowerCase() === tag.toLowerCase())) return;
    if (normalizeContactTags(previousTags).length >= MAX_CONTACT_TAGS) {
      logger.warn("campaign click tag skipped, contact is at the tag cap", {
        contactId: link.contact_id,
        campaignId: link.campaign_id
      });
      return;
    }
    const nextTags = normalizeContactTags([...previousTags, tag]);
    const won = await writeClickTagIfUnchanged(db, link, contact, nextTags);
    if (!won) continue;
    await fireTagChangeEvents(link.business_id, {
      canonicalE164: contact.customer_e164,
      aliasE164s: contact.alias_e164s ?? [],
      previousTags,
      nextTags
    });
    return;
  }
  throw new Error("addCampaignClickedTag: tag write lost a concurrent edit");
}

async function clearCampaignClickStamp(db: SupabaseClient, recipientId: string): Promise<void> {
  const { data, error } = await db
    .from("email_campaign_recipients")
    .update({ clicked_at: null })
    .eq("id", recipientId)
    .select("id");
  if (error) throw new Error(`clearCampaignClickStamp: ${error.message}`);
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(`clearCampaignClickStamp: no row for ${recipientId}`);
  }
}

/**
 * Stamp clicked_at on the first click, then add the tag. A later click is
 * a no-op only after that tag write lands. If the tag write throws, the
 * stamp is cleared so the next human click tries again. Throws on a write
 * error so the caller can log it and still redirect.
 */
async function recordCampaignClick(db: SupabaseClient, link: CampaignLinkRow): Promise<void> {
  const { data, error } = await db
    .from("email_campaign_recipients")
    .update({ clicked_at: new Date().toISOString() })
    .eq("id", link.recipient_id)
    .is("clicked_at", null)
    .select("id");
  if (error) throw new Error(`recordCampaignClick: ${error.message}`);
  if (!Array.isArray(data) || data.length === 0) return;
  try {
    await addCampaignClickedTag(db, link);
  } catch (err) {
    try {
      await clearCampaignClickStamp(db, link.recipient_id);
    } catch (clearErr) {
      logger.warn("campaign click tag failed and the stamp could not be cleared", {
        recipientId: link.recipient_id,
        error: clearErr instanceof Error ? clearErr.message : String(clearErr)
      });
    }
    throw err;
  }
}

type CampaignClickRedirect = { location: string; status: 302 | 303 };

function homeRedirect(appUrl: string): CampaignClickRedirect {
  const trimmed = appUrl.trim();
  return { location: trimmed.length > 0 ? trimmed : SITE_URL, status: 303 };
}

/**
 * Resolve a `/c/<code>` hit. Unknown codes go to the app home. A known
 * code always redirects to the stored URL, including when the click
 * write fails.
 */
export async function resolveCampaignClickRedirect(
  db: SupabaseClient,
  input: { code: string; method: string; userAgent: string | null; appUrl: string }
): Promise<CampaignClickRedirect> {
  if (!CODE_RE.test(input.code)) return homeRedirect(input.appUrl);
  let link: CampaignLinkRow | null = null;
  try {
    const { data, error } = await db
      .from("email_campaign_links")
      .select("original_url, recipient_id, campaign_id, contact_id, business_id")
      .eq("short_code", input.code)
      .maybeSingle();
    if (error) return homeRedirect(input.appUrl);
    link = (data as CampaignLinkRow | null) ?? null;
  } catch {
    return homeRedirect(input.appUrl);
  }
  if (!link || !isSafeHttpUrl(link.original_url)) return homeRedirect(input.appUrl);
  const destination = { location: link.original_url, status: 302 as const };
  const countClick = input.method !== "HEAD" && !isLinkPreviewBot(input.userAgent);
  if (!countClick) return destination;
  try {
    await recordCampaignClick(db, link);
  } catch (err) {
    logger.warn("campaign click was not recorded", {
      code: input.code,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  return destination;
}
