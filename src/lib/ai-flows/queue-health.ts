/**
 * Flag a business whose AiFlow queue is stuck, and one whose calendar
 * prechecks are failing in a burst.
 *
 * A queued run is claimable at the later of queued_since and
 * earliest_claim_at (see ai_flow_run_claimable_at). Age is measured from
 * that instant, never from created_at. The sweep re-reads the flagged run
 * before it sends. The same business must be stuck on two sweeps before an
 * incident opens. After a clear, a new incident waits out a cooldown unless
 * the age has grown well past the age we last alerted on.
 *
 * Alerts go through the existing system log (the admin System Errors card)
 * and the owner notification dispatcher. No new channel. One open incident
 * is one alert: a later sweep stays quiet until the condition clears, then
 * the cooldown applies.
 *
 * KYP Ads is email and dashboard only. SMS and WhatsApp do not reach that
 * owner.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { recordSystemLog } from "@/lib/db/system-logs";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { queueHealthEmail } from "@/lib/ai-flows/queue-health-copy";

/** Claimable for this long counts as stuck. */
const QUEUE_STUCK_AFTER_MS = 15 * 60 * 1000;
/** Observations of the same business required before an incident opens. */
const QUEUE_STUCK_CONFIRMATIONS = 2;
/** After a clear, suppress a new alert until this elapses. */
const QUEUE_STUCK_REALERT_COOLDOWN_MS = 60 * 60 * 1000;
/**
 * Inside the cooldown, alert when the current age is at least this many
 * minutes past the age recorded on the last alert.
 */
const QUEUE_STUCK_SIGNIFICANT_GROWTH_MINUTES = 30;
/** Window the calendar precheck warns are counted in. */
const CALENDAR_PRECHECK_WINDOW_MS = 60 * 60 * 1000;
/** Warn-level holds in that window before the business is flagged. */
const CALENDAR_PRECHECK_FAILURE_THRESHOLD = 10;
/** How far back the open/clear log is still the same incident. */
const INCIDENT_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;

const QUEUE_STUCK_EVENT = "aiflow_queue_stuck";
const QUEUE_CLEAR_EVENT = "aiflow_queue_stuck_clear";
const QUEUE_PENDING_EVENT = "aiflow_queue_stuck_pending";
const QUEUE_PENDING_CLEAR_EVENT = "aiflow_queue_stuck_pending_clear";
const CALENDAR_BURST_EVENT = "aiflow_calendar_precheck_burst";
const CALENDAR_CLEAR_EVENT = "aiflow_calendar_precheck_burst_clear";
const STUCK_OLDER_THAN = `${QUEUE_STUCK_AFTER_MS / 60_000} minutes`;

/**
 * KYP Ads. The owner reads email and the dashboard. SMS to either of his
 * numbers does not reach him, and WhatsApp owner alerts are off.
 */
const KYP_ADS_BUSINESS_ID = "056034a7-e84c-444d-8d15-747eeb1fa899";

type Db = {
  rpc: (
    fn: string,
    args: Record<string, unknown>
  ) => PromiseLike<{ data?: unknown; error?: { message?: string } | null }>;
};

type StuckRow = { business_id?: string; run_id?: string; claim_at?: string };
type BurstRow = { business_id?: string; failure_count?: number | string };
type IncidentRow = {
  business_id?: string;
  kind?: string;
  event?: string;
  clear_at?: string | null;
  alert_minutes?: number | string | null;
};

export type QueueHealthSummary = {
  stuck: number;
  queueAlerted: number;
  queueCleared: number;
  /** First observations recorded. These do not notify the owner. */
  queuePending: number;
  /** Flagged runs that were no longer queued, unclaimed, and over the threshold. */
  queueRecheckSkipped: number;
  /** Confirming observations kept quiet by the post-clear cooldown. */
  queueSuppressed: number;
  calendarBursts: number;
  calendarAlerted: number;
  calendarCleared: number;
  errors: string[];
};

type Read<T> = { ok: true; rows: T[] } | { ok: false; error: string };

type QueuePhase = "open" | "pending" | "clear";

type QueueIncident = {
  phase: QueuePhase;
  clearAt: string | null;
  alertMinutes: number | null;
};

function rowsOf<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === "object") return [data as T];
  return [];
}

