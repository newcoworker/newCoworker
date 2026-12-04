/**
 * Meta Lead Ads inbox: record every verified leadgen id, then fetch and
 * start the flow. Failures stay on the row and `drainMetaLeadgenInbox`
 * retries them.
 *
 * Why a queue, and a 503 only when the insert itself fails:
 * Meta stops redelivering after its own retry window, and one 5xx fails
 * the whole delivery (messages and other leads included). A dead page
 * token or a connection that needs reconnect outlasts that window, so a
 * 5xx-only design still drops those leads. The row is the record. Meta
 * is asked to redeliver only when we could not write it (the database
 * was down). Downstream dedupe (`webhook:<leadgen_id>` on the flow run,
 * and lead_submissions uniqueness) makes a later retry safe.
 */
import {
  claimMetaLeadgenInboxRow,
  insertMetaLeadgenReceipt,
  listDueMetaLeadgenInbox,
  reclaimStaleMetaLeadgenClaims,
  updateMetaLeadgenInboxRow,
  type MetaLeadgenInboxRow
} from "@/lib/db/meta-leadgen-inbox";
import { getMetaConnectionByPageId, type MetaConnectionRow } from "@/lib/db/meta-connections";
import { recordSystemLog } from "@/lib/db/system-logs";
import { processWebhookFlowEvent } from "@/lib/ai-flows/webhook-events";
import { logger } from "@/lib/logger";
import {
  MetaApiError,
  META_ERROR_CODE_UNKNOWN_OBJECT,
  fetchLead,
  isMetaTokenDead,
  type MetaLead
} from "@/lib/meta/client";
import { clearMetaTokenInvalid, reportMetaCallFailure } from "@/lib/meta/token-health";
import { rateLimit } from "@/lib/rate-limit";

export type MetaLeadgenOutcome = "processed" | "deferred" | "failed" | "unrecorded";

type MetaLeadgenEventInput = {
  pageId: string;
  leadgenId: string;
  formId: string | null;
};

/**
 * Inline Graph attempts per page per minute. The insert is not limited:
 * a burst still lands in the inbox, and the drain works it down. Same
 * budget the webhook used when it rate-limited the whole lead.
 */
const LEADGEN_INLINE_RATE = { interval: 60 * 1000, maxRequests: 240 };

/** Real lead volume is a handful a day. Two at a time stays inside the bridge. */
const META_LEADGEN_DRAIN_BATCH = 2;

/**
 * Graph and flow failures before the row is given up. Backoff caps at
 * one hour, so this is about a day of retries, long enough for the
 * October 2026 Supabase blip and a bad Graph evening.
 */
const META_LEADGEN_MAX_ATTEMPTS = 24;

/** A held lead (reconnect or pause) is failed once it has waited this long. */
const META_LEADGEN_HOLD_MAX_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * An in-flight claim older than this is presumed crashed. Well past the
 * route maxDuration, so a live drain cannot have its row stolen.
 */
const META_LEADGEN_CLAIM_STALE_MS = 10 * 60 * 1000;

const BACKOFF_CAP_MS = 60 * 60 * 1000;
const REAUTH_RECHECK_MS = 60 * 1000;
const PAUSED_RECHECK_MS = 5 * 60 * 1000;
const LOOKUP_RETRY_MS = 60 * 1000;

/** Meta codes that mean "try again", not "this lead is bad". */
const TRANSIENT_META_CODES = new Set([1, 2, 4, 17, 32, 613]);

const LAST_ERROR_MAX = 2000;

type MetaLeadgenDrainSummary = {
  claimed: number;
  processed: number;
  deferred: number;
  failed: number;
  held: number;
  errors: string[];
};

type RowWork = {
  outcome: Exclude<MetaLeadgenOutcome, "unrecorded">;
  claimed: boolean;
  held: boolean;
  reason: string | null;
};

function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, LAST_ERROR_MAX);
}

function retryDelayMs(attempts: number): number {
  return Math.min(BACKOFF_CAP_MS, 2 ** (attempts - 1) * 60_000);
}

