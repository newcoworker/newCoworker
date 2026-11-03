/**
 * Stop a lead's live offers and unclaimed reminders after a claim.
 *
 * A texted "1" finalizes the parked route_to_team step, so the reminder
 * ladder does not fire again. A dashboard or owner-SMS claim has to do the
 * same bookkeeping or the team keeps getting "still unclaimed" nudges.
 *
 * This does not cancel other pending runs. The Needs Follow Up cadence is
 * a separate flow, identified by its tag_changed trigger, not by empty
 * routing: a cadence run can carry leftover offer fields, and those fields
 * alone must never cancel it. A text claim leaves that cadence running.
 * Decided 2026-10-31: do not stop or cancel it.
 */

import { isLeadE164, taskLeadPhone } from "@/lib/ai-flows/tasks";
import { logger } from "@/lib/logger";
import type { createSupabaseServiceClient } from "@/lib/supabase/server";
import { retireLiveUnownedAlertsForLead } from "../../../supabase/functions/_shared/unowned_lead_alerts";
import {
  parseRouting,
  routingOfContext,
  type OfferRouting
} from "../../../supabase/functions/_shared/ai_flows/routing";
import { stampRoutingClaim } from "@/lib/leads/claim-stamp";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const OFFER_STATUSES = ["awaiting_agent", "queued"] as const;

const FOLLOW_UP_CADENCE_TAG = "Needs Follow Up";

/**
 * True when the run was started by the Needs Follow Up tag event. This is
 * the same pair holdQueuedContactRunsUntil uses: a tag_changed trigger
 * whose tag spells the cadence tag. Offer runs never carry that pair
 * (their triggers carry a thread URL, never a tag), so routing fields
 * alone cannot promote a cadence run into a live offer. The tag spelling
 * is whatever enrolled the lead, so the match is case-insensitive.
 */
function isFollowUpCadenceRun(context: Record<string, unknown>): boolean {
  const trigger = context.trigger;
  if (!trigger || typeof trigger !== "object") return false;
  const channel = (trigger as { channel?: unknown }).channel;
  const tag = (trigger as { tag?: unknown }).tag;
  return (
    channel === "tag_changed" &&
    typeof tag === "string" &&
    tag.trim().toLowerCase() === FOLLOW_UP_CADENCE_TAG.toLowerCase()
  );
}

type OfferRunRow = {
  id: string;
  status: string;
  context: Record<string, unknown> | null;
  revision: number;
};

function liveOffer(routing: OfferRouting): boolean {
  if (typeof routing.offer_deadline_ms === "number") return true;
  if (typeof routing.offered === "string" && routing.offered.length > 0) return true;
  return Array.isArray(routing.offered_all) && routing.offered_all.length > 0;
}

function phonesFor(leadE164: string, aliasE164s: readonly string[]): string[] {
  const all = [leadE164, ...aliasE164s];
  return [...new Set(all.map((phone) => phone.trim()).filter((phone) => isLeadE164(phone)))];
}

/**
 * Cancel parked offer runs for this lead and retire live unowned-lead
 * alerts. Never throws: the ownership write already landed.
 */
export async function closeLiveOffersForLead(
  db: SupabaseClient,
  args: {
    businessId: string;
    leadE164: string;
    aliasE164s?: readonly string[];
    claimedByE164: string;
    claimedByName: string;
    memberId: string;
    nowMs?: number;
  }
): Promise<{ closedRuns: number }> {
  const phones = phonesFor(args.leadE164, args.aliasE164s ?? []);
  if (phones.length === 0) return { closedRuns: 0 };
  const nowIso = new Date(args.nowMs ?? Date.now()).toISOString();
  let closedRuns = 0;
  try {
    const orFilter = phones
      .flatMap((phone) => [
        `context->vars->>lead_phone.eq.${phone}`,
        `context->trigger->>from.eq.${phone}`
      ])
      .join(",");
    const { data, error } = await db
      .from("ai_flow_runs")
      .select("id, status, context, revision")
      .eq("business_id", args.businessId)
      .in("status", [...OFFER_STATUSES])
      .or(orFilter)
      .limit(25);
    if (error) {
      logger.warn("closeLiveOffersForLead: offer lookup failed", {
        businessId: args.businessId,
        error: error.message
      });
    } else {
      for (const run of (data ?? []) as OfferRunRow[]) {
        if (!run.context) continue;
        const leadPhone = taskLeadPhone(run.context);
        // The or() filter can match trigger.from when lead_phone names
        // someone else. Keep only this contact's own numbers.
        if (!leadPhone || !phones.includes(leadPhone)) continue;
        // A cadence run can carry leftover offer routing fields. Its
        // trigger, not its routing, says it is the cadence: never cancel
        // a run the Needs Follow Up tag event started.
        if (isFollowUpCadenceRun(run.context)) continue;
        const routing = routingOfContext(run.context);
        if (!routing || !liveOffer(routing)) continue;
        if (routing.claimed_by && routing.claimed_by !== args.claimedByE164) continue;
        const nextRouting = stampRoutingClaim(parseRouting(run.context.routing), {
          claimedByE164: args.claimedByE164,
          claimedByName: args.claimedByName,
          atMs: args.nowMs ?? Date.now()
        });
        delete nextRouting.offer_deadline_ms;
        delete nextRouting.offered;
        delete nextRouting.offered_name;
        delete nextRouting.offered_all;
        delete nextRouting.offered_names;
        const nextContext = {
          ...run.context,
          routing: nextRouting,
          canceled: {
            by: "owner_claim",
            at: nowIso,
            from_status: run.status
          }
        };
        const { data: written, error: writeError } = await db
          .from("ai_flow_runs")
          .update({
            status: "canceled",
            context: nextContext,
            claimed_at: null,
            respond_by_at: null,
            awaiting_agent_e164: null,
            updated_at: nowIso
          })
          .eq("id", run.id)
          .eq("business_id", args.businessId)
          .eq("revision", run.revision)
          .in("status", [...OFFER_STATUSES])
          .select("id");
        if (writeError) {
          logger.warn("closeLiveOffersForLead: offer cancel failed", {
            businessId: args.businessId,
            runId: run.id,
            error: writeError.message
          });
          continue;
        }
        if ((written ?? []).length > 0) closedRuns += 1;
      }
    }
    await retireLiveUnownedAlertsForLead(db, {
      businessId: args.businessId,
      leadE164: args.leadE164,
      claimedByE164: args.claimedByE164,
      memberId: args.memberId,
      nowIso
    });
  } catch (err) {
    logger.warn("closeLiveOffersForLead threw", {
      businessId: args.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  return { closedRuns };
}
