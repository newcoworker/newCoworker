/**
 * Persist connection health and decide whether anyone needs to hear about it.
 *
 * needs_reauth emails still go out from markConnectionNeedsReauth (and the
 * Calendly twin). This module stamps last_notice_at so the sweeps do not
 * add a warning per tick, sends the missing-permission note, and sends one
 * outage note only after the quiet window. A read or write failure never
 * throws: a health-table blip must not turn into a reconnect storm, and it
 * must not hide the original provider error either.
 */

import { logger } from "@/lib/logger";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { buildConnectionHealthEmail } from "@/lib/email/templates/connection-health";
import {
  getIntegrationConnectionHealth,
  upsertIntegrationConnectionHealth,
  type IntegrationConnectionHealthRow,
  type IntegrationConnectionHealthWrite
} from "@/lib/db/integration-connection-health";
import {
  oneClickReconnectPath,
  oneClickReconnectUrl,
  pausedReauthNoticesSuppressed,
  providerDisplayName,
  providerIntegrationsPath,
  shouldSkipForBackoff,
  transitionHealth,
  type ConnectionHealthProvider,
  type ConnectionHealthStatus,
  type HealthMemory
} from "@/lib/connections/health";

type Dispatch = typeof dispatchUrgentNotification;

export type HealthMonitorDeps = {
  get?: (
    provider: ConnectionHealthProvider,
    connectionId: string
  ) => Promise<IntegrationConnectionHealthRow | null>;
  upsert?: (row: IntegrationConnectionHealthWrite) => Promise<void>;
  dispatch?: Dispatch;
  now?: () => number;
};

export type RecordProviderSignalInput = {
  provider: ConnectionHealthProvider;
  businessId: string;
  connectionId: string;
  status: ConnectionHealthStatus;
  httpStatus?: number | null;
  detail?: string | null;
  accountLabel?: string | null;
  /**
   * False when the caller already emailed (the needs_reauth flip). The
   * row is still stamped so later sweeps stay quiet.
   */
  notify?: boolean;
  /**
   * An incidental success (one calendar read, one Zoom endpoint) proves the
   * provider is reachable. It must not clear a missing permission: that gap
   * can be a different scope, and wiping the notice stamp would email the
   * owner again the next time the failing call runs.
   */
  preserveMissingScope?: boolean;
};

export type RecordProviderSignalResult = {
  status: ConnectionHealthStatus;
  /** Degraded, so the sweep should not log a failure or alert the owner. */
  quiet: boolean;
  announce: boolean;
  notified: boolean;
  reconnectPath: string;
  reconnectUrl: string;
};

export type PausedReauthGateResult = {
  emit: boolean;
  reconnectPath: string;
  reconnectUrl: string;
};

function linksFor(input: {
  provider: ConnectionHealthProvider;
  businessId: string;
  connectionId: string;
}): { reconnectPath: string; reconnectUrl: string } {
  return {
    reconnectPath: oneClickReconnectPath(input),
    reconnectUrl: oneClickReconnectUrl(input)
  };
}

function memoryFromRow(row: IntegrationConnectionHealthRow): HealthMemory {
  return {
    status: row.status,
    failCount: row.fail_count,
    backoffUntil: row.backoff_until,
    degradedSince: row.degraded_since,
    lastNoticeAt: row.last_notice_at,
    lastOutageNoticeAt: row.last_outage_notice_at,
    httpStatus: row.http_status,
    detail: row.detail
  };
}

function writeFromMemory(
  input: { businessId: string; provider: ConnectionHealthProvider; connectionId: string },
  memory: HealthMemory
): IntegrationConnectionHealthWrite {
  return {
    business_id: input.businessId,
    provider: input.provider,
    connection_id: input.connectionId,
    status: memory.status,
    http_status: memory.httpStatus,
    fail_count: memory.failCount,
    backoff_until: memory.backoffUntil,
    degraded_since: memory.degradedSince,
    last_notice_at: memory.lastNoticeAt,
    last_outage_notice_at: memory.lastOutageNoticeAt,
    detail: memory.detail
  };
}

function quietResult(
  status: ConnectionHealthStatus,
  links: { reconnectPath: string; reconnectUrl: string }
): RecordProviderSignalResult {
  return {
    status,
    quiet: status === "degraded",
    announce: false,
    notified: false,
    ...links
  };
}

