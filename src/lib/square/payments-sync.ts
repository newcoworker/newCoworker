/**
 * Hourly Square payments sync: list every payment on each connected
 * merchant account (online checkout + in-person POS) into the
 * square_payments ledger the revenue card sums.
 *
 * Window: first run lists the last 90 days; later runs list from the
 * last completed sync minus a one-day overlap, so a payment that was
 * pending at the boundary, or refunded shortly after, is re-read and
 * upserted in place. Refunds of older payments arrive by the
 * refund.updated webhook instead. A run that hits the page cap stores
 * its cursor (with the begin_time it belongs to) and the next run
 * resumes that listing rather than restarting it.
 *
 * Shared merchants: when several businesses authorized the same
 * merchant and location does not separate them (same location_id, or
 * a connection with none), an unmatched POS payment cannot be
 * attributed without guessing, so only payments matching this
 * business's own checkout rows are ingested and the rest are skipped
 * with a warning. Guessing would leak another tenant's buyer email,
 * phone, and customer id into this business's revenue. When locations
 * do separate the tenants, the listing is scoped by location_id and
 * re-checked client-side.
 *
 * A grant that predates PAYMENTS_READ answers 403. That is not a sync
 * failure to page on: the connection records
 * payments_sync_error='insufficient_scopes' and the revenue card shows
 * a reconnect hint. Any other failure records 'sync_failed' and the
 * next hourly run retries from the same synced_at.
 */
import {
  getSquareCustomerContact,
  listSquarePaymentsPage
} from "@/lib/square/api";
import { SquareOAuthError } from "@/lib/square/errors";
import type { SquareConnectionRow } from "@/lib/db/square-connections";
import {
  listActiveSquareConnections,
  listSquareConnectionsByMerchant,
  updateSquarePaymentsSyncState
} from "@/lib/db/square-connections";
import {
  filterSquarePaymentsToCheckoutMatches,
  listSquarePaymentsNeedingBuyerContact,
  markSquarePaymentBuyerContactAttempted,
  updateSquarePaymentBuyerContact,
  upsertSquarePayments,
  type SquareLedgerPayment
} from "@/lib/db/square-payment-ledger";
import { logger } from "@/lib/logger";

type FetchImpl = typeof fetch;

const DAY_MS = 86_400_000;
/** First-run lookback, so the card opens with a quarter of history. */
const SQUARE_PAYMENTS_FIRST_SYNC_DAYS = 90;
/** Re-listed tail on incremental runs (status/refund changes). */
const SQUARE_PAYMENTS_OVERLAP_MS = DAY_MS;
/** 20 pages of 100 per connection per run; the cursor resumes the rest. */
const SQUARE_PAYMENTS_MAX_PAGES = 20;
/** Customer-profile lookups per connection per run (POS attribution). */
const SQUARE_PAYMENTS_MAX_CUSTOMER_LOOKUPS = 100;

export const SQUARE_SYNC_ERROR_INSUFFICIENT_SCOPES = "insufficient_scopes";
const SQUARE_SYNC_ERROR_FAILED = "sync_failed";

type SquarePaymentsSyncOutcome =
  | "synced"
  | "partial"
  | "insufficient_scopes"
  | "failed";

type SquarePaymentsSyncResult = {
  businessId: string;
  outcome: SquarePaymentsSyncOutcome;
  payments: number;
};

/** True when Square refused for scope, not for a transient reason. */
export function isInsufficientScopesError(err: unknown): boolean {
  if (!(err instanceof SquareOAuthError)) return false;
  if (err.status === 403) return true;
  return (err.squareErrors ?? []).some((entry) => entry.code === "INSUFFICIENT_SCOPES");
}

/**
 * True when Square rejected the listing cursor itself (a 400 naming
 * the cursor), as opposed to a transient failure worth retrying with
 * the same cursor. A dead cursor never becomes valid again, so the
 * stored resume point must be dropped or every hourly run fails on
 * it forever; the next run restarts from payments_synced_at.
 */
