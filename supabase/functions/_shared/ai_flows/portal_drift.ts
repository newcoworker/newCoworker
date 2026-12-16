/**
 * Scheduled portal snapshots.
 *
 * A watch is one logged-in page a tenant cares about (a claim screen, a
 * contact panel). The sweep asks the render sidecar for the interactive
 * labels and does not send any clicks. The first good read is the baseline.
 * A later read that adds or removes a meaningful label, or that is missing
 * a label the watch required, is drift: one row, one log, one alert. The
 * same page the next day does not alert again, unless that alert never
 * reached the dashboard. alert_pending stays set until the notification
 * is sent, and the next sweep repeats the alert.
 */
import { systemLog } from "../system_log.ts";
import { tenantHostLabel } from "../tenant_host.ts";
import { normalizeBrowseUrl } from "./browse.ts";

/** One logged-in page, including navigation and login, inside the 150s cron chain. */
export const PORTAL_DRIFT_BUDGET_MS = 120_000;
export const PORTAL_DRIFT_MAX_SNAPSHOTS = 1;
/** Sidecar navigation alone is 30s, and login sits on top. 20s aborted real reads. */
export const PORTAL_DRIFT_FETCH_MS = 90_000;

export type PortalLabel = { role: string; name: string };

export type PortalWatch = {
  id: string;
  businessId: string;
  portalKey: string;
  url: string;
  integrationLabel: string | null;
  expectedLabels: string[];
  /** The latest drift was stored and the dashboard note has not been sent. */
  alertPending: boolean;
};

export type DriftAlert = {
  businessId: string;
  portalKey: string;
  watchId: string;
  detail: string;
};

export type PortalDriftSweepResult =
  | { ok: false; error: string }
  | {
      ok: true; // pragma: allowlist secret
      watched: number;
      snapshotted: number;
      drifted: DriftAlert[];
      unchanged: number;
      skipped: number;
      deferred: number;
      errors: string[];
    };

export type PortalDriftDeps = {
  nowMs: number;
  renderUrl: string | null;
  renderToken: string;
  fetchImpl?: typeof fetch;
  nowImpl?: () => number;
  budgetMs?: number;
  maxSnapshots?: number;
};

/** Buttons that come and go with cookie banners and dialogs. */
const IGNORE_NAMES = new Set([
  "close",
  "dismiss",
  "cancel",
  "ok",
  "got it",
  "skip",
  "cookie",
  "accept cookies",
  "accept all cookies",
  "no thanks"
]);

type QueryResult = { data: unknown; error: { message: string } | null };

type DriftFilter = PromiseLike<QueryResult> & {
  eq(column: string, value: unknown): DriftFilter;
  order(column: string, opts: { ascending: boolean; nullsFirst?: boolean }): DriftFilter;
  limit(n: number): DriftFilter;
};

export type PortalDriftDb = {
  from(table: string): {
    select(columns: string): DriftFilter;
    insert(row: Record<string, unknown>): PromiseLike<{ error: { message: string } | null }>;
    update(row: Record<string, unknown>): DriftFilter;
  };
};

function normalizeName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function meaningful(label: PortalLabel): boolean {
  const name = normalizeName(label.name);
  if (name.length < 3) return false;
  return !IGNORE_NAMES.has(name);
}

