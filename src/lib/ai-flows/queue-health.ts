/**
 * Flag a business whose AiFlow queue is stuck, and one whose calendar
 * prechecks are failing in a burst.
 *
 * A queued run is claimable at the later of queued_since and
 * earliest_claim_at (see ai_flow_run_claimable_at). Age is measured from
 * that instant, never from created_at. The sweep re-reads the flagged run
 * before it sends. The same business must be stuck on two sweeps before an
 * incident opens. A pending log counts as the first look when it is newer
 * than two sweep intervals, or when it names the same run and is newer
 * than 60 minutes.
 *
 * Expected page latency for a run that sits claimable is about 20 to 25
 * minutes: 15 minutes past the claimable instant, then one more 5 minute
 * sweep. If the threshold is crossed just after a sweep, the first look is
 * almost 5 minutes later and the page lands near 25 minutes.
 *
 * After a clear, the same age-stuck run is quiet for 60 minutes unless its
 * age has grown 30 minutes past the age on that alert. A different run is
 * not muted.
 *
 * A crash loop is separate. reclaim_stale_ai_flow_runs puts a dead lease
 * back to queued and the stamp starts over, so the 15 minute age never
 * arrives. Thrown errors already stop at MAX_ATTEMPTS. A worker death does
 * not. queue_reclaims counts claimable returns from running, and the sweep
 * pages once that count reaches QUEUE_RECLAIM_ALERT_AFTER. Reclaim rows age
 * from last_reclaim_at, which resets on every restart, so that 30 minute
 * growth never happens. The age cooldown does not apply to them. An open
 * incident still suppresses a repeat page while the loop continues.
 *
 * One sweep holds a three minute lease, longer than the route's 60 second
 * limit, and renews it before sending. An overlap is a skip, not an error.
 * Alerts go through the existing system log and the owner notification
 * dispatcher. One open incident is one alert. The first and second
 * incidents in a 24 hour streak are warnings. The third is a system
 * error. A warning that is still open 2 hours after it opened is
 * escalated once. Those windows live in incident_severity.ts.
 *
 * KYP Ads is email and dashboard only. SMS and WhatsApp do not reach that
 * owner. Warning and error use that same routing.
 */
import { randomUUID } from "node:crypto";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { recordSystemLog } from "@/lib/db/system-logs";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { healthAlertSummary, queueHealthEmail } from "@/lib/ai-flows/queue-health-copy";
import {
  nextIncidentStreak,
  openWarningShouldEscalate,
  severityForStreak,
  type IncidentSeverity
} from "../../../supabase/functions/_shared/incident_severity";

/** Claimable for this long counts as stuck. */
const QUEUE_STUCK_AFTER_MS = 15 * 60 * 1000;
/** Observations of the same business required before an incident opens. */
const QUEUE_STUCK_CONFIRMATIONS = 2;
/** After a clear, suppress a new age alert for the same run until this elapses. Reclaim rows skip it. */
const QUEUE_STUCK_REALERT_COOLDOWN_MS = 60 * 60 * 1000;
/**
 * Inside the cooldown, alert the same run when its age is at least this
 * many minutes past the age recorded on the last alert for that run.
 */
const QUEUE_STUCK_SIGNIFICANT_GROWTH_MINUTES = 30;
/** A pending log older than two 5 minute sweeps is not confirmation 1. */
const QUEUE_PENDING_MAX_AGE_MS = 10 * 60 * 1000;
/** Same-run pending logs older than this are not confirmation 1 either. */
const QUEUE_PENDING_SAME_RUN_MAX_AGE_MS = 60 * 60 * 1000;
/** Longer than the route maxDuration of 60s. The lock RPC uses the same window. */
const QUEUE_SWEEP_LEASE_MS = 3 * 60 * 1000;
/** Claimable returns from running before a crash loop pages. The SQL predicate uses the same number. */
const QUEUE_RECLAIM_ALERT_AFTER = 3;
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

