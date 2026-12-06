/**
 * No-reply owner-alert batching.
 *
 * A wait_for_reply timeout at the end of a bulk campaign fires one
 * notify_owner per run, so the owner gets one text per contact that never
 * replied (BA Fitness got 48 in one morning). Those results batch: a short
 * hold gathers the burst, then one summary goes out.
 *
 * Only no-reply / end-of-wait results batch. Anything that needs a
 * per-person reply (interested, a question, "please reply personally", a
 * quoted customer text) is never folded in, and neither is an ordinary
 * owner alert with no no-reply signal.
 *
 * Durable state, no migration: a run that queues a batched notify is
 * complete once its step result is recorded in ai_flow_run_steps (the
 * worker's normal recordStep path), carrying the batch metadata. The
 * per-minute cron tick flushes due groups. A flush failure releases the
 * claim so the next tick retries the summary instead of dropping names.
 * The flush re-checks the flow's timeWindow before sending; outside the
 * window the group stays queued for a later tick. Owner alerts carry no
 * separate quiet-hours config, so the flow window is the operative gate,
 * the same one the run path defers the original step on.
 */
import { timeWindowDecision } from "./quiet_hours.ts";
import type { StepCondition } from "./types.ts";

/** Hold after the last event in a burst before flushing. */
export const NOTIFY_BATCH_HOLD_MS = 2 * 60 * 1000;
/** Longest a burst may gather before it flushes anyway. */
export const NOTIFY_BATCH_MAX_MS = 10 * 60 * 1000;
/** Longest a summary text may run; the name list is capped to fit. */
export const NOTIFY_BATCH_MAX_CHARS = 1500;

/** A `when` that fires only when a reply var came back no_reply. */
export function isNoReplyCondition(when?: StepCondition | null): boolean {
  if (!when || typeof when.var !== "string") return false;
  if (!/reply/i.test(when.var)) return false;
  return typeof when.equals === "string" && when.equals.trim().toLowerCase() === "no_reply";
}

/**
 * Phrases that mean the owner must reply to THIS person. Never batchable,
 * even if the message also mentions a reply that never came.
 */
const PER_PERSON_SIGNALS = [
  /interested/i,
  /please reply personally/i,
  /has a question/i,
  /asked\b.{0,20}\bquestion/i,
  /replied:\s*["']/i,
  /replied with/i
];

/** "BLACK FRIDAY: Cynthia Brown never replied to any of the 3 texts." */
const NO_REPLY_LINE_RE =
  /^(?:([^:\n]+:)\s*)?(.+?)\s+never replied to\s+(.+?)\s*\.?\s*$/i;

export type NoReplyLine = { prefix: string; leadName: string; rest: string };

/** The first line of a rendered message shaped like a no-reply result. */
export function findNoReplyLine(message: string): NoReplyLine | null {
  for (const line of message.split("\n")) {
    const match = NO_REPLY_LINE_RE.exec(line.trim());
    if (!match) continue;
    return {
      prefix: (match[1] ?? "").trim(),
      /* c8 ignore next -- group 2 is required by NO_REPLY_LINE_RE, so it always participates when the regex matches; the fallback is defensive only. */
      leadName: (match[2] ?? "").trim(),
      /* c8 ignore next -- group 3 is required by NO_REPLY_LINE_RE, so it always participates when the regex matches; the fallback is defensive only. */
      rest: (match[3] ?? "").trim()
    };
  }
  return null;
}

function readLeadName(vars: Record<string, unknown>, fallback: string): string {
  for (const key of ["lead_name", "leadName", "name"]) {
    const value = vars[key];
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed !== "" && !/^(none|unknown|null)$/i.test(trimmed)) return trimmed;
    }
  }
  return fallback;
}

export type NotifyBatchClassification =
  | {
      batchable: true;
      stepId: string;
      leadName: string;
      prefix: string;
      rest: string;
    }
  | { batchable: false };

/**
 * Decide whether one rendered notify_owner result may join a no-reply
 * batch. Fails OPEN to immediate send: a message with a no-reply gate but
 * no parseable "never replied to" line cannot be summarized honestly, so
 * it goes out on its own exactly as before.
 */
