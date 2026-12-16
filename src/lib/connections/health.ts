/**
 * Pure connection-health rules for Zoom, Calendly, and Google.
 *
 * A sweep used to write "Paused until reconnected" on every tick, and a
 * provider 503 was logged like a fresh outage. This module decides the
 * status, the quiet backoff, whether the owner has already been told, and
 * the one-click reconnect link. It does not touch the database.
 */

import { siteUrl } from "@/lib/marketing/site-url";
import {
  GOOGLE_VERIFIED_SCOPES,
  googleGrantCovers
} from "@/lib/google/workspace-scopes";

export type ConnectionHealthProvider = "zoom" | "calendly" | "google";

export type ConnectionHealthStatus =
  | "healthy"
  | "degraded"
  | "needs_reauth"
  | "missing_scope";

/** First backoff step. Each later failure in the same outage doubles it. */
const HEALTH_BACKOFF_BASE_MS = 2 * 60_000;

/** Backoff stops growing here so a long outage still gets a probe each hour. */
const HEALTH_BACKOFF_CAP_MS = 60 * 60_000;

/** Repeat a reconnect or outage notice only after this long. */
const HEALTH_NOTICE_CADENCE_MS = 24 * 60 * 60_000;

/**
 * A transient outage stays quiet until it has lasted this long. Shorter
 * 503 bursts never email the owner.
 */
const HEALTH_OUTAGE_ALERT_AFTER_MS = 6 * 60 * 60_000;

export type HealthMemory = {
  status: ConnectionHealthStatus;
  failCount: number;
  backoffUntil: string | null;
  degradedSince: string | null;
  lastNoticeAt: string | null;
  lastOutageNoticeAt: string | null;
  httpStatus: number | null;
  detail: string | null;
};

export type NoticeDecision = {
  emit: boolean;
  reason: "first" | "reminder" | "suppressed" | "not_actionable";
};

export type HealthTransition = {
  memory: HealthMemory;
  /** Set only on the first tick of a degraded streak. */
  announceDegraded: boolean;
  reauthNotice: NoticeDecision;
  outageNotice: NoticeDecision;
};

const NOT_ACTIONABLE: NoticeDecision = { emit: false, reason: "not_actionable" };

export function isTransientProviderStatus(status: number | null | undefined): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

export function transientStatusFromMessage(message: string): number | null {
  const match = /\b(429|502|503|504)\b/.exec(message);
  if (!match) return null;
  return Number(match[1]);
}

/** Provider 5xx, rate limit, or a transport timeout. Not an auth failure. */
export function isTransientProviderMessage(message: string): boolean {
  if (transientStatusFromMessage(message) !== null) return true; // pragma: allowlist secret
  const lower = message.toLowerCase();
  return (
    lower.includes("upstream_timeout") ||
    lower.includes("upstream_unreachable") ||
    lower.includes("provider request timed out") ||
    lower.includes("provider unreachable")
  );
}

function bodyMentionsMissingScope(body: string): boolean {
  if (!body) return false;
  if (body.includes("invalid_scope")) return true; // pragma: allowlist secret
  if (body.includes("insufficient") && body.includes("scope")) return true; // pragma: allowlist secret
  if (body.includes("missing") && body.includes("scope")) return true; // pragma: allowlist secret
  if (body.includes("scope") && body.includes("does not contain")) return true; // pragma: allowlist secret
  if (body.includes("4711")) return true; // pragma: allowlist secret
  return false;
}

function bodyMentionsDeadToken(body: string): boolean {
  if (body.includes("revok")) return true; // pragma: allowlist secret
  return /invalid[\s\S]{0,40}token|token[\s\S]{0,40}invalid/.test(body);
}

/**
 * Classify one provider response. `other` means "do not change health":
 * a 400 or a 404 is not an outage and not a dead grant.
 */
export function classifyProviderSignal(input: {
  httpStatus?: number | null;
  body?: string | null;
  errorCode?: string | null;
}): ConnectionHealthStatus | "other" {
  const code = (input.errorCode ?? "").toLowerCase();
  const body = (input.body ?? "").toLowerCase();
  const status = input.httpStatus ?? null;

  if (bodyMentionsMissingScope(body)) return "missing_scope";
  if (code === "invalid_grant" || status === 401) return "needs_reauth";
  if (code === "upstream_timeout" || code === "upstream_unreachable") return "degraded";
  if (status === 403 && bodyMentionsDeadToken(body)) return "needs_reauth";
  if (isTransientProviderStatus(status)) return "degraded";
  if (typeof status === "number" && status >= 500 && status <= 599) return "degraded";
  if (status === 403) return "degraded";
  return "other";
}

function backoffDelayMs(failCount: number): number {
  const n = Math.max(1, Math.floor(failCount));
  if (n >= 32) return HEALTH_BACKOFF_CAP_MS;
  const raw = HEALTH_BACKOFF_BASE_MS * 2 ** (n - 1);
  return raw > HEALTH_BACKOFF_CAP_MS ? HEALTH_BACKOFF_CAP_MS : raw;
}

