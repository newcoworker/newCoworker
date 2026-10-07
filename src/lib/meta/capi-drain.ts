/**
 * Meta Conversion Leads outbox drain.
 *
 * Called per-minute (pg_cron → Edge `meta-capi-drain` → the internal
 * route). One tick:
 *   1. Reclaims `sending` rows whose claim is older than the stale window
 *      (a crashed drain).
 *   2. Expires pending rows whose event_time is outside Meta's 7-day
 *      acceptance window, including rows the claim will not touch.
 *   3. Claims a fair batch of DUE rows for CAPI-ready connections only
 *      (`claim_meta_capi_events`): each ready tenant's oldest due event
 *      before anyone's second, then the batch limit. A business that is
 *      missing a dataset, paused, mid-reconnect, or has feedback off is
 *      not read, so its backlog cannot fill the batch. Those rows stay
 *      pending and send as soon as the connection is ready, until the
 *      expiry pass retires them.
 *   4. Uploads what it claimed. Anything it still cannot finish is written
 *      back to pending with `next_attempt_at` in the future, so the same
 *      rows do not win the next tick.
 *
 * Terminal states:
 *   - sent:    Meta accepted the event;
 *   - skipped: the lead isn't a Meta lead (no submission with identifiers),
 *              a non-event, not an error;
 *   - expired: older than Meta's 7-day acceptance window;
 *   - failed:  exhausted upload retries.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { getMetaConnection, type MetaConnectionRow } from "@/lib/db/meta-connections";
import {
  CAPI_EVENT_MAX_AGE_MS,
  buildConversionLeadBody,
  sendConversionLeadBody
} from "@/lib/meta/capi";
import { logger } from "@/lib/logger";
import { reportMetaCallFailure } from "@/lib/meta/token-health";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Rows per tick, small enough for a route invocation, large enough to keep up. */
export const CAPI_DRAIN_BATCH = 50;
/** Pending rows the expiry pass may retire in one tick. */
export const CAPI_EXPIRE_BATCH = 1000;
/** Upload attempts before a row is marked failed (it expires at 7d anyway). */
export const CAPI_MAX_ATTEMPTS = 10;
/**
 * An in-flight `sending` claim older than this is presumed crashed and
 * reclaimed. Well past the route's maxDuration, so a live drain can never
 * have its rows stolen mid-upload.
 */
export const CAPI_CLAIM_STALE_MS = 10 * 60 * 1000;
/**
 * A connection that is not CAPI-ready is a sticky condition (no dataset,
 * paused, feedback off). Wait this long before the app-level check claims
 * the row again. The claim RPC already skips businesses that are not ready
 * in SQL, so this only covers a token that will not decrypt or a connection
 * that changed between the claim and the lookup.
 */
export const CAPI_NOT_READY_BACKOFF_MS = 30 * 60 * 1000;
/** A transient identifier read. Skip a tick, then try again. */
export const CAPI_READ_BACKOFF_MS = 2 * 60 * 1000;
/** First failed upload. Each later attempt doubles this until the cap. */
export const CAPI_UPLOAD_BACKOFF_BASE_MS = 60 * 1000;
/** Upload backoff stops growing here, still well inside the 7-day window. */
export const CAPI_UPLOAD_BACKOFF_CAP_MS = 60 * 60 * 1000;
/** Attempt count (after the failure) at which upload backoff holds at the cap. */
export const CAPI_UPLOAD_BACKOFF_CAP_ATTEMPT = 7;

type OutboxRow = {
  id: string;
  business_id: string;
  contact_e164: string;
  event_name: string;
  event_time: string;
  dedupe_key: string;
  attempts: number;
};

export type CapiDrainSummary = {
  claimed: number;
  sent: number;
  skipped: number;
  expired: number;
  failed: number;
  /** Released back to pending with a future next_attempt_at. */
  deferred: number;
};

function uploadBackoffMs(attemptsAfter: number): number {
  if (attemptsAfter >= CAPI_UPLOAD_BACKOFF_CAP_ATTEMPT) return CAPI_UPLOAD_BACKOFF_CAP_MS;
  return CAPI_UPLOAD_BACKOFF_BASE_MS * 2 ** (attemptsAfter - 1);
}

function deferPending(
  nowMs: number,
  backoffMs: number,
  extra: Record<string, unknown>
): Record<string, unknown> {
  return {
    status: "pending",
    claimed_at: null,
    next_attempt_at: new Date(nowMs + backoffMs).toISOString(),
    ...extra
  };
}

async function markRow(
  db: SupabaseClient,
  id: string,
  fields: Record<string, unknown>
): Promise<void> {
  const { error } = await db.from("meta_capi_events").update(fields).eq("id", id);
  if (error) {
    logger.warn("meta capi drain: row update failed", { id, error: error.message });
  }
}

