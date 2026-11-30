/**
 * Central store for per-box evidence: metrics, journals, docker, kernel,
 * ssh, clock, disk, bridge logs, shutdown, and Hostinger snapshots.
 *
 * The box POSTs through /api/vps/box-telemetry with its gateway token.
 * Rows are redacted again here so a collector bug cannot land a secret.
 * Retention is 30 days, independent of the tenant content-retention window.
 */

import {
  bodyIlikeOrFilter,
  BOX_CAUSE_WINDOW_MS,
  likelyOutageCause,
  type BoxEvidence
} from "../../../supabase/functions/_shared/box_outage_cause";

export {
  BOX_CAUSE_CONTAINER_NEEDLES,
  BOX_CAUSE_KERNEL_NEEDLES
} from "../../../supabase/functions/_shared/box_outage_cause";

const BOX_EVENT_RETENTION_DAYS = 30;
const BOX_EVENT_BODY_MAX = 24_000;
const BOX_EVENT_BATCH_MAX = 20;

const BOX_EVENT_KINDS = [
  "host_metrics",
  "container_stats",
  "docker_event",
  "kernel_ring",
  "unit_failure",
  "ssh_auth",
  "ntp",
  "disk_health",
  "bridge_log",
  "heartbeat_error",
  "shutdown",
  "boot",
  "journal_excerpt",
  "hostinger_state",
  "hostinger_actions",
  "hostinger_metrics"
] as const;

type BoxEventKind = (typeof BOX_EVENT_KINDS)[number];

const KIND_SET = new Set<string>(BOX_EVENT_KINDS);

/** Per-minute rows. The timeline shows a short sample of these, not the 7-day list. */
export const BOX_TIMELINE_SAMPLE_KINDS = [
  "host_metrics",
  "container_stats",
  "ntp",
  "disk_health",
  "bridge_log"
] as const;

const SAMPLE_KIND_SET = new Set<string>(BOX_TIMELINE_SAMPLE_KINDS);

/** Boot and stop rows. Their own limit, so SSH noise and Hostinger snapshots cannot push them off. */
export const BOX_TIMELINE_ANCHOR_KINDS = [
  "shutdown",
  "boot",
  "journal_excerpt",
  "heartbeat_error"
] as const satisfies readonly BoxEventKind[];

/** Recent Hostinger snapshots. A small cap, so a 5-minute state row cannot fill the boot list. */
export const BOX_TIMELINE_HOSTINGER_KINDS = [
  "hostinger_state",
  "hostinger_actions"
] as const satisfies readonly BoxEventKind[];

/** Kinds the collector writes again every minute. Keep only a short recent tail. */
export const BOX_TIMELINE_REPEAT_KINDS = [
  "docker_event",
  "kernel_ring",
  "unit_failure",
  "ssh_auth"
] as const satisfies readonly BoxEventKind[];

function isBoxEventKind(value: string): value is BoxEventKind {
  return KIND_SET.has(value);
}

function boxEventCutoffIso(nowMs: number, days = BOX_EVENT_RETENTION_DAYS): string {
  return new Date(nowMs - days * 24 * 60 * 60 * 1000).toISOString();
}

const PRIVATE_KEY_BEGIN = "-----BEGIN ";
const PRIVATE_KEY_END = "-----END ";
const PRIVATE_KEY_HEADER_RE = /^-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/;
const PRIVATE_KEY_END_RE = /^-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/;
const PRIVATE_KEY_HEADER_SLICE = 80;

/**
 * Redact PEM private-key blocks in linear time. The old global regex
 * rescanned to the end of input for every BEGIN without an END, so cost
 * grew with the square of the marker count, and an unterminated block
 * was left un-redacted. This loop finds each BEGIN with indexOf, checks
 * the header on a bounded slice, then finds the next matching END line;
 * an unterminated block redacts from BEGIN to end of input.
 */
function redactPrivateKeys(input: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const begin = input.indexOf(PRIVATE_KEY_BEGIN, from);
    if (begin < 0) break;
    const beginMatch = PRIVATE_KEY_HEADER_RE.exec(input.slice(begin, begin + PRIVATE_KEY_HEADER_SLICE));
    if (!beginMatch) {
      out += input.slice(from, begin + PRIVATE_KEY_BEGIN.length);
      from = begin + PRIVATE_KEY_BEGIN.length;
      continue;
    }
    let endEnd = -1;
    let search = begin + PRIVATE_KEY_BEGIN.length;
    for (;;) {
      const candidate = input.indexOf(PRIVATE_KEY_END, search);
      if (candidate < 0) break;
      const endMatch = PRIVATE_KEY_END_RE.exec(
        input.slice(candidate, candidate + PRIVATE_KEY_HEADER_SLICE)
      );
      if (endMatch) {
        endEnd = candidate + endMatch[0].length;
        break;
      }
      search = candidate + PRIVATE_KEY_END.length;
    }
    if (endEnd < 0) {
      return out + input.slice(from, begin) + "[redacted key]";
    }
    out += input.slice(from, begin) + "[redacted key]";
    from = endEnd;
  }
  return out + input.slice(from);
}

