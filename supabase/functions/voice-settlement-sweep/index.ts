/**
 * §11 maintenance: stale settlements, zombie voice_active_sessions, stale reservations,
 * SMS jobs stuck in processing, expired stream_url_nonces. Invoke on a schedule with
 * Authorization: Bearer INTERNAL_CRON_SECRET.
 */
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.45.0";
import { assertCronAuth } from "../_shared/cron_auth.ts";
import { systemLog } from "../_shared/system_log.ts";
import { telemetryRecord } from "../_shared/telemetry.ts";
import {
  alertStuckReservations,
  planVoiceReservationIncident,
  shouldRecordVoiceIncident,
  stuckReservationIds,
  unsettledReservationIds,
  type VoiceHealthLog
} from "../_shared/voice_settlement.ts";

serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  if (!(await assertCronAuth(req))) {
    return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceKey) {
    return new Response("Server misconfigured", { status: 500 });
  }

  const supabase = createClient(supabaseUrl, serviceKey);
  const { data, error } = await supabase.rpc("voice_run_maintenance_sweeps", {
    p_settlement_min_age: "15 minutes",
    p_session_stale: "15 minutes",
    p_res_unanswered: "3 minutes",
    p_res_no_ws: "10 minutes",
    p_sms_stale: "15 minutes"
  });

  if (error) {
    console.error("voice_run_maintenance_sweeps", error);
    return new Response("Sweep failed", { status: 500 });
  }

  const summary = (data ?? {}) as Record<string, unknown>;
  await telemetryRecord(supabase, "voice_maintenance_sweep", summary);

  // A reservation that outlived its call blocks the next warm-call claim.
  // Settled ids are a cleanup. Unsettled ids are still active. Read the
  // open incident BEFORE writing, so this check does not count itself.
  // An empty check still reads history: the webhook or the stale sweep
  // can free a slot this check did not settle, and that open incident
  // has to close or the next one stays silent.
  const settledIds = stuckReservationIds(summary);
  const unsettledIds = unsettledReservationIds(summary);
  let historyAvailable = true;
  let logs: VoiceHealthLog[] = [];
  const { data: history, error: historyErr } = await supabase
    .from("system_logs")
    .select("id, created_at, event, level, payload")
    .in("event", ["voice_reservation_stuck_alert", "voice_reservation_stuck_clear"])
    .is("business_id", null)
    .order("created_at", { ascending: false })
    .limit(20);
  if (historyErr) {
    historyAvailable = false;
    console.error("voice_reservation_stuck_alert lookup", historyErr);
  } else {
    logs = ((history ?? []) as Array<Record<string, unknown>>).map((row) => ({
      id: typeof row.id === "number" || typeof row.id === "string" ? row.id : null,
      createdAt: typeof row.created_at === "string" ? row.created_at : null,
      event: typeof row.event === "string" ? row.event : undefined,
      level: typeof row.level === "string" ? row.level : null,
      payload:
        row.payload && typeof row.payload === "object" && !Array.isArray(row.payload)
          ? (row.payload as Record<string, unknown>)
          : null
    }));
  }
  const plan = planVoiceReservationIncident({
    settledIds,
    unsettledIds,
    logs,
    nowMs: Date.now(),
    historyAvailable
  });
  if (plan.active) {
    await systemLog(supabase, {
      source: "voice",
      level: plan.active.level,
      event: "voice_reservation_stuck_active",
      message: plan.active.message,
      payload: plan.active.payload
    });
  }
  let recordIncident = true;
  if (plan.alert) {
    const rawIds = plan.alert.payload.call_control_ids;
    const ids = Array.isArray(rawIds)
      ? rawIds.filter((id): id is string => typeof id === "string")
      : [];
    const emailResult = await alertStuckReservations(
      (name) => Deno.env.get(name),
      (url, init) => fetch(url, init),
      ids,
      plan.alert.emailMode,
      plan.alert.streak
    );
    recordIncident = shouldRecordVoiceIncident(emailResult, plan.clear == null);
    if (recordIncident) {
      await systemLog(supabase, {
        source: "voice",
        level: plan.alert.level,
        event: "voice_reservation_stuck_alert",
        message: plan.alert.message,
        payload: plan.alert.payload
      });
    } else {
      console.error("voice_reservation_stuck_alert email failed, will retry");
    }
  }
  if (plan.clear && recordIncident) {
    await systemLog(supabase, {
      source: "voice",
      level: plan.clear.level,
      event: "voice_reservation_stuck_clear",
      message: plan.clear.message,
      payload: plan.clear.payload
    });
  }

  return new Response(JSON.stringify({ ok: true, ...summary }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
});
