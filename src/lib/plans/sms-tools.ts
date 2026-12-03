/**
 * Scheduled + template SMS is a Standard-tier perk.
 *
 * Starter tenants send texts in the moment; queuing sends for later and
 * saving reusable templates is part of the Standard/Enterprise feature gap
 * (fleet-economics tier relaunch). The gate lives server-side so every
 * templates/schedule API route enforces it regardless of what the UI shows.
 * The dispatch sweep re-checks tier at send time, so a downgrade between
 * scheduling and dispatch also voids the perk.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";

export const SMS_TOOLS_UPGRADE_MESSAGE =
  "Scheduled texts and saved templates are a Standard plan perk. Upgrade to queue messages and reuse templates.";

/** Furthest-out send time we accept (guards typo'd years, keeps queues sane). */
export const SCHEDULED_SMS_MAX_DAYS_AHEAD = 90;

/**
 * Nearest send the queue accepts. The dispatch sweep runs once a minute, so
 * anything closer belongs on the immediate-send path. Shared by the owner's
 * composer route and the texting coworker's schedule_text tool, so the two
 * cannot drift into disagreeing about what "later" means.
 */
export const SCHEDULED_SMS_MIN_LEAD_MS = 60 * 1000;

export function smsToolsAllowedForTier(tier: string | null | undefined): boolean {
  return tier === "standard" || tier === "enterprise";
}

/**
 * Whether the Messages page's dead-perk banner may claim held texts won't
 * send.
 *
 * The banner is about rows that will actually fail the tier gate at
 * dispatch. A held MCP text is a deferral of a send the owner already asked
 * for, not the Standard queue-for-later perk, so created_by='mcp' still
 * dispatches on Starter (see scheduledSmsTierAllowed in the dispatch sweep)
 * and must never trigger the banner. Only an upcoming row whose creator
 * would fail the gate counts.
 */
export function scheduledSmsDeadPerkBannerVisible(
  toolsEnabled: boolean,
  createdBy: Array<string | undefined>
): boolean {
  if (toolsEnabled) return false;
  return createdBy.some((cb) => cb !== "mcp");
}

/**
 * Resolve whether the business's tier allows the SMS tools. Throws on lookup
 * failure (routes surface it via handleRouteError as a 500).
 */
export async function smsToolsAllowedForBusiness(
  businessId: string,
  client?: Awaited<ReturnType<typeof createSupabaseServiceClient>>
): Promise<boolean> {
  const db = client ?? (await createSupabaseServiceClient());
  const { data, error } = await db
    .from("businesses")
    .select("tier")
    .eq("id", businessId)
    .maybeSingle();
  if (error) throw new Error(`smsToolsAllowedForBusiness: ${error.message}`);
  return smsToolsAllowedForTier((data as { tier?: string } | null)?.tier);
}
