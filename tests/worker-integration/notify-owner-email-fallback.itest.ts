import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  createFlow,
  enqueueRun,
  getRun,
  getSteps,
  seedBusiness,
  serviceDb,
  tickWorker
} from "./harness";
import { startFakeApp, type FakeApp } from "./fake-app";

/**
 * notify_owner email fallback (real worker + real notifications function):
 * when the owner's forwarding number cannot receive our SMS (non-NANP; the
 * platform's long codes are domestic-only, Telnyx ticket #557577) or no
 * number is set at all, the notify CONTENT still reaches the owner through
 * the notifications function's email + dashboard legs, and the SMS leg is
 * recorded as skipped (`sms_fallback_source`) rather than re-attempted.
 *
 * Born from the Aug 6 2026 Canada-whitelist outage: James's notify_owner
 * texts burned four retries each and he never learned a new customer had
 * arrived. The rejected-at-carrier arm of the fallback shares this plumbing
 * and is pinned by unit tests (tests/owner-notify-fallback.test.ts).
 */

const TRIGGER = {
  channel: "webhook",
  from: "",
  windowText: "lead webhook"
};

function notifyFlow(): Record<string, unknown> {
  const def = {
    version: 1,
    trigger: { channel: "webhook", conditions: [] },
    steps: [{ id: "notify", type: "notify_owner", message: "A new lead arrived" }]
  };
  parseAiFlowDefinition(def);
  return def;
}

let db: SupabaseClient;
// The NANP control case sends a real (faked) Telnyx text; the fallback
// cases must complete with no Telnyx call at all.
let app: FakeApp;

beforeAll(async () => {
  db = serviceDb();
  app = await startFakeApp();
});

afterAll(async () => {
  await app.close();
});

async function fallbackRows(biz: string, runId: string) {
  const { data } = await db
    .from("notifications")
    .select("delivery_channel, status, payload")
    .eq("business_id", biz)
    .eq("payload->>taskType", "owner_notify_fallback")
    .eq("payload->>runId", runId);
  return (data ?? []) as Array<{
    delivery_channel: string;
    status: string;
    payload: Record<string, unknown>;
  }>;
}

/**
 * Seed the SMS config the same way the other worker itests do
 * (bad-phone-backstop.itest.ts). Without a messaging profile,
 * `messagingConfig` returns null and notify_owner returns early at its
 * `if (!cfg)` guard, so every assertion below would read a null `notified`
 * and the fallback logic under test would never be reached. The insert
 * error is checked rather than discarded, because a silently rejected seed
 * looks exactly like that same early return.
 */
async function seedSmsConfig(biz: string, forward?: string) {
  const row: Record<string, unknown> = {
    business_id: biz,
    telnyx_messaging_profile_id: "itest-profile",
    telnyx_sms_from_e164: "+16025550100"
  };
  if (forward) row.forward_to_e164 = forward;
  const { error } = await db.from("business_telnyx_settings").upsert(row);
  if (error) throw new Error(`telnyx settings: ${error.message}`);
}

/** A forwarding number and deliberately NO messaging profile. */
async function seedForwardOnly(biz: string, forward: string) {
  const { error } = await db
    .from("business_telnyx_settings")
    .upsert({ business_id: biz, forward_to_e164: forward });
  if (error) throw new Error(`telnyx settings: ${error.message}`);
}

