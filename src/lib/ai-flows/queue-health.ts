/**
 * Flag a business whose AiFlow queue is stuck, and one whose calendar
 * prechecks are failing in a burst.
 *
 * Alerts go through the existing system log (the admin System Errors card)
 * and the owner notification dispatcher. No new channel. One open incident
 * is one alert: a later sweep stays quiet until the condition clears, then
 * the next time it happens is a new incident.
 *
 * KYP Ads is email and dashboard only. SMS and WhatsApp do not reach that
 * owner.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { recordSystemLog } from "@/lib/db/system-logs";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { queueHealthEmail } from "@/lib/ai-flows/queue-health-copy";

/** Claimable for this long past earliest_claim_at (or created_at) counts as stuck. */
export const QUEUE_STUCK_AFTER_MS = 15 * 60 * 1000;
/** Window the calendar precheck warns are counted in. */
export const CALENDAR_PRECHECK_WINDOW_MS = 60 * 60 * 1000;
/** Warn-level holds in that window before the business is flagged. */
export const CALENDAR_PRECHECK_FAILURE_THRESHOLD = 10;
/** How far back the open/clear log is still the same incident. */
export const INCIDENT_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;

export const QUEUE_STUCK_EVENT = "aiflow_queue_stuck";
export const QUEUE_CLEAR_EVENT = "aiflow_queue_stuck_clear";
export const CALENDAR_BURST_EVENT = "aiflow_calendar_precheck_burst";
export const CALENDAR_CLEAR_EVENT = "aiflow_calendar_precheck_burst_clear";

/**
 * KYP Ads. The owner reads email and the dashboard. SMS to either of his
 * numbers does not reach him, and WhatsApp owner alerts are off.
 */
export const KYP_ADS_BUSINESS_ID = "056034a7-e84c-444d-8d15-747eeb1fa899";

type Db = {
  rpc: (
    fn: string,
    args: Record<string, unknown>
  ) => PromiseLike<{ data?: unknown; error?: { message?: string } | null }>;
};

type StuckRow = { business_id?: string; run_id?: string; claim_at?: string };
type BurstRow = { business_id?: string; failure_count?: number | string };
type IncidentRow = { business_id?: string; kind?: string; event?: string };

export type QueueHealthSummary = {
  stuck: number;
  queueAlerted: number;
  queueCleared: number;
  calendarBursts: number;
  calendarAlerted: number;
  calendarCleared: number;
  errors: string[];
};

type Read<T> = { ok: true; rows: T[] } | { ok: false; error: string };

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

function incidentMap(rows: IncidentRow[], kind: "queue" | "calendar"): Map<string, "open" | "clear"> {
  const out = new Map<string, "open" | "clear">();
  const open = kind === "queue" ? QUEUE_STUCK_EVENT : CALENDAR_BURST_EVENT;
  for (const row of rows) {
    if (row.kind !== kind || typeof row.business_id !== "string") continue;
    if (row.event === open) out.set(row.business_id, "open");
    else if (typeof row.event === "string") out.set(row.business_id, "clear");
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
      p_older_than: `${QUEUE_STUCK_AFTER_MS / 60_000} minutes`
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

  const queueState = incidentMap(incidentRead.rows, "queue");
  const calendarState = incidentMap(incidentRead.rows, "calendar");

  if (stuckRead.ok) {
    const stuckIds = new Set<string>();
    for (const row of stuckRead.rows) {
      if (typeof row.business_id !== "string" || typeof row.run_id !== "string") continue;
      if (typeof row.claim_at !== "string") continue;
      const minutes = ageMinutes(row.claim_at, nowMs);
      if (minutes === null) {
        errors.push(`stuck queue ${row.business_id}: claim time is not a timestamp`);
        continue;
      }
      stuckIds.add(row.business_id);
      summary.stuck += 1;
      if (queueState.get(row.business_id) === "open") continue;
      const summaryText = `The oldest queued automation has been ready for ${minutes} minutes.`;
      try {
        await dispatchUrgentNotification({
          businessId: row.business_id,
          summary: summaryText,
          kind: "aiflow_queue_stuck",
          ctaPath: "/dashboard/aiflows",
          emailAndDashboardOnly: emailOnly(row.business_id),
          emailTemplate: (locale) => queueHealthEmail("queue", locale, minutes)
        });
      } catch (err) {
        errors.push(
          `queue alert ${row.business_id}: ${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }
      await recordSystemLog({
        businessId: row.business_id,
        source: "aiflow",
        level: "error",
        event: QUEUE_STUCK_EVENT,
        message: summaryText,
        payload: { run_id: row.run_id, claim_at: row.claim_at, minutes }
      });
      summary.queueAlerted += 1;
    }
    for (const [businessId, state] of queueState) {
      if (state !== "open" || stuckIds.has(businessId)) continue;
      await recordSystemLog({
        businessId,
        source: "aiflow",
        level: "info",
        event: QUEUE_CLEAR_EVENT,
        message: "The queued automation is moving again.",
        payload: {}
      });
      summary.queueCleared += 1;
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