export function classifyNotifyOwnerForBatch(args: {
  step: { id: string; when?: StepCondition | null };
  message: string;
  vars: Record<string, unknown>;
}): NotifyBatchClassification {
  if (PER_PERSON_SIGNALS.some((re) => re.test(args.message))) return { batchable: false };
  const line = findNoReplyLine(args.message);
  if (!line) return { batchable: false };
  // The signal is the line itself ("never replied to ..."). A step whose
  // `when` is a reply var equals no_reply (see isNoReplyCondition) is the
  // primary BA shape, and its message always carries that line; a template
  // whose body never says so cannot be summarized honestly, so it goes out
  // on its own.
  return {
    batchable: true,
    stepId: args.step.id,
    leadName: readLeadName(args.vars, line.leadName),
    prefix: line.prefix,
    rest: line.rest
  };
}

/**
 * One summary for a burst: "BLACK FRIDAY: 34 people never replied to any
 * of the 3 texts. Cynthia Brown, Deana Scheddin, ..." No lead header is
 * added: the summary is about many leads, so stamping one lead's type or
 * address on it would be dishonest, and no "Lead type: Unknown" line is
 * ever printed.
 */
export function buildNoReplySummary(args: {
  prefix: string;
  rest: string;
  names: string[];
}): string {
  const count = args.names.length;
  const head = `${args.prefix ? `${args.prefix} ` : ""}${count} ${
    count === 1 ? "person" : "people"
  } never replied to ${args.rest}.`;
  const seen = new Set<string>();
  const unique = args.names
    .map((name) => name.trim())
    .filter((name) => name !== "" && !seen.has(name) && (seen.add(name), true));
  if (unique.length === 0) return head;
  let shown = unique;
  let remaining = 0;
  while (shown.length > 0) {
    const tail = remaining > 0 ? `, and ${remaining} more` : "";
    const text = `${head} ${shown.join(", ")}${tail}`;
    if (text.length <= NOTIFY_BATCH_MAX_CHARS) return text;
    remaining = unique.length - shown.length + 1;
    shown = shown.slice(0, -1);
  }
  return `${head} and ${unique.length} more`;
}

/** Grouping for one burst: business, flow, notify step, owner destination. */
export function noReplyBatchGroupKey(args: {
  businessId: string;
  flowId: string;
  stepId: string;
  destination: string;
}): string {
  return [args.businessId, args.flowId, args.stepId, args.destination].join("|");
}

/** Flush once the burst has been quiet for the hold, or at the max age. */
export function shouldFlushBatch(args: {
  firstAtMs: number;
  lastAtMs: number;
  nowMs: number;
}): boolean {
  return (
    args.nowMs - args.lastAtMs >= NOTIFY_BATCH_HOLD_MS ||
    args.nowMs - args.firstAtMs >= NOTIFY_BATCH_MAX_MS
  );
}

/**
 * One queued batch entry, read back out of ai_flow_run_steps. `result` is
 * the step result as recorded (it carries the batch metadata), and
 * `updatedAtIso` is the row's optimistic-claim token.
 */
export type NotifyBatchEntry = {
  id: string;
  runId: string;
  businessId: string;
  flowId: string;
  stepIndex: number;
  stepId: string;
  destination: string;
  leadName: string;
  prefix: string;
  rest: string;
  message: string;
  createdAtMs: number;
  result: Record<string, unknown>;
  updatedAtIso: string;
};

export type NotifyBatchFlowInfo = {
  timeWindow?: {
    timezone: string;
    start: string;
    end: string;
    daysOfWeek?: number[];
  } | null;
} | null;

export interface NotifyBatchStore {
  /** Batched entries whose summary has not gone out yet. */
  listUnflushedEntries(): Promise<NotifyBatchEntry[]>;
  /** Atomically stamp a flush claim; returns the ids actually claimed. */
  claimEntries(ids: string[], flushId: string): Promise<string[]>;
  /** Give a failed or deferred claim back so the next tick retries it. */
  releaseEntries(ids: string[]): Promise<void>;
  getFlowDefinition(businessId: string, flowId: string): Promise<NotifyBatchFlowInfo>;
}

export interface NotifyBatchSender {
  sendSummary(args: {
    representative: NotifyBatchEntry;
    entries: NotifyBatchEntry[];
    message: string;
  }): Promise<{ ok: true } | { ok: false }>;
}

export type NotifyBatchFlushResult = { flushed: number; deferred: number; failed: number };

