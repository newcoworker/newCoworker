/**
 * Missed-SMS-trigger sweep: catch enabled SMS flows that never start.
 *
 * aiflow-queue-health can only see runs that exist. When trigger evaluation
 * itself drops the message, no run is ever queued and nothing pages. That
 * is how Amy Laidlaw's Clever Cue Text flow missed 122 LIVE TRANSFER texts
 * (and Clever Lead - Accept 77 invites) on a 0-minute correlation window
 * before the persist-before-eval stamp fix: the evaluation failed, so the
 * queue was never stuck, it was empty.
 *
 * This sibling sweep re-evaluates recent inbound SMS against every enabled,
 * non-deleted SMS-triggered flow with evaluateSmsTrigger, honoring each
 * trigger's own window including 0, evaluated at each message's original
 * receive time (the same shape as the SMS replay in src/lib/sms/replay.ts).
 * A flow with at least 1 match in the 24 hour lookback and zero new
 * ai_flow_runs in that window is a miss. A miss must be seen on two
 * consecutive sweeps before an incident opens (a pending system log is the
 * first observation), mirroring the queue sweep's confirmation rule. An
 * open warning still missing texts after 2 hours is escalated once to a
 * system error. Notifications go through the existing system log plus the
 * owner notification dispatcher, the same path as the queue sweep.
 *
 * Alert only on NEW misses: the first sweep for a business/flow stamps a
 * notBeforeMs watermark (one aiflow_sms_trigger_watermarks row per flow)
 * and only matches at or after the watermark count. Matches from before
 * monitoring started never alert, so deploying the monitor does not page
 * a backlog of historical misses such as the 122 Clever texts above. A
 * flow enabled later is stamped on its own first sweep. The watermark
 * lives in its own table, never in system_logs: system_logs_prune deletes
 * non-error rows after 30 days, which would silently hide a real miss
 * when the sweep re-stamped at now.
 *
 * Re-enable floor: the watermark never advances, so a flow disabled
 * while matching texts arrive and re-enabled within 24 hours would page
 * for misses from while it was off. The effective floor is the later of
 * the watermark and ai_flows.enabled_changed_at, stamped by the
 * trg_ai_flows_enabled_changed trigger on every enabled flip, whatever
 * path flipped it. This is done in the sweep itself, not by patching
 * each toggle path, and it needs no schema change: the trigger already
 * exists. A disable and re-enable inside one 5 minute sweep interval is
 * still caught, because the trigger stamps the exact flip time, not the
 * sweep time.
 *
 * Fail open per flow: a load or evaluation failure for one flow or business
 * is recorded in summary.errors and never blocks the other flows, and a
 * flow whose state cannot be read is never paged on partial data. A run
 * load that hits its cap also skips that business: a truncated run list
 * could page a flow that did start.
 *
 * Known false-positive source: a flow with allowReentry false that matched
 * an older run outside the 24 hour lookback will page when the same sender
 * texts again, because the gate is literally "zero new runs in 24 hours".
 * The operator can see the older run on the flow's runs page; refining the
 * gate to count re-entry-blocked matches as handled is future work.
 *
 * Runs on the same 5 minute cron as the queue sweep, via the shared
 * aiflow-queue-health route. It takes the same sweep lease (distinct
 * holder) so an overlapping invocation skips instead of double-paging.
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
import {
  DEFAULT_CORRELATION_WINDOW_MINUTES,
  evaluateSmsTrigger
} from "../../../supabase/functions/_shared/ai_flows/engine";
import type { CorrelationMessage } from "../../../supabase/functions/_shared/ai_flows/types";
import { inboundSmsBody } from "../../../supabase/functions/_shared/telnyx_sms_compliance";
import { telnyxMessagingPhoneString } from "../../../supabase/functions/_shared/telnyx_messaging_payload";
import { normalizeE164 } from "../../../supabase/functions/_shared/normalize_e164";
import {
  resolveFromMatchesRefValues,
  type ContactRefSupabase
} from "../../../supabase/functions/_shared/ai_flows/contact_ref";
import { smsTriggersOf } from "@/lib/sms/replay";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** How far back a match counts as a miss, and how far back runs excuse it. */
export const SMS_TRIGGER_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** Newest inbound rows loaded per business (newest first, so truncation drops the oldest). */
const SMS_TRIGGER_MAX_JOBS_PER_BUSINESS = 1000;
/** Runs loaded per business; hitting the cap skips the business (fail open). */
const SMS_TRIGGER_MAX_RUNS_PER_BUSINESS = 1000;
/** A pending log for this flow confirms the miss when it is this recent. */
const SMS_TRIGGER_PENDING_MAX_AGE_MS = 60 * 60 * 1000;
/** Longer than the route maxDuration of 60s. The lock RPC uses the same window. */
const SMS_TRIGGER_SWEEP_LEASE_MS = 3 * 60 * 1000;
/** How far back the open/clear log is still the same incident. */
const SMS_TRIGGER_INCIDENT_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;

