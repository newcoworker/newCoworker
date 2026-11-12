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
 * dispatcher. One open incident is one alert. The first two incidents in a
 * streak are warnings. The third, and any later one before the streak
 * resets, is a system error. A warning that is still failing after
 * INCIDENT_UNCLEARED_ESCALATION_MS is escalated to a system error once.
 * The streak continues when the new incident opens within
 * INCIDENT_STREAK_WINDOW_MS of the previous clear, and resets after that
 * healthy gap.
 *
 * KYP Ads is email and dashboard only. SMS and WhatsApp do not reach that
 * owner. That routing does not change with severity.
 */
import { randomUUID } from "node:crypto";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { recordSystemLog } from "@/lib/db/system-logs";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { queueHealthEmail } from "@/lib/ai-flows/queue-health-copy";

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
/**
 * A new incident within this long of the previous clear continues the streak.
 * The clock starts when the previous incident clears, which is the healthy
 * gap. After this elapses with no new incident, the next one is a warning again.
 */
export const INCIDENT_STREAK_WINDOW_MS = 24 * 60 * 60 * 1000;
/**
 * An open warning that is still failing after this long becomes a system
 * error. Two hours is past the bursts and queue delays that clear in under
 * about an hour, and it does not leave a still-failing check as a warning
 * for the rest of the day. The sweep runs every five minutes, so the page
 * lands on the first sweep at or after this age.
 */
export const INCIDENT_UNCLEARED_ESCALATION_MS = 2 * 60 * 60 * 1000;
/** This incident in a streak, and every one after it, is a system error. */
export const INCIDENT_ERROR_STREAK = 3;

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
  alert_streak?: number | string | null;
  alert_opened_at?: string | null;
  alert_escalated?: boolean | null;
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
  /** Open warnings promoted to a system error because they did not clear. */
  queueEscalated: number;
  calendarEscalated: number;
  errors: string[];
};

type Read<T> = { ok: true; rows: T[] } | { ok: false; error: string };

type QueuePhase = "open" | "pending" | "clear";

type IncidentSeverity = "warn" | "error";

type HealthIncident = {
  phase: QueuePhase;
  clearAt: string | null;
  alertMinutes: number | null;
  eventAt: string | null;
  runId: string | null;
  alertRunId: string | null;
  alertLevel: IncidentSeverity | null;
  alertStreak: number | null;
  alertOpenedAt: string | null;
  alertEscalated: boolean;
};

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

function readLevel(value: unknown): IncidentSeverity | null {
  if (value === "warn" || value === "error") return value;
  return null;
}

function positiveStreak(value: unknown): number | null {
  const n = finiteNumber(value);
  if (n === null || !Number.isInteger(n) || n < 1) return null;
  return n;
}

function incidentFromRow(row: IncidentRow, phase: QueuePhase): HealthIncident {
  return {
    phase,
    clearAt: textOrNull(row.clear_at),
    alertMinutes: finiteNumber(row.alert_minutes),
    eventAt: textOrNull(row.event_at),
    runId: textOrNull(row.run_id),
    alertRunId: textOrNull(row.alert_run_id),
    alertLevel: readLevel(row.alert_level),
    alertStreak: positiveStreak(row.alert_streak),
    alertOpenedAt: textOrNull(row.alert_opened_at),
    alertEscalated: row.alert_escalated === true
  };
}

function calendarIncidents(rows: IncidentRow[]): Map<string, HealthIncident> {
  const out = new Map<string, HealthIncident>();
  for (const row of rows) {
    if (row.kind !== "calendar" || typeof row.business_id !== "string") continue;
    if (row.event === CALENDAR_BURST_EVENT) out.set(row.business_id, incidentFromRow(row, "open"));
    else if (typeof row.event === "string") out.set(row.business_id, incidentFromRow(row, "clear"));
  }
  return out;
}

function finiteNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function queueIncidents(rows: IncidentRow[]): Map<string, HealthIncident> {
  const out = new Map<string, HealthIncident>();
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
    out.set(row.business_id, incidentFromRow(row, phase));
  }
  return out;
}

function incidentSeverity(streak: number): IncidentSeverity {
  return streak >= INCIDENT_ERROR_STREAK ? "error" : "warn";
}

function severitySummary(severity: IncidentSeverity, ongoing: boolean, text: string): string {
  if (ongoing) return `System error: this has not cleared. ${text}`;
  if (severity === "error") return `System error: ${text}`;
  return `Warning: ${text}`;
}

/**
 * The next incident's place in the streak. The gap is measured from the
 * previous clear. A pending row keeps that clear time on clear_at. A clear
 * row that has no clear_at uses its own event time. No usable clear means
 * this incident starts a new streak.
 */
function nextIncidentStreak(nowMs: number, incident: HealthIncident | undefined): number {
  const clearAt = incident?.clearAt ?? (incident?.phase === "clear" ? incident.eventAt : null);
  if (!clearAt) return 1;
  const clearMs = Date.parse(clearAt);
  if (!Number.isFinite(clearMs) || nowMs - clearMs >= INCIDENT_STREAK_WINDOW_MS) return 1;
  return (incident?.alertStreak ?? 1) + 1;
}

/**
 * When an open warning should be promoted, the original open time. Null
 * means stay quiet: already a system error, already escalated, not old
 * enough, or the open time cannot be read. A missing level is a legacy
 * error log, which already paged, so it is not promoted again.
 */