function settle(wrote: boolean, reason: string): RowWork {
  return {
    outcome: wrote ? "failed" : "deferred",
    claimed: true,
    held: false,
    reason
  };
}

function holdExpired(receivedAt: string): boolean {
  return Date.now() - Date.parse(receivedAt) > META_LEADGEN_HOLD_MAX_MS;
}

/**
 * Dead token, transport failure, and rate limit are retries. A 4xx that
 * is not one of those is permanent: another day of the same call will
 * not change Meta's answer. Code 100 is retried because a leadgen
 * notification can arrive before the lead is readable.
 */
function classifyMetaLeadgenError(err: unknown): "reauth" | "transient" | "permanent" {
  if (isMetaTokenDead(err)) return "reauth";
  if (!(err instanceof MetaApiError)) return "transient";
  if (err.code === "upstream_timeout") return "transient";
  if (err.code === "upstream_unreachable") return "transient";
  if (err.status === 429) return "transient";
  if (err.status !== undefined && err.status >= 500) return "transient";
  if (err.metaCode !== undefined && TRANSIENT_META_CODES.has(err.metaCode)) return "transient";
  if (err.metaCode === META_ERROR_CODE_UNKNOWN_OBJECT) return "transient";
  if (err.status !== undefined && err.status >= 400) return "permanent";
  return "transient";
}

function reauthReason(connection: MetaConnectionRow): string | null {
  if (connection.needs_reauth === true) return "Meta connection needs reconnect";
  if (!connection.pageToken) return "Meta connection has no page token";
  if (connection.status !== "active") return "Meta connection is not active";
  return null;
}

async function writeRow(id: string, fields: Record<string, unknown>): Promise<boolean> {
  try {
    await updateMetaLeadgenInboxRow(id, fields);
    return true;
  } catch (err) {
    logger.warn("meta leadgen inbox update failed", { id, error: errorText(err) });
    return false;
  }
}

async function terminalFail(
  row: MetaLeadgenInboxRow,
  businessId: string | null,
  reason: string,
  attempts: number,
  level: "error" | "warn"
): Promise<boolean> {
  const lastError = reason.slice(0, LAST_ERROR_MAX);
  const wrote = await writeRow(row.id, {
    status: "failed",
    claimed_at: null,
    attempts,
    last_error: lastError,
    business_id: businessId,
    processed_at: null
  });
  if (!wrote) return false;
  await recordSystemLog({
    businessId,
    source: "meta",
    level,
    event: "meta_leadgen_failed",
    message: `Meta lead ${row.leadgen_id} was not processed: ${lastError}`,
    payload: {
      leadgen_id: row.leadgen_id,
      page_id: row.page_id,
      form_id: row.form_id,
      attempts,
      last_error: lastError
    }
  });
  return true;
}

function flowData(
  row: MetaLeadgenInboxRow,
  lead: MetaLead,
  connection: MetaConnectionRow
): Record<string, string> {
  return {
    ...lead.fields,
    leadgen_id: lead.id,
    page_id: row.page_id,
    // The Page the lead came from, next to its id: flows can tell Pages
    // apart without another lookup, and {{trigger.page_name}} reads plainly.
    // The Page id is the fallback name when the row has none, so the field
    // is always there to filter on.
    page_name: connection.page_name ?? row.page_id,
    ...(connection.label ? { connection_label: connection.label } : {}),
    ...(lead.formId ? { form_id: lead.formId } : {}),
    ...(lead.adId ? { ad_id: lead.adId } : {}),
    ...(lead.createdTime ? { created_time: lead.createdTime } : {}),
    // Graph's platform (fb or ig) wins over a form question of the same name.
    ...(lead.platform ? { platform: lead.platform } : {})
  };
}

async function holdForReauth(
  row: MetaLeadgenInboxRow,
  businessId: string,
  reason: string
): Promise<RowWork> {
  if (holdExpired(row.received_at)) {
    const wrote = await terminalFail(
      row,
      businessId,
      "Meta lead was still waiting on a reconnect when the hold window ended",
      row.attempts,
      "error"
    );
    return settle(wrote, "hold window ended");
  }
  await writeRow(row.id, {
    status: "awaiting_reauth",
    claimed_at: null,
    last_error: reason,
    next_attempt_at: new Date(Date.now() + REAUTH_RECHECK_MS).toISOString(),
    business_id: businessId
  });
  return { outcome: "deferred", claimed: true, held: true, reason };
}