/**
 * Strip credentials before a body is stored or shown. The collector is
 * supposed to do this too. This is the copy that actually lands.
 */
export function redactBoxEventBody(input: string): string {
  return redactPrivateKeys(input)
    .replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(
      /\b(api[_-]?key|token|secret|password|private_key|authorization)\b(\s*[:=]\s*|\s+)(["']?)[^\s"',}]{6,}/gi,
      "$1$2$3[redacted]"
    )
    .slice(0, BOX_EVENT_BODY_MAX);
}

export type BoxEventInput = {
  kind: string;
  observedAt: string;
  body: string;
};

export type BoxEventRow = {
  id: string;
  business_id: string;
  kind: string;
  observed_at: string;
  body: string;
  created_at: string;
};

function normalizeBoxEvent(input: BoxEventInput, nowMs: number): BoxEventInput | null {
  if (!isBoxEventKind(input.kind)) return null;
  const observedMs = Date.parse(input.observedAt);
  if (!Number.isFinite(observedMs)) return null;
  const raw = typeof input.body === "string" ? input.body : "";
  const body = redactBoxEventBody(raw);
  if (!body.trim()) return null;
  if (observedMs > nowMs + 24 * 60 * 60 * 1000) return null;
  return { kind: input.kind, observedAt: new Date(observedMs).toISOString(), body };
}

type WriteResult = PromiseLike<{ error: { message: string } | null }>;

type InsertClient = {
  from: (table: string) => {
    insert: (rows: unknown[]) => WriteResult;
    delete: () => {
      lt: (column: string, value: string) => WriteResult;
    };
  };
};

export async function insertBoxEvents(
  db: InsertClient,
  businessId: string,
  events: readonly BoxEventInput[],
  nowMs: number
): Promise<{ inserted: number; dropped: number }> {
  const normalized = events
    .map((event) => normalizeBoxEvent(event, nowMs))
    .filter((event): event is BoxEventInput => event !== null);
  const accepted = normalized.slice(0, BOX_EVENT_BATCH_MAX);
  const dropped = events.length - accepted.length;
  if (accepted.length === 0) return { inserted: 0, dropped };
  const rows = accepted.map((event) => ({
    business_id: businessId,
    kind: event.kind,
    observed_at: event.observedAt,
    body: event.body
  }));
  const { error } = await db.from("vps_box_events").insert(rows);
  if (error) throw new Error(`insertBoxEvents: ${error.message}`);
  const pruned = await db.from("vps_box_events").delete().lt("created_at", boxEventCutoffIso(nowMs));
  if (pruned.error) throw new Error(`insertBoxEvents prune: ${pruned.error.message}`);
  return { inserted: rows.length, dropped };
}

type ListResult = PromiseLike<{ data: BoxEventRow[] | null; error: { message: string } | null }>;

type ListQuery = {
  eq: (column: string, value: string) => ListQuery;
  gte: (column: string, value: string) => ListQuery;
  in: (column: string, values: readonly string[]) => ListQuery;
  or: (filters: string) => ListQuery;
  order: (column: string, options: { ascending: boolean }) => ListQuery;
  limit: (n: number) => ListResult;
};

export type BoxEventListClient = {
  from: (table: string) => {
    select: (columns: string) => ListQuery;
  };
};

export async function listBoxEvents(
  db: BoxEventListClient,
  businessId: string,
  sinceIso: string,
  options?: { limit?: number; kinds?: readonly string[]; bodyNeedles?: readonly string[] }
): Promise<BoxEventRow[]> {
  let query = db
    .from("vps_box_events")
    .select("id, business_id, kind, observed_at, body, created_at")
    .eq("business_id", businessId)
    .gte("observed_at", sinceIso);
  if (options?.kinds && options.kinds.length > 0) query = query.in("kind", options.kinds);
  const needleFilter = bodyIlikeOrFilter(options?.bodyNeedles ?? []);
  if (needleFilter) query = query.or(needleFilter);
  const { data, error } = await query
    .order("observed_at", { ascending: false })
    .limit(options?.limit ?? 80);
  if (error) throw new Error(`listBoxEvents: ${error.message}`);
  return data ?? [];
}

export type TimelineMarker = { at: string; label: string };

export type TimelineEntry = {
  at: string;
  kind: string;
  body: string;
  nearOutage: boolean;
  outageLabel: string | null;
};

const CORRELATE_MS = 15 * 60 * 1000;

function correlateTimeline(
  events: readonly { observedAt: string; kind: string; body: string }[],
  markers: readonly TimelineMarker[]
): TimelineEntry[] {
  return events.map((event) => {
    const atMs = Date.parse(event.observedAt);
    let label: string | null = null;
    if (Number.isFinite(atMs)) {
      for (const marker of markers) {
        const markerMs = Date.parse(marker.at);
        if (!Number.isFinite(markerMs)) continue;
        if (Math.abs(atMs - markerMs) <= CORRELATE_MS) {
          label = marker.label;
          break;
        }
      }
    }
    return {
      at: event.observedAt,
      kind: event.kind,
      body: event.body,
      nearOutage: label !== null,
      outageLabel: label
    };
  });
}

function spreadEntries(entries: readonly TimelineEntry[], count: number): TimelineEntry[] {
  if (entries.length <= count) return [...entries];
  const step = (entries.length - 1) / (count - 1);
  return Array.from({ length: count }, (_, index) => entries[Math.round(index * step)]);
}

const TIMELINE_ANCHOR_SET = new Set<string>(BOX_TIMELINE_ANCHOR_KINDS);
const TIMELINE_HOSTINGER_SET = new Set<string>(BOX_TIMELINE_HOSTINGER_KINDS);
const CONTAINER_RESTART_BODY = /restart_count_increased|exit_code=137|exitcode=137/;

/**
 * The card keeps boots on their own, then a short Hostinger tail, kernel
 * lines, and other repeats. Host samples are spread across two hours.
 * A single newest-N slice of every non-sample row drops a days-old boot
 * behind the 5-minute Hostinger state.
 */
export function selectTimelineEntries(entries: readonly TimelineEntry[]): TimelineEntry[] {
  const anchors = entries.filter((entry) => TIMELINE_ANCHOR_SET.has(entry.kind));
  const hostinger = entries.filter((entry) => TIMELINE_HOSTINGER_SET.has(entry.kind));
  const kernels = entries.filter((entry) => entry.kind === "kernel_ring");
  const containerRestarts = entries.filter((entry) => CONTAINER_RESTART_BODY.test(entry.body));
  const repeats = entries.filter(
    (entry) =>
      !SAMPLE_KIND_SET.has(entry.kind) &&
      !TIMELINE_ANCHOR_SET.has(entry.kind) &&
      !TIMELINE_HOSTINGER_SET.has(entry.kind) &&
      entry.kind !== "kernel_ring"
  );
  const metrics = entries.filter((entry) => entry.kind === "host_metrics");
  const other = entries.filter((entry) => SAMPLE_KIND_SET.has(entry.kind) && entry.kind !== "host_metrics");
  const seen = new Set<string>();
  const picked = [
    ...anchors.slice(0, 40),
    ...hostinger.slice(0, 12),
    ...kernels.slice(0, 20),
    ...containerRestarts.slice(0, 20),
    ...repeats.slice(0, 8),
    ...spreadEntries(metrics, 12),
    ...other.slice(0, 8)
  ].filter((entry) => {
      const key = `${entry.kind}\n${entry.at}\n${entry.body.slice(0, 80)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }
  );
  return picked.sort((a, b) => {
    const left = Date.parse(b.at);
    const right = Date.parse(a.at);
    if (!Number.isFinite(left) || !Number.isFinite(right)) return 0;
    return left - right;
  });
}

export function buildAdminTimeline(
  events: readonly { observedAt: string; kind: string; body: string }[],
  markers: readonly TimelineMarker[],
  nowMs = Date.now()
): { entries: TimelineEntry[]; likelyCause: string } {
  const entries = correlateTimeline(events, markers).sort((a, b) => {
    const left = Date.parse(b.at);
    const right = Date.parse(a.at);
    if (!Number.isFinite(left) || !Number.isFinite(right)) return 0;
    return left - right;
  });
  const since = nowMs - BOX_CAUSE_WINDOW_MS;
  const evidence: BoxEvidence[] = events
    .filter((event) => {
      const at = Date.parse(event.observedAt);
      return Number.isFinite(at) && at >= since && at <= nowMs + 60_000;
    })
    .map((event) => ({ kind: event.kind, body: event.body }));
  return { entries, likelyCause: likelyOutageCause(evidence, nowMs) };
}
