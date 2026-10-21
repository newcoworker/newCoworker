import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { seedBusiness, serviceDb } from "./harness";

/**
 * Oct 20 2026: a warm-call lead leg went to voicemail, the handoff session
 * flipped to done, and the reservation stayed active because the leg was
 * answered with no media stream. The next claim then lost the pre-dial
 * probe to concurrent_limit.
 *
 * voice_sweep_finished_reservations is the webhook backstop. It one-side
 * settles an active or pending_answer reservation whose session is done,
 * or that is older than the seconds it reserved, and leaves a live call
 * alone.
 */

process.env.NEXT_PUBLIC_SUPABASE_URL =
  process.env.ITEST_SUPABASE_URL ?? "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY =
  process.env.ITEST_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";

const TIER_CAP_SECONDS = 15_000;

async function reserve(db: SupabaseClient, businessId: string, periodStart: string, label: string) {
  const callControlId = `itest:warm-settle:${label}:${randomUUID()}`;
  const { data, error } = await db.rpc("voice_reserve_for_call", {
    p_business_id: businessId,
    p_call_control_id: callControlId,
    p_tier: "standard",
    p_max_concurrent: 3,
    p_stripe_period_start: periodStart,
    p_tier_cap_seconds: TIER_CAP_SECONDS
  });
  if (error) throw new Error(`reserve ${label}: ${error.message}`);
  expect((data as { ok: boolean }).ok).toBe(true);
  return callControlId;
}

async function stateOf(db: SupabaseClient, callControlId: string): Promise<string> {
  const { data, error } = await db
    .from("voice_reservations")
    .select("state")
    .eq("call_control_id", callControlId)
    .single();
  if (error) throw new Error(`state ${callControlId}: ${error.message}`);
  return (data as { state: string }).state;
}

describe("finished warm-call reservations settle", () => {
  const db = serviceDb();
  let businessId = "";
  let periodStart = "";

  beforeAll(async () => {
    businessId = await seedBusiness(db, "Warm-call reservation settle itest");
    periodStart = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    const { error } = await db.from("subscriptions").insert({
      id: randomUUID(),
      business_id: businessId,
      tier: "standard",
      status: "active",
      stripe_current_period_start: periodStart
    });
    if (error) throw new Error(`seed subscription: ${error.message}`);
  });

  it("settles a done lead leg and an expired hold, and leaves a live call active", async () => {
    const doneId = await reserve(db, businessId, periodStart, "done");
    const { error: answerErr } = await db.rpc("voice_mark_answer_issued", {
      p_call_control_id: doneId
    });
    if (answerErr) throw new Error(`mark answer: ${answerErr.message}`);
    const { error: sessErr } = await db.from("voice_handoff_sessions").insert({
      call_control_id: doneId,
      business_id: businessId,
      from_e164: "+15551212000",
      chain_from_e164: "+15551212000",
      status: "done"
    });
    if (sessErr) throw new Error(`seed done session: ${sessErr.message}`);

    const expiredId = await reserve(db, businessId, periodStart, "expired");
    const { error: ageErr } = await db
      .from("voice_reservations")
      .update({
        created_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
        reserved_total_seconds: 60
      })
      .eq("call_control_id", expiredId);
    if (ageErr) throw new Error(`age reservation: ${ageErr.message}`);

    const liveId = await reserve(db, businessId, periodStart, "live");
    const { error: liveAnswerErr } = await db.rpc("voice_mark_answer_issued", {
      p_call_control_id: liveId
    });
    if (liveAnswerErr) throw new Error(`mark live answer: ${liveAnswerErr.message}`);
    const { error: liveAgeErr } = await db
      .from("voice_reservations")
      .update({
        created_at: new Date().toISOString(),
        reserved_total_seconds: 3600
      })
      .eq("call_control_id", liveId);
    if (liveAgeErr) throw new Error(`refresh live reservation: ${liveAgeErr.message}`);
    const { error: liveSessErr } = await db.from("voice_handoff_sessions").insert({
      call_control_id: liveId,
      business_id: businessId,
      from_e164: "+15555550101",
      chain_from_e164: "+15555550101",
      status: "ai_intake"
    });
    if (liveSessErr) throw new Error(`seed live session: ${liveSessErr.message}`);

    const { data, error } = await db.rpc("voice_sweep_finished_reservations");
    if (error) throw new Error(`sweep: ${error.message}`);
    const ids = (data as { ids: string[] }).ids;
    expect(ids).toContain(doneId);
    expect(ids).toContain(expiredId);
    expect(ids).not.toContain(liveId);

    expect(await stateOf(db, doneId)).toBe("settled");
    expect(await stateOf(db, expiredId)).toBe("settled");
    expect(await stateOf(db, liveId)).toBe("active");

    const { data: bill, error: billErr } = await db
      .from("voice_settlements")
      .select("billable_seconds, no_turns_zero_billed")
      .eq("call_control_id", doneId)
      .single();
    if (billErr) throw new Error(`settlement read: ${billErr.message}`);
    expect(bill).toMatchObject({ billable_seconds: 0, no_turns_zero_billed: true });
  });

  it("reports the settled call id from the 5-minute maintenance sweep", async () => {
    const callControlId = await reserve(db, businessId, periodStart, "maintenance");
    const { error: answerErr } = await db.rpc("voice_mark_answer_issued", {
      p_call_control_id: callControlId
    });
    if (answerErr) throw new Error(`mark answer: ${answerErr.message}`);
    const { error: sessErr } = await db.from("voice_handoff_sessions").insert({
      call_control_id: callControlId,
      business_id: businessId,
      from_e164: "+15555550102",
      chain_from_e164: "+15555550102",
      status: "done"
    });
    if (sessErr) throw new Error(`seed session: ${sessErr.message}`);

    const { data, error } = await db.rpc("voice_run_maintenance_sweeps", {
      p_settlement_min_age: "15 minutes",
      p_session_stale: "15 minutes",
      p_res_unanswered: "3 minutes",
      p_res_no_ws: "10 minutes",
      p_sms_stale: "15 minutes"
    });
    if (error) throw new Error(`maintenance: ${error.message}`);
    const ids = (data as { finished_reservation_ids: string[] }).finished_reservation_ids;
    expect(ids).toContain(callControlId);
    expect(await stateOf(db, callControlId)).toBe("settled");
  });
});