async function workRow(row: MetaLeadgenInboxRow): Promise<RowWork> {
  let claimed: MetaLeadgenInboxRow | null;
  try {
    claimed = await claimMetaLeadgenInboxRow(row.id);
  } catch (err) {
    logger.warn("meta leadgen claim failed", {
      leadgenId: row.leadgen_id,
      error: errorText(err)
    });
    return { outcome: "deferred", claimed: false, held: false, reason: null };
  }
  if (!claimed) {
    return { outcome: "deferred", claimed: false, held: false, reason: null };
  }

  let connection: MetaConnectionRow | null;
  try {
    connection = await getMetaConnectionByPageId(claimed.page_id);
  } catch (err) {
    const reason = errorText(err);
    await writeRow(claimed.id, {
      status: "pending",
      claimed_at: null,
      last_error: reason,
      next_attempt_at: new Date(Date.now() + LOOKUP_RETRY_MS).toISOString(),
      business_id: claimed.business_id
    });
    return { outcome: "deferred", claimed: true, held: false, reason };
  }

  if (!connection) {
    const attempts = claimed.attempts + 1;
    const reason = "no Meta connection for this page";
    if (attempts >= META_LEADGEN_MAX_ATTEMPTS) {
      const wrote = await terminalFail(claimed, null, reason, attempts, "error");
      return settle(wrote, reason);
    }
    await writeRow(claimed.id, {
      status: "pending",
      claimed_at: null,
      attempts,
      last_error: reason,
      next_attempt_at: new Date(Date.now() + retryDelayMs(attempts)).toISOString()
    });
    return { outcome: "deferred", claimed: true, held: false, reason };
  }

  const businessId = connection.business_id;
  const waiting = reauthReason(connection);
  if (waiting) {
    return holdForReauth(claimed, businessId, waiting);
  }
  if (!connection.is_active) {
    if (holdExpired(claimed.received_at)) {
      const wrote = await terminalFail(
        claimed,
        businessId,
        "Meta lead was still waiting on a paused connection when the hold window ended",
        claimed.attempts,
        "error"
      );
      return settle(wrote, "hold window ended");
    }
    await writeRow(claimed.id, {
      status: "pending",
      claimed_at: null,
      last_error: "Meta connection is paused",
      next_attempt_at: new Date(Date.now() + PAUSED_RECHECK_MS).toISOString(),
      business_id: businessId
    });
    return {
      outcome: "deferred",
      claimed: true,
      held: true,
      reason: "Meta connection is paused"
    };
  }

  try {
    const lead = await fetchLead(claimed.leadgen_id, connection.pageToken as string);
    await clearMetaTokenInvalid(businessId, connection.id);
    const result = await processWebhookFlowEvent(businessId, {
      source: "facebook_lead_ads",
      eventId: claimed.leadgen_id,
      data: flowData(claimed, lead, connection)
    });
    if (result.tierBlocked) {
      const reason = "webhooks require the Standard plan";
      const wrote = await terminalFail(claimed, businessId, reason, claimed.attempts, "warn");
      return settle(wrote, reason);
    }
    const wrote = await writeRow(claimed.id, {
      status: "processed",
      claimed_at: null,
      last_error: null,
      processed_at: new Date().toISOString(),
      business_id: businessId,
      form_id: claimed.form_id ?? lead.formId ?? null
    });
    if (!wrote) {
      logger.warn("meta lead processed but inbox row was not marked", {
        businessId,
        leadgenId: claimed.leadgen_id
      });
    }
    logger.info("meta lead processed", {
      businessId,
      pageId: claimed.page_id,
      leadgenId: claimed.leadgen_id,
      enqueued: result.enqueued,
      flowsMatched: result.flowsMatched
    });
    return { outcome: "processed", claimed: true, held: false, reason: null };
  } catch (err) {
    await reportMetaCallFailure(businessId, err, {
      surface: "lead_fetch",
      connectionId: connection.id
    });
    const kind = classifyMetaLeadgenError(err);
    const reason = errorText(err);
    if (kind === "reauth") {
      return holdForReauth(claimed, businessId, reason);
    }
    const attempts = claimed.attempts + 1;
    if (kind === "permanent" || attempts >= META_LEADGEN_MAX_ATTEMPTS) {
      const wrote = await terminalFail(claimed, businessId, reason, attempts, "error");
      return settle(wrote, reason);
    }
    await writeRow(claimed.id, {
      status: "pending",
      claimed_at: null,
      attempts,
      last_error: reason,
      next_attempt_at: new Date(Date.now() + retryDelayMs(attempts)).toISOString(),
      business_id: businessId
    });
    logger.warn("meta lead processing failed", {
      businessId,
      pageId: claimed.page_id,
      leadgenId: claimed.leadgen_id,
      error: reason
    });
    return { outcome: "deferred", claimed: true, held: false, reason };
  }
}

