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
 * The mid-reminder claim race (Gabrielle Mota, Nov 5 2026: the final
 * reminder for Aaron Wiksten went out 49 seconds before her "1" landed).
 *
 * The worker's reminder ladder composes from the leased snapshot, so a
 * claim landing mid-composition must NOT produce a stale "still unclaimed"
 * reminder, and the park write that follows must NOT clobber the claim.
 * remindOrOwnerFallback re-reads the row fresh and, on a fresh claim,
 * defers with the merged routing so the next tick finalizes it.
 *
 * The interleave itself cannot be driven black-box through tickWorker (a
 * webhook "1" cannot stamp while the run is leased, and a concurrent stamp
 * would be timing-dependent), so this pins the deterministic half the
 * production fix relies on: the exact state executeRun's defer branch
 * persists for a mid-reminder claim resumes immediately (earliest_claim_at
 * is now, not a future quiet-hours slot) and the next tick finalizes the
 * claim with NO reminder round recorded. The detection itself is pinned by
 * the freshOfferEvent / mergeFreshOfferRouting unit tests.
 */

const LEAD = "+14165550166";
const DAVE = "+14165550991";
const AMY = "+14165550992";

function broadcastFlow(): Record<string, unknown> {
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
        agentNames: ["Dave Lane", "Amy Laidlaw"],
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

async function seedBroadcastRun(name: string): Promise<{ biz: string; runId: string }> {
  const biz = await seedBusiness(db, name);
  const { error } = await db.from("ai_flow_team_members").insert([
    { business_id: biz, name: "Dave Lane", phone_e164: DAVE, active: true },
    { business_id: biz, name: "Amy Laidlaw", phone_e164: AMY, active: true }
  ]);
  if (error) throw new Error(`seedRoster: ${error.message}`);
  await seedContact(db, biz, LEAD);
  const flowId = await createFlow(db, biz, broadcastFlow());
  const runId = await enqueueRun(db, flowId, biz, TRIGGER);
  return { biz, runId };
}

/**
 * Persist exactly what executeRun's defer branch persists when
 * remindOrOwnerFallback defers on a mid-reminder claim: the merged routing
 * (snapshot + the fresh claim), status queued at the route step, the
 * actions_taken note, earliest_claim_at now, and the pending step row
 * carrying the defer reason. Mirrors the worker's recordStep/updateRun
 * calls (keep in sync).
 */
async function persistMidReminderDefer(runId: string, biz: string): Promise<void> {
  const run = await getRun(db, runId);
  const routing = routingOf(run);
  routing.last_event = "claim";
  routing.reply_from = AMY;
  routing.offered = AMY;
  routing.offered_name = "Amy Laidlaw";
  routing.claimed_by = AMY;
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
  if (stepErr) throw new Error(`persistMidReminderDefer step: ${stepErr.message}`);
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
  if (error) throw new Error(`persistMidReminderDefer run: ${error.message}`);
}

beforeAll(() => {
  db = serviceDb();
});

describe("mid-reminder claim defer (real worker)", () => {
  it("resumes immediately and finalizes the claim with no reminder sent", async () => {
    const { runId, biz } = await seedBroadcastRun("IT claim mid-reminder");
    await tickWorker();

    // Fan-out parked; lapse the deadline so the next tick takes the
    // timeout arm into the reminder ladder.
    await ageRun(db, runId, { respond_by_at: minutesAgo(30) });

    // The claim lands mid-reminder: persist the defer, then tick once.
    await persistMidReminderDefer(runId, biz);
    const ticked = await tickWorker();
    expect(ticked.processed).toBeGreaterThanOrEqual(1);

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    expect(run.context.vars?.claimed_agent).toBe("Amy Laidlaw");
    expect(run.context.vars?.claimed_agent_phone).toBe(AMY);
    const routing = routingOf(run);
    expect(routing.claimed_by).toBe(AMY);
    expect(routing.claimed_name).toBe("Amy Laidlaw");
    // No reminder round was ever recorded: the ladder never fired.
    expect(routing.reminder_rounds).toBeUndefined();
    const actionsTaken = String(run.context.vars?.actions_taken ?? "");
    expect(actionsTaken).toContain("deferring to finalize it");
    expect(actionsTaken).not.toContain("still unclaimed");

    const steps = await getSteps(db, runId);
    const route = steps.find((s) => s.step_type === "route_to_team");
    expect((route?.result as { routed?: string }).routed).toBe("claimed");
    expect(steps.find((s) => s.step_type === "update_contact")?.status).toBe("done");
  });
});
