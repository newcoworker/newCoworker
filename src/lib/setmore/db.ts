/**
 * Service-role access to setmore_settings and setmore_busy_blocks.
 *
 * RLS is on with no policies, so the dashboard and the webhook both come
 * through here after their own auth checks. The webhook secret is shown to
 * the owner on purpose: it only authenticates inbound Zapier deliveries.
 */
import { randomBytes } from "node:crypto";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

const SETMORE_BUSY_READ_CAP = 500;
const SETMORE_ICAL_SWEEP_CAP = 25;
const SETMORE_ICAL_WRITE_CAP = 1000;
const SETMORE_ICAL_ID_MAX = 300;
const SETMORE_ICAL_PAST_GRACE_MS = 24 * 60 * 60 * 1000;

const SETTINGS_COLUMNS =
  "business_id, booking_page_url, disable_native_booking, ical_feed_url, ical_etag, ical_fetched_at, webhook_secret, last_webhook_at, created_at, updated_at";

export type SetmoreSettingsRow = {
  business_id: string;
  booking_page_url: string | null;
  disable_native_booking: boolean;
  ical_feed_url: string | null;
  ical_etag: string | null;
  ical_fetched_at: string | null;
  webhook_secret: string;
  last_webhook_at: string | null;
  created_at: string;
  updated_at: string;
};

type SetmoreBusySource = "zapier" | "ical";

type SetmoreBusyWrite = {
  source: SetmoreBusySource;
  externalId: string;
  status: "active" | "cancelled";
  startsAt: string;
  endsAt: string;
  title?: string | null;
  customerName?: string | null;
  customerEmail?: string | null;
  customerPhone?: string | null;
  serviceName?: string | null;
  staffName?: string | null;
};

export type SetmoreSettingsPatch = {
  bookingPageUrl?: string | null;
  disableNativeBooking?: boolean;
  icalFeedUrl?: string | null;
};

function client() {
  return createSupabaseServiceClient();
}

export async function getSetmoreSettings(businessId: string): Promise<SetmoreSettingsRow | null> {
  const db = await client();
  const { data, error } = await db
    .from("setmore_settings")
    .select(SETTINGS_COLUMNS)
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(`getSetmoreSettings: ${error.message}`);
  return (data as SetmoreSettingsRow | null) ?? null;
}

export async function ensureSetmoreSettings(businessId: string): Promise<SetmoreSettingsRow> {
  const existing = await getSetmoreSettings(businessId);
  if (existing) return existing;
  const db = await client();
  const { data, error } = await db
    .from("setmore_settings")
    .insert({ business_id: businessId, webhook_secret: randomBytes(24).toString("hex") })
    .select(SETTINGS_COLUMNS)
    .single();
  if (error) {
    if (/duplicate|unique/i.test(error.message)) {
      const again = await getSetmoreSettings(businessId);
      if (again) return again;
    }
    throw new Error(`ensureSetmoreSettings: ${error.message}`);
  }
  return data as SetmoreSettingsRow;
}

export async function saveSetmoreSettings(
  businessId: string,
  patch: SetmoreSettingsPatch
): Promise<SetmoreSettingsRow> {
  await ensureSetmoreSettings(businessId);
  const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (patch.bookingPageUrl !== undefined) update.booking_page_url = patch.bookingPageUrl;
  if (patch.disableNativeBooking !== undefined) update.disable_native_booking = patch.disableNativeBooking;
  if (patch.icalFeedUrl !== undefined) {
    update.ical_feed_url = patch.icalFeedUrl;
    update.ical_etag = null;
    update.ical_fetched_at = null;
  }
  const db = await client();
  const { data, error } = await db
    .from("setmore_settings")
    .update(update)
    .eq("business_id", businessId)
    .select(SETTINGS_COLUMNS)
    .single();
  if (error) throw new Error(`saveSetmoreSettings: ${error.message}`);
  if (!data) throw new Error("saveSetmoreSettings: no row");
  return data as SetmoreSettingsRow;
}

export async function touchSetmoreWebhook(businessId: string): Promise<void> {
  const db = await client();
  const now = new Date().toISOString();
  const { error } = await db
    .from("setmore_settings")
    .update({ last_webhook_at: now, updated_at: now })
    .eq("business_id", businessId);
  if (error) throw new Error(`touchSetmoreWebhook: ${error.message}`);
}

export async function markSetmoreFeedFetched(
  businessId: string,
  etag: string | null
): Promise<void> {
  const db = await client();
  const { error } = await db
    .from("setmore_settings")
    .update({
      ical_fetched_at: new Date().toISOString(),
      ical_etag: etag,
      updated_at: new Date().toISOString()
    })
    .eq("business_id", businessId);
  if (error) throw new Error(`markSetmoreFeedFetched: ${error.message}`);
}

export async function listSetmoreFeedsDue(olderThan: Date): Promise<SetmoreSettingsRow[]> {
  const db = await client();
  const { data, error } = await db
    .from("setmore_settings")
    .select(SETTINGS_COLUMNS)
    .not("ical_feed_url", "is", null)
    .or(`ical_fetched_at.is.null,ical_fetched_at.lt.${olderThan.toISOString()}`)
    .order("ical_fetched_at", { ascending: true, nullsFirst: true })
    .limit(SETMORE_ICAL_SWEEP_CAP);
  if (error) throw new Error(`listSetmoreFeedsDue: ${error.message}`);
  return (data as SetmoreSettingsRow[] | null) ?? [];
}

