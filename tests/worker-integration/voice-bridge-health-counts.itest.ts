import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { seedBusiness, serviceDb } from "./harness";
import {
  countCentralRows,
  loadVoiceHealthOutageHistory,
  planVoiceHealthEmails
} from "../../supabase/functions/_shared/voice_bridge_health";

/**
 * The health mail's "since that heartbeat" counts are real filters on real
 * tables. A mocked query builder would stay green against a renamed column.
 * Reservations stay central. Calls and missed-call texts are counted here
 * the same way a non-vps tenant is counted; a vps tenant uses the box path,
 * which this stack does not host.
 */

process.env.NEXT_PUBLIC_SUPABASE_URL =
  process.env.ITEST_SUPABASE_URL ?? "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY =
  process.env.ITEST_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";

describe("voice bridge health counts since the last heartbeat", () => {
  const db = serviceDb();

  it("counts calls, reservations, and missed-call texts after the heartbeat only", async () => {
    const businessId = await seedBusiness(db, "Voice health count itest");
    const otherId = await seedBusiness(db, "Voice health count other");
    const heartbeat = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const before = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const after = new Date(Date.now() - 60 * 1000).toISOString();

    const reservation = {
      business_id: businessId,
      state: "settled",
      reserved_total_seconds: 60,
      stripe_period_start_key: heartbeat
    };
    const { error: oldReservation } = await db.from("voice_reservations").insert({
      ...reservation,
      call_control_id: `itest:health:old:${randomUUID()}`,
      created_at: before
    });
    expect(oldReservation).toBeNull();
    const { error: newReservation } = await db.from("voice_reservations").insert({
      ...reservation,
      call_control_id: `itest:health:new:${randomUUID()}`,
      created_at: after
    });
    expect(newReservation).toBeNull();

    const transcript = {
      business_id: businessId,
      model: "itest",
      status: "completed",
      direction: "inbound"
    };
    const { error: oldCall } = await db.from("voice_call_transcripts").insert({
      ...transcript,
      call_control_id: `itest:health:call-old:${randomUUID()}`,
      started_at: before
    });
    expect(oldCall).toBeNull();
    const { error: newCall } = await db.from("voice_call_transcripts").insert({
      ...transcript,
      call_control_id: `itest:health:call-new:${randomUUID()}`,
      started_at: after
    });
    expect(newCall).toBeNull();

    const text = {
      business_id: businessId,
      to_e164: "+16025550100",
      from_e164: "+16025550199",
      body: "missed you"
    };
    const { error: oldText } = await db.from("sms_outbound_log").insert({
      ...text,
      source: "missed_call_autotext",
      created_at: before
    });
    expect(oldText).toBeNull();
    const { error: missed } = await db.from("sms_outbound_log").insert({
      ...text,
      source: "missed_call_autotext",
      created_at: after
    });
    expect(missed).toBeNull();
    const { error: live } = await db.from("sms_outbound_log").insert({
      ...text,
      source: "voice_missed_live",
      created_at: after
    });
    expect(live).toBeNull();
    const { error: otherSource } = await db.from("sms_outbound_log").insert({
      ...text,
      source: "ai_flow",
      created_at: after
    });
    expect(otherSource).toBeNull();
    const { error: otherBusiness } = await db.from("sms_outbound_log").insert({
      ...text,
      business_id: otherId,
      source: "missed_call_autotext",
      created_at: after
    });
    expect(otherBusiness).toBeNull();

    const calls = await countCentralRows(db as never, {
      table: "voice_call_transcripts",
      businessId,
      sinceIso: heartbeat,
      sinceColumn: "started_at"
    });
    const reservations = await countCentralRows(db as never, {
      table: "voice_reservations",
      businessId,
      sinceIso: heartbeat,
      sinceColumn: "created_at"
    });
    const missedTexts = await countCentralRows(db as never, {
      table: "sms_outbound_log",
      businessId,
      sinceIso: heartbeat,
      sinceColumn: "created_at",
      sources: ["missed_call_autotext", "voice_missed_live"]
    });
    expect(calls).toEqual({ count: 1, capped: false });
    expect(reservations).toEqual({ count: 1, capped: false });
    expect(missedTexts).toEqual({ count: 2, capped: false });

    const outageKey = `stale:${businessId}:${heartbeat}`;
    const { error: recorded } = await db.rpc("telemetry_record", {
      p_event_type: "voice_bridge_health_outage_alert",
      p_payload: {
        outage_key: outageKey,
        business_id: businessId,
        kind: "stale",
        heartbeat_at: heartbeat,
        opened_at: heartbeat,
        business_name: "Voice health count itest",
        plan: "standard"
      }
    });
    expect(recorded).toBeNull();
    const history = await loadVoiceHealthOutageHistory(db as never, Date.now());
    expect(history?.some((row) => row.payload?.outage_key === outageKey)).toBe(true);
    const planned = planVoiceHealthEmails({
      nowMs: Date.now(),
      reminderMinutes: 60,
      staleSeconds: 300,
      stale: [
        {
          business_id: businessId,
          bridge_last_heartbeat_at: heartbeat,
          age_seconds: 3600
        }
      ],
      stuck: [],
      history,
      bridgeRows: [
        {
          business_id: businessId,
          bridge_last_heartbeat_at: heartbeat,
          bridge_stale_alert_muted: false
        }
      ]
    });
    expect(planned).toEqual([]);
  });
});