type StuckRow = {
  business_id?: string;
  run_id?: string;
  claim_at?: string;
  reason?: string;
  reclaims?: number | string | null;
};
type BurstRow = { business_id?: string; failure_count?: number | string };
type IncidentRow = {
  business_id?: string;
  kind?: string;
  event?: string;
  clear_at?: string | null;
  alert_minutes?: number | string | null;
  event_at?: string | null;
  run_id?: string | null;
  alert_run_id?: string | null;
  alert_level?: string | null;
  alert_at?: string | null;
  streak?: number | string | null;
  opened_at?: string | null;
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
  /** Another sweep still holds the lease. Not an error. */
  queueLeaseSkipped: number;
  calendarBursts: number;
  calendarAlerted: number;
  calendarCleared: number;
  /** Open warnings promoted once because they were still failing after 2 hours. */
  queueEscalated: number;
  calendarEscalated: number;
  errors: string[];
};

type Read<T> = { ok: true; rows: T[] } | { ok: false; error: string };

type QueuePhase = "open" | "pending" | "clear";

type StreakFields = {
  alertLevel: string | null;
  alertAt: string | null;
  streak: number | null;
  openedAt: string | null;
};

type QueueIncident = {
  phase: QueuePhase;
  clearAt: string | null;
  alertMinutes: number | null;
  eventAt: string | null;
  runId: string | null;
  alertRunId: string | null;
} & StreakFields;

type CalendarIncident = {
  phase: "open" | "clear";
} & StreakFields;

type ConfirmedRun = { claimAt: string; reason: "age" | "reclaims"; reclaims: number | null };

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

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function streakFields(row: IncidentRow): StreakFields {
  return {
    alertLevel: textOrNull(row.alert_level),
    alertAt: textOrNull(row.alert_at),
    streak: finiteNumber(row.streak),
    openedAt: textOrNull(row.opened_at)
  };
}

