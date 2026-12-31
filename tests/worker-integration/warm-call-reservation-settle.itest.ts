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
 *
 * Dec 22 2026: two more false warnings. A normal hangup raced the sweep
 * (media ended a fraction of a second before the Telnyx webhook), and a
 * single-leg transfer_to_owner / place_ai_call live transfer has no
 * handoff row at all, so the guard could not see it. The ended-media
 * case now has a 2-minute grace, and the bridge records a single-leg
 * transfer marker on the reservation that the sweeps skip while live.
 *
 * Dec 30 2026: an outbound voicemail leg had its handoff session marked
 * done seconds before the Telnyx hangup webhook settled it. A sweep in
 * that gap reported a false stuck reservation. A done handoff now gets
 * the same 2-minute webhook grace on every sweep arm.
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
    // The suite holds several in-flight legs at once (finished, live,
    // aged-grant, transferred, and done-handoff-grace cases). 3 is the old
    // probe cap and refuses later fixtures.
    p_max_concurrent: 20,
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
  fromE164: string,
  timestamps?: { createdAt?: Date; updatedAt?: Date }
) {
  const { error } = await db.from("voice_handoff_sessions").insert({
    call_control_id: callControlId,
    business_id: businessId,
    from_e164: fromE164,
    chain_from_e164: fromE164,
    status,
    ...(timestamps?.createdAt ? { created_at: timestamps.createdAt.toISOString() } : {}),
    ...(timestamps?.updatedAt ? { updated_at: timestamps.updatedAt.toISOString() } : {})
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


async function seedMarker(
  db: SupabaseClient,
  callControlId: string,
  at: Date,
  endedAt?: Date
) {
  const { error } = await db
    .from("voice_reservations")
    .update({
      single_leg_transfer_at: at.toISOString(),
      single_leg_transfer_ended_at: endedAt ? endedAt.toISOString() : null
    })
    .eq("call_control_id", callControlId);
  if (error) throw new Error(`seed marker: ${error.message}`);
}

async function markerOf(
  db: SupabaseClient,
  callControlId: string
): Promise<{ at: string | null; endedAt: string | null }> {
  const { data, error } = await db
    .from("voice_reservations")
    .select("single_leg_transfer_at, single_leg_transfer_ended_at")
    .eq("call_control_id", callControlId)
    .single();
  if (error) throw new Error(`marker read: ${error.message}`);
  const row = data as {
    single_leg_transfer_at: string | null;
    single_leg_transfer_ended_at: string | null;
  };
  return { at: row.single_leg_transfer_at, endedAt: row.single_leg_transfer_ended_at };
}

async function markAnswered(db: SupabaseClient, callControlId: string) {
  const { error } = await db.rpc("voice_mark_answer_issued", {
    p_call_control_id: callControlId
  });
  if (error) throw new Error(`mark answer: ${error.message}`);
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
      status: "done",
      updated_at: new Date(Date.now() - 3 * 60 * 1000).toISOString()
    });
    if (sessErr) throw new Error(`seed done session: ${sessErr.message}`);

    const endedMediaId = await reserve(db, businessId, periodStart, "ended-media");
    const { error: endedAnswerErr } = await db.rpc("voice_mark_answer_issued", {
      p_call_control_id: endedMediaId
    });
    if (endedAnswerErr) throw new Error(`mark ended answer: ${endedAnswerErr.message}`);
    // Ended media settles only once the end signal is at least
    // 2 minutes old (hangup-webhook grace), so seed it 3 minutes back.
    const endedAt = new Date(Date.now() - 3 * 60 * 1000).toISOString();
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
      status: "done",
      updated_at: new Date(Date.now() - 3 * 60 * 1000).toISOString()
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

  it("does not settle a normal call whose media ended 1 second ago", async () => {
    // Hangup race: bridge media closed, Telnyx hangup webhook in flight.
    // The 2-minute grace keeps the sweep from settling and warning; the
    // webhook then settles the call itself.
    const callControlId = await reserve(db, businessId, periodStart, "hangup-race");
    await markAnswered(db, callControlId);
    const mediaEndedAt = new Date(Date.now() - 1000);
    await seedEndedMedia(db, businessId, callControlId, mediaEndedAt);

    const body = await sweep(db);
    expect(body.ids).not.toContain(callControlId);
    expect(body.unsettled_ids).not.toContain(callControlId);
    expect(await stateOf(db, callControlId)).toBe("active");

    // Hangup webhook path: telnyx_ended_at recorded next to the bridge
    // media end, then finalize.
    const { error: settleErr } = await db.from("voice_settlements").insert({
      call_control_id: callControlId,
      business_id: businessId,
      bridge_media_ended_at: mediaEndedAt.toISOString(),
      telnyx_ended_at: new Date().toISOString(),
      first_signal_at: mediaEndedAt.toISOString()
    });
    if (settleErr) throw new Error(`seed settlement: ${settleErr.message}`);
    const { error: finalizeErr } = await db.rpc("voice_try_finalize_settlement", {
      p_call_control_id: callControlId
    });
    if (finalizeErr) throw new Error(`finalize: ${finalizeErr.message}`);
    expect(await stateOf(db, callControlId)).toBe("settled");

    const after = await sweep(db);
    expect(after.ids).not.toContain(callControlId);
  });

  it("settles a stuck ended-media call once the end signal is over 2 minutes old", async () => {
    const callControlId = await reserve(db, businessId, periodStart, "ended-media-stuck");
    await markAnswered(db, callControlId);
    await seedEndedMedia(
      db,
      businessId,
      callControlId,
      new Date(Date.now() - 3 * 60 * 1000)
    );

    const body = await sweep(db);
    expect(body.ids).toContain(callControlId);
    expect(body.unsettled_ids).not.toContain(callControlId);
    expect(await stateOf(db, callControlId)).toBe("settled");
  });


  it("waits for the hangup webhook after an outbound voicemail handoff finishes", async () => {
    // Dec 30 2026 shape: media ended, the handoff flipped done, and the
    // sweep ran in the same second as the hangup webhook. The webhook
    // must remain the settler so carrier duration and zone data land
    // before finalize, with exactly one 60-second charge.
    const callControlId = await reserve(db, businessId, periodStart, "voicemail-done-race");
    const startedAt = new Date(Date.now() - 70 * 1000);
    const mediaEndedAt = new Date(Date.now() - 10 * 1000);
    const { error: activateErr } = await db
      .from("voice_reservations")
      .update({
        state: "active",
        answer_issued_at: startedAt.toISOString(),
        ws_connected_at: startedAt.toISOString()
      })
      .eq("call_control_id", callControlId);
    if (activateErr) throw new Error(`activate reservation: ${activateErr.message}`);
    await seedEndedMedia(db, businessId, callControlId, mediaEndedAt);
    await seedHandoff(db, businessId, callControlId, "done", "+15555550112");

    const { data: transcript, error: transcriptErr } = await db
      .from("voice_call_transcripts")
      .insert({
        business_id: businessId,
        call_control_id: callControlId,
        caller_e164: "+15555550112",
        model: "itest",
        status: "completed",
        direction: "outbound",
        started_at: startedAt.toISOString(),
        ended_at: mediaEndedAt.toISOString()
      })
      .select("id")
      .single();
    if (transcriptErr) throw new Error(`seed transcript: ${transcriptErr.message}`);
    const { error: turnsErr } = await db.from("voice_call_transcript_turns").insert([
      {
        transcript_id: (transcript as { id: string }).id,
        role: "assistant",
        content: "Hello, this is a reminder.",
        turn_index: 0
      }
    ]);
    if (turnsErr) throw new Error(`seed turns: ${turnsErr.message}`);

    const raced = await sweep(db);
    expect(raced.ids).not.toContain(callControlId);
    expect(raced.unsettled_ids).not.toContain(callControlId);
    expect(await stateOf(db, callControlId)).toBe("active");
    const { data: beforeWebhook, error: beforeErr } = await db
      .from("voice_settlements")
      .select("call_control_id")
      .eq("call_control_id", callControlId);
    if (beforeErr) throw new Error(`settlement read: ${beforeErr.message}`);
    expect(beforeWebhook).toHaveLength(0);

    // Hangup webhook path, one second after the sweep in production.
    const { error: settleErr } = await db.from("voice_settlements").insert({
      call_control_id: callControlId,
      business_id: businessId,
      bridge_media_ended_at: mediaEndedAt.toISOString(),
      telnyx_ended_at: new Date().toISOString(),
      first_signal_at: mediaEndedAt.toISOString()
    });
    if (settleErr) throw new Error(`seed settlement: ${settleErr.message}`);
    const { data: finalized, error: finalizeErr } = await db.rpc(
      "voice_try_finalize_settlement",
      { p_call_control_id: callControlId }
    );
    if (finalizeErr) throw new Error(`finalize: ${finalizeErr.message}`);
    expect(finalized).toMatchObject({ ok: true, billable_seconds: 60 });
    expect(await stateOf(db, callControlId)).toBe("settled");

    const after = await sweep(db);
    expect(after.ids).not.toContain(callControlId);
    expect(after.unsettled_ids).not.toContain(callControlId);
    const { data: charges, error: chargesErr } = await db
      .from("voice_settlements")
      .select("billable_seconds, finalized_at")
      .eq("call_control_id", callControlId);
    if (chargesErr) throw new Error(`settlement read: ${chargesErr.message}`);
    expect(charges).toHaveLength(1);
    expect(charges?.[0]).toMatchObject({ billable_seconds: 60 });
    expect(charges?.[0]?.finalized_at).not.toBeNull();
  });

  it("applies the done-handoff grace with no media row, then settles after 2 minutes", async () => {
    const recentId = await reserve(db, businessId, periodStart, "done-no-media-recent");
    await markAnswered(db, recentId);
    await seedHandoff(db, businessId, recentId, "done", "+15555550113");

    const oldId = await reserve(db, businessId, periodStart, "done-no-media-old");
    await markAnswered(db, oldId);
    await seedHandoff(db, businessId, oldId, "done", "+15555550114", {
      createdAt: new Date(Date.now() - 10 * 60 * 1000),
      updatedAt: new Date(Date.now() - 3 * 60 * 1000)
    });

    const body = await sweep(db);
    expect(body.ids).not.toContain(recentId);
    expect(body.unsettled_ids).not.toContain(recentId);
    expect(body.ids).toContain(oldId);
    expect(body.unsettled_ids).not.toContain(oldId);
    expect(await stateOf(db, recentId)).toBe("active");
    expect(await stateOf(db, oldId)).toBe("settled");
  });

  it("recent done handoff blocks ended-media and abandoned-transfer arms", async () => {
    const endedMediaId = await reserve(db, businessId, periodStart, "done-ended-media-10m");
    await markAnswered(db, endedMediaId);
    await seedEndedMedia(
      db,
      businessId,
      endedMediaId,
      new Date(Date.now() - 10 * 60 * 1000)
    );
    await seedHandoff(db, businessId, endedMediaId, "done", "+15555550115");

    const abandonedId = await reserve(db, businessId, periodStart, "done-abandoned-5h");
    await markAnswered(db, abandonedId);
    const abandonedAt = new Date(Date.now() - 5 * 60 * 60 * 1000);
    await seedEndedMedia(db, businessId, abandonedId, abandonedAt);
    await seedMarker(db, abandonedId, abandonedAt);
    await seedHandoff(db, businessId, abandonedId, "done", "+15555550116");

    const body = await sweep(db);
    expect(body.ids).not.toContain(endedMediaId);
    expect(body.unsettled_ids).not.toContain(endedMediaId);
    expect(body.ids).not.toContain(abandonedId);
    expect(body.unsettled_ids).not.toContain(abandonedId);
    expect(await stateOf(db, endedMediaId)).toBe("active");
    expect(await stateOf(db, abandonedId)).toBe("active");
  });

  it("does not settle a live single-leg transfer whose AI media ended", async () => {
    // transfer_to_owner shape: no handoff row, marker on the reservation,
    // media ended 2.5 minutes ago (past the grace) while the caller and
    // owner keep talking.
    const callControlId = await reserve(db, businessId, periodStart, "single-leg-live");
    await markAnswered(db, callControlId);
    const mediaEndedAt = new Date(Date.now() - 150 * 1000);
    await seedEndedMedia(db, businessId, callControlId, mediaEndedAt);
    const { data: recorded, error: recordErr } = await db.rpc(
      "voice_record_single_leg_transfer",
      { p_call_control_id: callControlId }
    );
    if (recordErr) throw new Error(`record marker: ${recordErr.message}`);
    expect(recorded).toBe(true);
    await seedMarker(db, callControlId, mediaEndedAt);

    const body = await sweep(db);
    expect(body.ids).not.toContain(callControlId);
    expect(body.unsettled_ids).not.toContain(callControlId);
    expect(await stateOf(db, callControlId)).toBe("active");
  });

  it("settles normally after a failed transfer clears the marker", async () => {
    // Transfer failed, caller stayed with the AI, bridge cleared the
    // marker. The later normal hangup (ended media past the grace)
    // settles through the sweep backstop as before.
    const callControlId = await reserve(db, businessId, periodStart, "single-leg-cleared");
    await markAnswered(db, callControlId);
    await seedMarker(db, callControlId, new Date(Date.now() - 10 * 60 * 1000));
    const { data: cleared, error: clearErr } = await db.rpc(
      "voice_clear_single_leg_transfer",
      { p_call_control_id: callControlId }
    );
    if (clearErr) throw new Error(`clear marker: ${clearErr.message}`);
    expect(cleared).toBe(true);
    expect((await markerOf(db, callControlId)).at).toBeNull();
    expect((await markerOf(db, callControlId)).endedAt).not.toBeNull();
    await seedEndedMedia(
      db,
      businessId,
      callControlId,
      new Date(Date.now() - 3 * 60 * 1000)
    );

    const body = await sweep(db);
    expect(body.ids).toContain(callControlId);
    expect(await stateOf(db, callControlId)).toBe("settled");
  });

  it("wt hangup ends the marker and settles, so the next sweep reports nothing", async () => {
    const callControlId = await reserve(db, businessId, periodStart, "single-leg-hangup");
    await markAnswered(db, callControlId);
    const mediaEndedAt = new Date(Date.now() - 10 * 60 * 1000);
    await seedEndedMedia(db, businessId, callControlId, mediaEndedAt);
    await seedMarker(db, callControlId, mediaEndedAt);
    const { error: settleSeedErr } = await db.from("voice_settlements").insert({
      call_control_id: callControlId,
      business_id: businessId,
      bridge_media_ended_at: mediaEndedAt.toISOString(),
      first_signal_at: mediaEndedAt.toISOString()
    });
    if (settleSeedErr) throw new Error(`seed settlement: ${settleSeedErr.message}`);

    // Terminal wt: hangup webhook: end the marker, write telnyx_ended_at,
    // finalize. A redelivered hangup ends nothing the second time.
    const { data: ended, error: endErr } = await db.rpc(
      "voice_end_single_leg_transfer",
      { p_call_control_id: callControlId }
    );
    if (endErr) throw new Error(`end marker: ${endErr.message}`);
    expect(ended).toBe(true);
    expect((await markerOf(db, callControlId)).endedAt).not.toBeNull();
    const { error: telnyxErr } = await db
      .from("voice_settlements")
      .update({ telnyx_ended_at: new Date().toISOString() })
      .eq("call_control_id", callControlId);
    if (telnyxErr) throw new Error(`record hangup: ${telnyxErr.message}`);
    const { error: finalizeErr } = await db.rpc("voice_try_finalize_settlement", {
      p_call_control_id: callControlId
    });
    if (finalizeErr) throw new Error(`finalize: ${finalizeErr.message}`);
    expect(await stateOf(db, callControlId)).toBe("settled");

    const { data: endedAgain, error: endAgainErr } = await db.rpc(
      "voice_end_single_leg_transfer",
      { p_call_control_id: callControlId }
    );
    if (endAgainErr) throw new Error(`end marker again: ${endAgainErr.message}`);
    expect(endedAgain).toBe(false);

    const body = await sweep(db);
    expect(body.ids).not.toContain(callControlId);
    expect(body.unsettled_ids).not.toContain(callControlId);
  });

  it("ending a marker that was never recorded is a no-op", async () => {
    // Old bridge / caller-rule / cue leg: no marker, wt hangup settles
    // nothing and the reservation is untouched.
    const callControlId = await reserve(db, businessId, periodStart, "single-leg-none");
    const { data: ended, error: endErr } = await db.rpc(
      "voice_end_single_leg_transfer",
      { p_call_control_id: callControlId }
    );
    if (endErr) throw new Error(`end marker: ${endErr.message}`);
    expect(ended).toBe(false);
    expect(await stateOf(db, callControlId)).toBe("pending_answer");
  });

  it("attempt-scoped marker: late stamp never revives, failed retry never clears live", async () => {
    const callControlId = await reserve(db, businessId, periodStart, "single-leg-attempts");
    await markAnswered(db, callControlId);
    const attemptA = randomUUID();
    const attemptB = randomUUID();
    // Pre-stamp attempt A, its leg hangs up and ends the marker, then
    // the late post-success confirm for A must not revive it.
    const { data: recA } = await db.rpc("voice_record_single_leg_transfer", {
      p_call_control_id: callControlId,
      p_attempt_id: attemptA
    });
    expect(recA).toBe(true);
    const { data: endA } = await db.rpc("voice_end_single_leg_transfer", {
      p_call_control_id: callControlId,
      p_attempt_id: attemptA
    });
    expect(endA).toBe(true);
    const { data: lateA } = await db.rpc("voice_record_single_leg_transfer", {
      p_call_control_id: callControlId,
      p_attempt_id: attemptA
    });
    expect(lateA).toBe(false);
    expect((await markerOf(db, callControlId)).endedAt).not.toBeNull();

    // A new attempt B stamps fresh over the ended marker. A failed
    // retry attempt C neither overwrites nor clears B's live marker,
    // and B's failed-leg clear removes only B.
    const { data: recB } = await db.rpc("voice_record_single_leg_transfer", {
      p_call_control_id: callControlId,
      p_attempt_id: attemptB
    });
    expect(recB).toBe(true);
    const attemptC = randomUUID();
    const { data: recC } = await db.rpc("voice_record_single_leg_transfer", {
      p_call_control_id: callControlId,
      p_attempt_id: attemptC
    });
    expect(recC).toBe(false);
    const { data: clearC } = await db.rpc("voice_clear_single_leg_transfer", {
      p_call_control_id: callControlId,
      p_attempt_id: attemptC
    });
    expect(clearC).toBe(false);
    expect((await markerOf(db, callControlId)).at).not.toBeNull();
    const { data: endC } = await db.rpc("voice_end_single_leg_transfer", {
      p_call_control_id: callControlId,
      p_attempt_id: attemptC
    });
    expect(endC).toBe(false);
    const { data: clearB } = await db.rpc("voice_clear_single_leg_transfer", {
      p_call_control_id: callControlId,
      p_attempt_id: attemptB
    });
    expect(clearB).toBe(true);
    expect((await markerOf(db, callControlId)).at).toBeNull();
    expect((await markerOf(db, callControlId)).endedAt).not.toBeNull();
    // The clear is a tombstone: a late confirm for the cleared
    // attempt cannot revive it, but a genuinely new attempt stamps
    // fresh over it.
    const { data: lateB } = await db.rpc("voice_record_single_leg_transfer", {
      p_call_control_id: callControlId,
      p_attempt_id: attemptB
    });
    expect(lateB).toBe(false);
    expect((await markerOf(db, callControlId)).at).toBeNull();
    const attemptD = randomUUID();
    const { data: recD } = await db.rpc("voice_record_single_leg_transfer", {
      p_call_control_id: callControlId,
      p_attempt_id: attemptD
    });
    expect(recD).toBe(true);
    expect((await markerOf(db, callControlId)).at).not.toBeNull();
    expect((await markerOf(db, callControlId)).endedAt).toBeNull();
    expect(await stateOf(db, callControlId)).toBe("active");
  });

  it("done handoff does not settle a later live single-leg transfer", async () => {
    const callControlId = await reserve(db, businessId, periodStart, "done-plus-marker");
    await markAnswered(db, callControlId);
    await seedHandoff(db, businessId, callControlId, "done", "+15555550111", {
      updatedAt: new Date(Date.now() - 3 * 60 * 1000)
    });
    const mediaEndedAt = new Date(Date.now() - 10 * 60 * 1000);
    await seedEndedMedia(db, businessId, callControlId, mediaEndedAt);
    await seedMarker(db, callControlId, mediaEndedAt);

    const body = await sweep(db);
    expect(body.ids).not.toContain(callControlId);
    expect(await stateOf(db, callControlId)).toBe("active");

    // Past the 4-hour backstop the done arm settles again.
    const abandonedAt = new Date(Date.now() - 5 * 60 * 60 * 1000);
    await seedMarker(db, callControlId, abandonedAt);
    const { error: ageMediaErr } = await db
      .from("voice_active_sessions")
      .update({ ended_at: abandonedAt.toISOString() })
      .eq("call_control_id", callControlId);
    if (ageMediaErr) throw new Error(`age media: ${ageMediaErr.message}`);
    const aged = await sweep(db);
    expect(aged.ids).toContain(callControlId);
    expect(await stateOf(db, callControlId)).toBe("settled");
  });

  it("settles an abandoned single-leg transfer past the 4-hour backstop", async () => {
    // Lost wt hangup webhook: marker never ended, media ended 5 hours ago.
    const callControlId = await reserve(db, businessId, periodStart, "single-leg-abandoned");
    await markAnswered(db, callControlId);
    const mediaEndedAt = new Date(Date.now() - 5 * 60 * 60 * 1000);
    await seedEndedMedia(db, businessId, callControlId, mediaEndedAt);
    await seedMarker(db, callControlId, mediaEndedAt);

    // Same with no media row at all (bridge died before stamping).
    const noMediaId = await reserve(db, businessId, periodStart, "single-leg-abandoned-nomedia");
    await markAnswered(db, noMediaId);
    await seedMarker(db, noMediaId, mediaEndedAt);

    const body = await sweep(db);
    expect(body.ids).toContain(callControlId);
    expect(body.ids).toContain(noMediaId);
    expect(await stateOf(db, callControlId)).toBe("settled");
    expect(await stateOf(db, noMediaId)).toBe("settled");
  });

  it("bills a single-leg transfer from AI media end when the wt hangup lands", async () => {
    // AI leg runs 90 seconds, transfers to the owner, media ends. The
    // sweep skips the live marker. The wt hangup arrives 49 minutes
    // later. Finalize must bill least(telnyx_ended_at,
    // bridge_media_ended_at): the 90 second AI leg rounded per minute
    // to 120, not the full human conversation.
    const callControlId = await reserve(db, businessId, periodStart, "single-leg-billing");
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
    await seedEndedMedia(db, businessId, callControlId, mediaEndedAt);
    await seedMarker(db, callControlId, mediaEndedAt);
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
        caller_e164: "+15555550109",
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

    const body = await sweep(db);
    expect(body.ids).not.toContain(callControlId);
    expect(body.unsettled_ids).not.toContain(callControlId);
    expect(await stateOf(db, callControlId)).toBe("active");

    // Terminal wt: hangup webhook path.
    const { data: ended, error: endErr } = await db.rpc(
      "voice_end_single_leg_transfer",
      { p_call_control_id: callControlId }
    );
    if (endErr) throw new Error(`end marker: ${endErr.message}`);
    expect(ended).toBe(true);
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
  });

  it("stale-settlement sweep does not finalize a live single-leg transfer", async () => {
    const callControlId = await reserve(db, businessId, periodStart, "single-leg-stale");
    await markAnswered(db, callControlId);
    const mediaEndedAt = new Date(Date.now() - 20 * 60 * 1000);
    await seedEndedMedia(db, businessId, callControlId, mediaEndedAt);
    await seedMarker(db, callControlId, mediaEndedAt);
    const { error: settleSeedErr } = await db.from("voice_settlements").insert({
      call_control_id: callControlId,
      business_id: businessId,
      bridge_media_ended_at: mediaEndedAt.toISOString(),
      first_signal_at: mediaEndedAt.toISOString()
    });
    if (settleSeedErr) throw new Error(`seed settlement: ${settleSeedErr.message}`);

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

    // Abandoned transfer: marker and first signal over 4 hours old.
    const abandonedAt = new Date(Date.now() - 5 * 60 * 60 * 1000);
    await seedMarker(db, callControlId, abandonedAt);
    const { error: ageErr } = await db
      .from("voice_settlements")
      .update({ first_signal_at: abandonedAt.toISOString() })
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

  it("zombie sweep does not settle a live single-leg transfer", async () => {
    // Bridge died at transfer without stamping ended_at: unended media
    // row silent for 20 minutes, marker live. Past 4 hours it settles.
    const callControlId = await reserve(db, businessId, periodStart, "single-leg-zombie");
    await markAnswered(db, callControlId);
    const silentSince = new Date(Date.now() - 20 * 60 * 1000);
    const { error: sessErr } = await db.from("voice_active_sessions").insert({
      call_control_id: callControlId,
      business_id: businessId,
      last_seen_at: silentSince.toISOString()
    });
    if (sessErr) throw new Error(`seed zombie media: ${sessErr.message}`);
    await seedMarker(db, callControlId, silentSince);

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

    const abandonedAt = new Date(Date.now() - 5 * 60 * 60 * 1000);
    await seedMarker(db, callControlId, abandonedAt);
    const { error: ageErr } = await db
      .from("voice_active_sessions")
      .update({ last_seen_at: abandonedAt.toISOString() })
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
