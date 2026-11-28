import { beforeAll, describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  createFlow,
  enqueueRun,
  getRun,
  getSteps,
  seedBusiness,
  seedContact,
  serviceDb,
  tickWorker
} from "./harness";

/**
 * reachTeammate.reachAssignedAgentFirst against the REAL worker + Postgres:
 * the dialed contact's owning employee must ring FIRST on the reach ladder,
 * ahead of the authored refs, with rotation still ordering the authored refs
 * exactly as before.
 *
 * The prepend + stamp happen BEFORE the originate POST by design (the chosen
 * order IS what gets dialed), so the rotation cursor is the observable: with
 * the option on, the assigned agent is stamped as having rung first even
 * though rotation put an authored teammate first; without an owner the
 * authored winner is stamped instead. The once-only dedupe is pinned at the
 * unit level (tests/reach-assigned-agent.test.ts); the stamp cannot
 * distinguish it from a prepend.
 */

const LEAD = "+14165550177";
const DAVE = "+14165550993";
const GABBY = "+14165550994";
const AMY = "+14165550995";

let db: SupabaseClient;

async function seedRoster(biz: string): Promise<{ dave: string; gabby: string; amy: string }> {
  const { data, error } = await db
    .from("ai_flow_team_members")
    .insert([
      { business_id: biz, name: "Dave Lane", phone_e164: DAVE, active: true },
      { business_id: biz, name: "Gabrielle Mota", phone_e164: GABBY, active: true },
      { business_id: biz, name: "Amy Laidlaw", phone_e164: AMY, active: true }
    ])
    .select("id, name");
  if (error) throw new Error(`seedRoster: ${error.message}`);
  const byName = new Map((data ?? []).map((r) => [r.name as string, r.id as string]));
  return {
    dave: byName.get("Dave Lane")!,
    gabby: byName.get("Gabrielle Mota")!,
    amy: byName.get("Amy Laidlaw")!
  };
}

function ladderFlow(ids: { dave: string; gabby: string; amy: string }): Record<string, unknown> {
  const ref = (id: string, label: string) => ({ source: "employee", id, label });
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
        id: "ai_call_1",
        type: "place_ai_call",
        toVar: "lead_phone",
        personaTemplate: "Hi, is now a good time?",
        notifyFirstReachTarget: true,
        reachTeammate: {
          refs: [
            ref(ids.dave, "Dave Lane"),
            ref(ids.gabby, "Gabrielle Mota"),
            ref(ids.amy, "Amy Laidlaw")
          ],
          rotateFirst: 2,
          ringSeconds: 20,
          reachAssignedAgentFirst: true
        },
        saveAs: "call_outcome"
      }
    ]
  };
  parseAiFlowDefinition(def);
  return def;
}

const TRIGGER = {
  channel: "sms",
  from: LEAD,
  windowText: `New seller lead. Phone: ${LEAD}. Wants to sell.`
};

async function cursorOf(memberId: string): Promise<string | null> {
  const { data, error } = await db
    .from("ai_flow_team_members")
    .select("last_reach_first_at")
    .eq("id", memberId)
    .single();
  if (error) throw new Error(error.message);
  return (data as { last_reach_first_at: string | null }).last_reach_first_at;
}

beforeAll(() => {
  db = serviceDb();
});

describe("reach ladder assigned-agent-first", () => {
  it("stamps the owning employee as ringing first, ahead of the rotation winner", async () => {
    const biz = await seedBusiness(db, "Assigned Agent First Test");
    const ids = await seedRoster(biz);
    // The lead belongs to Gabby, who sits second in the authored ladder.
    await seedContact(db, biz, LEAD, { owner_employee_id: ids.gabby });

    const flowId = await createFlow(db, biz, ladderFlow(ids));
    const runId = await enqueueRun(db, flowId, biz, TRIGGER);
    await tickWorker();

    // TEMPORARY d1 diagnosis: what did the run actually do?
    const run = await getRun(db, runId);
    const steps = await getSteps(db, runId);
    const { data: contactRow } = await db
      .from("contacts")
      .select("id, owner_employee_id")
      .eq("business_id", biz)
      .eq("customer_e164", LEAD)
      .maybeSingle();
    const { data: ledger } = await db
      .from("voice_outbound_dial_log")
      .select("dedupe_key, status, to_e164")
      .eq("flow_id", flowId);
    console.log(
      "d1-debug test1",
      JSON.stringify({
        runStatus: run.status,
        lastError: run.last_error,
        vars: (run.context as { vars?: Record<string, unknown> }).vars,
        steps: steps.map((s) => ({ i: s.step_index, t: s.step_type, s: s.status, r: s.result })),
        contactRow,
        ledger,
        cursors: {
          gabby: await cursorOf(ids.gabby),
          dave: await cursorOf(ids.dave),
          amy: await cursorOf(ids.amy)
        }
      })
    );

    // Gabby rang first via the prepend, so she holds the cursor stamp;
    // rotation's authored winner (Dave, first by created_at on equal null
    // stamps) did not, and Amy past the window never does.
    expect(await cursorOf(ids.gabby)).not.toBeNull();
    expect(await cursorOf(ids.dave)).toBeNull();
    expect(await cursorOf(ids.amy)).toBeNull();
  }, 120_000);

  it("leaves the authored ladder untouched when the contact has no owner", async () => {
    const biz = await seedBusiness(db, "Assigned Agent First Unowned Test");
    const ids = await seedRoster(biz);
    await seedContact(db, biz, LEAD);

    const flowId = await createFlow(db, biz, ladderFlow(ids));
    await enqueueRun(db, flowId, biz, TRIGGER);
    await tickWorker();

    // No owner, no prepend: rotation's authored winner (Dave) rings first.
    expect(await cursorOf(ids.dave)).not.toBeNull();
    expect(await cursorOf(ids.gabby)).toBeNull();
    expect(await cursorOf(ids.amy)).toBeNull();
  }, 120_000);
});