/**
 * The lead's newest Meta-identified submission: primary+alias phones
 * first, contact email as the fallback join. Null when the lead has no
 * submission carrying a leadgen_id, i.e. not a Meta Lead Ads lead.
 */
async function findMetaSubmission(
  db: SupabaseClient,
  businessId: string,
  contactE164: string
): Promise<{ leadgen_id: string; email: string | null } | null> {
  // Contact row for merge aliases + email, ALIAS-AWARE: the outbox stores
  // whatever number the tag writer saw, which for worker-driven moves can
  // be a merged-away alias, the surviving profile is keyed on a different
  // primary. Best-effort, a deleted contact still resolves by phone.
  // E.164 values are strictly `+digits`, so they are safe in the filter.
  let phones: string[] = [contactE164];
  let contactEmail: string | null = null;
  const { data: contact } = await db
    .from("contacts")
    .select("customer_e164, alias_e164s, email")
    .eq("business_id", businessId)
    .or(`customer_e164.eq.${contactE164},alias_e164s.cs.{${contactE164}}`)
    .limit(1)
    .maybeSingle();
  if (contact) {
    const row = contact as {
      customer_e164: string;
      alias_e164s: string[] | null;
      email: string | null;
    };
    phones = [...new Set([contactE164, row.customer_e164, ...(row.alias_e164s ?? [])])];
    contactEmail = row.email ?? null;
  }

  const { data: byPhone, error: phoneErr } = await db
    .from("lead_submissions")
    .select("leadgen_id, email")
    .eq("business_id", businessId)
    .in("phone_e164", phones)
    .not("leadgen_id", "is", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (phoneErr) throw new Error(`capi drain: submission by phone: ${phoneErr.message}`);
  if (byPhone) return byPhone as { leadgen_id: string; email: string | null };

  const email = contactEmail?.trim().toLowerCase();
  if (!email) return null;
  const { data: byEmail, error: emailErr } = await db
    .from("lead_submissions")
    .select("leadgen_id, email")
    .eq("business_id", businessId)
    .eq("email", email)
    .not("leadgen_id", "is", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (emailErr) throw new Error(`capi drain: submission by email: ${emailErr.message}`);
  return (byEmail as { leadgen_id: string; email: string | null } | null) ?? null;
}

type SendableConnection = MetaConnectionRow & { dataset_id: string; pageToken: string };

function connectionIsSendable(
  connection: MetaConnectionRow | null
): connection is SendableConnection {
  return Boolean(
    connection &&
      connection.dataset_id &&
      connection.capi_enabled &&
      connection.is_active &&
      connection.status === "active" &&
      connection.pageToken
  );
}

/** Drain one batch. Never throws; per-row failures are recorded on the row. */
export async function drainMetaCapiEvents(
  client?: SupabaseClient
): Promise<CapiDrainSummary> {
  const db = client ?? (await createSupabaseServiceClient());
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const minEventIso = new Date(nowMs - CAPI_EVENT_MAX_AGE_MS).toISOString();
  const summary: CapiDrainSummary = {
    claimed: 0,
    sent: 0,
    skipped: 0,
    expired: 0,
    failed: 0,
    deferred: 0
  };

  // Reclaim stale in-flight claims from a crashed drain (best-effort).
  {
    const { error: reclaimErr } = await db
      .from("meta_capi_events")
      .update({ status: "pending", claimed_at: null })
      .eq("status", "sending")
      .lt("claimed_at", new Date(nowMs - CAPI_CLAIM_STALE_MS).toISOString());
    if (reclaimErr) {
      logger.warn("meta capi drain: stale-claim reclaim failed", {
        error: reclaimErr.message
      });
    }
  }

  // Retire the window first, including rows the claim will never see
  // because the business is not CAPI-ready. Otherwise an unconfigured
  // dataset would leave those rows pending forever.
  {
    const { data: expiredCount, error: expireErr } = await db.rpc(
      "expire_stale_meta_capi_events",
      { p_min_event_time: minEventIso, p_limit: CAPI_EXPIRE_BATCH }
    );
    if (expireErr) {
      logger.warn("meta capi drain: expire pass failed", { error: expireErr.message });
    } else if (typeof expiredCount === "number") {
      summary.expired += expiredCount;
    }
  }

  const { data: claimedData, error: claimErr } = await db.rpc("claim_meta_capi_events", {
    p_limit: CAPI_DRAIN_BATCH,
    p_now: nowIso,
    p_min_event_time: minEventIso
  });
  if (claimErr) {
    logger.warn("meta capi drain: claim failed", { error: claimErr.message });
    return summary;
  }
  const rows = (Array.isArray(claimedData) ? claimedData : []) as OutboxRow[];
  summary.claimed = rows.length;
  if (rows.length === 0) return summary;

  // One connection lookup per business in the batch. The claim already
  // required a CAPI-ready row; this re-check catches a token that does not
  // decrypt and a connection that changed after the claim.
  const connections = new Map<string, MetaConnectionRow | null>();
  for (const businessId of new Set(rows.map((r) => r.business_id))) {
    const connection = await getMetaConnection(businessId, db).catch((err) => {
      logger.warn("meta capi drain: connection lookup failed", {
        businessId,
        error: err instanceof Error ? err.message : String(err)
      });
      return null;
    });
    connections.set(businessId, connection);
  }

  for (const row of rows) {
    const eventTimeMs = Date.parse(row.event_time);
    if (Number.isFinite(eventTimeMs) && nowMs - eventTimeMs > CAPI_EVENT_MAX_AGE_MS) {
      await markRow(db, row.id, {
        status: "expired",
        claimed_at: null,
        next_attempt_at: null
      });
      summary.expired += 1;
      continue;
    }

    // The map was populated for every business in the batch above.
    const connection = connections.get(row.business_id) ?? null;
    if (!connectionIsSendable(connection)) {
      // Often temporary (paused connection, mid-reconnect, lookup error):
      // release the claim, but not until next_attempt_at, so this row
      // cannot win the next tick. attempts is reserved for real upload
      // tries, so waiting never burns the cap. The 7-day expiry still
      // bounds how long it can wait.
      await markRow(
        db,
        row.id,
        deferPending(nowMs, CAPI_NOT_READY_BACKOFF_MS, {
          last_error: "no capi-ready meta connection"
        })
      );
      summary.deferred += 1;
      continue;
    }

    let submission: { leadgen_id: string; email: string | null } | null = null;
    let body: string | null = null;
    try {
      submission = await findMetaSubmission(db, row.business_id, row.contact_e164);
      if (submission) {
        body = buildConversionLeadBody({
          eventName: row.event_name,
          eventTimeMs: Number.isFinite(eventTimeMs) ? eventTimeMs : nowMs,
          eventId: row.dedupe_key,
          leadgenId: submission.leadgen_id,
          email: submission.email,
          phoneE164: row.contact_e164
        });
      }
    } catch (err) {
      // Resolution is a DB read, transient. Release the claim WITHOUT
      // burning an attempt: `attempts` counts real Graph uploads only, so
      // a flaky read spell can never eat the upload retry budget (the
      // 7-day expiry still bounds how long a row can wait).
      await markRow(
        db,
        row.id,
        deferPending(nowMs, CAPI_READ_BACKOFF_MS, {
          last_error: err instanceof Error ? err.message : String(err)
        })
      );
      summary.deferred += 1;
      continue;
    }
    if (!submission || !body) {
      await markRow(db, row.id, {
        status: "skipped",
        claimed_at: null,
        next_attempt_at: null,
        last_error: "no meta lead identifiers for this contact"
      });
      summary.skipped += 1;
      continue;
    }

    try {
      await sendConversionLeadBody(connection.dataset_id, connection.pageToken, body);
      // If THIS update fails, the row stays `sending` and is retried only
      // after the stale-claim window, and the re-upload carries the same
      // event_id (the dedupe key), which Meta deduplicates server-side, so
      // a lost bookkeeping write can never double-count a conversion.
      await markRow(db, row.id, {
        status: "sent",
        claimed_at: null,
        next_attempt_at: null,
        sent_at: new Date(nowMs).toISOString(),
        last_error: null
      });
      summary.sent += 1;
    } catch (err) {
      const attempts = row.attempts + 1;
      const message = err instanceof Error ? err.message : String(err);
      // Until capi.ts started parsing Meta's error codes this path could not
      // see a dead token at all, so every queued event quietly burned all ten
      // attempts and then expired at Meta's 7-day window. Now the first one
      // tells the owner; the row still follows the normal attempt ladder,
      // because a reconnect inside the window should still deliver it.
      await reportMetaCallFailure(row.business_id, err, { surface: "capi_upload" });
      if (attempts >= CAPI_MAX_ATTEMPTS) {
        await markRow(db, row.id, {
          status: "failed",
          claimed_at: null,
          next_attempt_at: null,
          attempts,
          last_error: message
        });
        summary.failed += 1;
      } else {
        await markRow(
          db,
          row.id,
          deferPending(nowMs, uploadBackoffMs(attempts), {
            attempts,
            last_error: message
          })
        );
        summary.deferred += 1;
      }
    }
  }

  if (summary.sent > 0 || summary.failed > 0) {
    logger.info("meta capi drain: summary", { ...summary });
  }
  return summary;
}
