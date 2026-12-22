/**
 * Hourly Square payments sync (windows, cursor resume, 403 scope
 * handling, customer enrichment) and the webhook ledger writes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/square/api", () => ({
  listSquarePaymentsPage: vi.fn(),
  getSquareCustomerContact: vi.fn(),
  getSquarePayment: vi.fn()
}));
vi.mock("@/lib/db/square-connections", () => ({
  listActiveSquareConnections: vi.fn(),
  listSquareConnectionsByMerchant: vi.fn(),
  updateSquarePaymentsSyncState: vi.fn(async () => undefined)
}));
vi.mock("@/lib/db/square-payment-ledger", () => ({
  upsertSquarePayments: vi.fn(async () => 1)
}));
vi.mock("@/lib/db/square-payments", () => ({
  findSquarePaymentForWebhook: vi.fn(),
  setSquarePaymentStatus: vi.fn(async () => undefined)
}));
vi.mock("@/lib/square/disconnect", () => ({
  revokeSquareMerchant: vi.fn(async () => 0)
}));
vi.mock("@/lib/square/fulfill", () => ({
  fulfillSquarePayment: vi.fn()
}));

import {
  getSquareCustomerContact,
  getSquarePayment,
  listSquarePaymentsPage
} from "@/lib/square/api";
import {
  listActiveSquareConnections,
  listSquareConnectionsByMerchant,
  updateSquarePaymentsSyncState
} from "@/lib/db/square-connections";
import { upsertSquarePayments } from "@/lib/db/square-payment-ledger";
import {
  findSquarePaymentForWebhook,
  setSquarePaymentStatus
} from "@/lib/db/square-payments";
import { fulfillSquarePayment } from "@/lib/square/fulfill";
import { SquareOAuthError } from "@/lib/square/errors";
import type { SquareConnectionRow } from "@/lib/db/square-connections";
import type { SquarePaymentRecord } from "@/lib/square/payloads";
import {
  isInsufficientScopesError,
  runSquarePaymentsSync,
  syncSquarePaymentsForConnection
} from "@/lib/square/payments-sync";
import { processSquareWebhook } from "@/lib/square/webhook";

const BIZ = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-21T12:00:00Z");

function conn(over: Partial<SquareConnectionRow> = {}): SquareConnectionRow {
  return {
    id: "sq-1",
    business_id: BIZ,
    merchant_id: "M1",
    merchant_name: "Studio",
    location_name: "Main",
    currency: "USD",
    accessToken: "at",
    refreshToken: "rt",
    token_expires_at: "2030-01-01T00:00:00.000Z",
    scopes: null,
    environment: "production",
    is_active: true,
    needs_reauth: false,
    payments_synced_at: null,
    payments_sync_cursor: null,
    payments_sync_error: null,
    locationId: "LOC",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over
  };
}

function payment(over: Partial<SquarePaymentRecord> = {}): SquarePaymentRecord {
  return {
    id: "PAY1",
    orderId: null,
    locationId: "LOC",
    status: "COMPLETED",
    sourceType: "CARD",
    amountCents: 10000,
    tipCents: 0,
    refundedCents: 0,
    currency: "USD",
    customerId: null,
    buyerEmail: null,
    createdAt: "2026-12-20T18:00:00Z",
    updatedAt: null,
    ...over
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(updateSquarePaymentsSyncState).mockResolvedValue(undefined);
  vi.mocked(upsertSquarePayments).mockResolvedValue(1);
  vi.mocked(listSquareConnectionsByMerchant).mockResolvedValue([]);
});

describe("syncSquarePaymentsForConnection", () => {
  it("first run lists 90 days, pages through, and stamps synced_at", async () => {
    const c = conn();
    vi.mocked(listSquarePaymentsPage)
      .mockResolvedValueOnce({ payments: [payment()], cursor: "c2", conn: c })
      .mockResolvedValueOnce({ payments: [payment({ id: "PAY2" })], cursor: null, conn: c });
    const result = await syncSquarePaymentsForConnection(c, { now: NOW });
    expect(result).toEqual({ businessId: BIZ, outcome: "synced", payments: 2 });
    expect(listSquarePaymentsPage).toHaveBeenNthCalledWith(
      1,
      c,
      { beginTime: "2026-09-22T12:00:00.000Z", cursor: null },
      undefined
    );
    expect(listSquarePaymentsPage).toHaveBeenNthCalledWith(
      2,
      c,
      { beginTime: "2026-09-22T12:00:00.000Z", cursor: "c2" },
      undefined
    );
    expect(updateSquarePaymentsSyncState).toHaveBeenCalledWith(BIZ, {
      syncedAt: NOW.toISOString(),
      cursor: null,
      error: null
    });
  });

  it("incremental runs overlap one day behind the last sync", async () => {
    const c = conn({ payments_synced_at: "2026-12-21T11:00:00.000Z" });
    vi.mocked(listSquarePaymentsPage).mockResolvedValueOnce({
      payments: [],
      cursor: null,
      conn: c
    });
    vi.mocked(upsertSquarePayments).mockResolvedValueOnce(0);
    const result = await syncSquarePaymentsForConnection(c, { now: NOW });
    expect(result.outcome).toBe("synced");
    expect(listSquarePaymentsPage).toHaveBeenCalledWith(
      c,
      { beginTime: "2026-12-20T11:00:00.000Z", cursor: null },
      undefined
    );
  });

  it("resumes a stored cursor with its original begin_time", async () => {
    const c = conn({
      payments_synced_at: "2026-12-01T00:00:00.000Z",
      payments_sync_cursor: JSON.stringify({
        cursor: "resume-me",
        beginTime: "2026-09-01T00:00:00.000Z"
      })
    });
    vi.mocked(listSquarePaymentsPage).mockResolvedValueOnce({
      payments: [],
      cursor: null,
      conn: c
    });
    await syncSquarePaymentsForConnection(c, { now: NOW });
    expect(listSquarePaymentsPage).toHaveBeenCalledWith(
      c,
      { beginTime: "2026-09-01T00:00:00.000Z", cursor: "resume-me" },
      undefined
    );
  });

  it("ignores a malformed stored cursor", async () => {
    for (const stored of ["not json", JSON.stringify({ cursor: 1 }), JSON.stringify({})]) {
      vi.clearAllMocks();
      vi.mocked(updateSquarePaymentsSyncState).mockResolvedValue(undefined);
      const c = conn({ payments_sync_cursor: stored });
      vi.mocked(listSquarePaymentsPage).mockResolvedValueOnce({
        payments: [],
        cursor: null,
        conn: c
      });
      await syncSquarePaymentsForConnection(c, { now: NOW });
      expect(listSquarePaymentsPage).toHaveBeenCalledWith(
        c,
        { beginTime: "2026-09-22T12:00:00.000Z", cursor: null },
        undefined
      );
    }
  });

  it("stores the cursor and reports partial at the page cap", async () => {
    const c = conn();
    vi.mocked(listSquarePaymentsPage).mockResolvedValue({
      payments: [payment()],
      cursor: "more",
      conn: c
    });
    const result = await syncSquarePaymentsForConnection(c, { now: NOW });
    expect(result.outcome).toBe("partial");
    expect(result.payments).toBe(20);
    expect(listSquarePaymentsPage).toHaveBeenCalledTimes(20);
    expect(updateSquarePaymentsSyncState).toHaveBeenCalledWith(BIZ, {
      cursor: JSON.stringify({ cursor: "more", beginTime: "2026-09-22T12:00:00.000Z" }),
      error: null
    });
  });

  it("records insufficient_scopes on a 403 and does not advance synced_at", async () => {
    const c = conn();
    vi.mocked(listSquarePaymentsPage).mockRejectedValueOnce(
      new SquareOAuthError("request_failed", "INSUFFICIENT_SCOPES", 403, [
        { code: "INSUFFICIENT_SCOPES" }
      ])
    );
    const result = await syncSquarePaymentsForConnection(c, { now: NOW });
    expect(result).toEqual({ businessId: BIZ, outcome: "insufficient_scopes", payments: 0 });
    expect(updateSquarePaymentsSyncState).toHaveBeenCalledWith(BIZ, {
      error: "insufficient_scopes"
    });
  });

  it("records sync_failed on other errors, even if the state write fails", async () => {
    const c = conn();
    vi.mocked(listSquarePaymentsPage).mockRejectedValueOnce(new Error("square down"));
    vi.mocked(updateSquarePaymentsSyncState).mockRejectedValueOnce(new Error("db down"));
    const result = await syncSquarePaymentsForConnection(c, { now: NOW });
    expect(result.outcome).toBe("failed");
    expect(updateSquarePaymentsSyncState).toHaveBeenCalledWith(BIZ, { error: "sync_failed" });

    vi.mocked(listSquarePaymentsPage).mockRejectedValueOnce("string failure");
    const again = await syncSquarePaymentsForConnection(c, { now: NOW });
    expect(again.outcome).toBe("failed");
  });

  it("enriches POS buyer contact from the Square customer, cached per customer", async () => {
    const c = conn();
    vi.mocked(listSquarePaymentsPage).mockResolvedValueOnce({
      payments: [
        payment({ id: "P1", customerId: "C1" }),
        payment({ id: "P2", customerId: "C1" }),
        payment({ id: "P3", customerId: "C2", buyerEmail: "known@example.com" }),
        payment({ id: "P4" })
      ],
      cursor: null,
      conn: c
    });
    vi.mocked(getSquareCustomerContact).mockResolvedValueOnce({
      email: "liz@example.com",
      phone: "+14805550100",
      conn: c
    });
    vi.mocked(upsertSquarePayments).mockResolvedValueOnce(4);
    await syncSquarePaymentsForConnection(c, { now: NOW });
    expect(getSquareCustomerContact).toHaveBeenCalledTimes(1);
    const rows = vi.mocked(upsertSquarePayments).mock.calls[0][1];
    expect(rows[0]).toMatchObject({ buyerEmail: "liz@example.com", buyerPhone: "+14805550100" });
    expect(rows[1]).toMatchObject({ buyerEmail: "liz@example.com" });
    expect(rows[2]).toMatchObject({ buyerEmail: "known@example.com", buyerPhone: null });
  });

  it("a failed customer lookup leaves the payment unattributed, not failed", async () => {
    const c = conn();
    vi.mocked(listSquarePaymentsPage).mockResolvedValueOnce({
      payments: [payment({ customerId: "C1" })],
      cursor: null,
      conn: c
    });
    vi.mocked(getSquareCustomerContact).mockRejectedValueOnce(new Error("nope"));
    const result = await syncSquarePaymentsForConnection(c, { now: NOW });
    expect(result.outcome).toBe("synced");
    expect(vi.mocked(upsertSquarePayments).mock.calls[0][1][0]).toMatchObject({
      buyerEmail: null,
      buyerPhone: null
    });
  });

  it("caps customer lookups per run", async () => {
    const c = conn();
    const many = Array.from({ length: 105 }, (_, i) =>
      payment({ id: `P${i}`, customerId: `C${i}` })
    );
    vi.mocked(listSquarePaymentsPage).mockResolvedValueOnce({
      payments: many,
      cursor: null,
      conn: c
    });
    vi.mocked(getSquareCustomerContact).mockResolvedValue({
      email: null,
      phone: null,
      conn: c
    });
    vi.mocked(upsertSquarePayments).mockResolvedValueOnce(105);
    await syncSquarePaymentsForConnection(c, { now: NOW });
    expect(getSquareCustomerContact).toHaveBeenCalledTimes(100);
  });
});

describe("isInsufficientScopesError", () => {
  it("matches 403 and the INSUFFICIENT_SCOPES code only", () => {
    expect(isInsufficientScopesError(new Error("x"))).toBe(false);
    expect(
      isInsufficientScopesError(new SquareOAuthError("request_failed", "x", 403))
    ).toBe(true);
    expect(
      isInsufficientScopesError(
        new SquareOAuthError("request_failed", "x", 400, [{ code: "INSUFFICIENT_SCOPES" }])
      )
    ).toBe(true);
    expect(
      isInsufficientScopesError(
        new SquareOAuthError("request_failed", "x", 400, [{ code: "OTHER" }])
      )
    ).toBe(false);
    expect(isInsufficientScopesError(new SquareOAuthError("request_failed", "x"))).toBe(false);
  });
});

describe("runSquarePaymentsSync", () => {
  it("tallies every outcome across active connections", async () => {
    const a = conn({ business_id: "biz-a" });
    const b = conn({ business_id: "biz-b" });
    const c = conn({ business_id: "biz-c" });
    const d = conn({ business_id: "biz-d" });
    vi.mocked(listActiveSquareConnections).mockResolvedValueOnce([a, b, c, d]);
    vi.mocked(listSquarePaymentsPage)
      .mockResolvedValueOnce({ payments: [payment()], cursor: null, conn: a })
      .mockRejectedValueOnce(new SquareOAuthError("request_failed", "x", 403))
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValue({ payments: [], cursor: "more", conn: d });
    vi.mocked(upsertSquarePayments).mockResolvedValue(1);
    const result = await runSquarePaymentsSync({ now: NOW });
    expect(result).toEqual({
      connections: 4,
      synced: 1,
      partial: 1,
      insufficientScopes: 1,
      failed: 1,
      payments: 1 + 20
    });
  });

  it("defaults now and fetch when opts are omitted", async () => {
    const c = conn();
    vi.mocked(listSquarePaymentsPage).mockResolvedValueOnce({
      payments: [],
      cursor: null,
      conn: c
    });
    await expect(syncSquarePaymentsForConnection(c)).resolves.toMatchObject({
      outcome: "synced"
    });
    vi.mocked(listActiveSquareConnections).mockResolvedValueOnce([]);
    await expect(runSquarePaymentsSync()).resolves.toMatchObject({ connections: 0 });
  });

  it("handles an empty fleet", async () => {
    vi.mocked(listActiveSquareConnections).mockResolvedValueOnce([]);
    await expect(runSquarePaymentsSync({ now: NOW })).resolves.toEqual({
      connections: 0,
      synced: 0,
      partial: 0,
      insufficientScopes: 0,
      failed: 0,
      payments: 0
    });
  });
});

const FULL_PAYMENT = {
  id: "PAY1",
  status: "COMPLETED",
  source_type: "CARD",
  amount_money: { amount: 10000, currency: "USD" },
  created_at: "2026-12-20T18:00:00Z"
};

function paymentEvent(paymentBody: Record<string, unknown>) {
  return {
    type: "payment.updated",
    merchant_id: "M1",
    data: { object: { payment: paymentBody } }
  };
}

describe("webhook ledger writes", () => {
  it("records a POS payment for the sole merchant connection", async () => {
    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(null);
    vi.mocked(listSquareConnectionsByMerchant).mockResolvedValueOnce([conn()]);
    await expect(processSquareWebhook(paymentEvent(FULL_PAYMENT))).resolves.toBe("ok");
    expect(upsertSquarePayments).toHaveBeenCalledWith(BIZ, [
      expect.objectContaining({ id: "PAY1", buyerPhone: null })
    ]);
  });

  it("skips a POS payment when the merchant is shared or unknown", async () => {
    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(null);
    vi.mocked(listSquareConnectionsByMerchant).mockResolvedValueOnce([
      conn(),
      conn({ business_id: "biz-b" })
    ]);
    await expect(processSquareWebhook(paymentEvent(FULL_PAYMENT))).resolves.toBe("ok");
    expect(upsertSquarePayments).not.toHaveBeenCalled();

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(null);
    vi.mocked(listSquareConnectionsByMerchant).mockResolvedValueOnce([
      conn({ is_active: false }),
      conn({ accessToken: "" })
    ]);
    await expect(processSquareWebhook(paymentEvent(FULL_PAYMENT))).resolves.toBe("ok");
    expect(upsertSquarePayments).not.toHaveBeenCalled();
  });

  it("asks Square to retry when the ledger write fails", async () => {
    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(null);
    vi.mocked(listSquareConnectionsByMerchant).mockResolvedValueOnce([conn()]);
    vi.mocked(upsertSquarePayments).mockRejectedValueOnce(new Error("db down"));
    await expect(processSquareWebhook(paymentEvent(FULL_PAYMENT))).resolves.toBe("retry");
  });

  it("records checkout payments on ignore, fail, and fulfill paths", async () => {
    const row = { id: "chk-1", business_id: BIZ, status: "booked" };
    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(row as never);
    await expect(processSquareWebhook(paymentEvent(FULL_PAYMENT))).resolves.toBe("ok");
    expect(upsertSquarePayments).toHaveBeenCalledWith(BIZ, [
      expect.objectContaining({ id: "PAY1" })
    ]);

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce({
      ...row,
      status: "pending"
    } as never);
    await expect(
      processSquareWebhook(paymentEvent({ ...FULL_PAYMENT, status: "FAILED" }))
    ).resolves.toBe("ok");
    expect(setSquarePaymentStatus).toHaveBeenCalledWith("chk-1", "failed", {
      squarePaymentId: "PAY1"
    });

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce({
      ...row,
      status: "pending"
    } as never);
    vi.mocked(fulfillSquarePayment).mockResolvedValueOnce({ kind: "booked" } as never);
    await expect(processSquareWebhook(paymentEvent(FULL_PAYMENT))).resolves.toBe("ok");

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce({
      ...row,
      status: "pending"
    } as never);
    vi.mocked(fulfillSquarePayment).mockResolvedValueOnce({ kind: "retry" } as never);
    await expect(processSquareWebhook(paymentEvent(FULL_PAYMENT))).resolves.toBe("retry");
  });

  it("retry when the ledger write fails on ignore, fail, and fulfill paths", async () => {
    const row = { id: "chk-1", business_id: BIZ, status: "booked" };
    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(row as never);
    vi.mocked(upsertSquarePayments).mockRejectedValueOnce(new Error("db down"));
    await expect(processSquareWebhook(paymentEvent(FULL_PAYMENT))).resolves.toBe("retry");

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce({
      ...row,
      status: "pending"
    } as never);
    vi.mocked(upsertSquarePayments).mockRejectedValueOnce(new Error("db down"));
    await expect(
      processSquareWebhook(paymentEvent({ ...FULL_PAYMENT, status: "FAILED" }))
    ).resolves.toBe("retry");

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce({
      ...row,
      status: "pending"
    } as never);
    vi.mocked(fulfillSquarePayment).mockResolvedValueOnce({ kind: "booked" } as never);
    vi.mocked(upsertSquarePayments).mockRejectedValueOnce(new Error("db down"));
    await expect(processSquareWebhook(paymentEvent(FULL_PAYMENT))).resolves.toBe("retry");
  });

  it("refreshes the ledger from Square on a completed refund", async () => {
    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce({
      id: "chk-1",
      business_id: BIZ,
      status: "booked"
    } as never);
    vi.mocked(listSquareConnectionsByMerchant).mockResolvedValueOnce([
      conn({ business_id: "biz-other" }),
      conn()
    ]);
    vi.mocked(getSquarePayment).mockResolvedValueOnce({
      payment: payment({ refundedCents: 10000 }),
      conn: conn()
    });
    await expect(
      processSquareWebhook({
        type: "refund.updated",
        merchant_id: "M1",
        data: { object: { refund: { payment_id: "PAY1", status: "COMPLETED" } } }
      })
    ).resolves.toBe("ok");
    expect(setSquarePaymentStatus).toHaveBeenCalledWith("chk-1", "refunded", {
      squarePaymentId: "PAY1"
    });
    expect(upsertSquarePayments).toHaveBeenCalledWith(BIZ, [
      expect.objectContaining({ id: "PAY1", refundedCents: 10000 })
    ]);
  });

  it("refund without a checkout row uses the sole connection; shared skips", async () => {
    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(null);
    vi.mocked(listSquareConnectionsByMerchant).mockResolvedValueOnce([conn()]);
    vi.mocked(getSquarePayment).mockResolvedValueOnce({ payment: null, conn: conn() });
    await expect(
      processSquareWebhook({
        type: "refund.updated",
        merchant_id: "M1",
        data: { object: { refund: { payment_id: "PAY1", status: "COMPLETED" } } }
      })
    ).resolves.toBe("ok");
    expect(upsertSquarePayments).not.toHaveBeenCalled();

    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(null);
    vi.mocked(listSquareConnectionsByMerchant).mockResolvedValueOnce([
      conn(),
      conn({ business_id: "biz-b" })
    ]);
    await expect(
      processSquareWebhook({
        type: "refund.updated",
        merchant_id: "M1",
        data: { object: { refund: { payment_id: "PAY1", status: "COMPLETED" } } }
      })
    ).resolves.toBe("ok");
    expect(getSquarePayment).toHaveBeenCalledTimes(1);
  });

  it("refund ledger failure asks for a retry; incomplete refunds do nothing", async () => {
    vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(null);
    vi.mocked(listSquareConnectionsByMerchant).mockResolvedValueOnce([conn()]);
    vi.mocked(getSquarePayment).mockRejectedValueOnce(new Error("square down"));
    await expect(
      processSquareWebhook({
        type: "refund.updated",
        merchant_id: "M1",
        data: { object: { refund: { payment_id: "PAY1", status: "COMPLETED" } } }
      })
    ).resolves.toBe("retry");

    await expect(
      processSquareWebhook({
        type: "refund.updated",
        merchant_id: "M1",
        data: { object: { refund: { payment_id: "PAY1", status: "PENDING" } } }
      })
    ).resolves.toBe("ok");

    // Scope/not-found failures would fail every retry identically.
    for (const status of [403, 404]) {
      vi.mocked(findSquarePaymentForWebhook).mockResolvedValueOnce(null);
      vi.mocked(listSquareConnectionsByMerchant).mockResolvedValueOnce([conn()]);
      vi.mocked(getSquarePayment).mockRejectedValueOnce(
        new SquareOAuthError("request_failed", "x", status)
      );
      await expect(
        processSquareWebhook({
          type: "refund.updated",
          merchant_id: "M1",
          data: { object: { refund: { payment_id: "PAY1", status: "COMPLETED" } } }
        })
      ).resolves.toBe("ok");
    }
  });
});
