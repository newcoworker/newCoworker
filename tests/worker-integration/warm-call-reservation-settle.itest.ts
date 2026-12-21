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
 *
 * Dec 21 2026: after an AI-to-human transfer the bridge stops streaming, so
 * the media row has ended_at set while the caller and teammate keep
 * talking. The sweep settled that live call, freed the slot early, and sent
 * a false warning. An ended media row must not settle a call whose handoff
 * session is not done, until the hangup webhook marks it done or a
 * 4-hour abandoned-transfer backstop passes.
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

async function seedHandoff(
  db: SupabaseClient,
  businessId: string,
  callControlId: string,
  status: string,
  fromE164: string
) {
  const { error } = await db.from("voice_handoff_sessions").insert({
    call_control_id: callControlId,
    business_id: businessId,
    from_e164: fromE164,
    chain_from_e164: fromE164,
    status
  });
  if (error) throw new Error(`seed handoff ${status}: ${error.message}`);
}

async function seedEndedMedia(
  db: SupabaseClient,
  businessId: string,
  callControlId: string,
  endedAt: Date
) {
  const { error } = await db.from("voice_active_sessions").insert({
    call_control_id: callControlId,
    business_id: businessId,
    ended_at: endedAt.toISOString()
  });
  if (error) throw new Error(`seed ended media: ${error.message}`);
}

