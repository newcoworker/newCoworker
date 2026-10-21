/**
 * §11 maintenance: stale settlements, zombie voice_active_sessions, stale reservations,
 * SMS jobs stuck in processing, expired stream_url_nonces. Invoke on a schedule with
 * Authorization: Bearer INTERNAL_CRON_SECRET.
 */
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.45.0";
import { shouldSendAdminAlert } from "../_shared/admin_alert_email.ts";
import { assertCronAuth } from "../_shared/cron_auth.ts";
import { systemLog } from "../_shared/system_log.ts";
import { telemetryRecord } from "../_shared/telemetry.ts";
import { alertStuckReservations, stuckReservationIds } from "../_shared/voice_settlement.ts";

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
  // The sweep already settled it. Page once an hour, and log every detection
  // so the fleet feed shows the slot was stuck. Query the alert row BEFORE
  // writing one, or the throttle reads "now" and skips the email.
  const stuckIds = stuckReservationIds(summary);
  if (stuckIds.length > 0) {
    let lastSentAt: string | null = null;
    const { data: lastAlert, error: lastErr } = await supabase
      .from("system_logs")
      .select("created_at")
      .eq("event", "voice_reservation_stuck_alert")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (lastErr) {
      console.error("voice_reservation_stuck_alert lookup", lastErr);
    } else {
      lastSentAt = (lastAlert as { created_at?: string } | null)?.created_at ?? null;
    }
    const sendAlert = shouldSendAdminAlert(lastSentAt, Date.now(), 60);
    const noun = stuckIds.length === 1 ? "reservation" : "reservations";
    await systemLog(supabase, {
      source: "voice",
      level: "error",
      event: "voice_reservation_stuck_active",
      message: `${stuckIds.length} voice ${noun} settled after the call was already done`,
      payload: { call_control_ids: stuckIds }
    });
    if (sendAlert) {
      await systemLog(supabase, {
        source: "voice",
        level: "error",
        event: "voice_reservation_stuck_alert",
        message: `Alerting: ${stuckIds.length} voice ${noun} stayed active after the call ended`,
        payload: { call_control_ids: stuckIds }
      });
      await alertStuckReservations(
        (name) => Deno.env.get(name),
        (url, init) => fetch(url, init),
        stuckIds
      );
    }
  }

  return new Response(JSON.stringify({ ok: true, ...summary }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
});