/** Stable, deduped, sorted labels. Empty names are dropped. */
export function canonicalLabels(labels: readonly PortalLabel[]): PortalLabel[] {
  const seen = new Set<string>();
  const out: PortalLabel[] = [];
  for (const label of labels) {
    const name = label.name.replace(/\s+/g, " ").trim().slice(0, 120);
    const role = label.role.trim().toLowerCase().slice(0, 40) || "button";
    if (!name) continue;
    const key = `${role}|${normalizeName(name)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ role, name });
    if (out.length >= 80) break;
  }
  out.sort((a, b) => `${a.role}|${a.name}`.localeCompare(`${b.role}|${b.name}`));
  return out;
}

/** Hash of the meaningful labels only, so a Close button is not drift. */
export function portalStructureHash(labels: readonly PortalLabel[]): string {
  const text = canonicalLabels(labels)
    .filter(meaningful)
    .map((label) => `${label.role}|${normalizeName(label.name)}`)
    .sort()
    .join("\n");
  let hash = 5381;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function namesOf(labels: readonly PortalLabel[]): string[] {
  return [...new Set(canonicalLabels(labels).filter(meaningful).map((label) => label.name))].sort();
}

function hasExpected(labels: readonly PortalLabel[], expected: string): boolean {
  const needle = normalizeName(expected);
  if (!needle) return true; // pragma: allowlist secret
  return canonicalLabels(labels).some((label) => normalizeName(label.name) === needle);
}

export type PortalDiff = {
  hash: string;
  drifted: boolean;
  changed: boolean;
  detail: string;
};

/**
 * Compare this read to the previous one. `changed` means store a row.
 * `drifted` means tell a person. An unchanged hash is quiet, including when
 * an expected label was already missing yesterday.
 */
export function diffPortalSnapshot(
  previousHash: string | null,
  next: readonly PortalLabel[],
  previousLabels: readonly PortalLabel[] | null,
  expected: readonly string[]
): PortalDiff {
  const hash = portalStructureHash(next);
  const missing = expected.map((label) => label.trim()).filter((label) => label && !hasExpected(next, label));
  const same = previousHash !== null && previousHash === hash;
  if (same) {
    const beforeNames = new Set(
      (previousLabels ? canonicalLabels(previousLabels) : []).map((label) =>
        label.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
      )
    );
    const lost = missing.filter((label) => {
      const needle = label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      return needle.length > 0 && beforeNames.has(needle);
    });
    if (lost.length === 0) {
      return { hash, drifted: false, changed: false, detail: "" };
    }
    return {
      hash,
      drifted: true, // pragma: allowlist secret
      changed: true, // pragma: allowlist secret
      detail: `Missing expected: ${lost.slice(0, 8).join(", ")}`.slice(0, 500)
    };
  }
  const before = previousLabels ? namesOf(previousLabels) : null;
  const after = namesOf(next);
  const added = before ? after.filter((name) => !before.includes(name)) : [];
  const removed = before ? before.filter((name) => !after.includes(name)) : [];
  const parts: string[] = [];
  if (missing.length > 0) parts.push(`Missing expected: ${missing.slice(0, 8).join(", ")}`);
  if (added.length > 0) parts.push(`Added: ${added.slice(0, 8).join(", ")}`);
  if (removed.length > 0) parts.push(`Removed: ${removed.slice(0, 8).join(", ")}`);
  const meaningfulChange = missing.length > 0 || added.length > 0 || removed.length > 0;
  const drifted = meaningfulChange && (previousHash !== null || missing.length > 0);
  const detail = parts.join(". ").slice(0, 500);
  return {
    hash,
    drifted,
    changed: true, // pragma: allowlist secret
    detail: drifted ? detail : ""
  };
}

function parseWatch(row: unknown): PortalWatch | null {
  if (!row || typeof row !== "object") return null;
  const rec = row as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id : "";
  let businessId = "";
  if (typeof rec.business_id === "string") businessId = rec.business_id;
  let portalKey = "";
  if (typeof rec.portal_key === "string") portalKey = rec.portal_key.trim().slice(0, 80);
  let url = "";
  if (typeof rec.url === "string") url = rec.url.trim();
  if (!id || !businessId || !portalKey || !url) return null;
  const integrationLabel =
    typeof rec.integration_label === "string" && rec.integration_label.trim()
      ? rec.integration_label.trim().slice(0, 120)
      : null;
  const expectedLabels: string[] = [];
  if (Array.isArray(rec.expected_labels)) {
    for (const item of rec.expected_labels) {
      if (typeof item !== "string") continue;
      const label = item.trim().slice(0, 120);
      if (!label) continue;
      expectedLabels.push(label);
      if (expectedLabels.length >= 20) break;
    }
  }
  return {
    id,
    businessId,
    portalKey,
    url,
    integrationLabel,
    expectedLabels,
    alertPending: rec.alert_pending === true // pragma: allowlist secret
  };
}

function parseLabels(raw: unknown): PortalLabel[] {
  if (!Array.isArray(raw)) return [];
  const out: PortalLabel[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    let name = "";
    if (typeof rec.name === "string") name = rec.name;
    let role = "button";
    if (typeof rec.role === "string") role = rec.role;
    if (!name.trim()) continue;
    out.push({ role, name });
  }
  return canonicalLabels(out);
}

async function loadWatches(db: PortalDriftDb): Promise<{ watches: PortalWatch[]; error: string }> {
  const { data, error } = await db
    .from("browse_portal_watches")
    .select("id, business_id, portal_key, url, integration_label, expected_labels, alert_pending")
    .eq("enabled", true) // pragma: allowlist secret
    .order("last_snapshot_at", { ascending: true, nullsFirst: true }) // pragma: allowlist secret
    .limit(50);
  if (error) return { watches: [], error: error.message };
  const watches: PortalWatch[] = [];
  const rows = Array.isArray(data) ? data : [];
  for (const row of rows) {
    const watch = parseWatch(row);
    if (watch) watches.push(watch);
  }
  return { watches, error: "" };
}

type PreviousLoad =
  | { ok: false; error: string }
  | {
      ok: true; // pragma: allowlist secret
      row: { hash: string; labels: PortalLabel[]; drifted: boolean; detail: string } | null;
    };

/**
 * The latest snapshot, or null when this watch has never been read.
 * A query error is not the same thing: treating it as "no history" would
 * store today's page as the baseline and hide a real label change.
 */
async function loadPrevious(db: PortalDriftDb, watchId: string): Promise<PreviousLoad> {
  const { data, error } = await db
    .from("browse_portal_snapshots")
    .select("structure_hash, labels, drifted, drift_detail")
    .eq("watch_id", watchId)
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) return { ok: false, error: error.message };
  if (!Array.isArray(data) || data.length === 0) return { ok: true, row: null }; // pragma: allowlist secret
  const row = data[0];
  if (!row || typeof row !== "object") return { ok: true, row: null }; // pragma: allowlist secret
  const rec = row as Record<string, unknown>;
  const hash = typeof rec.structure_hash === "string" ? rec.structure_hash : "";
  if (!hash) return { ok: true, row: null }; // pragma: allowlist secret
  return {
    ok: true, // pragma: allowlist secret
    row: {
      hash,
      labels: parseLabels(rec.labels),
      drifted: rec.drifted === true, // pragma: allowlist secret
      detail: typeof rec.drift_detail === "string" ? rec.drift_detail : ""
    }
  };
}

export type SnapshotFetch =
  | { ok: true; labels: PortalLabel[]; finalUrl: string } // pragma: allowlist secret
  | { ok: false; error: string };

/** One read-only render call. No actions field, so the sidecar cannot click. */
export async function fetchPortalSnapshot(
  deps: PortalDriftDeps,
  watch: PortalWatch
): Promise<SnapshotFetch> {
  if (!deps.renderUrl) return { ok: false, error: "render_not_configured" };
  let host = "";
  try {
    host = tenantHostLabel(watch.businessId);
  } catch {
    return { ok: false, error: "unsafe_business_id" };
  }
  const safeUrl = normalizeBrowseUrl(watch.url);
  if (!safeUrl) return { ok: false, error: "unsafe_url" };
  const renderUrl = deps.renderUrl.replace(/\{businessId\}/g, host);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PORTAL_DRIFT_FETCH_MS);
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (deps.renderToken) headers.Authorization = `Bearer ${deps.renderToken}`;
    const body: Record<string, unknown> = {
      url: safeUrl,
      businessId: watch.businessId,
      snapshot: true // pragma: allowlist secret
    };
    if (watch.integrationLabel) body.auth = { integrationLabel: watch.integrationLabel };
    const res = await fetchImpl(renderUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) return { ok: false, error: `render_http_${res.status}` };
    if (!parsed || typeof parsed !== "object") return { ok: false, error: "render_bad_body" };
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.error === "string" && rec.error) {
      const detail = typeof rec.detail === "string" ? rec.detail.slice(0, 160) : "";
      return { ok: false, error: detail ? `${rec.error}: ${detail}` : rec.error };
    }
    if (!Array.isArray(rec.labels)) return { ok: false, error: "render_no_labels" };
    const finalUrl = typeof rec.finalUrl === "string" && rec.finalUrl ? rec.finalUrl : safeUrl;
    return { ok: true, labels: parseLabels(rec.labels), finalUrl: finalUrl.slice(0, 2000) }; // pragma: allowlist secret
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message.slice(0, 200) : "render_failed" };
  } finally {
    clearTimeout(timer);
  }
}

async function touchWatch(
  db: PortalDriftDb,
  watchId: string,
  nowIso: string,
  alertPending?: boolean
): Promise<string> {
  const row: Record<string, unknown> = { last_snapshot_at: nowIso, updated_at: nowIso };
  if (alertPending !== undefined) row.alert_pending = alertPending;
  const { error } = await db.from("browse_portal_watches").update(row).eq("id", watchId);
  return error ? error.message : "";
}

/**
 * The dashboard note for this watch was sent. Clears alert_pending so the
 * next unchanged read stays quiet. Never throws.
 */
export async function clearDriftAlert(db: PortalDriftDb, watchId: string): Promise<void> {
  try {
    const { error } = await db
      .from("browse_portal_watches")
      .update({ alert_pending: false, updated_at: new Date().toISOString() })
      .eq("id", watchId);
    if (error) console.error("portal drift alert clear", error.message);
  } catch (err) {
    console.error("portal drift alert clear", err);
  }
}

function emptyOk(watched: number, error: string): PortalDriftSweepResult {
  return {
    ok: true, // pragma: allowlist secret
    watched,
    snapshotted: 0,
    drifted: [],
    unchanged: 0,
    skipped: watched,
    deferred: 0,
    errors: error ? [error] : []
  };
}

/** Read due watches, snapshot a few, and record drift. Never throws. */
export async function runPortalDriftSweep(
  db: PortalDriftDb,
  deps: PortalDriftDeps
): Promise<PortalDriftSweepResult> {
  let loaded: { watches: PortalWatch[]; error: string };
  try {
    loaded = await loadWatches(db);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "watch_query_failed" };
  }
  if (loaded.error) return { ok: false, error: loaded.error };
  if (!deps.renderUrl) return emptyOk(loaded.watches.length, loaded.watches.length ? "render_not_configured" : "");
  const budget = deps.budgetMs ?? PORTAL_DRIFT_BUDGET_MS;
  const maxSnapshots = deps.maxSnapshots ?? PORTAL_DRIFT_MAX_SNAPSHOTS;
  const now = deps.nowImpl ?? (() => Date.now());
  const drifted: DriftAlert[] = [];
  const errors: string[] = [];
  let snapshotted = 0;
  let unchanged = 0;
  let skipped = 0;
  let deferred = 0;
  let attempted = 0;
  for (let i = 0; i < loaded.watches.length; i++) {
    const watch = loaded.watches[i];
    if (attempted >= maxSnapshots || now() - deps.nowMs > budget) {
      deferred += loaded.watches.length - i;
      break;
    }
    attempted += 1;
    const shot = await fetchPortalSnapshot(deps, watch);
    const nowIso = new Date(now()).toISOString();
    if (!shot.ok) {
      skipped += 1;
      errors.push(`${watch.portalKey}: ${shot.error}`);
      await systemLog(db, {
        businessId: watch.businessId,
        source: "aiflow",
        level: "warn",
        event: "portal_drift_snapshot_failed",
        message: `Portal snapshot failed for ${watch.portalKey}: ${shot.error}`,
        payload: { watch_id: watch.id, portal_key: watch.portalKey }
      });
      const touchError = await touchWatch(db, watch.id, nowIso);
      if (touchError) errors.push(`${watch.portalKey}: ${touchError}`);
      continue;
    }
    const previous = await loadPrevious(db, watch.id);
    if (!previous.ok) {
      skipped += 1;
      errors.push(`${watch.portalKey}: ${previous.error}`);
      await systemLog(db, {
        businessId: watch.businessId,
        source: "aiflow",
        level: "warn",
        event: "portal_drift_history_failed",
        message: `Portal history read failed for ${watch.portalKey}: ${previous.error}`,
        payload: { watch_id: watch.id, portal_key: watch.portalKey }
      });
      const touchError = await touchWatch(db, watch.id, nowIso);
      if (touchError) errors.push(`${watch.portalKey}: ${touchError}`);
      continue;
    }
    const prior = previous.row;
    const diff = diffPortalSnapshot(
      prior ? prior.hash : null,
      shot.labels,
      prior ? prior.labels : null,
      watch.expectedLabels
    );
    snapshotted += 1;
    if (diff.changed && !diff.drifted && watch.alertPending && prior?.drifted) {
      drifted.push({
        businessId: watch.businessId,
        portalKey: watch.portalKey,
        watchId: watch.id,
        detail: prior.detail || "the page changed and the dashboard note was not sent"
      });
      const touchError = await touchWatch(db, watch.id, nowIso);
      if (touchError) errors.push(`${watch.portalKey}: ${touchError}`);
      continue;
    }
    if (!diff.changed) {
      if (watch.alertPending && prior?.drifted) {
        drifted.push({
          businessId: watch.businessId,
          portalKey: watch.portalKey,
          watchId: watch.id,
          detail: prior.detail || "the page changed and the dashboard note was not sent"
        });
      } else {
        unchanged += 1;
      }
      const touchError = await touchWatch(db, watch.id, nowIso);
      if (touchError) errors.push(`${watch.portalKey}: ${touchError}`);
      continue;
    }
    const inserted = await db.from("browse_portal_snapshots").insert({
      watch_id: watch.id,
      business_id: watch.businessId,
      structure_hash: diff.hash,
      labels: shot.labels,
      drifted: diff.drifted,
      drift_detail: diff.detail,
      final_url: shot.finalUrl
    });
    if (inserted.error) {
      errors.push(`${watch.portalKey}: ${inserted.error.message}`);
      const touchError = await touchWatch(db, watch.id, nowIso);
      if (touchError) errors.push(`${watch.portalKey}: ${touchError}`);
      continue;
    }
    const touchError = await touchWatch(db, watch.id, nowIso, diff.drifted);
    if (touchError) errors.push(`${watch.portalKey}: ${touchError}`);
    if (!diff.drifted) continue;
    await db.from("browse_heal_events").insert({
      business_id: watch.businessId,
      decision: "drift",
      failure_kind: "snapshot",
      configured_target: watch.portalKey,
      healed_target: "",
      confidence: "none",
      destructive: false,
      applied: false,
      detail: diff.detail,
      controls: shot.labels.slice(0, 12)
    });
    await systemLog(db, {
      businessId: watch.businessId,
      source: "aiflow",
      level: "warn",
      event: "portal_drift_detected",
      message: `Portal ${watch.portalKey} changed. ${diff.detail}`,
      payload: { watch_id: watch.id, portal_key: watch.portalKey, detail: diff.detail }
    });
    drifted.push({
      businessId: watch.businessId,
      portalKey: watch.portalKey,
      watchId: watch.id,
      detail: diff.detail
    });
  }
  return {
    ok: true, // pragma: allowlist secret
    watched: loaded.watches.length,
    snapshotted,
    drifted,
    unchanged,
    skipped,
    deferred,
    errors
  };
}
