/**
 * Voice-bridge health cron.
 *
 * Scheduled every 5 minutes by `schedule_voice_bridge_health_alerts.sql`.
 * Alerts on:
 *   - Stale bridge heartbeats (`business_telnyx_settings.bridge_last_heartbeat_at` > threshold).
 *     A bridge that has never heartbeated is skipped while that tenant's
 *     `provisioning_jobs` row is still queued or running. The VM and DID
 *     can be ready before the voice bridge process starts. Once the job
 *     leaves that state, a never-heartbeated bridge is paged. A skipped
 *     check writes no outage row, so it does not send a recovery mail.
 *   - Stuck `voice_settlements` rows (`finalized_at IS NULL` with old `first_signal_at`).
 *     A live transferred call is excluded, whether it transferred through
 *     a handoff session or a single-leg transfer marker: its settlement
 *     stays unfinalized until hangup (or the 4-hour abandoned-transfer
 *     backstop) while the caller and teammate keep talking, which is not
 *     a stuck row.
 *
 * Always records a `voice_bridge_health_check` telemetry event.
 *
 * On a detected issue it EMAILS the admin, and additionally POSTs a
 * Slack-compatible webhook when `ALERT_WEBHOOK_URL` is set.
 *
 * The email exists because the webhook never did anything. `ALERT_WEBHOOK_URL`
 * has never been set in this project, so from the day this shipped its only
 * output was rows nobody reads, while it advertised itself (and is documented
 * in docs/VOICE-ROLLOUT.md) as paging on a dead bridge. A stale bridge means
 * that tenant's inbound calls are forwarded, or sent to voicemail when no
 * forward number is set. After two consecutive stale checks the cron may
 * restart the bridge over SSH, or start or restart a stopped or unreadable
 * VM. It does not restart a VM that has stopped reporting host metrics
 * (no row for 20 minutes, past the 15 minute snapshot), and it waits 12
 * minutes after a box comes back. A normal 15 minute gap is not a return.
 * A Hostinger 403 is deferred,
 * not a failure, and a bridge restart that returns HTTP 502 is not a
 * successful VM restart. Hostinger maintenance is not a power action: that
 * state is handed to the maintenance failover sweep, which is the only path
 * that claims a pool box or purchases one.
 *
 * Email is one message per outage, not one per sweep. The same silent
 * heartbeat does not mail again until VOICE_HEALTH_ALERT_THROTTLE_MINUTES
 * (default 60) have passed, and a fresh heartbeat sends one recovered mail
 * with the downtime. The webhook keeps its original per-run behavior, which
 * is what a chat channel expects.
 */
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.45.0";
import { assertCronAuth } from "../_shared/cron_auth.ts";
import { telemetryRecord, telemetryRecordOrThrow } from "../_shared/telemetry.ts";
import { systemLog } from "../_shared/system_log.ts";
import {
  resolveAdminAlertConfig,
  sendAdminAlertEmail
} from "../_shared/admin_alert_email.ts";
import {
  ACTIVITY_BOX_TIMEOUT_MS,
  DEFAULT_BRIDGE_STALE_SECONDS,
  DEFAULT_SETTLEMENT_STUCK_SECONDS,
  applyVmState,
  attachLikelyCauses,
  attachVmPowerToStaleBridges,
  computeStaleBridges,
  computeStuckSettlements,
  dropLiveTransferredSettlements,
  dropNeverHeartbeatWhileProvisioning,
  type LiveTransferState,
  countBoxRows,
  countCentralRows,
  formatAlertEmailBody,
  formatAlertSummary,
  formatHealthAlertSubject,
  formatRecoveryEmail,
  formatRecoverySubject,
  formatStaleBridgeLogMessage,
  loadBridgeActivityCounts,
  loadVoiceHealthOutageHistory,
  outageAlertTelemetry,
  parsePositiveInt,
  planVoiceHealthEmails,
  postWebhook,
  recoveredTelemetry,
  withShownBridgeActivity,
  withStaleAlertContext,
  withStuckAlertContext,
  type AlertPayload,
  type BusinessAlertLabel,
  type FreshBridgeRow,
  type StaleBridge
} from "../_shared/voice_bridge_health.ts";
import {
  isHostingerMaintenanceState,
  pickVmRead,
  postHostingerVmAction,
  readHostingerVm,
  type HostingerVmRead
} from "../_shared/hostinger_vm_state.ts";
import {
  BOX_CAUSE_ANCHOR_KINDS,
  BOX_CAUSE_CONTAINER_NEEDLES,
  BOX_CAUSE_HOSTINGER_KINDS,
  BOX_CAUSE_KERNEL_NEEDLES,
  BOX_CAUSE_REPEAT_KINDS,
  BOX_CAUSE_SNAPSHOT_KINDS,
  BOX_CAUSE_WINDOW_MS,
  bodyIlikeOrFilter
} from "../_shared/box_outage_cause.ts";
import {
  HOST_REPORT_LOOKBACK_MS,
  RECOVERY_ATTEMPT_WINDOW_MS,
  VOICE_BRIDGE_AUTO_RECOVER_EVENT,
  requestBridgeContainerRestart,
  requestPlatformFailoverSweep,
  requestPlatformVmPower,
  requestPlatformVmRead,
  runStaleBridgeRecoveries,
  staleCheckStreak,
  type FailoverSweepCandidate,
  type RecoveryRunResult
} from "../_shared/voice_bridge_recover.ts";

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

  const bridgeStaleSeconds = parsePositiveInt(
    Deno.env.get("VOICE_HEALTH_BRIDGE_STALE_SECONDS"),
    DEFAULT_BRIDGE_STALE_SECONDS
  );
  const settlementStuckSeconds = parsePositiveInt(
    Deno.env.get("VOICE_HEALTH_SETTLEMENT_STUCK_SECONDS"),
    DEFAULT_SETTLEMENT_STUCK_SECONDS
  );

  const nowMs = Date.now();

  // Pull all tenants with voice wired up. We scan in-memory because the
  // active fleet is small (< 10_000 rows) and the alternative (server-side
  // timestamp filter) requires a more brittle PostgREST clause when
  // `bridge_last_heartbeat_at` is NULL. computeStaleBridges handles both.
  const { data: bridgeRows, error: bridgeErr } = await supabase
    .from("business_telnyx_settings")
    .select(
      "business_id, bridge_last_heartbeat_at, telnyx_connection_id, bridge_stale_alert_muted, forward_to_e164"
    );
  if (bridgeErr) {
    console.error("business_telnyx_settings select failed", bridgeErr);
    await telemetryRecord(supabase, "voice_bridge_health_error", {
      stage: "select_bridges",
      error: bridgeErr.message
    });
    return new Response("select failed", { status: 500 });
  }

  // Unfinalized settlements only, RLS is service-role so no further filter needed.
  const { data: settleRows, error: settleErr } = await supabase
    .from("voice_settlements")
    .select("call_control_id, business_id, first_signal_at, finalized_at")
    .is("finalized_at", null);
  if (settleErr) {
    console.error("voice_settlements select failed", settleErr);
    await telemetryRecord(supabase, "voice_bridge_health_error", {
      stage: "select_settlements",
      error: settleErr.message
    });
    return new Response("select failed", { status: 500 });
  }

  // Drop a never-heartbeated bridge while its provisioning job is still
  // open, before telemetry, recovery, the error log, and the email. A
  // failed ledger read returns null and the bridge is paged.
  const staleBridges = await dropNeverHeartbeatWhileProvisioning(
    computeStaleBridges(
      (bridgeRows ?? []) as Array<{
        business_id: string;
        bridge_last_heartbeat_at: string | null;
        telnyx_connection_id: string | null;
        bridge_stale_alert_muted: boolean | null;
        forward_to_e164: string | null;
      }>,
      nowMs,
      bridgeStaleSeconds
    ),
    async (businessIds) => {
      const { data, error } = await supabase
        .from("provisioning_jobs")
        .select("business_id, status")
        .in("business_id", businessIds);
      if (error) {
        console.error("provisioning_jobs select failed", error);
        return null;
      }
      const statuses = new Map<string, string | null>();
      for (const row of (data ?? []) as Array<{
        business_id?: string;
        status?: string | null;
      }>) {
        if (typeof row.business_id !== "string" || row.business_id.length === 0) continue;
        statuses.set(row.business_id, typeof row.status === "string" ? row.status : null);
      }
      return statuses;
    }
  );
  // Exclude live transferred calls before telemetry, the error log, and
  // the email: their settlement is unfinalized on purpose until hangup
  // (or the 4-hour backstop). That covers both transfer shapes, the
  // handoff session and the single-leg marker on the reservation. A
  // failed read of either ledger returns null and the rows page as
  // before.
  const stuckSettlements = await dropLiveTransferredSettlements(
    computeStuckSettlements(
      (settleRows ?? []) as Array<{
        call_control_id: string;
        business_id: string;
        first_signal_at: string | null;
        finalized_at: string | null;
      }>,
      nowMs,
      settlementStuckSeconds
    ),
    nowMs,
    async (callControlIds) => {
      const { data, error } = await supabase
        .from("voice_handoff_sessions")
        .select("call_control_id, status")
        .in("call_control_id", callControlIds);
      if (error) {
        console.error("voice_handoff_sessions select failed", error);
        return null;
      }
      const { data: markerRows, error: markerErr } = await supabase
        .from("voice_reservations")
        .select("call_control_id, single_leg_transfer_at, single_leg_transfer_ended_at")
        .in("call_control_id", callControlIds);
      if (markerErr) {
        console.error("voice_reservations select failed", markerErr);
        return null;
      }
      const states = new Map<string, LiveTransferState>();
      const stateFor = (callControlId: string): LiveTransferState => {
        let state = states.get(callControlId);
        if (!state) {
          state = {
            handoffStatuses: [],
            singleLegTransferAt: null,
            singleLegTransferEndedAt: null
          };
          states.set(callControlId, state);
        }
        return state;
      };
      for (const row of (data ?? []) as Array<{
        call_control_id?: string;
        status?: string | null;
      }>) {
        if (typeof row.call_control_id !== "string" || row.call_control_id.length === 0) continue;
        if (typeof row.status !== "string") continue;
        const state = stateFor(row.call_control_id);
        state.handoffStatuses = [...state.handoffStatuses, row.status];
      }
      for (const row of (markerRows ?? []) as Array<{
        call_control_id?: string;
        single_leg_transfer_at?: string | null;
        single_leg_transfer_ended_at?: string | null;
      }>) {
        if (typeof row.call_control_id !== "string" || row.call_control_id.length === 0) continue;
        const state = stateFor(row.call_control_id);
        state.singleLegTransferAt =
          typeof row.single_leg_transfer_at === "string" ? row.single_leg_transfer_at : null;
        state.singleLegTransferEndedAt =
          typeof row.single_leg_transfer_ended_at === "string"
            ? row.single_leg_transfer_ended_at
            : null;
      }
      return states;
    }
  );

  const alert: AlertPayload = {
    generated_at: new Date(nowMs).toISOString(),
    stale_bridges: staleBridges,
    stuck_settlements: stuckSettlements,
    thresholds: {
      bridge_stale_seconds: bridgeStaleSeconds,
      settlement_stuck_seconds: settlementStuckSeconds
    }
  };

  await telemetryRecord(supabase, "voice_bridge_health_check", {
    stale_bridges: staleBridges.length,
    stuck_settlements: stuckSettlements.length,
    bridge_stale_seconds: bridgeStaleSeconds,
    settlement_stuck_seconds: settlementStuckSeconds,
    summary: formatAlertSummary(alert)
  });

  // Name a powered-off VM in the alert, then maybe recover. Recovery reads
  // prior voice_bridge_stale rows, so it runs BEFORE this sweep writes its
  // own row (that row is the next check's "prior", not this check's).
  let bridgesForAlert = staleBridges;
  let recoveryResults: RecoveryRunResult[] = [];
  const vmByBusiness = new Map<string, string | null>();
  const vmStateByVmId = new Map<string, string | null>();
  const failoverCandidates: FailoverSweepCandidate[] = [];
  // The Edge function does not have HOSTINGER_API_TOKEN. Reads and power
  // actions go through the Next.js app, which does. A direct Hostinger call
  // remains the fallback when the Edge token is set.
  const platformBase =
    Deno.env.get("AIFLOW_PLATFORM_URL") ??
    Deno.env.get("APP_BASE_URL") ??
    Deno.env.get("NEXT_PUBLIC_APP_URL") ??
    "";
  const cronBearer = Deno.env.get("INTERNAL_CRON_SECRET") ?? "";
  if (staleBridges.length > 0) {
    const { data: bizRows, error: bizErr } = await supabase
      .from("businesses")
      .select("id, hostinger_vps_id")
      .in(
        "id",
        staleBridges.map((b) => b.business_id)
      );
    if (bizErr) {
      console.error("businesses hostinger id select failed", bizErr);
    } else {
      for (const row of (bizRows ?? []) as Array<{
        id: string;
        hostinger_vps_id: string | null;
      }>) {
        vmByBusiness.set(row.id, row.hostinger_vps_id);
      }
    }

    const hostingerToken = Deno.env.get("HOSTINGER_API_TOKEN") ?? "";
    const hostingerBase = Deno.env.get("HOSTINGER_API_BASE_URL")?.trim() || undefined;
    const vmReads = new Map<string, HostingerVmRead>();
    const businessForVm = new Map<string, string>();
    for (const [businessId, vmId] of vmByBusiness) {
      const trimmed = (vmId ?? "").trim();
      if (trimmed) businessForVm.set(trimmed, businessId);
    }
    bridgesForAlert = await attachVmPowerToStaleBridges({
      bridges: staleBridges,
      hostingerVmIdByBusiness: vmByBusiness,
      lookup: async (vmId) => {
        const businessId = businessForVm.get(vmId) ?? "";
        let platform: HostingerVmRead | null = null;
        if (platformBase.trim() && cronBearer.trim()) {
          platform = await requestPlatformVmRead({
            businessId,
            vmId,
            platformBaseUrl: platformBase,
            bearer: cronBearer,
            fetchImpl: (url, init) => fetch(url, init)
          });
        }
        let direct: HostingerVmRead | null = null;
        if (hostingerToken.trim() && (!platform || platform.power === "unknown")) {
          direct = await readHostingerVm({
            token: hostingerToken,
            vmId,
            baseUrl: hostingerBase,
            fetchImpl: (url, init) => fetch(url, init)
          });
        }
        const read = pickVmRead(platform, direct);
        vmReads.set(vmId, read);
        vmStateByVmId.set(vmId, read.state);
        return read.power;
      }
    });
    alert.stale_bridges = bridgesForAlert;
    try {
      recoveryResults = await runStaleBridgeRecoveries({
        bridges: bridgesForAlert.map((bridge) => {
          const vmId = (vmByBusiness.get(bridge.business_id) ?? "").trim() || null;
          return {
            businessId: bridge.business_id,
            vmId,
            vmState: vmId ? (vmReads.get(vmId)?.state ?? null) : null
          };
        }),
        nowMs,
        loadPriorStaleAts: async (businessId) => {
          const { data, error } = await supabase
            .from("system_logs")
            .select("created_at")
            .eq("business_id", businessId)
            .eq("event", "voice_bridge_stale")
            .order("created_at", { ascending: false })
            .limit(8);
          if (error) {
            console.error("voice_bridge_stale history failed", businessId, error);
            return null;
          }
          return ((data ?? []) as Array<{ created_at?: string }>)
            .map((row) => row.created_at ?? "")
            .filter((value) => value.length > 0);
        },
        loadAttemptAts: async (businessId) => {
          const since = new Date(nowMs - RECOVERY_ATTEMPT_WINDOW_MS).toISOString();
          // Filter this tenant in the query, before the limit. A fleet-wide
          // newest-500 window drops this tenant's cooldown rows when other
          // businesses fill it, and the cap then does not apply.
          const { data, error } = await supabase
            .from("telemetry_events")
            .select("created_at")
            .eq("event_type", VOICE_BRIDGE_AUTO_RECOVER_EVENT)
            .eq("payload->>business_id", businessId)
            .gte("created_at", since)
            .order("created_at", { ascending: false })
            .limit(500);
          if (error) {
            console.error("voice_bridge_auto_recover history failed", businessId, error);
            return null;
          }
          return ((data ?? []) as Array<{ created_at?: string }>)
            .map((row) => row.created_at ?? "")
            .filter((value) => value.length > 0);
        },
        loadCapAttemptAts: async (businessId) => {
          const since = new Date(nowMs - RECOVERY_ATTEMPT_WINDOW_MS).toISOString();
          const { data, error } = await supabase
            .from("telemetry_events")
            .select("created_at,payload")
            .eq("event_type", VOICE_BRIDGE_AUTO_RECOVER_EVENT)
            .eq("payload->>business_id", businessId)
            .gte("created_at", since)
            .order("created_at", { ascending: false })
            .limit(500);
          if (error) {
            console.error("voice_bridge_auto_recover cap history failed", businessId, error);
            return null;
          }
          return ((data ?? []) as Array<{ created_at?: string; payload?: { cap?: unknown } }>)
            .filter((row) => row.payload?.cap !== "no")
            .map((row) => row.created_at ?? "")
            .filter((value) => value.length > 0);
        },
        loadHostMetricAts: async (businessId) => {
          const since = new Date(nowMs - HOST_REPORT_LOOKBACK_MS).toISOString();
          const { data, error } = await supabase
            .from("vps_box_events")
            .select("observed_at")
            .eq("business_id", businessId)
            .eq("kind", "host_metrics")
            .gte("observed_at", since)
            .order("observed_at", { ascending: false })
            .limit(40);
          if (error) {
            console.error("host_metrics history failed", businessId, error);
            return null;
          }
          return ((data ?? []) as Array<{ observed_at?: string }>)
            .map((row) => row.observed_at ?? "")
            .filter((value) => value.length > 0);
        },
        releaseCap: async (businessId) => {
          const { data, error } = await supabase
            .from("telemetry_events")
            .select("id,payload")
            .eq("event_type", VOICE_BRIDGE_AUTO_RECOVER_EVENT)
            .eq("payload->>business_id", businessId)
            .order("created_at", { ascending: false })
            .limit(1);
          if (error) throw new Error(error.message);
          const row = ((data ?? []) as Array<{ id?: number; payload?: Record<string, unknown> }>)[0];
          if (!row?.id) throw new Error("missing claim");
          const payload = { ...(row.payload ?? {}), cap: "no" };
          const updated = await supabase.from("telemetry_events").update({ payload }).eq("id", row.id);
          if (updated.error) throw new Error(updated.error.message);
        },
        restartContainer: (businessId, vmId) =>
          requestBridgeContainerRestart({
            businessId,
            vmId,
            platformBaseUrl: platformBase,
            bearer: cronBearer,
            fetchImpl: (url, init) => fetch(url, init)
          }),
        postVmAction: (vmId, action) => {
          if (hostingerToken.trim()) {
            return postHostingerVmAction({
              token: hostingerToken,
              vmId,
              action,
              baseUrl: hostingerBase,
              fetchImpl: (url, init) => fetch(url, init)
            });
          }
          return requestPlatformVmPower({
            businessId: businessForVm.get(vmId) ?? "",
            vmId,
            action,
            platformBaseUrl: platformBase,
            bearer: cronBearer,
            fetchImpl: (url, init) => fetch(url, init)
          });
        },
        recordAttempt: async (row) => {
          // Must throw. telemetryRecord logs and returns, which would drop
          // the cooldown row and let the next check act again.
          await telemetryRecordOrThrow(supabase, VOICE_BRIDGE_AUTO_RECOVER_EVENT, {
            business_id: row.businessId,
            vm_id: row.vmId,
            performed: row.performed,
            ok: row.ok,
            detail: row.detail,
            cap: "yes"
          });
        },
        logAttempt: async (row) => {
          await systemLog(supabase, {
            businessId: row.businessId,
            source: "voice",
            level: row.ok ? "info" : "warn",
            event: VOICE_BRIDGE_AUTO_RECOVER_EVENT,
            message: row.message,
            payload: {
              vm_id: row.vmId,
              performed: row.performed,
              ok: row.ok,
              detail: row.detail
            }
          });
        },
        notifyOwner: async (message) => {
          const config = resolveAdminAlertConfig((name) => Deno.env.get(name));
          if (!config) {
            console.error("voice-bridge auto-recover: no alert email configured");
            await telemetryRecord(supabase, "voice_bridge_auto_recover_email_unconfigured", {
              subject: message.subject
            });
            return;
          }
          const sent = await sendAdminAlertEmail((url, init) => fetch(url, init), config, message);
          if (sent !== "sent") {
            await telemetryRecord(supabase, "voice_bridge_auto_recover_email_failed", {
              subject: message.subject,
              result: sent
            });
          }
        }
      });
    } catch (err) {
      console.error("voice-bridge auto-recover failed", err);
    }

    // Streak is counted BEFORE this sweep writes its own stale row.
    // Only Hostinger maintenance is a failover candidate. Stopped, hung,
    // and unreadable boxes stay on the recovery path above.
    for (const bridge of bridgesForAlert) {
      const vmId = (vmByBusiness.get(bridge.business_id) ?? "").trim();
      if (!vmId) continue;
      const state = vmReads.get(vmId)?.state ?? null;
      if (!isHostingerMaintenanceState(state)) continue;
      const { data, error } = await supabase
        .from("system_logs")
        .select("created_at")
        .eq("business_id", bridge.business_id)
        .eq("event", "voice_bridge_stale")
        .order("created_at", { ascending: false })
        .limit(8);
      let streak: number | null = null;
      if (error) {
        console.error("maintenance failover streak unread", bridge.business_id, error);
      } else {
        const ats = ((data ?? []) as Array<{ created_at?: string }>)
          .map((row) => row.created_at ?? "")
          .filter((value) => value.length > 0);
        streak = staleCheckStreak(ats, nowMs);
      }
      failoverCandidates.push({
        businessId: bridge.business_id,
        vmId,
        vmState: state,
        streak
      });
    }
  }

  // Per-tenant rows so a dead bridge shows up on that client's admin page,
  // not just in the fleet-wide webhook. Re-emitted each 5-min sweep while the
  // condition persists; retention prunes the history. Written after recovery
  // so this run is not counted as one of its own prior checks.
  for (const bridge of bridgesForAlert) {
    await systemLog(supabase, {
      businessId: bridge.business_id,
      source: "voice",
      level: "error",
      event: "voice_bridge_stale",
      message: formatStaleBridgeLogMessage(bridge),
      payload: {
        last_heartbeat_at: bridge.bridge_last_heartbeat_at,
        threshold_seconds: bridgeStaleSeconds,
        vm_power: bridge.vm_power ?? "unknown"
      }
    });
  }
  for (const settlement of stuckSettlements) {
    await systemLog(supabase, {
      businessId: settlement.business_id,
      source: "voice",
      level: "warn",
      event: "voice_settlement_stuck",
      message: `Voice settlement unfinalized since ${settlement.first_signal_at ?? "unknown"}`,
      payload: {
        call_control_id: settlement.call_control_id,
        first_signal_at: settlement.first_signal_at,
        threshold_seconds: settlementStuckSeconds
      }
    });
  }

  // Empty candidates still run, so a tenant already on a temp box can
  // fail back after the stale alert has cleared. The URL lives in the
  // shared helper, not in this file.
  let failoverSweep: string | null = null;
  try {
    const sweep = await requestPlatformFailoverSweep({
      platformBaseUrl: platformBase,
      bearer: cronBearer,
      candidates: failoverCandidates,
      fetchImpl: (url, init) => fetch(url, init)
    });
    failoverSweep = sweep.detail;
    if (!sweep.ok) console.error("vps maintenance failover sweep", sweep.detail);
  } catch (err) {
    console.error("vps maintenance failover sweep failed", err);
    failoverSweep = "threw";
  }

  const hasIssue = staleBridges.length > 0 || stuckSettlements.length > 0;

  // One mail per outage. Bookkeeping lives in telemetry, same as the old
  // hourly stamp, but the key is the silent heartbeat (or the stuck call)
  // rather than "any issue in the last hour". A failed history read still
  // sends: going quiet is worse than one duplicate.
  let emailResult: string | null = null;
  const history = await loadVoiceHealthOutageHistory(supabase, nowMs);
  const forwardByBusiness = new Map<string, string | null>();
  for (const row of (bridgeRows ?? []) as Array<{
    business_id: string;
    forward_to_e164?: string | null;
  }>) {
    forwardByBusiness.set(row.business_id, row.forward_to_e164 ?? null);
  }
  const vmStateByBusiness = applyVmState(bridgesForAlert, vmByBusiness, vmStateByVmId);
  const labelIds = new Set<string>();
  for (const bridge of bridgesForAlert) labelIds.add(bridge.business_id);
  for (const settlement of stuckSettlements) labelIds.add(settlement.business_id);
  if (history) {
    for (const row of history) {
      const id = row.payload?.business_id;
      if (typeof id === "string" && id.length > 0) labelIds.add(id);
    }
  }
  const labelByBusiness = new Map<string, BusinessAlertLabel>();
  if (labelIds.size > 0) {
    const { data: labelRows, error: labelErr } = await supabase
      .from("businesses")
      .select("id, name, tier, data_residency_mode")
      .in("id", [...labelIds]);
    if (labelErr) {
      console.error("voice-bridge health business labels failed", labelErr);
    } else {
      for (const row of (labelRows ?? []) as Array<{
        id: string;
        name: string | null;
        tier: string | null;
        data_residency_mode: string | null;
      }>) {
        labelByBusiness.set(row.id, {
          name: row.name,
          plan: row.tier,
          residency_mode: row.data_residency_mode
        });
      }
    }
  }
  const contextualStale = withStaleAlertContext(bridgesForAlert, {
    forwardByBusiness,
    labelByBusiness,
    vmStateByBusiness
  });
  const contextualStuck = withStuckAlertContext(stuckSettlements, labelByBusiness);
  const freshRows: FreshBridgeRow[] = (
    (bridgeRows ?? []) as Array<{
      business_id: string;
      bridge_last_heartbeat_at: string | null;
      bridge_stale_alert_muted: boolean | null;
    }>
  ).map((row) => {
    const label = labelByBusiness.get(row.business_id);
    return {
      business_id: row.business_id,
      bridge_last_heartbeat_at: row.bridge_last_heartbeat_at,
      bridge_stale_alert_muted: row.bridge_stale_alert_muted,
      business_name: label?.name ?? null,
      plan: label?.plan ?? null
    };
  });
  const reminderMinutes = parsePositiveInt(
    Deno.env.get("VOICE_HEALTH_ALERT_THROTTLE_MINUTES"),
    60
  );
  const planned = planVoiceHealthEmails({
    nowMs,
    reminderMinutes,
    staleSeconds: bridgeStaleSeconds,
    stale: contextualStale,
    stuck: contextualStuck,
    history,
    bridgeRows: freshRows
  });
  if (planned.length === 0) {
    if (hasIssue) emailResult = "deduped";
  } else {
    const config = resolveAdminAlertConfig((name) => Deno.env.get(name));
    if (!config) {
      emailResult = "unconfigured";
      console.error("voice-bridge-health-alerts: issue detected but no alert email configured");
      await telemetryRecord(supabase, "voice_bridge_health_email_unconfigured", {
        stale_bridges: staleBridges.length,
        stuck_settlements: stuckSettlements.length
      });
    } else {
      let anyFailed = false;
      let anySent = false;
      const readBoxEvidence = async (businessId: string) => {
        const since = new Date(nowMs - BOX_CAUSE_WINDOW_MS).toISOString();
        const load = async (kinds: readonly string[], limit: number, orFilter?: string) => {
          let request = supabase
            .from("vps_box_events")
            .select("kind, body")
            .eq("business_id", businessId)
            .gte("observed_at", since)
            .in("kind", [...kinds]);
          if (orFilter) request = request.or(orFilter);
          const { data, error } = await request
            .order("observed_at", { ascending: false })
            .limit(limit);
          if (error) {
            console.error("box evidence unread", businessId, error);
            return [] as { kind: string; body: string }[];
          }
          return (data ?? []) as { kind: string; body: string }[];
        };
        const kernelFilter = bodyIlikeOrFilter(BOX_CAUSE_KERNEL_NEEDLES);
        const containerFilter = bodyIlikeOrFilter(BOX_CAUSE_CONTAINER_NEEDLES);
        const [anchor, repeat, kernel, snapshot, hostinger, containerRestart] = await Promise.all([
          load(BOX_CAUSE_ANCHOR_KINDS, 40),
          load(BOX_CAUSE_REPEAT_KINDS, 8),
          load(["kernel_ring"], 20, kernelFilter),
          load(BOX_CAUSE_SNAPSHOT_KINDS, 8),
          load(BOX_CAUSE_HOSTINGER_KINDS, 4),
          load(["container_stats"], 20, containerFilter)
        ]);
        return [...anchor, ...repeat, ...kernel, ...snapshot, ...hostinger, ...containerRestart];
      };
      for (const mail of planned) {
        if (mail.kind === "outage") {
          const staleWithActivity = await attachLikelyCauses(
            await withShownBridgeActivity(mail.stale, (bridge) => {
            const label = labelByBusiness.get(bridge.business_id);
            return loadBridgeActivityCounts({
              businessId: bridge.business_id,
              sinceIso: bridge.bridge_last_heartbeat_at,
              // A missing label is not "supabase". A vps tenant's central
              // call count is empty after the purge, so leave it unknown.
              residencyMode: label ? label.residency_mode : "missing",
              countCentral: (query) => countCentralRows(supabase, query),
              countBox: (query) =>
                countBoxRows(supabase, query, { timeoutMs: ACTIVITY_BOX_TIMEOUT_MS })
            });
          }),
            readBoxEvidence
          );
          const outagePayload: AlertPayload = {
            ...alert,
            stale_bridges: staleWithActivity,
            stuck_settlements: mail.stuck,
            reminder: mail.reminder
          };
          const sent = await sendAdminAlertEmail((url, init) => fetch(url, init), config, {
            subject: formatHealthAlertSubject({
              stale: staleWithActivity,
              stuck: mail.stuck,
              reminder: mail.reminder
            }),
            text: formatAlertEmailBody(outagePayload)
          });
          if (sent === "sent") {
            anySent = true;
            for (const record of mail.records) {
              const item = outageAlertTelemetry(record);
              await telemetryRecord(supabase, item.event, item.payload);
            }
          } else {
            anyFailed = true;
            await telemetryRecord(supabase, "voice_bridge_health_email_failed", {
              kind: "outage",
              stale_bridges: mail.stale.length,
              stuck_settlements: mail.stuck.length
            });
          }
        } else {
          const recoveries = await attachLikelyCauses(mail.recoveries, readBoxEvidence);
          const sent = await sendAdminAlertEmail((url, init) => fetch(url, init), config, {
            subject: formatRecoverySubject(recoveries),
            text: formatRecoveryEmail(recoveries, alert.generated_at)
          });
          if (sent === "sent") {
            anySent = true;
            for (const recovery of recoveries) {
              for (const outageKey of [recovery.outage_key, ...recovery.also_close]) {
                const item = recoveredTelemetry({ ...recovery, outage_key: outageKey });
                await telemetryRecord(supabase, item.event, item.payload);
              }
            }
          } else {
            anyFailed = true;
            await telemetryRecord(supabase, "voice_bridge_health_email_failed", {
              kind: "recovered",
              recoveries: mail.recoveries.length
            });
          }
        }
      }
      emailResult = anyFailed ? "post_failed" : anySent ? "sent" : "post_failed";
    }
  }

  // The webhook stays, unchanged and still optional, for anyone who does set
  // ALERT_WEBHOOK_URL. Unlike the email it is NOT throttled: a chat channel
  // is expected to show a condition persisting.
  const webhookUrl = Deno.env.get("ALERT_WEBHOOK_URL") ?? "";
  let webhookResult: { ok: boolean; status: number; error?: string } | null = null;
  if (hasIssue && webhookUrl) {
    webhookResult = await postWebhook((url, init) => fetch(url, init), webhookUrl, alert);
    if (!webhookResult.ok) {
      await telemetryRecord(supabase, "voice_bridge_health_webhook_failed", {
        status: webhookResult.status,
        error: webhookResult.error ?? null
      });
    }
  }

  // Keep webhook error details out of the HTTP response, they may contain
  // upstream provider messages (Slack/Discord) or caught exception strings
  // which CodeQL flags as potential information exposure. The full
  // `webhookResult` (including `error`) is already captured server-side via
  // the `voice_bridge_health_webhook_failed` telemetry event above.
  const webhookResponse = webhookResult
    ? { ok: webhookResult.ok, status: webhookResult.status }
    : null;

  return new Response(
    JSON.stringify({
      ok: true,
      stale_bridges: staleBridges.length,
      stuck_settlements: stuckSettlements.length,
      recoveries: recoveryResults.map((r) => ({
        business_id: r.businessId,
        action: r.action,
        performed: r.performed,
        ok: r.ok
      })),
      email: emailResult,
      failover_sweep: failoverSweep,
      webhook: webhookResponse,
      summary: formatAlertSummary(alert)
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
});
