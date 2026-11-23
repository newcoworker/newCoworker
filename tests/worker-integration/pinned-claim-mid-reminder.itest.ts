import { beforeAll, describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  ageRun,
  createFlow,
  enqueueRun,
  getRun,
  getSteps,
  minutesAgo,
  seedBusiness,
  seedContact,
  serviceDb,
  tickWorker
} from "./harness";

/**
 * The pinned dashboard-claim defer (Bugbot on PR #2295, "Pinned reminder
 * claim defer is lost").
 *
 * A dashboard claim stamps ONLY claimed_by / claimed_name / claimed_at_ms
 * onto the run routing (src/lib/leads/claim-stamp.ts): no last_event, no
 * reply_from, no offered. When such a claim lands mid-reminder, the
 * reminder ladder detects it through the claimed_by fallback in
 * freshOfferEvent, but the merge copied the fresh row as-is, so the merged
 * routing kept the sweep's last_event "timeout" and the defer lost the
 * claim. The next tick then took the timeout path again and sent another
 * "still unclaimed" reminder after the claim. Two fixes close it:
 *
 * 1. remindOrOwnerFallback stamps the detected event onto the merged
 *    routing at both claim checks, so the defer persists last_event
 *    "claim" with the claim.
 * 2. routeToTeamStep's claim block falls back to routing.claimed_by /
 *    claimed_name, so a dashboard claim finalizes with the claimer instead
 *    of an empty claimedBy that clears the stamp.
 *
 * The interleave itself cannot be driven black-box through tickWorker: a
 * claim stamped before the tick is already in the leased snapshot, so
 * freshOfferEvent cannot see it, and only a claim landing after the lease
 * is detectable, which is timing-dependent. So, like the broadcast
 * mid-reminder test this is modeled on, this pins the deterministic half
 * the production fix relies on: the exact state the FIXED defer branch
 * persists for a mid-reminder dashboard claim (last_event "claim" plus the
 * dashboard stamp, no reply_from / offered, no new reminder round)
 * resumes immediately and the next tick finalizes it as claimed, with the
 * claimer named and no second reminder round recorded. The merge trap
 * itself, and the stamp at both call sites, are pinned by the
 * freshOfferEvent / mergeFreshOfferRouting unit tests.
 *
 * Follow-up (Bugbot, "Dashboard claim attributed to current offeree"): the
 * same defer on a still-live SINGLE offer leaves the park fields
 * (offered / offered_name, the original offeree) set alongside the
 * dashboard stamp, so the claim block must prefer the claim record
 * (claimed_by / claimed_name) over the park fields. The second test pins
 * exactly that state and finalizes it as the dashboard claimer.
 */

const LEAD = "+14165550166";
const DAVE = "+14165550991";
const AMY = "+14165550992";

function pinnedFlow(): Record<string, unknown> {
  const def = {
    version: 1,
    trigger: { channel: "sms", conditions: [] },
    steps: [
      {
        id: "extract",
        type: "extract_text",
        fields: [{ name: "lead_phone", description: "The lead's phone number" }]
      },
      {
        id: "route",
        type: "route_to_team",
        agentName: "Dave Lane",
        offerTemplate: "New lead {{vars.lead_phone}}, reply 1 to claim or 2 to pass.",
        ownerFallbackTemplate: "No one claimed {{vars.lead_phone}}, back to you.",
        responseMinutes: 10,
        unclaimedReminders: { rounds: 2, intervalMinutes: 20 }
      },
      {
        id: "after-claim",
        type: "update_contact",
        addTags: ["Assigned"],
        phoneVar: "lead_phone",
        when: { var: "claimed_agent", notEquals: "none" }
      }
    ]
  };
  parseAiFlowDefinition(def);
  return def;
}

const TRIGGER = {
  channel: "sms",
  from: LEAD,
  windowText: `New lead submitted. Phone: ${LEAD}. Product: Auto.`
};

let db: SupabaseClient;

