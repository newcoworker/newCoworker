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
 * settles an active or pending_answer reservation whose handoff session is
 * done, or whose media session has ended, and that has no still-open media
 * row. reserved_total_seconds is the billing grant, not a call lifetime, so
 * a long live call is left alone.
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
    // The suite holds several in-flight legs at once (a finished one, a live
    // one, and an aged grant). 3 is the old probe cap and refuses the fourth.
    p_max_concurrent: 10,
    p_stripe_period_start: periodStart,
    p_tier_cap_seconds: TIER_CAP_SECONDS
  });
  if (error) throw new Error(`reserve ${label}: ${error.message}`);
  const row = data as { ok?: boolean; reason?: string } | null;
  if (!row?.ok) throw new Error(`reserve ${label}: ${row?.reason ?? "not ok"}`);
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

  it("settles a finished session and leaves a live call and an aged grant alone", async () => {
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

    const endedMediaId = await reserve(db, businessId, periodStart, "ended-media");
    const { error: endedAnswerErr } = await db.rpc("voice_mark_answer_issued", {
      p_call_control_id: endedMediaId
    });
    if (endedAnswerErr) throw new Error(`mark ended answer: ${endedAnswerErr.message}`);
    const endedAt = new Date(Date.now() - 60 * 1000).toISOString();
    const { error: endedSessErr } = await db.from("voice_active_sessions").insert({
      call_control_id: endedMediaId,
      business_id: businessId,
      ended_at: endedAt
    });
    if (endedSessErr) throw new Error(`seed ended media: ${endedSessErr.message}`);

    const agedGrantId = await reserve(db, businessId, periodStart, "aged-grant");
    const { error: ageErr } = await db
      .from("voice_reservations")
      .update({
        created_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
        reserved_total_seconds: 60
      })
      .eq("call_control_id", agedGrantId);
    if (ageErr) throw new Error(`age reservation: ${ageErr.message}`);

    const longCallId = await reserve(db, businessId, periodStart, "long-call");
    const { error: longAnswerErr } = await db.rpc("voice_mark_answer_issued", {
      p_call_control_id: longCallId
    });
    if (longAnswerErr) throw new Error(`mark long answer: ${longAnswerErr.message}`);
    const { error: longAgeErr } = await db
      .from("voice_reservations")
      .update({
        created_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
        reserved_total_seconds: 60
      })
      .eq("call_control_id", longCallId);
    if (longAgeErr) throw new Error(`age long call: ${longAgeErr.message}`);
    const { error: longSessErr } = await db.from("voice_active_sessions").insert({
      call_control_id: longCallId,
      business_id: businessId
    });
    if (longSessErr) throw new Error(`seed live media: ${longSessErr.message}`);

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
    const body = data as { ids: string[]; unsettled_ids: string[] };
    const ids = body.ids;
    expect(ids).toContain(doneId);
    expect(ids).toContain(endedMediaId);
    expect(body.unsettled_ids).toEqual(expect.not.arrayContaining([doneId, endedMediaId]));
    expect(ids).not.toContain(agedGrantId);
    expect(ids).not.toContain(longCallId);
    expect(ids).not.toContain(liveId);

    expect(await stateOf(db, doneId)).toBe("settled");
    expect(await stateOf(db, endedMediaId)).toBe("settled");
    expect(await stateOf(db, agedGrantId)).toBe("pending_answer");
    expect(await stateOf(db, longCallId)).toBe("active");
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
    const summary = data as {
      finished_reservation_ids: string[];
      unsettled_reservation_ids: string[];
    };
    const ids = summary.finished_reservation_ids;
    expect(ids).toContain(callControlId);
    expect(summary.unsettled_reservation_ids).not.toContain(callControlId);
    expect(await stateOf(db, callControlId)).toBe("settled");
  });
});