export async function upsertSetmoreBusyBlock(
  businessId: string,
  block: SetmoreBusyWrite
): Promise<void> {
  const db = await client();
  const { error } = await db.from("setmore_busy_blocks").upsert(
    {
      business_id: businessId,
      source: block.source,
      external_id: block.externalId,
      status: block.status,
      starts_at: block.startsAt,
      ends_at: block.endsAt,
      title: block.title ?? null,
      customer_name: block.customerName ?? null,
      customer_email: block.customerEmail ?? null,
      customer_phone: block.customerPhone ?? null,
      service_name: block.serviceName ?? null,
      staff_name: block.staffName ?? null,
      updated_at: new Date().toISOString()
    },
    { onConflict: "business_id,source,external_id" }
  );
  if (error) throw new Error(`upsertSetmoreBusyBlock: ${error.message}`);
}

export async function cancelSetmoreBusyBlock(
  businessId: string,
  source: SetmoreBusySource,
  externalId: string
): Promise<boolean> {
  const db = await client();
  const { data, error } = await db
    .from("setmore_busy_blocks")
    .update({ status: "cancelled", updated_at: new Date().toISOString() })
    .eq("business_id", businessId)
    .eq("source", source)
    .eq("external_id", externalId)
    .select("id");
  if (error) throw new Error(`cancelSetmoreBusyBlock: ${error.message}`);
  return Array.isArray(data) && data.length > 0;
}

export async function deleteSetmoreBusyBlock(
  businessId: string,
  source: SetmoreBusySource,
  externalId: string
): Promise<void> {
  const db = await client();
  const { error } = await db
    .from("setmore_busy_blocks")
    .delete()
    .eq("business_id", businessId)
    .eq("source", source)
    .eq("external_id", externalId);
  if (error) throw new Error(`deleteSetmoreBusyBlock: ${error.message}`);
}

export async function listSetmoreBusyBlocks(
  businessId: string,
  windowStart: Date,
  windowEnd: Date
): Promise<{ blocks: Array<{ start: Date; end: Date }>; complete: boolean }> {
  const db = await client();
  const { data, error } = await db
    .from("setmore_busy_blocks")
    .select("starts_at, ends_at")
    .eq("business_id", businessId)
    .eq("status", "active")
    .lt("starts_at", windowEnd.toISOString())
    .gt("ends_at", windowStart.toISOString())
    .limit(SETMORE_BUSY_READ_CAP);
  if (error) throw new Error(`listSetmoreBusyBlocks: ${error.message}`);
  const rows = (data as Array<{ starts_at: string; ends_at: string }> | null) ?? [];
  const blocks: Array<{ start: Date; end: Date }> = [];
  for (const row of rows) {
    const start = new Date(row.starts_at);
    const end = new Date(row.ends_at);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) continue;
    if (end.getTime() <= start.getTime()) continue;
    blocks.push({ start, end });
  }
  return { blocks, complete: rows.length < SETMORE_BUSY_READ_CAP };
}

function placedWindow(block: SetmoreBusyWrite): boolean {
  const start = Date.parse(block.startsAt);
  const end = Date.parse(block.endsAt);
  return Number.isFinite(start) && Number.isFinite(end) && end > start;
}

function uniqueExternalId(preferred: string, startsAt: string, index: number, seen: Set<string>): string {
  const base = preferred.trim().slice(0, SETMORE_ICAL_ID_MAX);
  if (base.length === 0) return "";
  if (!seen.has(base)) return base;
  const withStart = `${base}:${startsAt}`.slice(0, SETMORE_ICAL_ID_MAX);
  if (!seen.has(withStart)) return withStart;
  const suffix = `:${index}`;
  const trimmed = `${withStart.slice(0, SETMORE_ICAL_ID_MAX - suffix.length)}${suffix}`;
  if (!seen.has(trimmed)) return trimmed;
  return `${String(index)}:${withStart}`.slice(0, SETMORE_ICAL_ID_MAX);
}

/**
 * Upcoming visits fill the write cap first. A repeated id is kept once per
 * start time so one feed cannot make the replace statement fail.
 */
function prepareSetmoreIcalReplace(blocks: SetmoreBusyWrite[], now: Date): SetmoreBusyWrite[] {
  const seen = new Set<string>();
  const unique: SetmoreBusyWrite[] = [];
  blocks.forEach((block, index) => {
    if (!placedWindow(block)) return;
    const externalId = uniqueExternalId(block.externalId, block.startsAt, index, seen);
    if (externalId.length === 0) return;
    seen.add(externalId);
    unique.push({ ...block, source: "ical", externalId });
  });
  const cutoff = now.getTime() - SETMORE_ICAL_PAST_GRACE_MS;
  const upcoming: SetmoreBusyWrite[] = [];
  const past: SetmoreBusyWrite[] = [];
  for (const block of unique) {
    if (Date.parse(block.endsAt) > cutoff) upcoming.push(block);
    else past.push(block);
  }
  upcoming.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  past.sort((a, b) => b.startsAt.localeCompare(a.startsAt));
  return [...upcoming, ...past].slice(0, SETMORE_ICAL_WRITE_CAP);
}

function icalRow(block: SetmoreBusyWrite) {
  return {
    external_id: block.externalId,
    status: block.status,
    starts_at: block.startsAt,
    ends_at: block.endsAt,
    title: block.title ?? null,
    customer_name: block.customerName ?? null,
    customer_email: block.customerEmail ?? null,
    customer_phone: block.customerPhone ?? null,
    service_name: block.serviceName ?? null,
    staff_name: block.staffName ?? null
  };
}

export async function replaceSetmoreIcalBlocks(
  businessId: string,
  blocks: SetmoreBusyWrite[],
  now = new Date()
): Promise<void> {
  const db = await client();
  const { error } = await db.rpc("replace_setmore_ical_blocks", {
    p_business_id: businessId,
    p_blocks: prepareSetmoreIcalReplace(blocks, now).map(icalRow)
  });
  if (error) throw new Error(`replaceSetmoreIcalBlocks: ${error.message}`);
}
