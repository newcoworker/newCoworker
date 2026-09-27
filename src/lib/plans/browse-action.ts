/**
 * AiFlow `browse_action` steps are a Standard-tier perk.
 *
 * They need the render sidecar (already omitted on Starter hardware). The
 * gate also refuses save/API so Starter authors get an upgrade message
 * instead of a silent runtime failure.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  BROWSE_ACTION_HARDWARE_MESSAGE,
  BROWSE_ACTION_UPGRADE_MESSAGE,
  browseActionAllowedForTier,
  browseActionRefusal
} from "../../../supabase/functions/_shared/browse_action_tier";

export {
  BROWSE_ACTION_HARDWARE_MESSAGE,
  BROWSE_ACTION_UPGRADE_MESSAGE,
  browseActionAllowedForTier,
  browseActionRefusal
};

type BrowseBusinessRow = { tier?: string | null; vps_size?: string | null };

async function readBrowseBusiness(
  businessId: string,
  client?: Awaited<ReturnType<typeof createSupabaseServiceClient>>
): Promise<BrowseBusinessRow | null> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("businesses")
    .select("tier, vps_size")
    .eq("id", businessId)
    .maybeSingle();
  if (error) throw new Error(`browseActionAllowedForBusiness: ${error.message}`);
  return (data as BrowseBusinessRow | null) ?? null;
}

export async function browseActionRefusalForBusiness(
  businessId: string,
  client?: Awaited<ReturnType<typeof createSupabaseServiceClient>>
): Promise<string | null> {
  const row = await readBrowseBusiness(businessId, client);
  return browseActionRefusal(row?.tier, row?.vps_size);
}

export async function browseActionAllowedForBusiness(
  businessId: string,
  client?: Awaited<ReturnType<typeof createSupabaseServiceClient>>
): Promise<boolean> {
  const refusal = await browseActionRefusalForBusiness(businessId, client);
  return refusal === null;
}