function calendarIncidents(rows: IncidentRow[]): Map<string, CalendarIncident> {
  const out = new Map<string, CalendarIncident>();
  for (const row of rows) {
    if (row.kind !== "calendar" || typeof row.business_id !== "string") continue;
    const phase = row.event === CALENDAR_BURST_EVENT ? "open" : typeof row.event === "string" ? "clear" : null;
    if (!phase) continue;
    out.set(row.business_id, { phase, ...streakFields(row) });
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
      alertMinutes: finiteNumber(row.alert_minutes),
      eventAt: typeof row.event_at === "string" && row.event_at ? row.event_at : null,
      runId: typeof row.run_id === "string" && row.run_id ? row.run_id : null,
      alertRunId: typeof row.alert_run_id === "string" && row.alert_run_id ? row.alert_run_id : null,
      ...streakFields(row)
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

type PageArgs = {
  businessId: string;
  kind: "aiflow_queue_stuck" | "aiflow_calendar_precheck_burst";
  event: string;
  sentence: string;
  escalation: string;
  severity: IncidentSeverity;
  escalated: boolean;
  emailKind: "queue" | "calendar" | "reclaim";
  amount: number;
  ctaPath: string;
  streak: number;
  openedAt: string;
  logPayload: Record<string, unknown>;
  errorLabel: string;
};

/** Notify, then log. A failed notify does not log, so the next sweep retries. */
async function pageIncident(args: PageArgs): Promise<string | null> {
  const summaryText = healthAlertSummary(
    args.sentence,
    args.escalation,
    args.severity,
    args.escalated
  );
  const severityPayload = {
    severity: args.severity,
    streak: args.streak,
    ...(args.escalated ? { escalated: true } : {})
  };
  try {
    await dispatchUrgentNotification({
      businessId: args.businessId,
      summary: summaryText,
      kind: args.kind,
      ctaPath: args.ctaPath,
      emailAndDashboardOnly: emailOnly(args.businessId),
      payload: severityPayload,
      emailTemplate: (locale) =>
        queueHealthEmail(args.emailKind, locale, args.amount, args.severity, args.escalated)
    });
  } catch (err) {
    return `${args.errorLabel} ${args.businessId}: ${err instanceof Error ? err.message : String(err)}`;
  }
  await recordSystemLog({
    businessId: args.businessId,
    source: "aiflow",
    level: args.severity,
    event: args.event,
    message: summaryText,
    payload: {
      ...args.logPayload,
      ...severityPayload,
      opened_at: args.openedAt
    }
  });
  return null;
}

function storedStreak(streak: number | null): number {
  return typeof streak === "number" && streak >= 1 ? streak : 1;
}

/**
 * True when this is the same run we last alerted, the clear is inside the
 * cooldown, and that run's age has not grown enough to page again. A
 * different run is not muted by the previous alert.
 *
 * Reclaim rows are not muted. Their minutes are the age of last_reclaim_at,
 * and that stamp is set to now on every claimable return from running, so
 * the age does not grow by QUEUE_STUCK_SIGNIFICANT_GROWTH_MINUTES while the
 * crash loop continues. Applying this cooldown would hide the page the
 * reclaim path exists to send.
 */
function cooldownBlocks(
  nowMs: number,
  clearAt: string | null,
  previousMinutes: number | null,
  currentMinutes: number,
  alertRunId: string | null,
  currentRunId: string,
  reason: "age" | "reclaims"
): boolean {
  if (reason === "reclaims") return false;
  if (!clearAt || !alertRunId || alertRunId !== currentRunId) return false;
  const clearMs = Date.parse(clearAt);
  if (!Number.isFinite(clearMs)) return false;
  if (nowMs - clearMs >= QUEUE_STUCK_REALERT_COOLDOWN_MS) return false;
  if (previousMinutes === null) return true;
  return currentMinutes < previousMinutes + QUEUE_STUCK_SIGNIFICANT_GROWTH_MINUTES;
}

/** A pending log is confirmation 1 when it is recent, or names this run and is under an hour old. */
function pendingConfirms(incident: QueueIncident, runId: string, nowMs: number): boolean {
  if (!incident.eventAt) return false;
  const at = Date.parse(incident.eventAt);
  if (!Number.isFinite(at)) return false;
  const age = nowMs - at;
  if (incident.runId === runId) return age <= QUEUE_PENDING_SAME_RUN_MAX_AGE_MS;
  return age <= QUEUE_PENDING_MAX_AGE_MS;
}

function stillByRun(rows: StuckRow[]): Map<string, ConfirmedRun> {
  const out = new Map<string, ConfirmedRun>();
  for (const row of rows) {
    if (typeof row.run_id !== "string" || typeof row.claim_at !== "string") continue;
    out.set(row.run_id, {
      claimAt: row.claim_at,
      reason: row.reason === "reclaims" ? "reclaims" : "age",
      reclaims: finiteNumber(row.reclaims)
    });
  }
  return out;
}

async function readFlag(
  db: Db,
  fn: string,
  args: Record<string, unknown>
): Promise<{ ok: true; value: boolean } | { ok: false; error: string }> {
  try {
    const { data, error } = await db.rpc(fn, args);
    if (error) return { ok: false, error: error.message ?? fn };
    return { ok: true, value: data === true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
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
    queueLeaseSkipped: 0,
    calendarBursts: 0,
    calendarAlerted: 0,
    calendarCleared: 0,
    queueEscalated: 0,
    calendarEscalated: 0,
    errors
  };

  const holder = `queue-health-${randomUUID()}`;
  const lockArgs = { p_holder: holder, p_ttl_seconds: QUEUE_SWEEP_LEASE_MS / 1000 };
  const locked = await readFlag(db, "ai_flow_queue_health_try_lock", lockArgs);
  if (!locked.ok) {
    errors.push(`sweep lock: ${locked.error}`);
    return summary;
  }
  if (!locked.value) {
    summary.queueLeaseSkipped = 1;
    return summary;
  }

  try {
    return await runQueueHealthSweep(db, now, nowMs, summary, holder);
  } finally {
    const released = await readFlag(db, "ai_flow_queue_health_unlock", { p_holder: holder });
    if (!released.ok) errors.push(`sweep unlock: ${released.error}`);
  }
}

async function runQueueHealthSweep(
  db: Db,
  now: Date,
  nowMs: number,
  summary: QueueHealthSummary,
  holder: string
): Promise<QueueHealthSummary> {
  const errors = summary.errors;
  // Same holder extends the lease. The route is killed at 60s. This keeps
  // a sweep that is still inside that limit from looking expired.
  const renewed = await readFlag(db, "ai_flow_queue_health_try_lock", {
    p_holder: holder,
    p_ttl_seconds: QUEUE_SWEEP_LEASE_MS / 1000
  });
  if (!renewed.ok) {
    errors.push(`sweep lock: ${renewed.error}`);
    return summary;
  }
  if (!renewed.value) {
    summary.queueLeaseSkipped += 1;
    return summary;
  }
  const since = new Date(nowMs - CALENDAR_PRECHECK_WINDOW_MS).toISOString();
  const incidentSince = new Date(nowMs - INCIDENT_LOOKBACK_MS).toISOString();
  const [stuckRead, burstRead, incidentRead] = await Promise.all([
    readRpc<StuckRow>(db, "ai_flow_stuck_queues", {
      p_now: now.toISOString(),
      p_older_than: STUCK_OLDER_THAN,
      p_reclaim_after: QUEUE_RECLAIM_ALERT_AFTER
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

    const confirmed = new Map<string, ConfirmedRun>();
    const unverified = new Set<string>();
    if (candidates.length > 0) {
      const stillRead = await readRpc<StuckRow>(db, "ai_flow_runs_still_stuck", {
        p_run_ids: candidates.map((row) => row.runId),
        p_now: now.toISOString(),
        p_older_than: STUCK_OLDER_THAN,
        p_reclaim_after: QUEUE_RECLAIM_ALERT_AFTER
      });
      if (!stillRead.ok) {
        errors.push(`stuck recheck: ${stillRead.error}`);
        for (const row of candidates) unverified.add(row.businessId);
      } else {
        for (const [runId, confirmedRun] of stillByRun(stillRead.rows)) {
          confirmed.set(runId, confirmedRun);
        }
      }
    }

    const stuckIds = new Set<string>();
    for (const row of candidates) {
      if (unverified.has(row.businessId)) continue;
      const found = confirmed.get(row.runId);
      if (!found) {
        summary.queueRecheckSkipped += 1;
        continue;
      }
      const minutes = ageMinutes(found.claimAt, nowMs);
      if (minutes === null) {
        errors.push(`stuck queue ${row.businessId}: claim time is not a timestamp`);
        unverified.add(row.businessId);
        continue;
      }
      stuckIds.add(row.businessId);
      summary.stuck += 1;
      const incident = queueState.get(row.businessId);
      const reclaiming = found.reason === "reclaims";
      const reclaimCount = found.reclaims ?? QUEUE_RECLAIM_ALERT_AFTER;
      const sentence = reclaiming
        ? `An automation has been restarted ${reclaimCount} times and still has not finished.`
        : `The oldest queued automation has been ready for ${minutes} minutes.`;
      const escalation = reclaiming
        ? `An automation has been restarted ${reclaimCount} times and is still restarting.`
        : `The oldest queued automation has been ready for ${minutes} minutes and has not started.`;
      const payload = {
        run_id: row.runId,
        claim_at: found.claimAt,
        minutes,
        reason: found.reason,
        reclaims: reclaimCount
      };
      // A pending log is confirmation 1 of QUEUE_STUCK_CONFIRMATIONS (2)
      // when it names this run or is newer than two sweeps. A cleared
      // incident starts over. Raising the constant past 2 needs a richer counter.
      // An open warning that is still stuck after 2 hours is escalated once.
      if (incident?.phase === "open") {
        const openedAt = incident.openedAt ?? incident.alertAt;
        if (
          openedAt &&
          openWarningShouldEscalate({ nowMs, level: incident.alertLevel, openedAt })
        ) {
          const failure = await pageIncident({
            businessId: row.businessId,
            kind: "aiflow_queue_stuck",
            event: QUEUE_STUCK_EVENT,
            sentence,
            escalation,
            severity: "error",
            escalated: true,
            emailKind: reclaiming ? "reclaim" : "queue",
            amount: reclaiming ? reclaimCount : minutes,
            ctaPath: "/dashboard/aiflows",
            streak: storedStreak(incident.streak),
            openedAt,
            logPayload: payload,
            errorLabel: "queue alert"
          });
          if (failure) {
            errors.push(failure);
            continue;
          }
          summary.queueEscalated += 1;
        }
        continue;
      }
      if (!incident || incident.phase !== "pending" || !pendingConfirms(incident, row.runId, nowMs)) {
        await recordSystemLog({
          businessId: row.businessId,
          source: "aiflow",
          level: "info",
          event: QUEUE_PENDING_EVENT,
          message: reclaiming
            ? `An automation has been restarted ${reclaimCount} times. Waiting for one more check before alerting.`
            : `Queued automation has been ready for ${minutes} minutes. Waiting for one more check before alerting.`,
          payload: { ...payload, confirmation: 1, confirmations_required: QUEUE_STUCK_CONFIRMATIONS }
        });
        summary.queuePending += 1;
        continue;
      }
      if (
        cooldownBlocks(
          nowMs,
          incident.clearAt,
          incident.alertMinutes,
          minutes,
          incident.alertRunId,
          row.runId,
          found.reason
        )
      ) {
        summary.queueSuppressed += 1;
        continue;
      }
      const streak = nextIncidentStreak({
        nowMs,
        previousOpenedAt: incident.openedAt ?? incident.alertAt,
        previousStreak: incident.streak
      });
      const failure = await pageIncident({
        businessId: row.businessId,
        kind: "aiflow_queue_stuck",
        event: QUEUE_STUCK_EVENT,
        sentence,
        escalation,
        severity: severityForStreak(streak),
        escalated: false,
        emailKind: reclaiming ? "reclaim" : "queue",
        amount: reclaiming ? reclaimCount : minutes,
        ctaPath: "/dashboard/aiflows",
        streak,
        openedAt: now.toISOString(),
        logPayload: payload,
        errorLabel: "queue alert"
      });
      if (failure) {
        errors.push(failure);
        continue;
      }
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
      const incident = calendarState.get(row.business_id);
      const sentence = `Calendar checks failed ${count} times in the last hour.`;
      const escalation = `Calendar checks failed ${count} times in the last hour and are still failing.`;
      if (incident?.phase === "open") {
        const openedAt = incident.openedAt ?? incident.alertAt;
        if (
          openedAt &&
          openWarningShouldEscalate({ nowMs, level: incident.alertLevel, openedAt })
        ) {
          const failure = await pageIncident({
            businessId: row.business_id,
            kind: "aiflow_calendar_precheck_burst",
            event: CALENDAR_BURST_EVENT,
            sentence,
            escalation,
            severity: "error",
            escalated: true,
            emailKind: "calendar",
            amount: count,
            ctaPath: "/dashboard/integrations",
            streak: storedStreak(incident.streak),
            openedAt,
            logPayload: { failure_count: count },
            errorLabel: "calendar alert"
          });
          if (failure) {
            errors.push(failure);
            continue;
          }
          summary.calendarEscalated += 1;
        }
        continue;
      }
      const streak = nextIncidentStreak({
        nowMs,
        previousOpenedAt: incident?.openedAt ?? incident?.alertAt ?? null,
        previousStreak: incident?.streak ?? null
      });
      const failure = await pageIncident({
        businessId: row.business_id,
        kind: "aiflow_calendar_precheck_burst",
        event: CALENDAR_BURST_EVENT,
        sentence,
        escalation,
        severity: severityForStreak(streak),
        escalated: false,
        emailKind: "calendar",
        amount: count,
        ctaPath: "/dashboard/integrations",
        streak,
        openedAt: now.toISOString(),
        logPayload: { failure_count: count },
        errorLabel: "calendar alert"
      });
      if (failure) {
        errors.push(failure);
        continue;
      }
      summary.calendarAlerted += 1;
    }
    for (const [businessId, state] of calendarState) {
      if (state.phase !== "open" || burstIds.has(businessId)) continue;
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