async function sendHealthEmail(
  input: RecordProviderSignalInput,
  kind: "missing_scope" | "outage",
  ctaPath: string,
  deps: HealthMonitorDeps
): Promise<boolean> {
  const dispatch = deps.dispatch ?? dispatchUrgentNotification;
  const provider = providerDisplayName(input.provider);
  const accountLabel = input.accountLabel?.trim() || provider;
  const copy = buildConnectionHealthEmail({
    kind,
    provider,
    accountLabel,
    ctaPath
  });
  try {
    const result = await dispatch({
      businessId: input.businessId,
      kind: kind === "outage" ? "connection_provider_outage" : "connection_missing_scope",
      summary: copy.summaryLine,
      smsBody: copy.smsBody,
      ctaPath: copy.ctaPath,
      ctaLabel: copy.ctaLabel,
      emailSubject: copy.subject,
      emailHeading: copy.heading,
      emailBody: copy.body,
      payload: {
        provider: input.provider,
        connection_id: input.connectionId,
        reconnect_url: oneClickReconnectUrl({
          provider: input.provider,
          businessId: input.businessId,
          connectionId: input.connectionId
        })
      }
    });
    return result.results.some((row) => row.status === "sent" || row.status === "queued");
  } catch (err) {
    logger.warn("connection health notice failed", {
      provider: input.provider,
      businessId: input.businessId,
      connectionId: input.connectionId,
      kind,
      error: String(err)
    });
    return false;
  }
}

export async function providerCallBlocked(
  provider: ConnectionHealthProvider,
  connectionId: string,
  deps: HealthMonitorDeps = {}
): Promise<boolean> {
  try {
    const get = deps.get ?? getIntegrationConnectionHealth;
    const row = await get(provider, connectionId);
    if (!row) return false;
    return shouldSkipForBackoff(row.backoff_until, (deps.now ?? Date.now)());
  } catch (err) {
    logger.warn("connection health backoff read failed", {
      provider,
      connectionId,
      error: String(err)
    });
    return false;
  }
}

export async function recordProviderSignal(
  input: RecordProviderSignalInput,
  deps: HealthMonitorDeps = {}
): Promise<RecordProviderSignalResult> {
  const nowMs = (deps.now ?? Date.now)();
  const get = deps.get ?? getIntegrationConnectionHealth;
  const upsert = deps.upsert ?? upsertIntegrationConnectionHealth;
  const links = linksFor(input);
  let previous: HealthMemory | null = null;
  try {
    const existing = await get(input.provider, input.connectionId);
    previous = existing ? memoryFromRow(existing) : null;
  } catch (err) {
    logger.warn("connection health read failed", {
      provider: input.provider,
      connectionId: input.connectionId,
      error: String(err)
    });
    if (input.status === "healthy") return quietResult("healthy", links);
  }
  if (input.status === "healthy" && previous?.status === "healthy") {
    return quietResult("healthy", links);
  }
  if (
    input.status === "healthy" &&
    input.preserveMissingScope &&
    previous?.status === "missing_scope"
  ) {
    return quietResult("missing_scope", links);
  }

  const transition = transitionHealth({
    previous,
    status: input.status,
    nowMs,
    httpStatus: input.httpStatus,
    detail: input.detail
  });
  const willSendReauth =
    input.notify !== false &&
    transition.reauthNotice.emit &&
    transition.memory.status === "missing_scope";
  const willSendOutage = input.notify !== false && transition.outageNotice.emit;
  // Keep the previous notice stamp until the email actually goes out. A
  // failed send must be retried, and a premature stamp also quiets the
  // paused-sweep warning for a day.
  const initialMemory = { ...transition.memory };
  if (willSendReauth) {
    initialMemory.lastNoticeAt =
      previous?.status === transition.memory.status ? previous.lastNoticeAt : null;
  }
  if (willSendOutage) {
    // An outage notice only emits while the stored row is still degraded,
    // so the prior stamp is on that row.
    initialMemory.lastOutageNoticeAt = previous!.lastOutageNoticeAt;
  }
  const identity = {
    businessId: input.businessId,
    provider: input.provider,
    connectionId: input.connectionId
  };
  try {
    await upsert(writeFromMemory(identity, initialMemory));
  } catch (err) {
    logger.warn("connection health write failed", {
      provider: input.provider,
      connectionId: input.connectionId,
      error: String(err)
    });
    // Remembering the backoff failed. The caller should keep the old
    // failure log for this tick rather than going silent.
    return { ...quietResult(input.status, links), quiet: false };
  }

  if (transition.announceDegraded) {
    logger.info("connection health: provider outage, backing off quietly", {
      provider: input.provider,
      businessId: input.businessId,
      connectionId: input.connectionId,
      failCount: transition.memory.failCount,
      backoffUntil: transition.memory.backoffUntil
    });
  }

  let notified = false;
  if (willSendReauth) {
    notified = await sendHealthEmail(input, "missing_scope", links.reconnectPath, deps);
  }
  if (willSendOutage) {
    const sent = await sendHealthEmail(
      input,
      "outage",
      providerIntegrationsPath(input.provider),
      deps
    );
    if (sent) notified = sent;
  }
  if (notified) {
    try {
      // Re-read so a reconnect that landed while the email was sending is
      // not overwritten with the older degraded or missing-scope snapshot.
      const latest = await get(input.provider, input.connectionId);
      if (latest && latest.status !== transition.memory.status) {
        return {
          status: transition.memory.status,
          quiet: transition.memory.status === "degraded",
          announce: transition.announceDegraded,
          notified,
          ...links
        };
      }
      const base = latest ? memoryFromRow(latest) : transition.memory;
      await upsert(
        writeFromMemory(identity, {
          ...base,
          lastNoticeAt: willSendReauth ? transition.memory.lastNoticeAt : base.lastNoticeAt,
          lastOutageNoticeAt: willSendOutage
            ? transition.memory.lastOutageNoticeAt
            : base.lastOutageNoticeAt
        })
      );
    } catch (err) {
      logger.warn("connection health notice stamp failed", {
        provider: input.provider,
        connectionId: input.connectionId,
        error: String(err)
      });
    }
  }
  return {
    status: transition.memory.status,
    quiet: transition.memory.status === "degraded",
    announce: transition.announceDegraded,
    notified,
    ...links
  };
}