describe("notify_owner email fallback (real worker)", () => {
  it("routes an unreachable (non-NANP) forwarding number to email, never attempting SMS", async () => {
    const biz = await seedBusiness(db, "IT notify fallback HK");
    await seedSmsConfig(biz, "+85261234567");
    const flowId = await createFlow(db, biz, notifyFlow());

    const runId = await enqueueRun(db, flowId, biz, TRIGGER, {});
    await tickWorker();

    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const notify = (await getSteps(db, runId)).find((s) => s.step_type === "notify_owner");
    expect(notify?.status).toBe("done");
    expect((notify?.result as { notified?: string }).notified).toBe("email");
    expect((notify?.result as { fallback?: string }).fallback).toBe("sms_unreachable");

    // The notifications function delivered the CONTENT (message, not a
    // generic failure line) and recorded the SMS leg as fallback-suppressed.
    const rows = await fallbackRows(biz, runId);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => String(r.payload.summary).includes("A new lead arrived"))).toBe(true);
    expect(rows.every((r) => r.payload.fallbackReason === "sms_unreachable")).toBe(true);
    const sms = rows.find((r) => r.delivery_channel === "sms");
    expect(sms?.status).toBe("skipped");
    const dashboard = rows.find((r) => r.delivery_channel === "dashboard");
    expect(dashboard?.status).toBe("sent");

    // No owner_notify text was attempted for this run.
    const { data: sends } = await db
      .from("sms_outbound_log")
      .select("id")
      .eq("business_id", biz)
      .eq("source", "owner_notify");
    expect((sends ?? []).length).toBe(0);
  });

  it("a business with NO forwarding number gets the content by email instead of silence", async () => {
    const biz = await seedBusiness(db, "IT notify fallback no phone");
    // SMS is fully configured here and only the forwarding number is
    // missing, so this exercises the no_phone branch on its own merit. With
    // no settings row at all it would pass for the wrong reason: the
    // `if (!cfg)` early return sits just below the no_phone branch.
    await seedSmsConfig(biz);
    const flowId = await createFlow(db, biz, notifyFlow());

    const runId = await enqueueRun(db, flowId, biz, TRIGGER, {});
    await tickWorker();

    expect((await getRun(db, runId)).status).toBe("done");
    const notify = (await getSteps(db, runId)).find((s) => s.step_type === "notify_owner");
    expect(notify?.status).toBe("done");
    expect((notify?.result as { notified?: string }).notified).toBe("email");
    expect((notify?.result as { fallback?: string }).fallback).toBe("no_phone");

    const rows = await fallbackRows(biz, runId);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.payload.fallbackReason === "no_phone")).toBe(true);
  });

  // Pins the CHECK ORDER, not just the outcome. An unreachable number cannot
  // receive our SMS whether or not we hold a messaging profile, so the email
  // has to win over the `if (!cfg)` guard. With the two the other way round
  // this exact tenant went silent, and no other case in this file catches it:
  // every other one seeds a profile.
  it("emails an unreachable number even with NO messaging profile configured", async () => {
    const biz = await seedBusiness(db, "IT notify fallback HK no profile");
    await seedForwardOnly(biz, "+85261234567");
    const flowId = await createFlow(db, biz, notifyFlow());

    const runId = await enqueueRun(db, flowId, biz, TRIGGER, {});
    await tickWorker();

    expect((await getRun(db, runId)).status).toBe("done");
    const notify = (await getSteps(db, runId)).find((s) => s.step_type === "notify_owner");
    expect(notify?.status).toBe("done");
    expect((notify?.result as { notified?: string }).notified).toBe("email");
    expect((notify?.result as { fallback?: string }).fallback).toBe("sms_unreachable");

    const rows = await fallbackRows(biz, runId);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.payload.fallbackReason === "sms_unreachable")).toBe(true);
  });

  // A reachable number with no profile anywhere. In production the platform
  // secret TELNYX_MESSAGING_PROFILE_ID makes this unreachable, which is why it
  // stays a silent no-op for the owner rather than a fourth fallback reason.
  // This suite is the one place it CAN be reached, because ci.yml deliberately
  // sets no global profile, so it is the only place the telemetry can be
  // proven. Without that record, the single scenario that reaches this line
  // (someone removing the platform secret) would drop every notify_owner in
  // the fleet with no signal anywhere.
  it("records telemetry rather than vanishing when no messaging profile resolves", async () => {
    const biz = await seedBusiness(db, "IT notify no messaging profile");
    await seedForwardOnly(biz, "+16025550199");
    const flowId = await createFlow(db, biz, notifyFlow());

    const runId = await enqueueRun(db, flowId, biz, TRIGGER, {});
    await tickWorker();

    expect((await getRun(db, runId)).status).toBe("done");
    const notify = (await getSteps(db, runId)).find((s) => s.step_type === "notify_owner");
    expect(notify?.status).toBe("done");
    // Silent for the owner, on purpose.
    expect((notify?.result as { notified?: string | null }).notified).toBeNull();
    // Never silent for us.
    const { data } = await db
      .from("telemetry_events")
      .select("event_type, payload")
      .eq("event_type", "ai_flow_notify_owner_no_messaging_config");
    const events = (data ?? []) as Array<{ payload: Record<string, unknown> }>;
    expect(events.some((e) => e.payload?.run_id === runId)).toBe(true);
  });

  it("a reachable NANP forwarding number still goes by SMS, no fallback rows", async () => {
    const biz = await seedBusiness(db, "IT notify fallback nanp");
    await seedSmsConfig(biz, "+16025550188");
    const flowId = await createFlow(db, biz, notifyFlow());

    const runId = await enqueueRun(db, flowId, biz, TRIGGER, {});
    await tickWorker();

    expect((await getRun(db, runId)).status).toBe("done");
    const notify = (await getSteps(db, runId)).find((s) => s.step_type === "notify_owner");
    expect(notify?.status).toBe("done");
    expect((notify?.result as { notified?: string }).notified).toBe("+16025550188");
    expect(await fallbackRows(biz, runId)).toHaveLength(0);
  });

  it("a capped (monthly SMS limit) owner still gets the content by email, and the one cap alert goes out", async () => {
    const biz = await seedBusiness(db, "IT notify fallback capped");
    // Starter cap is 150 units; the standard seed would need 5000.
    const { error: tierErr } = await db
      .from("businesses")
      .update({ tier: "starter" })
      .eq("id", biz);
    if (tierErr) throw new Error(`tier: ${tierErr.message}`);
    await seedSmsConfig(biz, "+16025550188");
    // The cap alert SMS needs a phone on the notifications target; the
    // forwarding number above is the worker's, not the alert target.
    const { error: prefsErr } = await db
      .from("notification_preferences")
      .insert({ business_id: biz, phone_number: "+16025550188" });
    if (prefsErr) throw new Error(`prefs: ${prefsErr.message}`);
    // Exhaust the starter cap in the current window (weighted-sms-metering
    // seeding: 15 messages at 150 units = the full allowance).
    const today = new Date().toISOString().slice(0, 10);
    const { error: seedErr } = await db.from("daily_usage").upsert(
      {
        business_id: biz,
        usage_date: today,
        voice_minutes_used: 0,
        sms_sent: 15,
        sms_text_units: 150,
        calls_made: 0,
        peak_concurrent_calls: 0,
        updated_at: new Date().toISOString()
      },
      { onConflict: "business_id,usage_date" }
    );
    if (seedErr) throw new Error(`daily_usage: ${seedErr.message}`);
    const flowId = await createFlow(db, biz, notifyFlow());

    const runId = await enqueueRun(db, flowId, biz, TRIGGER, {});
    await tickWorker();

    // The run completes (never dead-letters on the cap) with the content
    // delivered by email.
    expect((await getRun(db, runId)).status).toBe("done");
    const notify = (await getSteps(db, runId)).find((s) => s.step_type === "notify_owner");
    expect(notify?.status).toBe("done");
    expect((notify?.result as { notified?: string }).notified).toBe("email");
    expect((notify?.result as { fallback?: string }).fallback).toBe("monthly_sms_limit");

    const rows = await fallbackRows(biz, runId);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.payload.fallbackReason === "monthly_sms_limit")).toBe(true);
    const sms = rows.find((r) => r.delivery_channel === "sms");
    expect(sms?.status).toBe("skipped");
    const dashboard = rows.find((r) => r.delivery_channel === "dashboard");
    expect(dashboard?.status).toBe("sent");

    // No owner_notify text was attempted for this run.
    const { data: sends } = await db
      .from("sms_outbound_log")
      .select("id")
      .eq("business_id", biz)
      .eq("source", "owner_notify");
    expect((sends ?? []).length).toBe(0);

    // The single once-per-window cap alert went out as its own SMS, and
    // the guard row exists so a second capped send cannot spend another.
    const { data: capRows } = await db
      .from("notifications")
      .select("delivery_channel, status, payload")
      .eq("business_id", biz)
      .eq("payload->>taskType", "sms_cap_reached");
    const capSms = (capRows ?? []).find((r) => r.delivery_channel === "sms") as
      | { status: string }
      | undefined;
    expect(capSms?.status).toBe("sent");
    const { data: alertRows } = await db
      .from("usage_cap_alerts")
      .select("business_id, cap_kind, period_key")
      .eq("business_id", biz)
      .eq("cap_kind", "sms_monthly");
    expect((alertRows ?? []).length).toBe(1);
  });
});
