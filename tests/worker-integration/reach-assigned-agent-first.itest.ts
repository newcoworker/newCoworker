import { beforeAll, describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  createFlow,
  enqueueRun,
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
 * The prepend happens BEFORE the originate POST by design (the chosen order
 * IS what gets dialed), so the rotation cursor is the observable: with the
 * option on, the assigned agent rings first, but the cursor still stamps the
 * authored rotation winner, never a rung only because it moved to the front,
 * so the next lead still rotates among the authored refs; without an owner
 * the authored winner is stamped instead. The move itself is pinned at the
 * unit level (tests/reach-assigned-agent.test.ts); the stamp cannot tell a
 * move from a prepend, only that the winner keeps the cursor.
 */

const LEAD = "+16025550177";
const SAM = "+16025550993";
const PAT = "+16025550994";
const ALEX = "+16025550995";
const JORDAN = "+16025550996";

let db: SupabaseClient;

async function seedRoster(biz: string): Promise<{ sam: string; pat: string; alex: string; jordan: string }> {
  const { data, error } = await db
    .from("ai_flow_team_members")
    .insert([
      { business_id: biz, name: "Sam Rivera", phone_e164: SAM, active: true },
      { business_id: biz, name: "Pat Example", phone_e164: PAT, active: true },
      { business_id: biz, name: "Alex Sample", phone_e164: ALEX, active: true },
      { business_id: biz, name: "Jordan Example", phone_e164: JORDAN, active: true }
    ])
    .select("id, name");
  if (error) throw new Error(`seedRoster: ${error.message}`);
  const byName = new Map((data ?? []).map((r) => [r.name as string, r.id as string]));
  return {
    sam: byName.get("Sam Rivera")!,
    pat: byName.get("Pat Example")!,
    alex: byName.get("Alex Sample")!,
    jordan: byName.get("Jordan Example")!
  };
}

function ladderFlow(ids: { sam: string; pat: string; alex: string }): Record<string, unknown> {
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
            ref(ids.sam, "Sam Rivera"),
            ref(ids.pat, "Pat Example"),
            ref(ids.alex, "Alex Sample")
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
  it("rings the owning employee first but stamps the authored rotation winner", async () => {
    const biz = await seedBusiness(db, "Assigned Agent First Test");
    const ids = await seedRoster(biz);
    // The lead belongs to Jordan, who is NOT on the authored ladder: the
    // prepend must put her first. (An owner already on the ladder moves to
    // the front instead, pinned at unit level, so Pat-as-owner would prove
    // the move fires; Jordan here proves the prepend fires.)
    await seedContact(db, biz, LEAD, { owner_employee_id: ids.jordan });

    const flowId = await createFlow(db, biz, ladderFlow(ids));
    await enqueueRun(db, flowId, biz, TRIGGER);
    await tickWorker();

    // Jordan rang first via the prepend, but the rotation cursor belongs to
    // the authored rotation winner (Sam, first by created_at on equal null
    // stamps): the prepended agent never takes the stamp, so the next lead
    // still rotates among the authored refs. Nobody past the window does either.
    expect(await cursorOf(ids.sam)).not.toBeNull();
    expect(await cursorOf(ids.jordan)).toBeNull();
    expect(await cursorOf(ids.pat)).toBeNull();
    expect(await cursorOf(ids.alex)).toBeNull();
  }, 120_000);

  it("stamps the authored winner when the owner moved to the front", async () => {
    const biz = await seedBusiness(db, "Assigned Agent First Moved Owner Test");
    const ids = await seedRoster(biz);
    // The lead belongs to Pat, who IS on the authored ladder (second): the
    // move must put her first on the ring, but the rotation cursor still
    // belongs to the authored rotation winner (Sam, first by created_at on
    // equal null stamps). A moved rung never takes the stamp for moving.
    await seedContact(db, biz, LEAD, { owner_employee_id: ids.pat });

    const flowId = await createFlow(db, biz, ladderFlow(ids));
    await enqueueRun(db, flowId, biz, TRIGGER);
    await tickWorker();

    expect(await cursorOf(ids.sam)).not.toBeNull();
    expect(await cursorOf(ids.pat)).toBeNull();
    expect(await cursorOf(ids.alex)).toBeNull();
    expect(await cursorOf(ids.jordan)).toBeNull();
  }, 120_000);

  it("leaves the authored ladder untouched when the contact has no owner", async () => {
    const biz = await seedBusiness(db, "Assigned Agent First Unowned Test");
    const ids = await seedRoster(biz);
    await seedContact(db, biz, LEAD);

    const flowId = await createFlow(db, biz, ladderFlow(ids));
    await enqueueRun(db, flowId, biz, TRIGGER);
    await tickWorker();

    // No owner, no prepend: rotation's authored winner (Sam) rings first.
    expect(await cursorOf(ids.sam)).not.toBeNull();
    expect(await cursorOf(ids.pat)).toBeNull();
    expect(await cursorOf(ids.alex)).toBeNull();
    expect(await cursorOf(ids.jordan)).toBeNull();
  }, 120_000);
});