/**
 * Record the lead, then try it once. Never throws: a failure to record
 * returns "unrecorded" so the route can answer 503. Anything else is
 * already on the row.
 */
export async function ingestMetaLeadgenEvent(
  event: MetaLeadgenEventInput
): Promise<MetaLeadgenOutcome> {
  let recorded;
  try {
    recorded = await insertMetaLeadgenReceipt({
      leadgenId: event.leadgenId,
      pageId: event.pageId,
      formId: event.formId
    });
  } catch (err) {
    logger.warn("meta leadgen receipt threw", {
      pageId: event.pageId,
      leadgenId: event.leadgenId,
      error: errorText(err)
    });
    return "unrecorded";
  }
  if (!recorded.ok) {
    logger.warn("meta leadgen receipt was not stored", {
      pageId: event.pageId,
      leadgenId: event.leadgenId,
      error: recorded.error
    });
    return "unrecorded";
  }

  const row = recorded.row;
  if (row.status === "processed") return "processed";
  if (row.status === "failed") return "failed";
  if (row.status === "processing") return "deferred";

  const limiter = rateLimit(`meta-leadgen:${event.pageId}`, LEADGEN_INLINE_RATE);
  if (!limiter.success) {
    logger.warn("meta leadgen inline attempt rate limited; row will retry", {
      pageId: event.pageId,
      leadgenId: event.leadgenId
    });
    return "deferred";
  }
  const work = await workRow(row);
  return work.outcome;
}

/** One drain tick. Never throws. */
export async function drainMetaLeadgenInbox(): Promise<MetaLeadgenDrainSummary> {
  const summary: MetaLeadgenDrainSummary = {
    claimed: 0,
    processed: 0,
    deferred: 0,
    failed: 0,
    held: 0,
    errors: []
  };

  try {
    await reclaimStaleMetaLeadgenClaims(
      new Date(Date.now() - META_LEADGEN_CLAIM_STALE_MS).toISOString()
    );
  } catch (err) {
    logger.warn("meta leadgen drain: stale-claim reclaim failed", { error: errorText(err) });
  }

  let rows: MetaLeadgenInboxRow[];
  try {
    rows = await listDueMetaLeadgenInbox(META_LEADGEN_DRAIN_BATCH);
  } catch (err) {
    const message = errorText(err);
    logger.warn("meta leadgen drain: batch read failed", { error: message });
    summary.errors.push(message);
    return summary;
  }

  for (const row of rows) {
    const work = await workRow(row);
    if (!work.claimed) continue;
    summary.claimed += 1;
    if (work.outcome === "processed") summary.processed += 1;
    else if (work.outcome === "failed") {
      summary.failed += 1;
      summary.errors.push(
        `leadgen ${row.leadgen_id} on page ${row.page_id} was not processed: ${work.reason}`
      );
    } else if (work.held) summary.held += 1;
    else summary.deferred += 1;
  }
  return summary;
}