type Routing = Record<string, unknown>;

function routingOf(run: Awaited<ReturnType<typeof getRun>>): Routing {
  return ((run.context as { routing?: Routing }).routing ?? {}) as Routing;
}

async function seedPinnedRun(name: string): Promise<{ biz: string; runId: string }> {
  const biz = await seedBusiness(db, name);
  const { error } = await db.from("ai_flow_team_members").insert([
    {
      business_id: biz,
      name: "Dave Lane",
      phone_e164: DAVE,
      active: true,
      routing_enabled: true,
      named_routing_enabled: true,
      named_broadcast_enabled: true,
      team_broadcast_enabled: true,
      last_offered_at: new Date().toISOString()
    },
    {
      business_id: biz,
      name: "Amy Laidlaw",
      phone_e164: AMY,
      active: true,
      routing_enabled: true,
      named_routing_enabled: true,
      named_broadcast_enabled: true,
      team_broadcast_enabled: true
    }
  ]);
  if (error) throw new Error(`seedRoster: ${error.message}`);
  await seedContact(db, biz, LEAD);
  const flowId = await createFlow(db, biz, pinnedFlow());
  const runId = await enqueueRun(db, flowId, biz, TRIGGER);
  return { biz, runId };
}

/**
 * Persist exactly what the FIXED executeRun defer branch persists when
 * remindOrOwnerFallback defers on a mid-reminder dashboard claim: the
 * merged routing (the broadcast park plus the dashboard stamp, last_event
 * stamped "claim" by the call site), status queued at the route step, the
 * actions_taken note, earliest_claim_at now, and the pending step row
 * carrying the defer reason. Mirrors the worker's recordStep/updateRun
 * calls (keep in sync). The dashboard stamp carries no reply_from and no
 * offered: the broadcast park deleted both, which is the shape the
 * routeToTeamStep claim block's claimed_by / claimed_name fallbacks exist
 * for. Pre-fix code persisted last_event "timeout" here instead.
 */
async function persistDashboardClaimDefer(runId: string, biz: string): Promise<void> {
  const run = await getRun(db, runId);
  const routing = routingOf(run);
  routing.last_event = "claim";
  routing.claimed_by = DAVE;
  routing.claimed_name = "Dave Lane";
  routing.claimed_at_ms = Date.now();
  const vars = (run.context.vars ?? {}) as Record<string, unknown>;
  const prev = typeof vars.actions_taken === "string" ? vars.actions_taken : "";
  const note =
    "a claim landed while the reminder was being composed; reminder skipped, deferring to finalize it";
  vars.actions_taken = prev ? `${prev}; ${note}` : note;
  const nowIso = new Date().toISOString();
  const { error: stepErr } = await db.from("ai_flow_run_steps").upsert(
    {
      run_id: runId,
      business_id: biz,
      step_index: 1,
      step_type: "route_to_team",
      status: "pending",
      result: {
        deferred_until: nowIso,
        reason: "a claim landed mid-reminder; deferring to finalize it"
      },
      error: null,
      updated_at: nowIso
    },
    { onConflict: "run_id,step_index" }
  );
  if (stepErr) throw new Error(`persistDashboardClaimDefer step: ${stepErr.message}`);
  const { error } = await db
    .from("ai_flow_runs")
    .update({
      status: "queued",
      current_step: 1,
      context: { ...run.context, routing, vars },
      earliest_claim_at: nowIso,
      claimed_at: null
    })
    .eq("id", runId);
  if (error) throw new Error(`persistDashboardClaimDefer run: ${error.message}`);
}

/**
 * Same defer shape as persistDashboardClaimDefer, but for a dashboard claim
 * landing on a still-live SINGLE offer (Bugbot follow-up on PR #2295):
 * the single offer's park fields (offered / offered_name, the original
 * offeree) are still set alongside the dashboard stamp (claimed_by /
 * claimed_name, a different teammate), with no reply_from. Pre-fix the
 * claim block resolved through offered first and finalized the claim as
 * the offeree; the fixed derivation prefers the claim record, so the next
 * tick finalizes as the dashboard claimer.
 */
