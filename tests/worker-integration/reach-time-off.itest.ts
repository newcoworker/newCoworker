import { beforeAll, describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  createFlow,
  enqueueRun,
  getRun,
  seedBusiness,
  seedContact,
  serviceDb,
  tickWorker
} from "./harness";

/**
 * Live-transfer ladders and call summaries against the REAL worker and a
 * REAL employee_time_off row.
 *
 * A unit test can mock the query. This one proves the columns the worker
 * reads (starts_on, ends_on, member_id) and that rotation happens BEFORE
 * the skip: Gabby would have rung first, she is on time off, Dave rings
 * first instead, and Amy stays on the ladder even with rotation off.
 *
 * The dates are a wide window, not a calendar vacation, so the assertion
 * does not rot. The Oct 15 to Nov 1 window is pinned in the unit test.
 *
 * The stamp and the system log happen before originate, so they hold even
 * when no real call can leave this harness.
 */

const LEAD = "+14165550181";
const DAVE = "+14165550981";
const GABBY = "+14165550982";
const AMY = "+14165550983";
const SERVICE = "+14165550984";

let db: SupabaseClient;

const ALL_ON = {
  routing_enabled: true,
  named_routing_enabled: true,
  named_broadcast_enabled: true,
  team_broadcast_enabled: true
};

/** Amy's live shape: reachable when a flow names her, never by rotation. */
const AMY_NAMED_ONLY = {
  routing_enabled: false,
  named_routing_enabled: true,
  named_broadcast_enabled: true,
  team_broadcast_enabled: false
};

async function seedRoster(biz: string): Promise<{ dave: string; gabby: string; amy: string }> {
  const { data, error } = await db
    .from("ai_flow_team_members")
    .insert([
      { business_id: biz, name: "Dave Lane", phone_e164: DAVE, active: true, ...ALL_ON },
      { business_id: biz, name: "Gabrielle Mota", phone_e164: GABBY, active: true, ...ALL_ON },
      { business_id: biz, name: "Amy Laidlaw", phone_e164: AMY, active: true, ...AMY_NAMED_ONLY }
    ])
    .select("id, name");
  if (error) throw new Error(`seedRoster: ${error.message}`);
  const byName = new Map((data ?? []).map((row) => [row.name as string, row.id as string]));
  return {
    dave: byName.get("Dave Lane")!,
    gabby: byName.get("Gabrielle Mota")!,
    amy: byName.get("Amy Laidlaw")!
  };
}

async function insertTimeOff(biz: string, memberId: string): Promise<void> {
  const { error } = await db.from("employee_time_off").insert({
    business_id: biz,
    member_id: memberId,
    starts_on: "2000-01-01",
    ends_on: "2099-12-31",
    note: "Vacation"
  });
  if (error) throw new Error(`insertTimeOff: ${error.message}`);
}

async function cursorOf(memberId: string): Promise<string | null> {
  const { data, error } = await db
    .from("ai_flow_team_members")
    .select("last_reach_first_at")
    .eq("id", memberId)
    .single();
  if (error) throw new Error(error.message);
  return (data as { last_reach_first_at: string | null }).last_reach_first_at;
}

async function handoffLog(biz: string): Promise<{ message: string; payload: Record<string, unknown> }> {
  const { data, error } = await db
    .from("system_logs")
    .select("message, payload, created_at")
    .eq("business_id", biz)
    .eq("event", "ai_flow_handoff_unavailable")
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw new Error(error.message);
  const row = (data ?? [])[0] as
    | { message: string; payload: Record<string, unknown> }
    | undefined;
  if (!row) throw new Error("expected ai_flow_handoff_unavailable");
  return row;
}

beforeAll(() => {
  db = serviceDb();
});