const SMS_TRIGGER_PENDING_EVENT = "aiflow_sms_trigger_missed_pending";
const SMS_TRIGGER_MISSED_EVENT = "aiflow_sms_trigger_missed";
const SMS_TRIGGER_CLEAR_EVENT = "aiflow_sms_trigger_missed_clear";
const SMS_TRIGGER_NOTIFICATION_KIND = "aiflow_sms_trigger_missed";

/**
 * KYP Ads. The owner reads email and the dashboard. SMS to either of his
 * numbers does not reach him, and WhatsApp owner alerts are off. Mirrors
 * the same constant in src/lib/ai-flows/queue-health.ts.
 */
const KYP_ADS_BUSINESS_ID = "056034a7-e84c-444d-8d15-747eeb1fa899";

export type SmsTriggerHealthSummary = {
  /** Enabled SMS-triggered flows evaluated. */
  flowsChecked: number;
  /** Flows with at least 1 match and zero runs in the lookback. */
  missed: number;
  /** First observations recorded. These do not notify the owner. */
  pending: number;
  /** Incidents opened (owner notified). */
  alerted: number;
  /** Previously pending/open flows that are missing no longer. */
  cleared: number;
  /** Open warnings promoted once because they were still missing after 2 hours. */
  escalated: number;
  /** Another sweep still holds the lease. Not an error. */
  leaseSkipped: number;
  /** True when any business hit the job row cap (oldest texts unchecked). */
  truncated: boolean;
  errors: string[];
};

export type SmsTriggerFlowInput = {
  id: string;
  businessId: string;
  definition: unknown;
};

export type SmsJobInput = {
  jobId: string;
  businessId: string;
  from: string | null;
  text: string;
  atMs: number;
};

export type SmsRunInput = {
  flowId: string;
  createdAt: string;
};

export type MissedSmsTrigger = {
  flowId: string;
  businessId: string;
  matchCount: number;
  firstMatchAtMs: number;
  lastMatchAtMs: number;
  /** First matched text (tests and logs only, never sent to the owner). */
  sampleText: string;
};

type FlowRow = {
  id: string;
  business_id: string;
  definition: unknown;
  /** When enabled last flipped, stamped by trg_ai_flows_enabled_changed. Null = never toggled. */
  enabled_changed_at?: string | null;
};

type JobRow = { id: string; payload: Record<string, unknown>; created_at: string };

type RunRow = { flow_id: string; created_at: string };

type StateRow = {
  event?: string;
  level?: string | null;
  created_at?: string;
  payload?: Record<string, unknown> | null;
};

type FlowState = {
  event: string;
  level: string | null;
  createdAt: string;
  streak: number | null;
  openedAt: string | null;
};