async function sweep(db: SupabaseClient): Promise<{ ids: string[]; unsettled_ids: string[] }> {
  const { data, error } = await db.rpc("voice_sweep_finished_reservations");
  if (error) throw new Error(`sweep: ${error.message}`);
  return data as { ids: string[]; unsettled_ids: string[] };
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

  it("does not settle a live transferred call whose AI media ended", async () => {
    // Dec 21 2026 shape: AI answered, bridged the caller to a teammate,
    // detached (media ended), and the humans kept talking. Handoff session
    // is still bridged, so the sweep must leave the reservation active.
    const bridgedId = await reserve(db, businessId, periodStart, "bridged-live");
    const { error: bridgedAnswerErr } = await db.rpc("voice_mark_answer_issued", {
      p_call_control_id: bridgedId
    });
    if (bridgedAnswerErr) throw new Error(`mark bridged answer: ${bridgedAnswerErr.message}`);
    await seedHandoff(db, businessId, bridgedId, "bridged", "+15555550103");
    await seedEndedMedia(db, businessId, bridgedId, new Date(Date.now() - 60 * 1000));

    // Same for ai_intake: media ended but the handoff session is not done.
    const intakeId = await reserve(db, businessId, periodStart, "intake-live");
    const { error: intakeAnswerErr } = await db.rpc("voice_mark_answer_issued", {
      p_call_control_id: intakeId
    });
    if (intakeAnswerErr) throw new Error(`mark intake answer: ${intakeAnswerErr.message}`);
    await seedHandoff(db, businessId, intakeId, "ai_intake", "+15555550104");
    await seedEndedMedia(db, businessId, intakeId, new Date(Date.now() - 60 * 1000));

    const body = await sweep(db);
    expect(body.ids).not.toContain(bridgedId);
    expect(body.ids).not.toContain(intakeId);
    expect(body.unsettled_ids).not.toContain(bridgedId);
    expect(body.unsettled_ids).not.toContain(intakeId);
    expect(await stateOf(db, bridgedId)).toBe("active");
    expect(await stateOf(db, intakeId)).toBe("active");
  });

  it("settles an abandoned transfer once the media ended over 4 hours ago", async () => {
    // Lost hangup webhook: handoff session never reached done, but the AI
    // media ended 5 hours ago, past the 4-hour backstop.
    const abandonedId = await reserve(db, businessId, periodStart, "bridged-abandoned");
    const { error: answerErr } = await db.rpc("voice_mark_answer_issued", {
      p_call_control_id: abandonedId
    });
    if (answerErr) throw new Error(`mark answer: ${answerErr.message}`);
    await seedHandoff(db, businessId, abandonedId, "bridged", "+15555550105");
    await seedEndedMedia(
      db,
      businessId,
      abandonedId,
      new Date(Date.now() - 5 * 60 * 60 * 1000)
    );

    const body = await sweep(db);
    expect(body.ids).toContain(abandonedId);
    expect(body.unsettled_ids).not.toContain(abandonedId);
    expect(await stateOf(db, abandonedId)).toBe("settled");
  });

  it("bills a skipped transferred call from AI media end when the hangup lands", async () => {
    // AI leg runs 90 seconds, bridges to a teammate, media ends. The sweep
    // skips the live call. The hangup arrives 49 minutes later (the Nov 24
    // 2026 tail). Finalize must bill least(telnyx_ended_at,
    // bridge_media_ended_at), i.e. the 90 second AI leg rounded per minute
    // to 120, not the full human conversation.
    const callControlId = await reserve(db, businessId, periodStart, "bridged-billing");
    const startedAt = new Date(Date.now() - 60 * 60 * 1000);
    const mediaEndedAt = new Date(startedAt.getTime() + 90 * 1000);
    const hangupAt = new Date(mediaEndedAt.getTime() + 49 * 60 * 1000);

    const { error: activateErr } = await db
      .from("voice_reservations")
      .update({
        state: "active",
        answer_issued_at: startedAt.toISOString(),
        ws_connected_at: startedAt.toISOString()
      })
      .eq("call_control_id", callControlId);
    if (activateErr) throw new Error(`activate reservation: ${activateErr.message}`);

    await seedHandoff(db, businessId, callControlId, "bridged", "+15555550106");
    await seedEndedMedia(db, businessId, callControlId, mediaEndedAt);

    // Bridge detach records bridge_media_ended_at on the settlement row.
    const { error: settleSeedErr } = await db.from("voice_settlements").insert({
      call_control_id: callControlId,
      business_id: businessId,
      bridge_media_ended_at: mediaEndedAt.toISOString(),
      first_signal_at: mediaEndedAt.toISOString()
    });
    if (settleSeedErr) throw new Error(`seed settlement: ${settleSeedErr.message}`);

    const { data: transcript, error: transcriptErr } = await db
      .from("voice_call_transcripts")
      .insert({
        business_id: businessId,
        call_control_id: callControlId,
        caller_e164: "+15555550106",
        model: "itest",
        status: "completed",
        direction: "inbound",
        started_at: startedAt.toISOString(),
        ended_at: mediaEndedAt.toISOString()
      })
      .select("id")
      .single();
    if (transcriptErr) throw new Error(`seed transcript: ${transcriptErr.message}`);
    const { error: turnsErr } = await db.from("voice_call_transcript_turns").insert([
      {
        transcript_id: (transcript as { id: string }).id,
        role: "caller",
        content: "Hello",
        turn_index: 0
      },
      {
        transcript_id: (transcript as { id: string }).id,
        role: "assistant",
        content: "Let me connect you.",
        turn_index: 1
      }
    ]);
    if (turnsErr) throw new Error(`seed turns: ${turnsErr.message}`);

    // Media ended about 59 minutes ago in wall-clock terms for this seed,
    // still inside the 4-hour backstop, and the handoff session is live.
    const body = await sweep(db);
    expect(body.ids).not.toContain(callControlId);
    expect(body.unsettled_ids).not.toContain(callControlId);
    expect(await stateOf(db, callControlId)).toBe("active");

    // Hangup webhook path: session done, telnyx_ended_at recorded, finalize.
    const { error: doneErr } = await db
      .from("voice_handoff_sessions")
      .update({ status: "done" })
      .eq("call_control_id", callControlId);
    if (doneErr) throw new Error(`mark session done: ${doneErr.message}`);
    const { error: telnyxErr } = await db
      .from("voice_settlements")
      .update({ telnyx_ended_at: hangupAt.toISOString() })
      .eq("call_control_id", callControlId);
    if (telnyxErr) throw new Error(`record hangup: ${telnyxErr.message}`);

    const { data: finalized, error: finalizeErr } = await db.rpc(
      "voice_try_finalize_settlement",
      { p_call_control_id: callControlId }
    );
    if (finalizeErr) throw new Error(`finalize: ${finalizeErr.message}`);
    expect(finalized).toMatchObject({ ok: true, billable_seconds: 120 });
    expect(await stateOf(db, callControlId)).toBe("settled");

    const { data: bill, error: billErr } = await db
      .from("voice_settlements")
      .select("billable_seconds")
      .eq("call_control_id", callControlId)
      .single();
    if (billErr) throw new Error(`settlement read: ${billErr.message}`);
    expect(bill).toMatchObject({ billable_seconds: 120 });
  });

  it("stale-settlement sweep does not finalize a live transferred call", async () => {
    // The bridge stamps first_signal_at when AI media ends at transfer, so
    // 20 minutes into a live bridged call the settlement row looks stale.
    // Neither the maintenance bundle nor the stale sweep alone may finalize
    // or settle it; past the 4-hour backstop the stale sweep must.
    const callControlId = await reserve(db, businessId, periodStart, "bridged-stale");
    const { error: answerErr } = await db.rpc("voice_mark_answer_issued", {
      p_call_control_id: callControlId
    });
    if (answerErr) throw new Error(`mark answer: ${answerErr.message}`);
    await seedHandoff(db, businessId, callControlId, "bridged", "+15555550107");
    const mediaEndedAt = new Date(Date.now() - 20 * 60 * 1000);
    await seedEndedMedia(db, businessId, callControlId, mediaEndedAt);
    const { error: settleSeedErr } = await db.from("voice_settlements").insert({
      call_control_id: callControlId,
      business_id: businessId,
      bridge_media_ended_at: mediaEndedAt.toISOString(),
      first_signal_at: mediaEndedAt.toISOString()
    });
    if (settleSeedErr) throw new Error(`seed settlement: ${settleSeedErr.message}`);

    const { data: summary, error: maintenanceErr } = await db.rpc(
      "voice_run_maintenance_sweeps",
      {
        p_settlement_min_age: "15 minutes",
        p_session_stale: "15 minutes",
        p_res_unanswered: "3 minutes",
        p_res_no_ws: "10 minutes",
        p_sms_stale: "15 minutes"
      }
    );
    if (maintenanceErr) throw new Error(`maintenance: ${maintenanceErr.message}`);
    const ids = (summary as { finished_reservation_ids: string[] })
      .finished_reservation_ids;
    expect(ids).not.toContain(callControlId);
    expect(await stateOf(db, callControlId)).toBe("active");

    const { error: staleErr } = await db.rpc("voice_sweep_stale_settlements", {
      p_min_age: "15 minutes"
    });
    if (staleErr) throw new Error(`stale sweep: ${staleErr.message}`);
    const { data: pending, error: pendingErr } = await db
      .from("voice_settlements")
      .select("finalized_at")
      .eq("call_control_id", callControlId)
      .single();
    if (pendingErr) throw new Error(`settlement read: ${pendingErr.message}`);
    expect((pending as { finalized_at: string | null }).finalized_at).toBeNull();
    expect(await stateOf(db, callControlId)).toBe("active");

    // Abandoned transfer: first signal over 4 hours old, backstop settles.
    const { error: ageErr } = await db
      .from("voice_settlements")
      .update({
        first_signal_at: new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString()
      })
      .eq("call_control_id", callControlId);
    if (ageErr) throw new Error(`age settlement: ${ageErr.message}`);
    const { error: staleErr2 } = await db.rpc("voice_sweep_stale_settlements", {
      p_min_age: "15 minutes"
    });
    if (staleErr2) throw new Error(`stale sweep backstop: ${staleErr2.message}`);
    const { data: finalized, error: finalizedErr } = await db
      .from("voice_settlements")
      .select("finalized_at")
      .eq("call_control_id", callControlId)
      .single();
    if (finalizedErr) throw new Error(`settlement read: ${finalizedErr.message}`);
    expect(
      (finalized as { finalized_at: string | null }).finalized_at
    ).not.toBeNull();
    expect(await stateOf(db, callControlId)).toBe("settled");
  });

  it("zombie sweep does not settle a live transferred call", async () => {
    // Bridge died at transfer without stamping ended_at: unended media row
    // silent for 20 minutes, handoff session still bridged. The zombie
    // sweep must leave it; past 4 hours silent it settles and reaps.
    const callControlId = await reserve(db, businessId, periodStart, "bridged-zombie");
    const { error: answerErr } = await db.rpc("voice_mark_answer_issued", {
      p_call_control_id: callControlId
    });
    if (answerErr) throw new Error(`mark answer: ${answerErr.message}`);
    await seedHandoff(db, businessId, callControlId, "ai_intake", "+15555550108");
    const { error: sessErr } = await db.from("voice_active_sessions").insert({
      call_control_id: callControlId,
      business_id: businessId,
      last_seen_at: new Date(Date.now() - 20 * 60 * 1000).toISOString()
    });
    if (sessErr) throw new Error(`seed zombie media: ${sessErr.message}`);

    const { error: zombieErr } = await db.rpc("voice_sweep_zombie_active_sessions", {
      p_stale: "15 minutes",
      p_hard: "24 hours"
    });
    if (zombieErr) throw new Error(`zombie sweep: ${zombieErr.message}`);
    expect(await stateOf(db, callControlId)).toBe("active");
    const { data: kept, error: keptErr } = await db
      .from("voice_active_sessions")
      .select("call_control_id")
      .eq("call_control_id", callControlId);
    if (keptErr) throw new Error(`media read: ${keptErr.message}`);
    expect(kept).toHaveLength(1);

    const { error: ageErr } = await db
      .from("voice_active_sessions")
      .update({
        last_seen_at: new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString()
      })
      .eq("call_control_id", callControlId);
    if (ageErr) throw new Error(`age media: ${ageErr.message}`);
    const { error: zombieErr2 } = await db.rpc("voice_sweep_zombie_active_sessions", {
      p_stale: "15 minutes",
      p_hard: "24 hours"
    });
    if (zombieErr2) throw new Error(`zombie sweep backstop: ${zombieErr2.message}`);
    expect(await stateOf(db, callControlId)).toBe("settled");
    const { data: reaped, error: reapedErr } = await db
      .from("voice_active_sessions")
      .select("call_control_id")
      .eq("call_control_id", callControlId);
    if (reapedErr) throw new Error(`media read: ${reapedErr.message}`);
    expect(reaped).toHaveLength(0);
  });
});