describe("live transfer skips time off (real worker)", () => {
  it("rotates first, then drops Gabby, and still rings Amy", async () => {
    const biz = await seedBusiness(db, "IT reach time off");
    const ids = await seedRoster(biz);
    await seedContact(db, biz, LEAD);
    await insertTimeOff(biz, ids.gabby);
    const stamped = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { error: preErr } = await db
      .from("ai_flow_team_members")
      .update({ last_reach_first_at: stamped })
      .eq("id", ids.dave);
    if (preErr) throw new Error(preErr.message);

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
            ringSeconds: 20
          },
          saveAs: "call_outcome"
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "sms",
      from: LEAD,
      windowText: `New seller lead. Phone: ${LEAD}. Wants to sell.`
    });
    await tickWorker();

    expect(await cursorOf(ids.gabby)).toBeNull();
    const daveStamp = await cursorOf(ids.dave);
    expect(daveStamp).not.toBeNull();
    expect(new Date(daveStamp!).getTime()).toBeGreaterThan(new Date(stamped).getTime());
    expect(await cursorOf(ids.amy)).toBeNull();

    const log = await handoffLog(biz);
    expect(log.message).toContain("not on the active, available roster");
    expect(log.payload.skipped).toEqual([GABBY]);
    expect(log.payload.rung).toEqual([DAVE, AMY]);
    expect(log.payload.notify_e164).toBe(DAVE);
    expect(log.payload.owner_alert_kept).toBe(false);

    const run = await getRun(db, runId);
    expect(run.last_error ?? "").not.toContain("no notify number");
  }, 120_000);

  it("still texts the owner when the owner is the only summary recipient and on time off", async () => {
    const biz = await seedBusiness(db, "IT owner alert during time off");
    const ids = await seedRoster(biz);
    await seedContact(db, biz, LEAD);
    await insertTimeOff(biz, ids.amy);
    const { error: telnyxErr } = await db.from("business_telnyx_settings").insert({
      business_id: biz,
      telnyx_messaging_profile_id: "itest-profile",
      telnyx_sms_from_e164: "+14165550900",
      forward_to_e164: AMY
    });
    if (telnyxErr) throw new Error(telnyxErr.message);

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
          notifyOwner: true,
          saveAs: "call_outcome"
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "sms",
      from: LEAD,
      windowText: `New seller lead. Phone: ${LEAD}. Wants to sell.`
    });
    await tickWorker();

    const log = await handoffLog(biz);
    expect(log.payload.owner_alert_kept).toBe(true);
    expect(log.payload.notify_e164).toBe(AMY);
    expect(log.message).toContain("not on the active, available roster");

    const run = await getRun(db, runId);
    expect(run.last_error ?? "").not.toContain("no notify number");
  }, 120_000);

  it("keeps a saved contact on the ladder when every roster teammate is on time off", async () => {
    const biz = await seedBusiness(db, "IT reach contact survives time off");
    const ids = await seedRoster(biz);
    await seedContact(db, biz, LEAD);
    await seedContact(db, biz, SERVICE, { display_name: "Answering service" });
    await insertTimeOff(biz, ids.dave);
    await insertTimeOff(biz, ids.gabby);
    const { data: contact, error: contactErr } = await db
      .from("contacts")
      .select("id")
      .eq("business_id", biz)
      .eq("customer_e164", SERVICE)
      .single();
    if (contactErr) throw new Error(contactErr.message);
    const contactId = (contact as { id: string }).id;

    const ref = (source: "employee" | "contact", id: string, label: string) => ({
      source,
      id,
      label
    });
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
              ref("employee", ids.dave, "Dave Lane"),
              ref("employee", ids.gabby, "Gabrielle Mota"),
              ref("contact", contactId, "Answering service")
            ],
            rotateFirst: 2,
            ringSeconds: 20
          },
          saveAs: "call_outcome"
        }
      ]
    };
    parseAiFlowDefinition(def);
    const flowId = await createFlow(db, biz, def);
    const runId = await enqueueRun(db, flowId, biz, {
      channel: "sms",
      from: LEAD,
      windowText: `New seller lead. Phone: ${LEAD}. Wants to sell.`
    });
    await tickWorker();

    expect(await cursorOf(ids.dave)).toBeNull();
    expect(await cursorOf(ids.gabby)).toBeNull();
    const log = await handoffLog(biz);
    expect(log.payload.rung).toEqual([SERVICE]);
    expect(log.payload.skipped).toEqual(expect.arrayContaining([DAVE, GABBY]));
    expect(log.payload.notify_e164).toBe(SERVICE);
    const run = await getRun(db, runId);
    expect(run.last_error ?? "").not.toContain("no notify number");
  }, 120_000);
});