async function readRpc<T>(db: Db, fn: string, args: Record<string, unknown>): Promise<Read<T>> {
  try {
    const { data, error } = await db.rpc(fn, args);
    if (error) return { ok: false, error: error.message ?? fn };
    return { ok: true, rows: rowsOf<T>(data) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function calendarIncidents(rows: IncidentRow[]): Map<string, "open" | "clear"> {
  const out = new Map<string, "open" | "clear">();
  for (const row of rows) {
    if (row.kind !== "calendar" || typeof row.business_id !== "string") continue;
    if (row.event === CALENDAR_BURST_EVENT) out.set(row.business_id, "open");
    else if (typeof row.event === "string") out.set(row.business_id, "clear");
  }
  return out;
}

function finiteNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function queueIncidents(rows: IncidentRow[]): Map<string, QueueIncident> {
  const out = new Map<string, QueueIncident>();
  for (const row of rows) {
    if (row.kind !== "queue" || typeof row.business_id !== "string") continue;
    const phase: QueuePhase | null =
      row.event === QUEUE_STUCK_EVENT
        ? "open"
        : row.event === QUEUE_PENDING_EVENT
          ? "pending"
          : typeof row.event === "string"
            ? "clear"
            : null;
    if (!phase) continue;
    out.set(row.business_id, {
      phase,
      clearAt: typeof row.clear_at === "string" && row.clear_at ? row.clear_at : null,
      alertMinutes: finiteNumber(row.alert_minutes)
    });
  }
  return out;
}

function ageMinutes(claimAt: string, nowMs: number): number | null {
  const claimMs = Date.parse(claimAt);
  if (!Number.isFinite(claimMs)) return null;
  return Math.max(1, Math.round((nowMs - claimMs) / 60_000));
}

function emailOnly(businessId: string): boolean {
  return businessId === KYP_ADS_BUSINESS_ID;
}

/** True when a confirming observation is inside the post-clear cooldown and the age has not grown enough to page anyway. */
function cooldownBlocks(
  nowMs: number,
  clearAt: string | null,
  previousMinutes: number | null,
  currentMinutes: number
): boolean {
  if (!clearAt) return false;
  const clearMs = Date.parse(clearAt);
  if (!Number.isFinite(clearMs)) return false;
  if (nowMs - clearMs >= QUEUE_STUCK_REALERT_COOLDOWN_MS) return false;
  if (previousMinutes === null) return true;
  return currentMinutes < previousMinutes + QUEUE_STUCK_SIGNIFICANT_GROWTH_MINUTES;
}

function stillByRun(rows: StuckRow[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const row of rows) {
    if (typeof row.run_id !== "string" || typeof row.claim_at !== "string") continue;
    out.set(row.run_id, row.claim_at);
  }
  return out;
}

export async function sweepQueueHealth(opts?: {
  now?: Date;
  client?: Db;
}): Promise<QueueHealthSummary> {
  const now = opts?.now ?? new Date();
  const nowMs = now.getTime();
  const db = opts?.client ?? (await createSupabaseServiceClient());
  const errors: string[] = [];
  const summary: QueueHealthSummary = {
    stuck: 0,
    queueAlerted: 0,
    queueCleared: 0,
    queuePending: 0,
    queueRecheckSkipped: 0,
    queueSuppressed: 0,
    calendarBursts: 0,
    calendarAlerted: 0,
    calendarCleared: 0,
    errors
  };

  const since = new Date(nowMs - CALENDAR_PRECHECK_WINDOW_MS).toISOString();
  const incidentSince = new Date(nowMs - INCIDENT_LOOKBACK_MS).toISOString();
  const [stuckRead, burstRead, incidentRead] = await Promise.all([
    readRpc<StuckRow>(db, "ai_flow_stuck_queues", {
      p_now: now.toISOString(),
      p_older_than: STUCK_OLDER_THAN
    }),
    readRpc<BurstRow>(db, "ai_flow_calendar_precheck_bursts", {
      p_since: since,
      p_now: now.toISOString(),
      p_threshold: CALENDAR_PRECHECK_FAILURE_THRESHOLD
    }),
    readRpc<IncidentRow>(db, "ai_flow_health_incident_state", { p_since: incidentSince })
  ]);

  if (!stuckRead.ok) errors.push(`stuck queues: ${stuckRead.error}`);
  if (!burstRead.ok) errors.push(`calendar bursts: ${burstRead.error}`);
  if (!incidentRead.ok) {
    errors.push(`incident state: ${incidentRead.error}`);
    return summary;
  }

  const queueState = queueIncidents(incidentRead.rows);
  const calendarState = calendarIncidents(incidentRead.rows);

  if (stuckRead.ok) {
    const candidates: Array<{ businessId: string; runId: string }> = [];
    for (const row of stuckRead.rows) {
      if (typeof row.business_id !== "string" || typeof row.run_id !== "string") continue;
      if (typeof row.claim_at !== "string") continue;
      if (ageMinutes(row.claim_at, nowMs) === null) {
        errors.push(`stuck queue ${row.business_id}: claim time is not a timestamp`);
        continue;
      }
      candidates.push({ businessId: row.business_id, runId: row.run_id });
    }

    const confirmed = new Map<string, string>();
    const unverified = new Set<string>();
    if (candidates.length > 0) {
      const stillRead = await readRpc<StuckRow>(db, "ai_flow_runs_still_stuck", {
        p_run_ids: candidates.map((row) => row.runId),
        p_now: now.toISOString(),
        p_older_than: STUCK_OLDER_THAN
      });
      if (!stillRead.ok) {
        errors.push(`stuck recheck: ${stillRead.error}`);
        for (const row of candidates) unverified.add(row.businessId);
      } else {
        for (const [runId, claimAt] of stillByRun(stillRead.rows)) confirmed.set(runId, claimAt);
      }
    }

    const stuckIds = new Set<string>();
    for (const row of candidates) {
      if (unverified.has(row.businessId)) continue;
      const claimAt = confirmed.get(row.runId);
      if (!claimAt) {
        summary.queueRecheckSkipped += 1;
        continue;
      }
      const minutes = ageMinutes(claimAt, nowMs);
      if (minutes === null) {
        errors.push(`stuck queue ${row.businessId}: claim time is not a timestamp`);
        unverified.add(row.businessId);
        continue;
      }
      stuckIds.add(row.businessId);
      summary.stuck += 1;
      const incident = queueState.get(row.businessId);
      const summaryText = `The oldest queued automation has been ready for ${minutes} minutes.`;
      const payload = { run_id: row.runId, claim_at: claimAt, minutes };
      // A pending log is confirmation 1. This sweep is confirmation 2 when
      // that log is still the latest event. A cleared incident starts over.
      // QUEUE_STUCK_CONFIRMATIONS is 2; a richer counter is required to raise it.
      if (incident?.phase === "open") continue;
      if (!incident || incident.phase !== "pending") {
        await recordSystemLog({
          businessId: row.businessId,
          source: "aiflow",
          level: "info",
          event: QUEUE_PENDING_EVENT,
          message: `Queued automation has been ready for ${minutes} minutes. Waiting for one more check before alerting.`,
          payload: { ...payload, confirmation: 1, confirmations_required: QUEUE_STUCK_CONFIRMATIONS }
        });
        summary.queuePending += 1;
        continue;
      }
      if (cooldownBlocks(nowMs, incident.clearAt, incident.alertMinutes, minutes)) {
        summary.queueSuppressed += 1;
        continue;
      }
      try {
        await dispatchUrgentNotification({
          businessId: row.businessId,
          summary: summaryText,
          kind: "aiflow_queue_stuck",
          ctaPath: "/dashboard/aiflows",
          emailAndDashboardOnly: emailOnly(row.businessId),
          emailTemplate: (locale) => queueHealthEmail("queue", locale, minutes)
        });
      } catch (err) {
        errors.push(
          `queue alert ${row.businessId}: ${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }
      await recordSystemLog({
        businessId: row.businessId,
        source: "aiflow",
        level: "error",
        event: QUEUE_STUCK_EVENT,
        message: summaryText,
        payload
      });
      summary.queueAlerted += 1;
    }
    for (const [businessId, incident] of queueState) {
      if (incident.phase === "clear" || stuckIds.has(businessId) || unverified.has(businessId)) {
        continue;
      }
      if (incident.phase === "open") {
        await recordSystemLog({
          businessId,
          source: "aiflow",
          level: "info",
          event: QUEUE_CLEAR_EVENT,
          message: "The queued automation is moving again.",
          payload: {}
        });
        summary.queueCleared += 1;
        continue;
      }
      await recordSystemLog({
        businessId,
        source: "aiflow",
        level: "info",
        event: QUEUE_PENDING_CLEAR_EVENT,
        message: "Queued automation moved before an alert was sent.",
        payload: {}
      });
    }
  }

  if (burstRead.ok) {
    const burstIds = new Set<string>();
    for (const row of burstRead.rows) {
      if (typeof row.business_id !== "string") continue;
      const count = typeof row.failure_count === "number" ? row.failure_count : Number(row.failure_count);
      if (!Number.isFinite(count)) continue;
      burstIds.add(row.business_id);
      summary.calendarBursts += 1;
      if (calendarState.get(row.business_id) === "open") continue;
      const summaryText = `Calendar checks failed ${count} times in the last hour.`;
      try {
        await dispatchUrgentNotification({
          businessId: row.business_id,
          summary: summaryText,
          kind: "aiflow_calendar_precheck_burst",
          ctaPath: "/dashboard/integrations",
          emailAndDashboardOnly: emailOnly(row.business_id),
          emailTemplate: (locale) => queueHealthEmail("calendar", locale, count)
        });
      } catch (err) {
        errors.push(
          `calendar alert ${row.business_id}: ${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }
      await recordSystemLog({
        businessId: row.business_id,
        source: "aiflow",
        level: "error",
        event: CALENDAR_BURST_EVENT,
        message: summaryText,
        payload: { failure_count: count }
      });
      summary.calendarAlerted += 1;
    }
    for (const [businessId, state] of calendarState) {
      if (state !== "open" || burstIds.has(businessId)) continue;
      await recordSystemLog({
        businessId,
        source: "aiflow",
        level: "info",
        event: CALENDAR_CLEAR_EVENT,
        message: "Calendar checks are succeeding again.",
        payload: {}
      });
      summary.calendarCleared += 1;
    }
  }

  return summary;
}