function isInvalidCursorError(err: unknown): boolean {
  if (!(err instanceof SquareOAuthError)) return false;
  return (err.squareErrors ?? []).some(
    (entry) =>
      entry.code === "INVALID_CURSOR" ||
      (entry.code === "INVALID_VALUE" &&
        /cursor/i.test(`${entry.field ?? ""} ${entry.detail ?? ""}`))
  );
}

type StoredCursor = { cursor: string; beginTime: string };

function parseStoredCursor(raw: string | null): StoredCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { cursor?: unknown; beginTime?: unknown };
    if (typeof parsed.cursor === "string" && typeof parsed.beginTime === "string") {
      return { cursor: parsed.cursor, beginTime: parsed.beginTime };
    }
    return null;
  } catch {
    return null;
  }
}

type CustomerBudget = {
  remaining: number;
  cache: Map<string, { email: string | null; phone: string | null }>;
};

/**
 * Fill buyer email/phone from the Square customer profile for payments
 * that name a customer but carry no email (the usual POS shape).
 * Best-effort: a failed lookup leaves the payment unattributed rather
 * than failing the sync, and lookups are cached per customer and
 * capped per run so a busy POS cannot turn one sync into a crawl.
 */
async function enrichBuyerContact(
  conn: SquareConnectionRow,
  payments: SquareLedgerPayment[],
  budget: CustomerBudget,
  fetchImpl?: FetchImpl
): Promise<SquareConnectionRow> {
  let current = conn;
  for (const payment of payments) {
    if (!payment.customerId || payment.buyerEmail) continue;
    let contact = budget.cache.get(payment.customerId);
    if (!contact) {
      if (budget.remaining <= 0) continue;
      budget.remaining -= 1;
      try {
        const result = await getSquareCustomerContact(current, payment.customerId, fetchImpl);
        current = result.conn;
        contact = { email: result.email, phone: result.phone };
      } catch {
        contact = { email: null, phone: null };
      }
      budget.cache.set(payment.customerId, contact);
    }
    payment.buyerEmail = contact.email;
    payment.buyerPhone = contact.phone;
  }
  return current;
}

/**
 * Drain the buyer-contact backlog with whatever lookup budget the
 * listing pass left: rows written when an earlier run exhausted its
 * budget (or a webhook wrote them) carry a customer id but no email or
 * phone, and the incremental window never revisits them. Bounded by
 * the same per-run cap, so a busy POS drains over successive hourly
 * runs. A lookup that resolves to nothing stamps the row's attempt
 * time, so it rotates behind never-attempted rows rather than heading
 * the backlog every run and starving older rows. Best-effort: a
 * failure here never fails the sync that already listed payments; the
 * next run retries the backlog.
 */
