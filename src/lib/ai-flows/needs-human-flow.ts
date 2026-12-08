/**
 * The seeded "team-first human handoff" flow, managed by the Employees-page
 * toggle (businesses.needs_human_team_first):
 *
 *   Needs Human tag added (the escalation hook in _shared/needs_human.ts)
 *     → route_to_team with broadcastAll: every active, available roster
 *       member is texted the handoff offer at once on one 10-minute
 *       deadline, first "1" claims (contact auto-assigned, losers told),
 *       "2" passes, and the OWNER is alerted only by the timeout /
 *       all-passed fallback.
 *
 * The flow is a REGULAR flow, visible and editable on /dashboard/aiflows
 * (owners can reword templates or change the window). The toggle only
 * manages enablement, keyed by the seeded name; escalateToHuman skips its
 * direct owner page purely on "did a run enqueue", so a deleted or disabled
 * flow self-heals back to page-the-owner.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { setNeedsHumanTeamFirst } from "@/lib/db/businesses";
import { restoreContentRows } from "@/lib/residency/row-delete";

/** Seeded name, the toggle's lookup key. */
export const NEEDS_HUMAN_TEAM_FLOW_NAME = "Human handoff — offer to team first";

/** Matches _shared/needs_human.ts NEEDS_HUMAN_TAG (kept literal, this
 * module is Next-side, that one is Deno-side; the unit test pins parity). */
const NEEDS_HUMAN_TAG = "Needs Human";

export function needsHumanTeamFlowDefinition(): Record<string, unknown> {
  return {
    version: 1,
    trigger: {
      channel: "tag_changed",
      tag: NEEDS_HUMAN_TAG,
      change: "added",
      conditions: []
    },
    steps: [
      {
        id: "offer-team",
        type: "route_to_team",
        broadcastAll: true,
        responseMinutes: 10,
        offerTemplate:
          "{{trigger.contact_name}} ({{trigger.from}}) asked to speak with a person. " +
          "{{trigger.note}}\n" +
          "Reply 1 to take this conversation (first to reply wins) or 2 to pass. " +
          "Claim by {{offer.deadline}}.",
        ownerFallbackTemplate:
          "Nobody on the team claimed the human handoff for {{trigger.contact_name}} " +
          "({{trigger.from}}) within 10 minutes. {{trigger.note}}\n" +
          "Please take over the conversation.",
        claimedNotifyTemplate:
          "{{agent.name}} took the human handoff for {{trigger.contact_name}} ({{trigger.from}})."
      }
    ]
  };
}

async function resolveDb(client?: SupabaseClient): Promise<SupabaseClient> {
  return client ?? (await createSupabaseServiceClient());
}

type TeamFirstFlowRow = {
  id: string;
  enabled: boolean;
  deleted_at: string | null;
};

/** Look the seeded flow up by name (includes soft-deleted rows, for restore).
 * Live rows sort first: deleted_at DESC puts NULL first, so a live row is
 * preferred over a soft-deleted one and a restore never revives an old
 * deleted row next to a live one. */
async function lookupNeedsHumanTeamFlow(
  db: SupabaseClient,
  businessId: string
): Promise<TeamFirstFlowRow | null> {
  const { data, error } = await db
    .from("ai_flows")
    .select("id, enabled, deleted_at")
    .eq("business_id", businessId)
    .eq("name", NEEDS_HUMAN_TEAM_FLOW_NAME)
    .order("deleted_at", { ascending: false })
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`ensureNeedsHumanTeamFlow: lookup: ${error.message}`);
  return data as TeamFirstFlowRow | null;
}