/**
 * Remember that the paused-sweep warning was written. Called only after the
 * log succeeds, so a failed write is retried on the next tick instead of
 * staying quiet for a day.
 */
export async function commitPausedReauthNotice(
  input: {
    provider: ConnectionHealthProvider;
    businessId: string;
    connectionIds: string[];
  },
  deps: HealthMonitorDeps = {}
): Promise<void> {
  const nowMs = (deps.now ?? Date.now)();
  try {
    const get = deps.get ?? getIntegrationConnectionHealth;
    const upsert = deps.upsert ?? upsertIntegrationConnectionHealth;
    const stamped = new Date(nowMs).toISOString();
    for (const id of input.connectionIds) {
      const row = await get(input.provider, id);
      await upsert({
        business_id: input.businessId,
        provider: input.provider,
        connection_id: id,
        status: row?.status === "missing_scope" ? "missing_scope" : "needs_reauth",
        http_status: row?.http_status ?? null,
        fail_count: 0,
        backoff_until: null,
        degraded_since: null,
        last_notice_at: stamped,
        last_outage_notice_at: row?.last_outage_notice_at ?? null,
        detail: row?.detail ?? null
      });
    }
  } catch (err) {
    logger.warn("connection health pause stamp failed", {
      provider: input.provider,
      businessId: input.businessId,
      error: String(err)
    });
  }
}

/**
 * Whether this sweep may write another "paused until reconnected" row.
 * The first one (and one more after the cadence) is kept and carries the
 * reconnect URL. Every tick in between is suppressed. A failed read still
 * emits, so a health-table blip cannot hide the only warning.
 */
export async function gatePausedReauthNotice(
  input: {
    provider: ConnectionHealthProvider;
    businessId: string;
    connectionIds: string[];
  },
  deps: HealthMonitorDeps = {}
): Promise<PausedReauthGateResult> {
  const connectionId = input.connectionIds[0] ?? input.businessId;
  const links = linksFor({ ...input, connectionId });
  const nowMs = (deps.now ?? Date.now)();
  try {
    const get = deps.get ?? getIntegrationConnectionHealth;
    const notices: (string | null)[] = [];
    for (const id of input.connectionIds) {
      const row = await get(input.provider, id);
      notices.push(row?.last_notice_at ?? null);
    }
    if (pausedReauthNoticesSuppressed(notices, nowMs)) {
      return { emit: false, ...links };
    }
    return { emit: true, ...links }; // pragma: allowlist secret // pragma: allowlist secret
  } catch (err) {
    logger.warn("connection health pause gate failed", {
      provider: input.provider,
      businessId: input.businessId,
      error: String(err)
    });
    return { emit: true, ...links }; // pragma: allowlist secret
  }
}