async function enrichBuyerContactBacklog(
  conn: SquareConnectionRow,
  budget: CustomerBudget,
  now: Date,
  fetchImpl?: FetchImpl
): Promise<SquareConnectionRow> {
  let current = conn;
  if (budget.remaining <= 0) return current;
  try {
    const backlog = await listSquarePaymentsNeedingBuyerContact(
      conn.business_id,
      budget.remaining
    );
    for (const row of backlog) {
      let contact = budget.cache.get(row.customerId);
      if (!contact) {
        if (budget.remaining <= 0) break;
        budget.remaining -= 1;
        try {
          const result = await getSquareCustomerContact(current, row.customerId, fetchImpl);
          current = result.conn;
          contact = { email: result.email, phone: result.phone };
        } catch {
          contact = { email: null, phone: null };
        }
        budget.cache.set(row.customerId, contact);
      }
      if (contact.email || contact.phone) {
        await updateSquarePaymentBuyerContact(conn.business_id, row.squarePaymentId, contact);
      } else {
        await markSquarePaymentBuyerContactAttempted(
          conn.business_id,
          row.squarePaymentId,
          now
        );
      }
    }
  } catch (err) {
    logger.warn("square-payments-sync: buyer contact backlog failed", {
      businessId: conn.business_id,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  return current;
}

type MerchantSharing = "clear" | "ambiguous" | "check_failed";

/**
 * Whether another live business shares this merchant and location
 * cannot tell their sales apart: either this connection has no
 * location, or another live connection has no location or the same
 * one. Distinct non-empty locations separate cleanly because the
 * listing is scoped by location_id. A failed read is its own answer,
 * not "ambiguous": the run still ingests only checkout-matched
 * payments (when in doubt, never risk another tenant's revenue and
 * buyer identity), but it must not advance payments_synced_at or
 * clear the error, or POS payments outside the one-day overlap would
 * be skipped permanently once the check recovers.
 */
async function sharedMerchantAmbiguous(
  conn: SquareConnectionRow
): Promise<MerchantSharing> {
  let rows: SquareConnectionRow[];
  try {
    rows = await listSquareConnectionsByMerchant(conn.merchant_id);
  } catch (err) {
    logger.warn("square-payments-sync: merchant sharing check failed", {
      businessId: conn.business_id,
      error: err instanceof Error ? err.message : String(err)
    });
    return "check_failed";
  }
  const others = rows.filter(
    (row) =>
      row.business_id !== conn.business_id && row.is_active && row.accessToken.length > 0
  );
  if (others.length === 0) return "clear";
  if (!conn.locationId) return "ambiguous";
  return others.some((row) => !row.locationId || row.locationId === conn.locationId)
    ? "ambiguous"
    : "clear";
}

/** Sync one connection. Never throws: the outcome is the report. */
export async function syncSquarePaymentsForConnection(
  conn: SquareConnectionRow,
  opts: { fetchImpl?: FetchImpl; now?: Date } = {}
): Promise<SquarePaymentsSyncResult> {
  const now = opts.now ?? new Date();
  const stored = parseStoredCursor(conn.payments_sync_cursor);
  const beginTime =
    stored?.beginTime ??
    (conn.payments_synced_at
      ? new Date(Date.parse(conn.payments_synced_at) - SQUARE_PAYMENTS_OVERLAP_MS).toISOString()
      : new Date(now.getTime() - SQUARE_PAYMENTS_FIRST_SYNC_DAYS * DAY_MS).toISOString());
  let cursor: string | null = stored?.cursor ?? null;
  let current = conn;
  let written = 0;
  const budget = {
    remaining: SQUARE_PAYMENTS_MAX_CUSTOMER_LOOKUPS,
    cache: new Map<string, { email: string | null; phone: string | null }>()
  };
  try {
    const sharing = await sharedMerchantAmbiguous(conn);
    const ambiguousSharedMerchant = sharing !== "clear";
    const sharingCheckFailed = sharing === "check_failed";
    if (ambiguousSharedMerchant) {
      logger.warn(
        "square-payments-sync: shared merchant without location separation, " +
          "ingesting checkout-matched payments only",
        { businessId: conn.business_id, merchantId: conn.merchant_id }
      );
    }
    for (let page = 0; page < SQUARE_PAYMENTS_MAX_PAGES; page += 1) {
      const result = await listSquarePaymentsPage(
        current,
        { beginTime, cursor },
        opts.fetchImpl
      );
      current = result.conn;
      let payments: SquareLedgerPayment[] = result.payments.map((payment) => ({
        ...payment,
        buyerPhone: null
      }));
      if (ambiguousSharedMerchant) {
        // Only this business's own checkout payments are attributable;
        // unmatched POS sales may belong to the other tenant.
        payments = await filterSquarePaymentsToCheckoutMatches(conn.business_id, payments);
      } else if (conn.locationId) {
        // The listing already asked Square for this location; re-check
        // client-side so a payment from another location on the same
        // merchant never lands in this business's ledger.
        payments = payments.filter((payment) => payment.locationId === conn.locationId);
      }
      current = await enrichBuyerContact(current, payments, budget, opts.fetchImpl);
      written += await upsertSquarePayments(conn.business_id, payments, undefined, now);
      cursor = result.cursor;
      if (!cursor) {
        current = await enrichBuyerContactBacklog(current, budget, now, opts.fetchImpl);
        if (sharingCheckFailed) {
          // Checkout-matched payments landed, but the sharing check
          // never answered, so this listing may have skipped POS
          // sales. synced_at stays put and the error stays recorded;
          // the next run re-lists the same window.
          await updateSquarePaymentsSyncState(conn.business_id, {
            cursor: null,
            error: SQUARE_SYNC_ERROR_FAILED
          });
          return { businessId: conn.business_id, outcome: "failed", payments: written };
        }
        await updateSquarePaymentsSyncState(conn.business_id, {
          syncedAt: now.toISOString(),
          cursor: null,
          error: null
        });
        return { businessId: conn.business_id, outcome: "synced", payments: written };
      }
    }
    current = await enrichBuyerContactBacklog(current, budget, now, opts.fetchImpl);
    // Page cap with more to list: persist the resume point. synced_at
    // stays put, so the listing this cursor belongs to is the one the
    // next run finishes before any incremental window starts. A failed
    // sharing check keeps its error recorded for the same reason, and
    // drops the cursor instead: this listing only ingested
    // checkout-matched payments, so resuming mid-listing on a later
    // healthy run would advance synced_at past POS sales on the
    // earlier pages that were never re-listed.
    await updateSquarePaymentsSyncState(conn.business_id, {
      cursor: sharingCheckFailed ? null : JSON.stringify({ cursor, beginTime }),
      error: sharingCheckFailed ? SQUARE_SYNC_ERROR_FAILED : null
    });
    return { businessId: conn.business_id, outcome: "partial", payments: written };
  } catch (err) {
    const insufficient = isInsufficientScopesError(err);
    logger.warn("square-payments-sync: connection failed", {
      businessId: conn.business_id,
      outcome: insufficient ? "insufficient_scopes" : "failed",
      error: err instanceof Error ? err.message : String(err)
    });
    await updateSquarePaymentsSyncState(conn.business_id, {
      // A stored cursor Square now rejects is dead weight: clear it
      // so the next run restarts from payments_synced_at. Transient
      // failures and scope refusals keep the cursor for the retry.
      ...(stored !== null && isInvalidCursorError(err) ? { cursor: null } : {}),
      error: insufficient
        ? SQUARE_SYNC_ERROR_INSUFFICIENT_SCOPES
        : SQUARE_SYNC_ERROR_FAILED
    }).catch(() => undefined);
    return {
      businessId: conn.business_id,
      outcome: insufficient ? "insufficient_scopes" : "failed",
      payments: written
    };
  }
}

export type SquarePaymentsSweepResult = {
  connections: number;
  synced: number;
  partial: number;
  insufficientScopes: number;
  failed: number;
  payments: number;
};

/** Fleet sweep for the hourly cron. Needs-reauth rows are never listed. */
export async function runSquarePaymentsSync(
  opts: { fetchImpl?: FetchImpl; now?: Date } = {}
): Promise<SquarePaymentsSweepResult> {
  const connections = await listActiveSquareConnections();
  const result: SquarePaymentsSweepResult = {
    connections: connections.length,
    synced: 0,
    partial: 0,
    insufficientScopes: 0,
    failed: 0,
    payments: 0
  };
  for (const conn of connections) {
    const one = await syncSquarePaymentsForConnection(conn, opts);
    result.payments += one.payments;
    if (one.outcome === "synced") result.synced += 1;
    else if (one.outcome === "partial") result.partial += 1;
    else if (one.outcome === "insufficient_scopes") result.insufficientScopes += 1;
    else result.failed += 1;
  }
  return result;
}
