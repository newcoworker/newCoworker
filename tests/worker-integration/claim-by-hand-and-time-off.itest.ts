import { beforeAll, describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createFlow, enqueueRun, getRun, getSteps, seedBusiness, seedContact, serviceDb, tickWorker } from "./harness";

/**
 * Two real-worker proofs.
 *
 * A HomeLight-style claim click that cannot run (no render service in this
 * harness, the same permanent failure as a 404 from the portal) marks the
 * run failed and writes a "Claim this lead by hand" alert. A teammate on
 * time off is not in the audience. The generic opt-in failure page is not
 * also sent.
 *
 * Flow-sent team texts and owner notifications use the same availability
 * helper as live transfer. Someone on time off is skipped. The account
 * owner still gets the alert when they are the only recipient.
 */

const LEAD = "+14165550880";
const DAVE = "+14165550881";
const GABBY = "+14165550882";
const AMY = "+14165550883";
const JASON = "+14165550884";

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

function checked(def: Record<string, unknown>): Record<string, unknown> {
  parseAiFlowDefinition(def);
  return def;
}

async function seedRoster(
  biz: string,
  opts: { amyBroadcast?: boolean } = {}
): Promise<{ dave: string; gabby: string; amy: string; jason: string }> {
  const { data, error } = await db
    .from("ai_flow_team_members")
    .insert([
      {
        business_id: biz,
        name: "Dave Lane",
        phone_e164: DAVE,
        active: true,
        tags: ["seller"],
        routing_enabled: true,
        named_routing_enabled: true,
        named_broadcast_enabled: true,
        team_broadcast_enabled: true
      },
      {
        business_id: biz,
        name: "Gabrielle Mota",
        phone_e164: GABBY,
        active: true,
        tags: ["seller"],
        routing_enabled: true,
        named_routing_enabled: true,
        named_broadcast_enabled: true,
        team_broadcast_enabled: true
      },
      {
        business_id: biz,
        name: "Jason Lane",
        phone_e164: JASON,
        active: true,
        tags: ["buyer"],
        routing_enabled: true,
        named_routing_enabled: true,
        named_broadcast_enabled: true,
        team_broadcast_enabled: true
      },
      {
        business_id: biz,
        name: "Amy Laidlaw",
        phone_e164: AMY,
        active: true,
        tags: ["seller"],
        routing_enabled: false,
        named_routing_enabled: true,
        named_broadcast_enabled: true,
        team_broadcast_enabled: opts.amyBroadcast === true
      }
    ])
    .select("id, name");
  if (error) throw new Error(`seedRoster: ${error.message}`);
  const byName = new Map((data ?? []).map((row) => [row.name as string, row.id as string]));
  return {
    dave: byName.get("Dave Lane")!,
    gabby: byName.get("Gabrielle Mota")!,
    amy: byName.get("Amy Laidlaw")!,
    jason: byName.get("Jason Lane")!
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

async function seedForward(biz: string, forward: string): Promise<void> {
  const { error } = await db.from("business_telnyx_settings").insert({
    business_id: biz,
    forward_to_e164: forward
  });
  if (error) throw new Error(`telnyx settings: ${error.message}`);
}

const LEAD_VARS = {
  lead_name: "Maria",
  lead_type: "seller",
  city: "Mesa",
  price: "$420K",
  lead_phone: "+16025550100",
  lead_email: "maria@example.com",
  lead_url: "https://hmlt.co/abc"
};

/**
 * phoneVar must name a var an earlier step produces. extract_text with no
 * Gemini key fills a phone field from the trigger text (the same fallback
 * the worker uses in production), so the contact lookup still sees LEAD.
 */
function leadPhoneFlow(step: Record<string, unknown>): Record<string, unknown> {
  return checked({
    version: 1,
    trigger: { channel: "manual" },
    steps: [
      {
        id: "extract",
        type: "extract_text",
        fields: [{ name: "lead_phone", description: "The lead's phone number" }]
      },
      step
    ]
  });
}

const LEAD_TEXT = { channel: "manual", windowText: `New lead. Phone: ${LEAD}.` };

function notifyResult(steps: Array<{ step_type: string; result: unknown }>): {
  target?: string;
  notified?: string;
  would_notify_phones?: string[];
} {
  const step = steps.find((s) => s.step_type === "notify_lead_owner");
  if (!step) throw new Error("notify_lead_owner step did not run");
  return step.result as {
    target?: string;
    notified?: string;
    would_notify_phones?: string[];
  };
}

function claimFlow(stepId: string, target: string): Record<string, unknown> {
  return checked({
    version: 1,
    trigger: { channel: "webhook", conditions: [] },
    steps: [
      // urlVar must be produced by an earlier step. extract_url reads the
      // trigger URL, the same way a real HomeLight run learns the portal link.
      { id: "url", type: "extract_url", saveAs: "lead_url" },
      {
        id: stepId,
        type: "browse_action",
        urlVar: "lead_url",
        actions: [{ kind: "click_text", target }]
      }
    ]
  });
}

describe("claim failures page the owner to claim by hand", () => {
  it("fails the run and alerts, skipping the teammate on time off", async () => {
    const biz = await seedBusiness(db, "IT claim by hand");
    const ids = await seedRoster(biz);
    await insertTimeOff(biz, ids.gabby);
    await seedForward(biz, AMY);
    const { error: prefsErr } = await db
      .from("notification_preferences")
      .insert({ business_id: biz, aiflow_failure_alerts: true });
    if (prefsErr) throw new Error(prefsErr.message);

    const flowId = await createFlow(
      db,
      biz,
      claimFlow("claim_click", "Call me to claim referral")
    );
    const runId = await enqueueRun(
      db,
      flowId,
      biz,
      { channel: "webhook", url: "https://hmlt.co/abc", windowText: "HomeLight referral" },
      LEAD_VARS
    );
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("failed");
    expect(run.last_error ?? "").toContain("browse_action");

    const { data: logs, error: logErr } = await db
      .from("system_logs")
      .select("message, payload")
      .eq("business_id", biz)
      .eq("event", "ai_flow_claim_by_hand");
    if (logErr) throw new Error(logErr.message);
    expect(logs).toHaveLength(1);
    const log = logs![0] as { message: string; payload: { recipients: string[] } };
    expect(log.message).toContain("Claim this lead by hand: Maria, seller in Mesa (~$420K)");
    expect(log.message).toContain("+16025550100, maria@example.com");
    expect(log.message).toContain("https://hmlt.co/abc");
    expect(log.message).not.toContain("\u2014");
    expect(log.payload.recipients).toEqual([DAVE, AMY]);
    expect(log.payload.recipients).not.toContain(GABBY);

    const { data: notes, error: noteErr } = await db
      .from("notifications")
      .select("delivery_channel, status, summary, payload")
      .eq("business_id", biz)
      .eq("payload->>taskType", "aiflow_claim_by_hand")
      .eq("payload->>runId", runId);
    if (noteErr) throw new Error(noteErr.message);
    expect(notes).toHaveLength(1);
    const note = notes![0] as { delivery_channel: string; status: string; summary: string };
    expect(note.delivery_channel).toBe("dashboard");
    expect(note.status).toBe("sent");
    expect(note.summary).toContain("Claim this lead by hand");

    const { data: generic, error: genericErr } = await db
      .from("notifications")
      .select("id")
      .eq("business_id", biz)
      .eq("payload->>taskType", "aiflow_run_failed")
      .eq("payload->>runId", runId);
    if (genericErr) throw new Error(genericErr.message);
    expect(generic ?? []).toHaveLength(0);
  });

  it("does not treat a portal navigation click as a claim", async () => {
    const biz = await seedBusiness(db, "IT browse not a claim");
    await seedForward(biz, AMY);
    const flowId = await createFlow(db, biz, claimFlow("open_referrals", "Referrals"));
    const runId = await enqueueRun(
      db,
      flowId,
      biz,
      { channel: "webhook", url: "https://hmlt.co/abc" },
      { lead_name: "Maria" }
    );
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("failed");
    const { data, error } = await db
      .from("system_logs")
      .select("id")
      .eq("business_id", biz)
      .eq("event", "ai_flow_claim_by_hand");
    if (error) throw new Error(error.message);
    expect(data ?? []).toHaveLength(0);
  });
});

describe("flow alerts skip time off", () => {
  it("team texts skip the teammate on time off and still include the one who is working", async () => {
    const biz = await seedBusiness(db, "IT team text time off");
    const ids = await seedRoster(biz);
    await insertTimeOff(biz, ids.gabby);
    await seedForward(biz, AMY);
    const flowId = await createFlow(
      db,
      biz,
      checked({
        version: 1,
        trigger: { channel: "manual" },
        steps: [
          {
            id: "lost_alert",
            type: "notify_lead_owner",
            message: "Unclaimed HomeLight lead",
            unownedFallback: "team",
            teamTagTemplate: "seller"
          }
        ]
      })
    );
    const runId = await enqueueRun(db, flowId, biz, { channel: "manual" });
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");
    const step = (await getSteps(db, runId))[0];
    const result = step.result as {
      target?: string;
      would_notify_phones?: string[];
      skipped_unavailable?: number;
    };
    expect(step.status).toBe("done");
    expect(result.target).toBe("team_broadcast");
    expect(result.would_notify_phones).toEqual([DAVE]);
    expect(result.skipped_unavailable).toBe(1);
  });

  it("falls through to the owner when the whole team is on time off, and still alerts that owner", async () => {
    const biz = await seedBusiness(db, "IT team all off");
    const ids = await seedRoster(biz);
    await insertTimeOff(biz, ids.dave);
    await insertTimeOff(biz, ids.gabby);
    await insertTimeOff(biz, ids.jason);
    await insertTimeOff(biz, ids.amy);
    await seedForward(biz, AMY);
    const flowId = await createFlow(
      db,
      biz,
      checked({
        version: 1,
        trigger: { channel: "manual" },
        steps: [
          {
            id: "lost_alert",
            type: "notify_lead_owner",
            message: "Unclaimed HomeLight lead",
            unownedFallback: "team",
            teamTagTemplate: "seller"
          }
        ]
      })
    );
    const runId = await enqueueRun(db, flowId, biz, { channel: "manual" });
    await tickWorker();
    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const step = (await getSteps(db, runId))[0];
    const result = step.result as {
      target?: string;
      notified?: string | null;
      alert_to?: string;
      fallback?: string;
    };
    expect(result.target).toBe("business_owner");
    expect(result.notified).toBeNull();
    expect(result.alert_to).toBe(AMY);
    expect(result.fallback).toBeUndefined();
  });

  it("keeps the account owner when they own the lead and are the only person left on time off", async () => {
    const biz = await seedBusiness(db, "IT owner lead time off");
    const ids = await seedRoster(biz);
    await insertTimeOff(biz, ids.gabby);
    await seedForward(biz, GABBY);
    await seedContact(db, biz, LEAD, { owner_employee_id: ids.gabby });
    const flowId = await createFlow(
      db,
      biz,
      leadPhoneFlow({
        id: "owned_alert",
        type: "notify_lead_owner",
        message: "Your lead replied",
        phoneVar: "lead_phone",
        unownedFallback: "team"
      })
    );
    const runId = await enqueueRun(db, flowId, biz, LEAD_TEXT);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");
    const result = notifyResult(await getSteps(db, runId));
    expect(result.target).toBe("contact_owner");
    expect(result.notified).toBe(GABBY);
  });

  it("does not text a teammate who owns the lead when they are on time off", async () => {
    const biz = await seedBusiness(db, "IT owned teammate time off");
    const ids = await seedRoster(biz);
    await insertTimeOff(biz, ids.gabby);
    await seedForward(biz, AMY);
    await seedContact(db, biz, LEAD, { owner_employee_id: ids.gabby });
    const flowId = await createFlow(
      db,
      biz,
      leadPhoneFlow({
        id: "owned_alert",
        type: "notify_lead_owner",
        message: "Your lead replied",
        phoneVar: "lead_phone",
        unownedFallback: "team",
        teamTagTemplate: "seller"
      })
    );
    const runId = await enqueueRun(db, flowId, biz, LEAD_TEXT);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");
    const result = notifyResult(await getSteps(db, runId));
    expect(result.target).toBe("team_broadcast");
    expect(result.would_notify_phones).toEqual([DAVE]);
    expect(result.notified).not.toBe(GABBY);
  });

  it("skips an internal teammate text when that person is on time off and nobody else can take it", async () => {
    const biz = await seedBusiness(db, "IT sms skip time off");
    const ids = await seedRoster(biz);
    await insertTimeOff(biz, ids.gabby);
    const flowId = await createFlow(
      db,
      biz,
      checked({
        version: 1,
        trigger: { channel: "manual" },
        steps: [
          {
            id: "to_agent",
            type: "send_sms",
            to: "{{vars.claimed_agent_phone}}",
            body: "You have Maria"
          }
        ]
      })
    );
    const runId = await enqueueRun(
      db,
      flowId,
      biz,
      { channel: "manual" },
      { claimed_agent_phone: GABBY }
    );
    await tickWorker();
    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const result = (await getSteps(db, runId))[0].result as { skipped?: string; to?: string };
    expect(result.skipped).toBe("unavailable");
    expect(result.to).toBe(GABBY);
  });

  it("redirects an internal teammate text to the owner when the teammate is on time off", async () => {
    const biz = await seedBusiness(db, "IT sms redirect time off");
    const ids = await seedRoster(biz);
    await insertTimeOff(biz, ids.gabby);
    await seedForward(biz, AMY);
    const flowId = await createFlow(
      db,
      biz,
      checked({
        version: 1,
        trigger: { channel: "manual" },
        steps: [
          {
            id: "to_agent",
            type: "send_sms",
            to: "{{vars.claimed_agent_phone}}",
            body: "You have Maria"
          }
        ]
      })
    );
    const runId = await enqueueRun(
      db,
      flowId,
      biz,
      { channel: "manual" },
      { claimed_agent_phone: GABBY }
    );
    await tickWorker();
    const run = await getRun(db, runId);
    expect(String(run.context.vars?.actions_taken ?? "")).toContain(
      `redirected the teammate text from ${GABBY} to ${AMY}`
    );
    // The harness has no Telnyx profile, so the send fails after the
    // redirect. A failed step stores a null result. An unavailable skip
    // would have finished the run as done instead.
    expect(run.status).toBe("failed");
    expect(run.last_error ?? "").toContain("Telnyx messaging is not configured");
    const result = (await getSteps(db, runId))[0].result as { skipped?: string } | null;
    expect(result?.skipped).not.toBe("unavailable");
  });

  it("does not filter a text to the lead", async () => {
    const biz = await seedBusiness(db, "IT lead sms not filtered");
    const ids = await seedRoster(biz);
    await insertTimeOff(biz, ids.gabby);
    await seedForward(biz, AMY);
    const flowId = await createFlow(
      db,
      biz,
      checked({
        version: 1,
        trigger: { channel: "manual" },
        steps: [
          {
            id: "lead_sms",
            type: "send_sms",
            to: LEAD,
            body: "Hi Maria"
          }
        ]
      })
    );
    const runId = await enqueueRun(db, flowId, biz, { channel: "manual" }, { lead_phone: LEAD });
    await tickWorker();
    const run = await getRun(db, runId);
    expect(String(run.context.vars?.actions_taken ?? "")).not.toContain("redirected");
    const result = (await getSteps(db, runId))[0].result as { skipped?: string };
    expect(result?.skipped).not.toBe("unavailable");
  });

  it("skips a teammate WhatsApp when that person is on time off and there is no owner number", async () => {
    const biz = await seedBusiness(db, "IT whatsapp time off");
    const ids = await seedRoster(biz);
    await insertTimeOff(biz, ids.gabby);
    const flowId = await createFlow(
      db,
      biz,
      checked({
        version: 1,
        trigger: { channel: "manual" },
        steps: [
          {
            id: "to_agent_wa",
            type: "send_whatsapp",
            to: "{{vars.claimed_agent_phone}}",
            body: "You have Maria"
          }
        ]
      })
    );
    const runId = await enqueueRun(
      db,
      flowId,
      biz,
      { channel: "manual" },
      { claimed_agent_phone: GABBY }
    );
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");
    const result = (await getSteps(db, runId))[0].result as { skipped?: string };
    expect(result.skipped).toBe("unavailable");
  });
});
