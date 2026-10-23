/**
 * Read sales mode for one business.
 *
 * The prompt helper returns null when the toggle is off, so callers can
 * append it and change nothing for every tenant who leaves it off.
 * A missing config row is off, which is also what a brand-new business
 * gets from the column default.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";
import {
  salesBookingMeetingsFromRows,
  salesBookingUrl,
  type SalesBookingPageRef
} from "@/lib/sales-mode/booking-link";
import { resolveSalesPlaybook, salesPlaybookIsCustom } from "@/lib/sales-mode/playbook";
import { calendarBookingEnabled, composeSalesModePrompt } from "@/lib/sales-mode/prompt";
import type { SalesModeFacts, SalesModeSurface, SalesModeToolOverride } from "@/lib/sales-mode/types";

type Db = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

type Row = Record<string, unknown> | null;

function asRow(data: unknown): Row {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  return data as Record<string, unknown>;
}

function asRows(data: unknown): SalesModeToolOverride[] {
  if (!Array.isArray(data)) return [];
  return data.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    if (typeof row.agent_key !== "string" || typeof row.tool_key !== "string") return [];
    return [{ agent_key: row.agent_key, tool_key: row.tool_key, enabled: row.enabled === true }];
  });
}

function rowFrom(label: string, data: unknown, error: { message: string } | null): Row {
  if (error) throw new Error(`sales-mode ${label}: ${error.message}`);
  return asRow(data);
}

async function toolOverrides(db: Db, businessId: string): Promise<SalesModeToolOverride[]> {
  const { data, error } = await db
    .from("agent_tool_settings")
    .select("agent_key, tool_key, enabled")
    .eq("business_id", businessId)
    .limit(200);
  if (error) throw new Error(`sales-mode agent_tool_settings: ${error.message}`);
  return asRows(data);
}

function bookingPageRef(row: Row): SalesBookingPageRef | null {
  if (!row) return null;
  return {
    enabled: row.enabled === true,
    slug: typeof row.slug === "string" ? row.slug : null,
    token: typeof row.token === "string" ? row.token : null
  };
}

function warmTransfer(row: Row): boolean {
  if (!row) return false;
  const forward = typeof row.forward_to_e164 === "string" ? row.forward_to_e164.trim() : "";
  if (!forward) return false;
  return row.transfer_enabled !== false;
}

type SalesModeState = {
  enabled: boolean;
  /** Owner text, or null when they have not customized the suggestion. */
  storedPlaybook: string | null;
  facts: SalesModeFacts;
  /** What the Memory page should show. */
  playbook: string;
  customized: boolean;
};

export async function loadSalesModeState(
  businessId: string,
  client?: Db
): Promise<SalesModeState> {
  const db = client ?? (await createSupabaseServiceClient());
  // Table names stay literals. A helper that did `.from(table)` is invisible
  // to the residency scan, which has to know exactly which tables are read.
  const [configRes, businessRes, pageRes, meetingsRes, telnyxRes, tools] = await Promise.all([
    db
      .from("business_configs")
      .select("sales_mode_enabled, sales_playbook")
      .eq("business_id", businessId)
      .maybeSingle(),
    db
      .from("businesses")
      .select("name, business_type, website_url")
      .eq("id", businessId)
      .maybeSingle(),
    db
      .from("booking_pages")
      .select("enabled, slug, token")
      .eq("business_id", businessId)
      .eq("is_primary", true)
      .maybeSingle(),
    // The cap on booking_meeting_types is 10. Read them all.
    db
      .from("booking_meeting_types")
      .select("slug, enabled, hidden, sort_order, created_at")
      .eq("business_id", businessId)
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true })
      .limit(20),
    db
      .from("business_telnyx_settings")
      .select("transfer_enabled, forward_to_e164")
      .eq("business_id", businessId)
      .maybeSingle(),
    toolOverrides(db, businessId)
  ]);
  const config = rowFrom("business_configs", configRes.data, configRes.error);
  const business = rowFrom("businesses", businessRes.data, businessRes.error);
  const page = rowFrom("booking_pages", pageRes.data, pageRes.error);
  if (meetingsRes.error) {
    throw new Error(`sales-mode booking_meeting_types: ${meetingsRes.error.message}`);
  }
  const telnyx = rowFrom("business_telnyx_settings", telnyxRes.data, telnyxRes.error);

  const storedRaw = config && typeof config.sales_playbook === "string" ? config.sales_playbook : null;
  const facts: SalesModeFacts = {
    businessId,
    businessName:
      business && typeof business.name === "string" && business.name.trim()
        ? business.name.trim()
        : "this business",
    businessType:
      business && typeof business.business_type === "string" && business.business_type.trim()
        ? business.business_type.trim()
        : null,
    websiteUrl:
      business && typeof business.website_url === "string" && business.website_url.trim()
        ? business.website_url.trim()
        : null,
    isHq: businessId === HQ_BUSINESS_ID,
    voiceBooks: calendarBookingEnabled(tools, "voice"),
    smsBooks: calendarBookingEnabled(tools, "sms"),
    bookingUrl: salesBookingUrl(
      bookingPageRef(page),
      salesBookingMeetingsFromRows(meetingsRes.data)
    ),
    warmTransfer: warmTransfer(telnyx)
  };

  return {
    enabled: config?.sales_mode_enabled === true,
    storedPlaybook: storedRaw && storedRaw.trim() ? storedRaw : null,
    facts,
    playbook: resolveSalesPlaybook(storedRaw, facts),
    customized: salesPlaybookIsCustom(storedRaw, facts)
  };
}

/**
 * The prompt block for this surface, or null when sales mode is off.
 * Callers append null as "say nothing", which leaves the existing prompt
 * unchanged.
 */
export async function loadSalesModePrompt(
  businessId: string,
  surface: SalesModeSurface,
  client?: Db
): Promise<string | null> {
  const state = await loadSalesModeState(businessId, client);
  return composeSalesModePrompt({
    enabled: state.enabled,
    playbook: state.playbook,
    facts: state.facts,
    surface
  });
}
