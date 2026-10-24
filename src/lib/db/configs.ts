import { createSupabaseServiceClient } from "@/lib/supabase/server";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/**
 * Snapshot of the most recent website crawl, persisted so the dashboard can
 * show "Crawled N pages on <date>" (with the page list) after a reload,
 * not just in the live re-crawl stream.
 */
export type WebsiteCrawlReport = {
  crawledAt: string;
  source: "crawl" | "pasted_html";
  pages: Array<{ url: string; chars: number }>;
};

export type ConfigRow = {
  business_id: string;
  soul_md: string;
  identity_md: string;
  memory_md: string;
  /**
   * Overflow archive for memory_md: whole sections evicted from the active
   * 14KB window land here (append path in
   * src/lib/dashboard-chat/memory-append.ts) instead of being destroyed.
   * Never injected into static prompts; ranked retrieval reads it. Optional
   * on the type: rows read before the 20260820100000_memory_archive
   * migration ran won't have it.
   */
  memory_archive_md?: string;
  /**
   * Memory knowledge-graph rollout mode: 'inherit' (default, follow the
   * fleet-wide admin_platform_settings default) | 'off' | 'shadow' |
   * 'active'. Resolve with resolveMemoryGraphMode, never read raw for
   * behavior decisions. Optional on the type: rows read before the
   * 20260820100100_memory_graph migration ran won't have it.
   */
  memory_graph_mode?: "inherit" | "off" | "shadow" | "active";
  website_md: string;
  /**
   * Canonical rendered "Business profile" markdown (hours/address/contact),
   * derived from the businesses row by renderBusinessProfileMd on every
   * profile save. Optional on the type: rows read before the
   * 20260822000000_business_profile migration ran won't have it.
   */
  profile_md?: string;
  /**
   * Last-crawl snapshot (jsonb). Optional on the type: rows read before the
   * website_crawl_report migration ran won't have it; NULL until the first
   * successful ingest after this shipped.
   */
  website_crawl_report?: WebsiteCrawlReport | null;
  /**
   * Freeform SMS emoji intensity 0–5 (None … Multiple). Default 2 (Light).
   * Optional on the type: rows read before the add_emoji_intensity migration
   * ran won't have it; normalize with normalizeEmojiIntensity.
   */
  emoji_intensity?: number;
  /**
   * Sales mode. Default false. Optional on the type so a row read before
   * the sales_mode migration still typechecks. Absent means off.
   */
  sales_mode_enabled?: boolean;
  /**
   * Owner-edited sales playbook. Null or absent means the generated
   * default for this business.
   */
  sales_playbook?: string | null;
  /**
   * Saved lead follow-up schedule. Null or absent means the built-in
   * first week. The follow_up_cadence step reads this on every touch.
   */
  lead_follow_up_cadence?: unknown;
  rowboat_project_id?: string | null;
  updated_at: string;
};

export async function upsertBusinessConfig(
  data: Omit<ConfigRow, "updated_at" | "website_md"> & { website_md?: string },
  client?: SupabaseClient
): Promise<ConfigRow> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data: row, error } = await db
    .from("business_configs")
    .upsert({
      ...data,
      website_md: data.website_md ?? "",
      updated_at: new Date().toISOString()
    })
    .select()
    .single();

  if (error) throw new Error(`upsertBusinessConfig: ${error.message}`);
  return row as ConfigRow;
}

/**
 * Race-safe partial update for `business_configs`. Used by the onboarding
 * config save and the website-ingest handler so they never clobber fields
 * owned by the other writer during the fire-and-forget window after checkout.
 *
 *   1. `upsert({...empty}, { ignoreDuplicates: true })` creates the row if
 *      it doesn't exist, and is a no-op if it does, so fields owned by other
 *      writers (website_md, soul_md, etc.) are never overwritten here.
 *   2. A targeted `update` patches only the fields the caller provided.
 */