async function persistDashboardClaimDeferOnLiveSingleOffer(
  runId: string,
  biz: string
): Promise<void> {
  const run = await getRun(db, runId);
  const routing = routingOf(run);
  routing.last_event = "claim";
  routing.offered = DAVE;
  routing.offered_name = "Dave Lane";
  routing.claimed_by = AMY;
  routing.claimed_name = "Amy Laidlaw";
  routing.claimed_at_ms = Date.now();
  const vars = (run.context.vars ?? {}) as Record<string, unknown>;
  const prev = typeof vars.actions_taken === "string" ? vars.actions_taken : "";
  const note =
    "a claim landed while the reminder was being composed; reminder skipped, deferring to finalize it";
  vars.actions_taken = prev ? `${prev}; ${note}` : note;
  const nowIso = new Date().toISOString();
  const { error: stepErr } = await db.from("ai_flow_run_steps").upsert(
    {
      run_id: runId,
      business_id: biz,
      step_index: 1,
      step_type: "route_to_team",
      status: "pending",
      result: {
        deferred_until: nowIso,
        reason: "a claim landed mid-reminder; deferring to finalize it"
      },
      error: null,
      updated_at: nowIso
    },
    { onConflict: "run_id,step_index" }
  );
  if (stepErr) throw new Error(`persistDashboardClaimDefer step: ${stepErr.message}`);
  const { error } = await db
    .from("ai_flow_runs")
    .update({
      status: "queued",
      current_step: 1,
      context: { ...run.context, routing, vars },
      earliest_claim_at: nowIso,
      claimed_at: null
    })
    .eq("id", runId);
  if (error) throw new Error(`persistDashboardClaimDefer run: ${error.message}`);
}

beforeAll(() => {
  db = serviceDb();
});

