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
  updateSquarePaymentsSyncState
} from "@/lib/db/square-connections";
import {
  upsertSquarePayments,
  type SquareLedgerPayment
} from "@/lib/db/square-payment-ledger";
import { logger } from "@/lib/logger";

type FetchImpl = typeof fetch;

const DAY_MS = 86_400_000;
/** First-run lookback, so the card opens with a quarter of history. */
export const SQUARE_PAYMENTS_FIRST_SYNC_DAYS = 90;
/** Re-listed tail on incremental runs (status/refund changes). */
export const SQUARE_PAYMENTS_OVERLAP_MS = DAY_MS;
/** 20 pages of 100 per connection per run; the cursor resumes the rest. */
export const SQUARE_PAYMENTS_MAX_PAGES = 20;
/** Customer-profile lookups per connection per run (POS attribution). */
export const SQUARE_PAYMENTS_MAX_CUSTOMER_LOOKUPS = 100;

export const SQUARE_SYNC_ERROR_INSUFFICIENT_SCOPES = "insufficient_scopes";
export const SQUARE_SYNC_ERROR_FAILED = "sync_failed";

export type SquarePaymentsSyncOutcome =
  | "synced"
  | "partial"
  | "insufficient_scopes"
  | "failed";

export type SquarePaymentsSyncResult = {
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
  budget: { remaining: number; cache: Map<string, { email: string | null; phone: string | null }> },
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
    for (let page = 0; page < SQUARE_PAYMENTS_MAX_PAGES; page += 1) {
      const result = await listSquarePaymentsPage(
        current,
        { beginTime, cursor },
        opts.fetchImpl
      );
      current = result.conn;
      const payments: SquareLedgerPayment[] = result.payments.map((payment) => ({
        ...payment,
        buyerPhone: null
      }));
      current = await enrichBuyerContact(current, payments, budget, opts.fetchImpl);
      written += await upsertSquarePayments(conn.business_id, payments, undefined, now);
      cursor = result.cursor;
      if (!cursor) {
        await updateSquarePaymentsSyncState(conn.business_id, {
          syncedAt: now.toISOString(),
          cursor: null,
          error: null
        });
        return { businessId: conn.business_id, outcome: "synced", payments: written };
      }
    }
    // Page cap with more to list: persist the resume point. synced_at
    // stays put, so the listing this cursor belongs to is the one the
    // next run finishes before any incremental window starts.
    await updateSquarePaymentsSyncState(conn.business_id, {
      cursor: JSON.stringify({ cursor, beginTime }),
      error: null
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