function unclearedOpenedAt(nowMs: number, incident: HealthIncident): string | null {
  if (incident.alertEscalated || incident.alertLevel !== "warn") return null;
  const opened = incident.alertOpenedAt ?? incident.eventAt;
  if (!opened) return null;
  const openedMs = Date.parse(opened);
  if (!Number.isFinite(openedMs) || nowMs - openedMs < INCIDENT_UNCLEARED_ESCALATION_MS) return null;
  return opened;
}

async function raiseHealthAlert(
  errors: string[],
  args: {
    businessId: string;
    summaryText: string;
    kind: "aiflow_queue_stuck" | "aiflow_calendar_precheck_burst";
    event: string;
    ctaPath: string;
    emailKind: "queue" | "calendar" | "reclaim";
    amount: number;
    severity: IncidentSeverity;
    ongoing: boolean;
    streak: number;
    openedAt: string;
    details: Record<string, unknown>;
    errorLabel: string;
  }
): Promise<boolean> {
  const summary = severitySummary(args.severity, args.ongoing, args.summaryText);
  const payload = {
    ...args.details,
    streak: args.streak,
    severity: args.severity,
    opened_at: args.openedAt,
    escalated: args.ongoing
  };
  try {
    await dispatchUrgentNotification({
      businessId: args.businessId,
      summary,
      kind: args.kind,
      ctaPath: args.ctaPath,
      emailAndDashboardOnly: emailOnly(args.businessId),
      payload,
      emailTemplate: (locale) =>
        queueHealthEmail(args.emailKind, locale, args.amount, args.severity, args.ongoing)
    });
  } catch (err) {
    errors.push(
      `${args.errorLabel} ${args.businessId}: ${err instanceof Error ? err.message : String(err)}`
    );
    return false;
  }
  await recordSystemLog({
    businessId: args.businessId,
    source: "aiflow",
    level: args.severity === "error" ? "error" : "warn",
    event: args.event,
    message: summary,
    payload
  });
  return true;
}

function ageMinutes(claimAt: string, nowMs: number): number | null {
  const claimMs = Date.parse(claimAt);
  if (!Number.isFinite(claimMs)) return null;
  return Math.max(1, Math.round((nowMs - claimMs) / 60_000));
}

function emailOnly(businessId: string): boolean {
  return businessId === KYP_ADS_BUSINESS_ID;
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
function pendingConfirms(incident: HealthIncident, runId: string, nowMs: number): boolean {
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
      const summaryText = reclaiming
        ? `An automation has been restarted ${reclaimCount} times and still has not finished.`
        : `The oldest queued automation has been ready for ${minutes} minutes.`;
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
      // An open warning that is still stuck past the escalation window is
      // promoted once. A later sweep sees that error log and stays quiet.
      if (incident?.phase === "open") {
        const openedAt = unclearedOpenedAt(nowMs, incident);
        if (openedAt) {
          const raised = await raiseHealthAlert(errors, {
            businessId: row.businessId,
            summaryText,
            kind: "aiflow_queue_stuck",
            event: QUEUE_STUCK_EVENT,
            ctaPath: "/dashboard/aiflows",
            emailKind: reclaiming ? "reclaim" : "queue",
            amount: reclaiming ? reclaimCount : minutes,
            severity: "error",
            ongoing: true,
            streak: incident.alertStreak ?? 1,
            openedAt,
            details: payload,
            errorLabel: "queue escalate"
          });
          if (raised) summary.queueEscalated += 1;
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
      const streak = nextIncidentStreak(nowMs, incident);
      const severity = incidentSeverity(streak);
      const raised = await raiseHealthAlert(errors, {
        businessId: row.businessId,
        summaryText,
        kind: "aiflow_queue_stuck",
        event: QUEUE_STUCK_EVENT,
        ctaPath: "/dashboard/aiflows",
        emailKind: reclaiming ? "reclaim" : "queue",
        amount: reclaiming ? reclaimCount : minutes,
        severity,
        ongoing: false,
        streak,
        openedAt: now.toISOString(),
        details: payload,
        errorLabel: "queue alert"
      });
      if (raised) summary.queueAlerted += 1;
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
      const summaryText = `Calendar checks failed ${count} times in the last hour.`;
      const details = { failure_count: count };
      if (incident?.phase === "open") {
        const openedAt = unclearedOpenedAt(nowMs, incident);
        if (openedAt) {
          const raised = await raiseHealthAlert(errors, {
            businessId: row.business_id,
            summaryText,
            kind: "aiflow_calendar_precheck_burst",
            event: CALENDAR_BURST_EVENT,
            ctaPath: "/dashboard/integrations",
            emailKind: "calendar",
            amount: count,
            severity: "error",
            ongoing: true,
            streak: incident.alertStreak ?? 1,
            openedAt,
            details,
            errorLabel: "calendar escalate"
          });
          if (raised) summary.calendarEscalated += 1;
        }
        continue;
      }
      const streak = nextIncidentStreak(nowMs, incident);
      const severity = incidentSeverity(streak);
      const raised = await raiseHealthAlert(errors, {
        businessId: row.business_id,
        summaryText,
        kind: "aiflow_calendar_precheck_burst",
        event: CALENDAR_BURST_EVENT,
        ctaPath: "/dashboard/integrations",
        emailKind: "calendar",
        amount: count,
        severity,
        ongoing: false,
        streak,
        openedAt: now.toISOString(),
        details,
        errorLabel: "calendar alert"
      });
      if (raised) summary.calendarAlerted += 1;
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
