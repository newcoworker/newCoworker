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
 * Whether one upcoming row would actually fail the tier gate at dispatch,
 * so the Messages list may warn on that row alone. A held MCP text still
 * dispatches on Starter (see scheduledSmsTierAllowed in the dispatch
 * sweep), so it never fails; every other creator (owner, sms_coworker,
 * warm_call_followup, or an unset legacy creator) fails while the tools
 * are disabled.
 */
export function scheduledSmsRowFailsTierGate(
  toolsEnabled: boolean,
  createdBy?: string | null
): boolean {
  if (toolsEnabled) return false;
  return createdBy !== "mcp";
}

/**
 * Whether the Messages page's list-wide dead-perk banner may claim the
 * queued texts won't send.
 *
 * The list-wide claim is only accurate when every upcoming row would
 * actually fail the tier gate. A mixed queue (a held MCP text plus a
 * leftover owner row) must not show it (WNjV): the MCP row still
 * dispatches, so the banner would wrongly claim it won't send. The
 * failing rows carry their own per-row warning instead.
 */
export function scheduledSmsDeadPerkBannerVisible(
  toolsEnabled: boolean,
  createdBy: Array<string | undefined>
): boolean {
  if (toolsEnabled) return false;
  if (createdBy.length === 0) return false;
  return createdBy.every((cb) => scheduledSmsRowFailsTierGate(toolsEnabled, cb));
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