export function shouldSkipForBackoff(
  backoffUntilIso: string | null | undefined,
  nowMs: number
): boolean {
  if (!backoffUntilIso) return false;
  const ms = Date.parse(backoffUntilIso);
  if (!Number.isFinite(ms)) return false;
  return ms > nowMs;
}

function decideReauthNotice(input: {
  status: "needs_reauth" | "missing_scope";
  lastNoticeAt: string | null;
  nowMs: number;
}): NoticeDecision {
  if (!input.lastNoticeAt) return { emit: true, reason: "first" }; // pragma: allowlist secret
  const ms = Date.parse(input.lastNoticeAt);
  if (!Number.isFinite(ms)) return { emit: true, reason: "first" }; // pragma: allowlist secret
  if (input.nowMs - ms >= HEALTH_NOTICE_CADENCE_MS) {
    return { emit: true, reason: "reminder" }; // pragma: allowlist secret // pragma: allowlist secret
  }
  return { emit: false, reason: "suppressed" };
}

function decideOutageNotice(input: {
  degradedSince: string;
  lastOutageNoticeAt: string | null;
  nowMs: number;
}): NoticeDecision {
  const since = Date.parse(input.degradedSince);
  if (!Number.isFinite(since)) return NOT_ACTIONABLE;
  if (input.nowMs - since < HEALTH_OUTAGE_ALERT_AFTER_MS) {
    return { emit: false, reason: "suppressed" };
  }
  if (!input.lastOutageNoticeAt) return { emit: true, reason: "first" }; // pragma: allowlist secret
  const last = Date.parse(input.lastOutageNoticeAt);
  if (!Number.isFinite(last)) return { emit: true, reason: "first" }; // pragma: allowlist secret
  if (input.nowMs - last >= HEALTH_NOTICE_CADENCE_MS) {
    return { emit: true, reason: "reminder" }; // pragma: allowlist secret
  }
  return { emit: false, reason: "suppressed" };
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * Next stored health row. A repeating 503 only moves backoff_until.
 * A needs_reauth or missing_scope row remembers last_notice_at so the
 * next sweep can stay quiet until the reminder cadence.
 */
export function transitionHealth(input: {
  previous: HealthMemory | null;
  status: ConnectionHealthStatus;
  nowMs: number;
  httpStatus?: number | null;
  detail?: string | null;
}): HealthTransition {
  const nowIso = iso(input.nowMs);
  const httpStatus = input.httpStatus ?? null;
  const detail = input.detail ?? null;

  if (input.status === "healthy") {
    return {
      memory: {
        status: "healthy",
        failCount: 0,
        backoffUntil: null,
        degradedSince: null,
        lastNoticeAt: null,
        lastOutageNoticeAt: null,
        httpStatus: null,
        detail: null
      },
      announceDegraded: false,
      reauthNotice: NOT_ACTIONABLE,
      outageNotice: NOT_ACTIONABLE
    };
  }

  if (input.status === "degraded") {
    const previous = input.previous;
    const continuing = previous?.status === "degraded";
    const failCount = continuing ? previous.failCount + 1 : 1;
    const degradedSince =
      continuing && previous.degradedSince ? previous.degradedSince : nowIso;
    const outageNotice = decideOutageNotice({
      degradedSince,
      lastOutageNoticeAt: continuing ? previous.lastOutageNoticeAt : null,
      nowMs: input.nowMs
    });
    return {
      memory: {
        status: "degraded",
        failCount,
        backoffUntil: iso(input.nowMs + backoffDelayMs(failCount)),
        degradedSince,
        lastNoticeAt: null,
        lastOutageNoticeAt: outageNotice.emit
          ? nowIso
          : continuing
            ? previous.lastOutageNoticeAt
            : null,
        httpStatus,
        detail
      },
      announceDegraded: !continuing,
      reauthNotice: NOT_ACTIONABLE,
      outageNotice
    };
  }

  const same = input.previous?.status === input.status;
  const priorNotice = same ? input.previous?.lastNoticeAt ?? null : null;
  const reauthNotice = decideReauthNotice({
    status: input.status,
    lastNoticeAt: priorNotice,
    nowMs: input.nowMs
  });
  return {
    memory: {
      status: input.status,
      failCount: 0,
      backoffUntil: null,
      degradedSince: null,
      lastNoticeAt: reauthNotice.emit ? nowIso : priorNotice,
      lastOutageNoticeAt: null,
      httpStatus,
      detail
    },
    announceDegraded: false,
    reauthNotice,
    outageNotice: NOT_ACTIONABLE
  };
}

/**
 * A paused sweep stays quiet when every listed connection was already told inside the cadence.
 * An empty list is not suppressed: the first warning still has to go out.
 */
export function pausedReauthNoticesSuppressed(
  lastNoticeAts: readonly (string | null)[],
  nowMs: number
): boolean {
  if (lastNoticeAts.length === 0) return false;
  return lastNoticeAts.every(
    (lastNoticeAt) =>
      !decideReauthNotice({
        status: "needs_reauth",
        lastNoticeAt,
        nowMs
      }).emit
  );
}

export function oneClickReconnectPath(input: {
  provider: ConnectionHealthProvider;
  businessId: string;
  connectionId: string;
}): string {
  const businessId = encodeURIComponent(input.businessId);
  if (input.provider === "zoom") {
    return `/api/integrations/zoom/connect?businessId=${businessId}`;
  }
  if (input.provider === "google") {
    return `/api/integrations/google/connect?businessId=${businessId}`;
  }
  return `/dashboard/integrations/calendly?reconnect=${encodeURIComponent(input.connectionId)}`;
}

/** Absolute reconnect link for an SMS body or a system-log payload. */
export function oneClickReconnectUrl(input: {
  provider: ConnectionHealthProvider;
  businessId: string;
  connectionId: string;
}): string {
  return siteUrl(oneClickReconnectPath(input));
}

/**
 * Zoom and Google start OAuth. Every other stored grant keeps the
 * integrations deep link, which is also the absolute URL we can put in a log.
 */
export function reconnectNoticeLinks(input: {
  slug: string;
  businessId: string;
  connectionId: string;
}): { path: string; url: string } {
  if (input.slug === "zoom" || input.slug === "google") {
    const provider = input.slug;
    return {
      path: oneClickReconnectPath({
        provider,
        businessId: input.businessId,
        connectionId: input.connectionId
      }),
      url: oneClickReconnectUrl({
        provider,
        businessId: input.businessId,
        connectionId: input.connectionId
      })
    };
  }
  const path = `/dashboard/integrations/${input.slug}?reconnect=${encodeURIComponent(input.connectionId)}`;
  return { path, url: path };
}

export function providerDisplayName(
  provider: ConnectionHealthProvider
): "Zoom" | "Calendly" | "Google" {
  if (provider === "zoom") return "Zoom";
  if (provider === "calendly") return "Calendly";
  return "Google";
}

export function providerIntegrationsPath(provider: ConnectionHealthProvider): string {
  return `/dashboard/integrations/${provider}`;
}

/**
 * Scopes the owner can untick on Google's consent screen. A blank scope
 * string is not evidence: some refreshes omit the field.
 */
export function missingGoogleWorkspaceScopes(
  granted: string | null | undefined
): string[] {
  if (typeof granted !== "string" || granted.trim().length === 0) return [];
  const missing: string[] = [];
  for (const scope of GOOGLE_VERIFIED_SCOPES) {
    if (!googleGrantCovers(granted, scope)) missing.push(scope);
  }
  return missing;
}

export function healthStatusesFor(
  rows:
    | readonly {
        provider: string;
        connection_id: string;
        status: ConnectionHealthStatus;
      }[]
    | null
    | undefined,
  provider: ConnectionHealthProvider,
  connectionIds: readonly string[]
): ConnectionHealthStatus[] {
  if (!rows || connectionIds.length === 0) return [];
  const ids = new Set(connectionIds);
  const out: ConnectionHealthStatus[] = [];
  for (const row of rows) {
    if (row.provider === provider && ids.has(row.connection_id)) out.push(row.status);
  }
  return out;
}

function healthAttentionLabel(status: Exclude<ConnectionHealthStatus, "healthy">): string {
  if (status === "degraded") return "Provider outage";
  if (status === "missing_scope") return "Missing permission";
  return "Needs reconnect";
}

function worstHealthStatus(
  statuses: readonly ConnectionHealthStatus[]
): ConnectionHealthStatus | null {
  const rank: Record<ConnectionHealthStatus, number> = {
    healthy: 0,
    degraded: 1,
    missing_scope: 2,
    needs_reauth: 3
  };
  let worst: ConnectionHealthStatus | null = null;
  for (const status of statuses) {
    if (!worst || rank[status] > rank[worst]) worst = status;
  }
  return worst;
}

/**
 * Tile label for the integrations hub. A disconnected tile stays
 * disconnected. A tile that already says Needs reconnect stays that way,
 * because a dead grant is louder than a brief outage.
 */
export function overlayIntegrationStatus<
  T extends { state: "connected" | "attention" | "disconnected"; label: string }
>(base: T, statuses: readonly ConnectionHealthStatus[]): T {
  if (base.state === "disconnected") return base;
  const worst = worstHealthStatus(statuses);
  if (!worst || worst === "healthy") return base;
  const label = healthAttentionLabel(worst);
  if (base.label === label) return base;
  if (base.label === "Needs reconnect") return base;
  return { ...base, state: "attention", label };
}