function finiteNumber(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/**
 * Flows whose SMS triggers matched at least one recent inbound text but
 * which started zero runs in the lookback. Pure: no IO, so the sweep's
 * matching logic is unit tested without a database.
 *
 * Each candidate text is evaluated at its own receive time against the
 * sender's messages up to and including it (pre-lookback context rows
 * included), so a 0-minute window sees exactly the candidate itself and a
 * 15-minute window still correlates a text-then-link pair. A trigger whose
 * from_matches refs failed to resolve is skipped (fail closed, mirroring
 * the live path); other triggers on the same flow still evaluate.
 *
 * notBeforeMs (or notBeforeMsByFlow for one flow) is a watermark: only
 * candidates at or after it can match. Context rows before the watermark
 * still correlate a post-watermark candidate; the miss itself is new.
 */
export function detectMissedSmsTriggers(args: {
  flows: SmsTriggerFlowInput[];
  jobs: SmsJobInput[];
  runs: SmsRunInput[];
  nowMs: number;
  lookbackMs?: number;
  /** Watermark for every flow. A per-flow value wins over this one. */
  notBeforeMs?: number;
  /** Watermark per flow id. Flows without one have no watermark. */
  notBeforeMsByFlow?: ReadonlyMap<string, number>;
  refValuesByFlow?: ReadonlyMap<string, ReadonlyArray<Map<string, string[]> | null>>;
}): MissedSmsTrigger[] {
  const lookbackMs = args.lookbackMs ?? SMS_TRIGGER_LOOKBACK_MS;
  const cutoffMs = args.nowMs - lookbackMs;
  const runFlowIds = new Set<string>();
  for (const run of args.runs) {
    const createdMs = Date.parse(run.createdAt);
    // An unparsable run timestamp still counts as a run: fail open, never
    // page a flow that may have started.
    if (!Number.isFinite(createdMs) || createdMs >= cutoffMs) runFlowIds.add(run.flowId);
  }
  const missed: MissedSmsTrigger[] = [];
  for (const flow of args.flows) {
    const triggers = smsTriggersOf(flow.definition);
    if (triggers.length === 0) continue;
    if (runFlowIds.has(flow.id)) continue;
    const refValues = args.refValuesByFlow?.get(flow.id);
    const notBeforeMs =
      args.notBeforeMsByFlow?.get(flow.id) ?? args.notBeforeMs ?? Number.NEGATIVE_INFINITY;
    const floorMs = Math.max(cutoffMs, notBeforeMs);
    const candidates = args.jobs
      .filter((j) => j.businessId === flow.businessId && j.from && j.atMs >= floorMs)
      .sort((a, b) => a.atMs - b.atMs);
    let matchCount = 0;
    let firstMatchAtMs = 0;
    let lastMatchAtMs = 0;
    let sampleText = "";
    for (const candidate of candidates) {
      const sender = candidate.from as string;
      const messages: CorrelationMessage[] = args.jobs
        .filter((j) => j.businessId === flow.businessId && j.from === sender && j.atMs <= candidate.atMs)
        .sort((a, b) => a.atMs - b.atMs)
        .map((j) => ({ text: j.text, from: sender, atMs: j.atMs }));
      let matched = false;
      for (let i = 0; i < triggers.length; i++) {
        const ref = refValues?.[i];
        if (ref === null) continue;
        const res = evaluateSmsTrigger(
          triggers[i],
          { messages, nowMs: candidate.atMs },
          ref
        );
        if (res.matched) {
          matched = true;
          break;
        }
      }
      if (!matched) continue;
      matchCount += 1;
      if (firstMatchAtMs === 0) {
        firstMatchAtMs = candidate.atMs;
        sampleText = candidate.text;
      }
      lastMatchAtMs = candidate.atMs;
    }
    if (matchCount > 0) {
      missed.push({
        flowId: flow.id,
        businessId: flow.businessId,
        matchCount,
        firstMatchAtMs,
        lastMatchAtMs,
        sampleText
      });
    }
  }
  return missed;
}

/** Decode one persisted Telnyx envelope into the fields the matcher needs. */
function parseInboundJob(businessId: string, row: JobRow): SmsJobInput | null {
  const env = row.payload as { data?: { payload?: Record<string, unknown> } };
  const p = env?.data?.payload ?? {};
  const from = normalizeE164(telnyxMessagingPhoneString(p, "from"));
  if (!from) return null;
  const atMs = Date.parse(row.created_at);
  if (!Number.isFinite(atMs)) return null;
  return { jobId: row.id, businessId, from, text: inboundSmsBody(p), atMs };
}

async function readFlag(
  db: SupabaseClient,
  fn: string,
  fnArgs: Record<string, unknown>
): Promise<{ ok: true; value: boolean } | { ok: false; error: string }> {
  try {
    const { data, error } = await db.rpc(fn, fnArgs);
    if (error) return { ok: false, error: error.message ?? fn };
    return { ok: true, value: data === true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function storedStreak(streak: number | null): number {
  return typeof streak === "number" && streak >= 1 ? streak : 1;
}

/** Notify, then log. A failed notify does not log, so the next sweep retries. */
async function pageMissedSmsTrigger(
  db: SupabaseClient,
  args: {
    businessId: string;
    flowId: string;
    matchCount: number;
    firstMatchAtMs: number;
    lastMatchAtMs: number;
    severity: IncidentSeverity;
    escalated: boolean;
    streak: number;
    openedAt: string;
  }
): Promise<string | null> {
  const count = args.matchCount;
  const sentence =
    count === 1
      ? "1 incoming text matched an automation in the last 24 hours, but it never started."
      : `${count} incoming texts matched an automation in the last 24 hours, but it never started.`;
  const escalation =
    count === 1
      ? "1 incoming text matched an automation in the last 24 hours, but it still has not started."
      : `${count} incoming texts matched an automation in the last 24 hours, but it still has not started.`;
  const summaryText = healthAlertSummary(sentence, escalation, args.severity, args.escalated);
  const payload = {
    flow_id: args.flowId,
    match_count: count,
    first_match_at: new Date(args.firstMatchAtMs).toISOString(),
    last_match_at: new Date(args.lastMatchAtMs).toISOString(),
    severity: args.severity,
    streak: args.streak,
    ...(args.escalated ? { escalated: true } : {})
  };
  try {
    await dispatchUrgentNotification({
      businessId: args.businessId,
      summary: summaryText,
      kind: SMS_TRIGGER_NOTIFICATION_KIND,
      ctaPath: "/dashboard/aiflows",
      emailAndDashboardOnly: args.businessId === KYP_ADS_BUSINESS_ID,
      payload,
      emailTemplate: (locale) =>
        queueHealthEmail("sms_trigger", locale, count, args.severity, args.escalated)
    });
  } catch (err) {
    return `sms trigger alert ${args.businessId}: ${err instanceof Error ? err.message : String(err)}`;
  }
  await recordSystemLog(
    {
      businessId: args.businessId,
      source: "aiflow",
      level: args.severity,
      event: SMS_TRIGGER_MISSED_EVENT,
      message: summaryText,
      payload: { ...payload, opened_at: args.openedAt }
    },
    db
  );
  return null;
}

type WatermarkRow = {
  flow_id?: string | null;
  not_before_ms?: number | string | null;
  not_before_at?: string | null;
};

/** Newest valid watermark per flow id. A malformed row is skipped. */
function watermarkMsFromRow(row: WatermarkRow): number | null {
  const ms = finiteNumber(row.not_before_ms);
  if (ms !== null) return ms;
  const at = textOrNull(row.not_before_at);
  if (at) {
    const parsed = Date.parse(at);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Watermark rows for one business, scoped to the flows being swept. No
 * limit: the 14 day incident lookback does not bound these rows, and a
 * stamp older than that must still hold, or the next sweep would re-stamp
 * at now and silently drop the original floor.
 */
async function loadSmsTriggerWatermarks(
  db: SupabaseClient,
  businessId: string,
  flowIds: string[]
): Promise<Map<string, number>> {
  const { data, error } = await db
    .from("aiflow_sms_trigger_watermarks")
    .select("flow_id, not_before_ms, not_before_at")
    .eq("business_id", businessId)
    .in("flow_id", flowIds);
  if (error) throw new Error(`sms incident watermark: ${error.message}`);
  const marks = new Map<string, number>();
  for (const row of (data ?? []) as WatermarkRow[]) {
    const flowId = typeof row.flow_id === "string" ? row.flow_id : "";
    if (!flowId || marks.has(flowId)) continue;
    const ms = watermarkMsFromRow(row);
    if (ms !== null) marks.set(flowId, ms);
  }
  return marks;
}

/**
 * Stamp the first-sweep watermark for one flow. The upsert ignores
 * duplicates, so a concurrent stamp is a no-op and never overwrites an
 * existing watermark. A failed stamp throws: the business is skipped
 * rather than evaluated on partial state.
 */
async function stampSmsTriggerWatermark(
  db: SupabaseClient,
  businessId: string,
  flowId: string,
  nowMs: number,
  nowIso: string
): Promise<void> {
  const { error } = await db.from("aiflow_sms_trigger_watermarks").upsert(
    {
      business_id: businessId,
      flow_id: flowId,
      not_before_ms: nowMs,
      not_before_at: nowIso
    },
    { onConflict: "business_id,flow_id", ignoreDuplicates: true }
  );
  if (error) throw new Error(`sms incident watermark stamp: ${error.message}`);
}

async function sweepBusiness(
  db: SupabaseClient,
  businessId: string,
  flows: FlowRow[],
  now: Date,
  nowMs: number,
  summary: SmsTriggerHealthSummary
): Promise<void> {
  const cutoffMs = nowMs - SMS_TRIGGER_LOOKBACK_MS;
  const sinceIso = new Date(cutoffMs).toISOString();
  const maxWindowMinutes = Math.min(
    24 * 60,
    Math.max(
      ...flows.flatMap((f) =>
        smsTriggersOf(f.definition).map(
          (t) => t.correlationWindowMinutes ?? DEFAULT_CORRELATION_WINDOW_MINUTES
        )
      )
    )
  );
  const loadFromIso = new Date(cutoffMs - maxWindowMinutes * 60_000).toISOString();
  const flowIds = flows.map((f) => f.id);

  const { data: jobRows, error: jobErr } = await db
    .from("sms_inbound_jobs")
    .select("id, payload, created_at")
    .eq("business_id", businessId)
    .is("staff_kind", null)
    .gte("created_at", loadFromIso)
    .order("created_at", { ascending: false })
    .limit(SMS_TRIGGER_MAX_JOBS_PER_BUSINESS);
  if (jobErr) throw new Error(`sms jobs: ${jobErr.message}`);
  const loadedJobs = (jobRows ?? []) as JobRow[];
  if (loadedJobs.length >= SMS_TRIGGER_MAX_JOBS_PER_BUSINESS) summary.truncated = true;
  // Chronological (oldest first) so correlation windows read in order.
  const jobs: SmsJobInput[] = [];
  for (const row of [...loadedJobs].reverse()) {
    const parsed = parseInboundJob(businessId, row);
    if (parsed) jobs.push(parsed);
  }

  const { data: runRows, error: runErr } = await db
    .from("ai_flow_runs")
    .select("flow_id, created_at")
    .in("flow_id", flowIds)
    .gte("created_at", sinceIso)
    .limit(SMS_TRIGGER_MAX_RUNS_PER_BUSINESS);
  if (runErr) throw new Error(`sms runs: ${runErr.message}`);
  const loadedRuns = (runRows ?? []) as RunRow[];
  if (loadedRuns.length >= SMS_TRIGGER_MAX_RUNS_PER_BUSINESS) {
    throw new Error("run load truncated, skipping business rather than paging on partial data");
  }

  // Pre-resolve each trigger's from_matches contact refs ONCE per flow (they
  // reference saved people, not the message). A resolution failure marks
  // that trigger unusable, it fails closed, mirroring the live path.
  const refValuesByFlow = new Map<string, (Map<string, string[]> | null)[]>();
  for (const flow of flows) {
    const perTrigger: (Map<string, string[]> | null)[] = [];
    for (const trigger of smsTriggersOf(flow.definition)) {
      try {
        perTrigger.push(
          await resolveFromMatchesRefValues(
            db as unknown as ContactRefSupabase,
            businessId,
            trigger.conditions
          )
        );
      } catch (e) {
        console.error("smsTriggerHealth from_matches ref resolution", e);
        perTrigger.push(null);
      }
    }
    refValuesByFlow.set(flow.id, perTrigger);
  }

  // The watermark is stamped once per flow on its first sweep, at now,
  // so matches from before monitoring started never alert. A flow with
  // no stamp yet is stamped here and evaluated from now on.
  //
  // Re-enable floor: the watermark alone would page for matches that
  // arrived while the flow was disabled, because the first-sweep stamp
  // never advances. ai_flows.enabled_changed_at is stamped by the
  // trg_ai_flows_enabled_changed trigger on every enabled flip, whatever
  // path flipped it (dashboard toggle, MCP or owner chat,
  // restore_flow_version), so the effective floor is the later of the
  // watermark and the last re-enable. Matches from before the re-enable
  // never count, matches after it still do. A flow never toggled has a
  // null enabled_changed_at, so the watermark alone decides.
  const watermarks = await loadSmsTriggerWatermarks(db, businessId, flowIds);
  const notBeforeMsByFlow = new Map<string, number>();
  for (const flow of flows) {
    const existing = watermarks.get(flow.id);
    const reenabledMs =
      typeof flow.enabled_changed_at === "string"
        ? Date.parse(flow.enabled_changed_at)
        : NaN;
    const reenableFloor = Number.isFinite(reenabledMs) ? reenabledMs : Number.NEGATIVE_INFINITY;
    if (existing !== undefined) {
      notBeforeMsByFlow.set(flow.id, Math.max(existing, reenableFloor));
      continue;
    }
    await stampSmsTriggerWatermark(db, businessId, flow.id, nowMs, now.toISOString());
    notBeforeMsByFlow.set(flow.id, Math.max(nowMs, reenableFloor));
  }

  const missed = detectMissedSmsTriggers({
    flows: flows.map((f) => ({ id: f.id, businessId: f.business_id, definition: f.definition })),
    jobs,
    runs: loadedRuns.map((r) => ({ flowId: r.flow_id, createdAt: r.created_at })),
    nowMs,
    notBeforeMsByFlow,
    refValuesByFlow
  });
  summary.flowsChecked += flows.length;
  summary.missed += missed.length;
  const missedIds = new Set(missed.map((m) => m.flowId));

  const incidentSince = new Date(nowMs - SMS_TRIGGER_INCIDENT_LOOKBACK_MS).toISOString();
  const { data: stateRows, error: stateErr } = await db
    .from("system_logs")
    .select("event,level,created_at,payload")
    .eq("business_id", businessId)
    .in("event", [SMS_TRIGGER_PENDING_EVENT, SMS_TRIGGER_MISSED_EVENT, SMS_TRIGGER_CLEAR_EVENT])
    .gte("created_at", incidentSince)
    .order("created_at", { ascending: false });
  if (stateErr) throw new Error(`sms incident state: ${stateErr.message}`);
  // Latest log per flow, plus the latest OPEN log per flow (for the streak).
  const latest = new Map<string, FlowState>();
  const latestOpen = new Map<string, FlowState>();
  for (const row of (stateRows ?? []) as StateRow[]) {
    const flowId = typeof row.payload?.flow_id === "string" ? row.payload.flow_id : "";
    if (!flowId || typeof row.event !== "string" || typeof row.created_at !== "string") continue;
    // Only incident events build incident state. Other rows never shadow
    // a pending or open log for the same flow.
    if (
      row.event !== SMS_TRIGGER_PENDING_EVENT &&
      row.event !== SMS_TRIGGER_MISSED_EVENT &&
      row.event !== SMS_TRIGGER_CLEAR_EVENT
    ) {
      continue;
    }
    const state: FlowState = {
      event: row.event,
      level: typeof row.level === "string" ? row.level : null,
      createdAt: row.created_at,
      streak: finiteNumber(row.payload?.streak),
      openedAt: textOrNull(row.payload?.opened_at)
    };
    if (!latest.has(flowId)) latest.set(flowId, state);
    if (row.event === SMS_TRIGGER_MISSED_EVENT && !latestOpen.has(flowId)) {
      latestOpen.set(flowId, state);
    }
  }

  for (const m of missed) {
    const state = latest.get(m.flowId);
    if (state?.event === SMS_TRIGGER_MISSED_EVENT) {
      // Already open: only page again when the warning has been open 2 hours.
      if (
        openWarningShouldEscalate({
          nowMs,
          level: state.level,
          openedAt: state.openedAt ?? state.createdAt
        })
      ) {
        const failure = await pageMissedSmsTrigger(db, {
          businessId,
          flowId: m.flowId,
          matchCount: m.matchCount,
          firstMatchAtMs: m.firstMatchAtMs,
          lastMatchAtMs: m.lastMatchAtMs,
          severity: "error",
          escalated: true,
          streak: storedStreak(state.streak),
          openedAt: state.openedAt ?? state.createdAt
        });
        if (failure) {
          summary.errors.push(failure);
          continue;
        }
        summary.escalated += 1;
      }
      continue;
    }
    // A pending log for this flow is confirmation 1 when it is recent.
    const pendingAt = state?.event === SMS_TRIGGER_PENDING_EVENT ? Date.parse(state.createdAt) : NaN;
    if (Number.isFinite(pendingAt) && nowMs - pendingAt <= SMS_TRIGGER_PENDING_MAX_AGE_MS) {
      const open = latestOpen.get(m.flowId);
      const streak = nextIncidentStreak({
        nowMs,
        previousOpenedAt: open?.openedAt ?? open?.createdAt ?? null,
        previousStreak: open?.streak ?? null
      });
      const failure = await pageMissedSmsTrigger(db, {
        businessId,
        flowId: m.flowId,
        matchCount: m.matchCount,
        firstMatchAtMs: m.firstMatchAtMs,
        lastMatchAtMs: m.lastMatchAtMs,
        severity: severityForStreak(streak),
        escalated: false,
        streak,
        openedAt: now.toISOString()
      });
      if (failure) {
        summary.errors.push(failure);
        continue;
      }
      summary.alerted += 1;
      continue;
    }
    await recordSystemLog(
      {
        businessId,
        source: "aiflow",
        level: "info",
        event: SMS_TRIGGER_PENDING_EVENT,
        message: `An automation matched ${m.matchCount} incoming text${m.matchCount === 1 ? "" : "s"} in the last 24 hours but never started. Waiting for one more check before alerting.`,
        payload: {
          flow_id: m.flowId,
          match_count: m.matchCount,
          first_match_at: new Date(m.firstMatchAtMs).toISOString(),
          last_match_at: new Date(m.lastMatchAtMs).toISOString(),
          confirmation: 1,
          confirmations_required: 2
        }
      },
      db
    );
    summary.pending += 1;
  }

  for (const [flowId, state] of latest) {
    if (missedIds.has(flowId)) continue;
    if (state.event !== SMS_TRIGGER_PENDING_EVENT && state.event !== SMS_TRIGGER_MISSED_EVENT) {
      continue;
    }
    await recordSystemLog(
      {
        businessId,
        source: "aiflow",
        level: "info",
        event: SMS_TRIGGER_CLEAR_EVENT,
        message: "The automation is starting runs again.",
        payload: { flow_id: flowId }
      },
      db
    );
    summary.cleared += 1;
  }
}

export async function sweepSmsTriggerHealth(opts?: {
  now?: Date;
  client?: SupabaseClient;
}): Promise<SmsTriggerHealthSummary> {
  const now = opts?.now ?? new Date();
  const nowMs = now.getTime();
  const summary: SmsTriggerHealthSummary = {
    flowsChecked: 0,
    missed: 0,
    pending: 0,
    alerted: 0,
    cleared: 0,
    escalated: 0,
    leaseSkipped: 0,
    truncated: false,
    errors: []
  };
  let db: SupabaseClient;
  try {
    db = opts?.client ?? (await createSupabaseServiceClient());
  } catch (err) {
    summary.errors.push(
      `sms trigger health client: ${err instanceof Error ? err.message : String(err)}`
    );
    return summary;
  }
  const holder = `sms-trigger-health-${randomUUID()}`;
  try {
    const locked = await readFlag(db, "ai_flow_queue_health_try_lock", {
      p_holder: holder,
      p_ttl_seconds: SMS_TRIGGER_SWEEP_LEASE_MS / 1000
    });
    if (!locked.ok) {
      summary.errors.push(`sweep lock: ${locked.error}`);
      return summary;
    }
    if (!locked.value) {
      summary.leaseSkipped = 1;
      return summary;
    }
    try {
      const { data: flowRows, error: flowErr } = await db
        .from("ai_flows")
        .select("id, business_id, definition, enabled_changed_at")
        .eq("enabled", true)
        .is("deleted_at", null);
      if (flowErr) {
        summary.errors.push(`sms trigger flows: ${flowErr.message}`);
        return summary;
      }
      const flows = ((flowRows ?? []) as FlowRow[]).filter(
        (f) =>
          typeof f.id === "string" &&
          typeof f.business_id === "string" &&
          smsTriggersOf(f.definition).length > 0
      );
      const byBusiness = new Map<string, FlowRow[]>();
      for (const flow of flows) {
        const list = byBusiness.get(flow.business_id) ?? [];
        list.push(flow);
        byBusiness.set(flow.business_id, list);
      }
      for (const [businessId, bizFlows] of byBusiness) {
        try {
          await sweepBusiness(db, businessId, bizFlows, now, nowMs, summary);
        } catch (err) {
          // Fail open per business: one bad tenant never blocks the rest.
          summary.errors.push(
            `sms trigger health ${businessId}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    } finally {
      const released = await readFlag(db, "ai_flow_queue_health_unlock", { p_holder: holder });
      if (!released.ok) summary.errors.push(`sweep unlock: ${released.error}`);
    }
  } catch (err) {
    summary.errors.push(
      `sms trigger health sweep: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return summary;
}