/** Restore a soft-deleted row or re-enable a disabled one; throws on failure. */
async function healNeedsHumanTeamFlow(
  db: SupabaseClient,
  businessId: string,
  existing: TeamFirstFlowRow
): Promise<void> {
  if (existing.deleted_at) {
    try {
      await restoreContentRows(
        businessId,
        "ai_flows",
        [{ column: "id", op: "eq", value: existing.id }],
        { client: db },
        { enabled: true }
      );
    } catch (err) {
      throw new Error(
        `ensureNeedsHumanTeamFlow: restore: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    return;
  }
  if (!existing.enabled) {
    const { error: enableErr } = await db
      .from("ai_flows")
      .update({ enabled: true })
      .eq("id", existing.id)
      .is("deleted_at", null);
    if (enableErr) throw new Error(`ensureNeedsHumanTeamFlow: enable: ${enableErr.message}`);
  }
}

/**
 * Create the seeded flow (enabled) if the business doesn't have one, or
 * re-enable / un-soft-delete an existing one. Idempotent; throws on any DB
 * error so the toggle save fails loudly instead of silently arming a no-op.
 *
 * Soft-deleted rows with this name are restored (stamp cleared + enabled)
 * rather than inserting a duplicate, otherwise Admin restore and the
 * Employees toggle can leave two live handoff flows.
 *
 * Two callers can also race the lookup-then-insert and seed two flows
 * with the same name. There is no unique index on the name (a tighter
 * constraint on existing data needs an owner decision), so the insert
 * is followed by an app-level convergence: re-select the live rows and,
 * when the oldest is not the one just inserted, soft-delete the fresh
 * insert and use the oldest, so both racers land on the same flow.
 */
export async function ensureNeedsHumanTeamFlow(
  businessId: string,
  client?: SupabaseClient
): Promise<{ flowId: string; created: boolean }> {
  const db = await resolveDb(client);
  // Include soft-deleted rows so we can revive them instead of inserting a
  // second flow with the same seeded name.
  const existing = await lookupNeedsHumanTeamFlow(db, businessId);
  if (existing) {
    await healNeedsHumanTeamFlow(db, businessId, existing);
    return { flowId: existing.id, created: false };
  }
  const { data: inserted, error: insertErr } = await db
    .from("ai_flows")
    .insert({
      business_id: businessId,
      name: NEEDS_HUMAN_TEAM_FLOW_NAME,
      enabled: true,
      definition: parseAiFlowDefinition(needsHumanTeamFlowDefinition())
    })
    .select("id")
    .single();
  if (insertErr) {
    throw new Error(`ensureNeedsHumanTeamFlow: insert: ${insertErr.message}`);
  }
  const insertedId = (inserted as { id: string }).id;
  // Converge: a concurrent caller may have seeded the same name first.
  // Re-select the live rows; when the oldest is not the one just
  // inserted, this caller lost the race: soft-delete its own insert
  // (scoped to its id) and use the oldest, so at most one live flow
  // survives.
  const { data: liveRows, error: liveErr } = await db
    .from("ai_flows")
    .select("id, enabled, deleted_at")
    .eq("business_id", businessId)
    .eq("name", NEEDS_HUMAN_TEAM_FLOW_NAME)
    .is("deleted_at", null)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  if (liveErr) throw new Error(`ensureNeedsHumanTeamFlow: converge: ${liveErr.message}`);
  const oldest = (liveRows as TeamFirstFlowRow[] | null)?.[0];
  if (!oldest) {
    throw new Error("ensureNeedsHumanTeamFlow: converge: no live flow found after insert");
  }
  if (oldest.id === insertedId) return { flowId: insertedId, created: true };
  const { error: softDeleteErr } = await db
    .from("ai_flows")
    .update({ deleted_at: new Date().toISOString(), enabled: false })
    .eq("id", insertedId);
  if (softDeleteErr) {
    throw new Error(`ensureNeedsHumanTeamFlow: converge soft-delete: ${softDeleteErr.message}`);
  }
  await healNeedsHumanTeamFlow(db, businessId, oldest);
  return { flowId: oldest.id, created: false };
}

/**
 * Enable/disable the seeded flow by its name (toggle-off path). A renamed
 * flow is simply not found, harmless, since escalateToHuman only skips the
 * owner page when a run actually enqueues.
 */
export async function setNeedsHumanTeamFlowEnabled(
  businessId: string,
  enabled: boolean,
  client?: SupabaseClient
): Promise<void> {
  const db = await resolveDb(client);
  const { error } = await db
    .from("ai_flows")
    .update({ enabled })
    .eq("business_id", businessId)
    .eq("name", NEEDS_HUMAN_TEAM_FLOW_NAME)
    .is("deleted_at", null);
  if (error) throw new Error(`setNeedsHumanTeamFlowEnabled: ${error.message}`);
}

/**
 * Apply the toggle atomically-in-spirit (the settings route's single entry
 * point). ON: arm the flow FIRST, then flip the column, and if the column
 * write fails, best-effort DISARM the flow again before rethrowing, so a
 * half-applied save never leaves an enabled flow beside an OFF column
 * (which would broadcast AND page on every escalation, Bugbot, PR #801).
 * OFF: disable the flow, then clear the column; a failed column write there
 * leaves flow-disabled + column-ON, which degrades safely (zero enqueued
 * runs → escalations fall through to the direct owner page).
 */
export async function applyNeedsHumanTeamFirstSetting(
  businessId: string,
  teamFirst: boolean,
  client?: SupabaseClient
): Promise<void> {
  const db = await resolveDb(client);
  if (teamFirst) {
    await ensureNeedsHumanTeamFlow(businessId, db);
    try {
      await setNeedsHumanTeamFirst(businessId, true, db);
    } catch (e) {
      try {
        await setNeedsHumanTeamFlowEnabled(businessId, false, db);
      } catch (revertErr) {
        console.error("applyNeedsHumanTeamFirstSetting: disarm rollback", revertErr);
      }
      throw e;
    }
    return;
  }
  await setNeedsHumanTeamFlowEnabled(businessId, false, db);
  await setNeedsHumanTeamFirst(businessId, false, db);
}