export async function patchBusinessConfig(
  businessId: string,
  patch: {
    soul_md?: string;
    identity_md?: string;
    memory_md?: string;
    memory_archive_md?: string;
    memory_graph_mode?: "inherit" | "off" | "shadow" | "active";
    website_md?: string;
    profile_md?: string;
    website_crawl_report?: WebsiteCrawlReport;
    emoji_intensity?: number;
    sales_mode_enabled?: boolean;
    /** Null clears a customized playbook back to the generated default. */
    sales_playbook?: string | null;
    /** Null clears a saved schedule back to the built-in first week. */
    lead_follow_up_cadence?: unknown;
  },
  client?: SupabaseClient
): Promise<void> {
  const db = client ?? (await createSupabaseServiceClient());
  const now = new Date().toISOString();
  const { error: insertError } = await db
    .from("business_configs")
    .upsert(
      {
        business_id: businessId,
        soul_md: "",
        identity_md: "",
        memory_md: "",
        website_md: "",
        updated_at: now
      },
      { onConflict: "business_id", ignoreDuplicates: true }
    );
  if (insertError) throw new Error(`patchBusinessConfig(ensure): ${insertError.message}`);

  const updatePayload: Record<string, string | number | boolean | null | WebsiteCrawlReport | object> = {
    updated_at: new Date().toISOString()
  };
  if (patch.soul_md !== undefined) updatePayload.soul_md = patch.soul_md;
  if (patch.identity_md !== undefined) updatePayload.identity_md = patch.identity_md;
  if (patch.memory_md !== undefined) updatePayload.memory_md = patch.memory_md;
  if (patch.memory_archive_md !== undefined) {
    updatePayload.memory_archive_md = patch.memory_archive_md;
  }
  if (patch.memory_graph_mode !== undefined) {
    updatePayload.memory_graph_mode = patch.memory_graph_mode;
  }
  if (patch.website_md !== undefined) updatePayload.website_md = patch.website_md;
  if (patch.profile_md !== undefined) updatePayload.profile_md = patch.profile_md;
  if (patch.website_crawl_report !== undefined) {
    updatePayload.website_crawl_report = patch.website_crawl_report;
  }
  if (patch.emoji_intensity !== undefined) {
    updatePayload.emoji_intensity = patch.emoji_intensity;
  }
  if (patch.sales_mode_enabled !== undefined) {
    updatePayload.sales_mode_enabled = patch.sales_mode_enabled;
  }
  if (patch.sales_playbook !== undefined) {
    updatePayload.sales_playbook = patch.sales_playbook;
  }
  if (patch.lead_follow_up_cadence !== undefined) {
    updatePayload.lead_follow_up_cadence = patch.lead_follow_up_cadence as object | null;
  }

  const { error: updateError } = await db
    .from("business_configs")
    .update(updatePayload)
    .eq("business_id", businessId);
  if (updateError) throw new Error(`patchBusinessConfig(patch): ${updateError.message}`);
}

/**
 * Convenience wrapper: idempotently set only `website_md` via
 * `patchBusinessConfig`. Kept as a named export because the website-ingest
 * handler and its tests both import this verb directly, collapsing it to a
 * thin delegate removes the duplicated skeleton-upsert logic that used to
 * live here while preserving the call-site API.
 */
export async function setBusinessWebsiteMd(
  businessId: string,
  websiteMd: string,
  client?: SupabaseClient
): Promise<void> {
  await patchBusinessConfig(businessId, { website_md: websiteMd }, client);
}

/**
 * Persist the last-crawl snapshot alongside `website_md`. Same race-safe
 * patch pattern; a distinct verb so the ingest route can tolerate a report
 * write failure independently of the (load-bearing) summary write.
 */
export async function setBusinessWebsiteCrawlReport(
  businessId: string,
  report: WebsiteCrawlReport,
  client?: SupabaseClient
): Promise<void> {
  await patchBusinessConfig(businessId, { website_crawl_report: report }, client);
}

export async function getBusinessConfig(
  businessId: string,
  client?: SupabaseClient
): Promise<ConfigRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("business_configs")
    .select()
    .eq("business_id", businessId)
    .single();

  if (error) return null;
  return data as ConfigRow;
}