/** Page size for the unflushed-entry listing; PostgREST caps a single response at 1000 rows. */
export const NOTIFY_BATCH_LIST_PAGE_SIZE = 1000;

/**
 * How far back the unflushed-entry listing looks. Entries are deliberately
 * deferred while the flow timeWindow is closed (the claim is released and
 * retried on later ticks), so a weekdays-only flow that batches at Friday's
 * close defers through the weekend, about 60h, and a worker outage can defer
 * even longer. A 24h window silently dropped those entries (they stayed
 * notified=batched forever and the owner never got the alert); 14 days
 * covers the deferral with room to spare, and the filter is server-side so
 * the wider window costs one cheap query, not a bigger page.
 */
export const NOTIFY_BATCH_LIST_WINDOW_DAYS = 14;

/** The listing cutoff for a tick: 14 days before `nowMs`. */
export function notifyBatchListSinceIso(nowMs: number): string {
  return new Date(
    nowMs - NOTIFY_BATCH_LIST_WINDOW_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();
}

/**
 * Count the batched, unflushed rows older than the listing cutoff. Those
 * rows are outside the listing window, so without this count they would
 * silently stay notified=batched forever. The caller logs the count so a
 * stuck entry is visible instead of dropped. THROWS on a query error so the
 * caller can tell a failed count from a clean zero.
 */
export async function countStaleUnflushedNotifyBatchRows(
  db: NotifyBatchDb,
  cutoffIso: string
): Promise<number> {
  const { count, error } = await db
    .from("ai_flow_run_steps")
    .select("id", { count: "exact", head: true })
    .eq("step_type", "notify_owner")
    .eq("status", "done")
    .lt("created_at", cutoffIso)
    .eq("result->>notified", "batched")
    .is("result->>batch_flushed_at", null);
  if (error) {
    throw new Error(`notify_batch: counting stale batched steps failed: ${error.message}`);
  }
  return typeof count === "number" ? count : 0;
}

/**
 * Structural client: the edge functions pass a real Supabase client. The
 * query builder is `any` on purpose: the Deno client types do not model
 * this thenable as Promise<RowResult>, and the test fake only implements
 * `eq`, `gte`, `lt`, `is`, `order`, `or`, `limit`, and `then`.
 */
export type NotifyBatchDb = {
  from(table: string): {
    select(
      columns?: string,
      options?: { count?: "exact" | "planned" | "estimated"; head?: boolean }
    ): any;
  };
};

/**
 * List the raw ai_flow_run_steps rows that may hold unflushed batched
 * notifies. Filtered server-side (notified = batched, no flush stamp) so
 * batched rows cannot fall off a page of unrelated done notifies, and
 * paged by keyset on (created_at, id) so a burst bigger than one page is
 * never truncated and a page boundary can neither skip nor repeat a row:
 * offset paging ordered only by created_at shifts its window when tied
 * timestamps share a page edge, or when another worker flushes earlier
 * rows between pages. The ISO timestamp in the keyset filter is
 * double-quoted: an unquoted ISO value breaks PostgREST parsing (the
 * `:` and `.` read as syntax). THROWS on a query error so the caller
 * logs and retries rather than silently flushing nothing.
 */
export async function fetchUnflushedNotifyBatchRows(
  db: NotifyBatchDb,
  sinceIso: string
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  let after: { createdAt: string; id: string } | null = null;
  for (;;) {
    // The query chain is built fresh each page; the keyset filter is
    // applied in a separate statement so the listing result does not
    // feed back into its own initializer (TS7022).
    let query = db
      .from("ai_flow_run_steps")
      .select(
        "id, run_id, business_id, step_index, step_type, status, result, created_at, updated_at, ai_flow_runs!inner(flow_id)"
      )
      .eq("step_type", "notify_owner")
      .eq("status", "done")
      .gte("created_at", sinceIso)
      .eq("result->>notified", "batched")
      .is("result->>batch_flushed_at", null)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true });
    if (after) {
      query = query.or(
        `created_at.gt."${after.createdAt}",and(created_at.eq."${after.createdAt}",id.gt.${after.id})`
      );
    }
    const { data, error } = await query.limit(NOTIFY_BATCH_LIST_PAGE_SIZE);
    if (error) throw new Error(`notify_batch: listing batched steps failed: ${error.message}`);
    const page = Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
    rows.push(...page);
    if (page.length < NOTIFY_BATCH_LIST_PAGE_SIZE) break;
    const last = page[page.length - 1];
    const lastCreatedAt = last?.created_at;
    const lastId = last?.id;
    /* c8 ignore next -- a full page always ends in a row with a string created_at and id; the guard is defensive only. */
    if (typeof lastCreatedAt !== "string" || typeof lastId !== "string") break;
    after = { createdAt: lastCreatedAt, id: lastId };
  }
  return rows;
}