describe("pinned dashboard-claim mid-reminder defer (real worker)", () => {
  it("resumes immediately and finalizes the dashboard claim with no second reminder", async () => {
    const { runId, biz } = await seedPinnedRun("IT pinned claim mid-reminder");
    await tickWorker();

    // Offer parked on the pinned agent.
    let run = await getRun(db, runId);
    expect(run.status).toBe("awaiting_agent");
    expect(routingOf(run).offered).toBe(DAVE);

    // Lapse the deadline so the next tick takes the timeout arm into the
    // reminder ladder. Round 1 fires legitimately: no claim exists yet.
    await ageRun(db, runId, { respond_by_at: minutesAgo(30) });
    await tickWorker();
    run = await getRun(db, runId);
    expect(run.status).toBe("awaiting_agent");
    expect(routingOf(run).reminder_rounds).toBe(1);
    expect(routingOf(run).offered_all).toEqual([DAVE]);

    // The dashboard claim lands mid-reminder: persist the defer the FIXED
    // code produces, then tick once to finalize it.
    await ageRun(db, runId, { respond_by_at: minutesAgo(30) });
    await persistDashboardClaimDefer(runId, biz);
    run = await getRun(db, runId);
    expect(run.status).toBe("queued");
    expect(routingOf(run).last_event).toBe("claim");
    expect(routingOf(run).claimed_by).toBe(DAVE);
    expect(routingOf(run).reminder_rounds).toBe(1);

    const ticked = await tickWorker();
    expect(ticked.processed).toBeGreaterThanOrEqual(1);

    run = await getRun(db, runId);
    expect(run.status).toBe("done");
    expect(run.context.vars?.claimed_agent).toBe("Dave Lane");
    expect(run.context.vars?.claimed_agent_phone).toBe(DAVE);
    const routing = routingOf(run);
    expect(routing.claimed_by).toBe(DAVE);
    expect(routing.claimed_name).toBe("Dave Lane");
    // No second reminder round was ever recorded: the ladder never fired
    // again after the claim. Round 1 above is the only one.
    expect(routing.reminder_rounds).toBe(1);
    const actionsTaken = String(run.context.vars?.actions_taken ?? "");
    expect(actionsTaken).toContain("deferring to finalize it");
    expect(actionsTaken).toContain("lead claimed by Dave Lane");
    expect(actionsTaken).not.toContain("round 2");

    const steps = await getSteps(db, runId);
    const route = steps.find((s) => s.step_type === "route_to_team");
    expect((route?.result as { routed?: string }).routed).toBe("claimed");
    expect((route?.result as { claimed_by?: string }).claimed_by).toBe(DAVE);
    expect(steps.find((s) => s.step_type === "update_contact")?.status).toBe("done");
  });

  it("finalizes a dashboard claim on a still-live single offer as the claimer, not the offeree", async () => {
    const { runId, biz } = await seedPinnedRun("IT pinned claim live single offer");
    await tickWorker();

    // Offer parked on the pinned agent as a SINGLE offer.
    let run = await getRun(db, runId);
    expect(run.status).toBe("awaiting_agent");
    expect(routingOf(run).offered).toBe(DAVE);
    expect(routingOf(run).offered_name).toBe("Dave Lane");

    // Lapse the deadline so the next tick takes the timeout arm into the
    // reminder ladder. Round 1 fires legitimately: no claim exists yet.
    await ageRun(db, runId, { respond_by_at: minutesAgo(30) });
    await tickWorker();
    run = await getRun(db, runId);
    expect(run.status).toBe("awaiting_agent");
    expect(routingOf(run).reminder_rounds).toBe(1);

    // The dashboard claim lands mid-reminder on the still-live single
    // offer: persist the defer the FIXED code produces, with the single
    // offer's park fields (offered / offered_name, the original offeree)
    // still set alongside the dashboard stamp, then tick once to finalize.
    await ageRun(db, runId, { respond_by_at: minutesAgo(30) });
    await persistDashboardClaimDeferOnLiveSingleOffer(runId, biz);
    run = await getRun(db, runId);
    expect(run.status).toBe("queued");
    expect(routingOf(run).last_event).toBe("claim");
    expect(routingOf(run).offered).toBe(DAVE);
    expect(routingOf(run).offered_name).toBe("Dave Lane");
    expect(routingOf(run).claimed_by).toBe(AMY);
    expect(routingOf(run).claimed_name).toBe("Amy Laidlaw");
    expect(routingOf(run).reply_from).toBeUndefined();
    expect(routingOf(run).reminder_rounds).toBe(1);

    const ticked = await tickWorker();
    expect(ticked.processed).toBeGreaterThanOrEqual(1);

    // Finalized as the dashboard claimer, NOT the original offeree.
    run = await getRun(db, runId);
    expect(run.status).toBe("done");
    expect(run.context.vars?.claimed_agent).toBe("Amy Laidlaw");
    expect(run.context.vars?.claimed_agent_phone).toBe(AMY);
    const routing = routingOf(run);
    expect(routing.claimed_by).toBe(AMY);
    expect(routing.claimed_name).toBe("Amy Laidlaw");
    // No second reminder round was ever recorded: the ladder never fired
    // again after the claim. Round 1 above is the only one.
    expect(routing.reminder_rounds).toBe(1);
    const actionsTaken = String(run.context.vars?.actions_taken ?? "");
    expect(actionsTaken).toContain("deferring to finalize it");
    expect(actionsTaken).toContain("lead claimed by Amy Laidlaw");
    expect(actionsTaken).not.toContain("round 2");

    const steps = await getSteps(db, runId);
    const route = steps.find((s) => s.step_type === "route_to_team");
    expect((route?.result as { routed?: string }).routed).toBe("claimed");
    expect((route?.result as { claimed_by?: string }).claimed_by).toBe(AMY);
    expect(steps.find((s) => s.step_type === "update_contact")?.status).toBe("done");
  });
});