/**
 * Flush every due group. A group of one sends its original message
 * unchanged; a group of two or more sends one summary. A send failure
 * releases the claim, so the names are retried on a later tick instead
 * of dropped; a closed flow window is checked before claiming, so the
 * group stays queued without any row being touched. A group still
 * inside its hold is left alone. Never throws for a single bad group:
 * one group's failure must not block the rest of the tick.
 */
export async function flushDueNoReplyBatches(
  store: NotifyBatchStore,
  sender: NotifyBatchSender,
  nowMs: number
): Promise<NotifyBatchFlushResult> {
  const result: NotifyBatchFlushResult = { flushed: 0, deferred: 0, failed: 0 };
  let entries: NotifyBatchEntry[];
  try {
    entries = await store.listUnflushedEntries();
  } catch (err) {
    console.error("notify_batch: listing unflushed entries failed", err);
    return result;
  }
  // Flow definitions are read once per business and flow per tick: many
  // groups share one flow, and the window check below runs before any
  // claim, so a closed window must not cost a definition read per group.
  const flowDefs = new Map<string, NotifyBatchFlowInfo>();
  const flowDefinitionFor = async (businessId: string, flowId: string) => {
    const key = `${businessId}|${flowId}`;
    const cached = flowDefs.get(key);
    if (cached !== undefined) return cached;
    const flow = await store.getFlowDefinition(businessId, flowId);
    flowDefs.set(key, flow);
    return flow;
  };
  const groups = new Map<string, NotifyBatchEntry[]>();
  for (const entry of entries) {
    const key = noReplyBatchGroupKey(entry);
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  for (const group of groups.values()) {
    try {
      group.sort((a, b) => a.createdAtMs - b.createdAtMs);
      const first = group[0];
      const last = group[group.length - 1];
      /* c8 ignore next -- every group is built with at least one entry, so first and last are always defined; defensive only. */
      if (!first || !last) continue;
      if (
        !shouldFlushBatch({ firstAtMs: first.createdAtMs, lastAtMs: last.createdAtMs, nowMs })
      ) {
        result.deferred += 1;
        continue;
      }
      // Quiet hours and the flow timeWindow still apply to the flushed
      // send, and the window is checked BEFORE claiming: outside the
      // window the group stays queued for a later tick without any row
      // being claimed and released every tick.
      const flow = await flowDefinitionFor(first.businessId, first.flowId);
      const window = flow?.timeWindow;
      if (window && window.timezone && window.start && window.end) {
        const decision = timeWindowDecision(nowMs, {
          timezone: window.timezone,
          start: window.start,
          end: window.end,
          ...(window.daysOfWeek ? { daysOfWeek: window.daysOfWeek } : {})
        });
        if (!decision.allowed) {
          result.deferred += 1;
          continue;
        }
      }
      const flushId = `nb:${noReplyBatchGroupKey(first)}:${first.createdAtMs}`;
      const claimedIds = await store.claimEntries(
        group.map((e) => e.id),
        flushId
      );
      if (claimedIds.length === 0) continue;
      const claimed = group.filter((e) => claimedIds.includes(e.id));
      const rep = claimed[0];
      if (!rep) continue;
      const message =
        claimed.length === 1
          ? rep.message
          : buildNoReplySummary({
              prefix: rep.prefix,
              rest: rep.rest,
              names: claimed.map((e) => e.leadName)
            });
      const sent = await sender.sendSummary({ representative: rep, entries: claimed, message });
      if (!sent.ok) {
        await store.releaseEntries(claimedIds);
        result.failed += 1;
        continue;
      }
      result.flushed += 1;
    } catch (err) {
      console.error("notify_batch: flushing one group failed", err);
      result.failed += 1;
    }
  }
  return result;
}
