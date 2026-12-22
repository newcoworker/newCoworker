/**
 * Square payment ledger: payload parsing, the payments API calls, and
 * the upsert that classifies online checkout versus in-person rows.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/square-connections", () => ({
  updateSquareTokens: vi.fn(async () => undefined),
  markSquareNeedsReauth: vi.fn(async () => undefined)
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import {
  parseSquareCustomerContact,
  parseSquarePayment,
  parseSquarePaymentsList,
  type SquarePaymentRecord
} from "@/lib/square/payloads";
import {
  getSquareCustomerContact,
  getSquarePayment,
  listSquarePaymentsPage
} from "@/lib/square/api";
import type { SquareConnectionRow } from "@/lib/db/square-connections";
import { upsertSquarePayments } from "@/lib/db/square-payment-ledger";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

const BIZ = "11111111-1111-4111-8111-111111111111";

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

function jsonResponse(status: number, body: unknown): Response {
  const text = body === undefined ? "" : JSON.stringify(body);
  return { status, text: async () => text } as Response;
}

const RAW_PAYMENT = {
  id: "PAY1",
  order_id: "ORD1",
  location_id: "LOC",
  status: "COMPLETED",
  source_type: "CARD",
  amount_money: { amount: 10000, currency: "usd" },
  tip_money: { amount: 1500, currency: "USD" },
  refunded_money: { amount: 2000, currency: "USD" },
  customer_id: "CUST1",
  buyer_email_address: " Liz@Example.com ",
  created_at: "2026-12-20T18:00:00Z",
  updated_at: "2026-12-20T19:00:00Z"
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("parseSquarePayment", () => {
  it("reduces a full Payment object to ledger fields", () => {
    expect(parseSquarePayment(RAW_PAYMENT)).toEqual({
      id: "PAY1",
      orderId: "ORD1",
      locationId: "LOC",
      status: "COMPLETED",
      sourceType: "CARD",
      amountCents: 10000,
      tipCents: 1500,
      refundedCents: 2000,
      currency: "USD",
      customerId: "CUST1",
      buyerEmail: "liz@example.com",
      createdAt: "2026-12-20T18:00:00Z",
      updatedAt: "2026-12-20T19:00:00Z"
    });
  });

  it("defaults money and currency, and rejects unkeyable rows", () => {
    expect(
      parseSquarePayment({
        id: "P2",
        status: "PENDING",
        created_at: "2026-12-20T18:00:00Z",
        amount_money: { amount: -5 },
        tip_money: "nope",
        refunded_money: { amount: 1.5, currency: "eur" }
      })
    ).toMatchObject({
      amountCents: 0,
      tipCents: 0,
      refundedCents: 0,
      currency: "EUR",
      orderId: null,
      buyerEmail: null,
      updatedAt: null
    });
    expect(
      parseSquarePayment({ id: "P3", status: "COMPLETED", created_at: "2026-12-20T18:00:00Z" })
    ).toMatchObject({ currency: "USD", amountCents: 0 });
    expect(parseSquarePayment(null)).toBeNull();
    expect(parseSquarePayment("x")).toBeNull();
    expect(parseSquarePayment({ status: "COMPLETED", created_at: "2026-12-20T18:00:00Z" })).toBeNull();
    expect(parseSquarePayment({ id: "P", created_at: "2026-12-20T18:00:00Z" })).toBeNull();
    expect(parseSquarePayment({ id: "P", status: "COMPLETED" })).toBeNull();
    expect(
      parseSquarePayment({ id: "P", status: "COMPLETED", created_at: "not-a-date" })
    ).toBeNull();
  });

  it("parses a list page, dropping unparseable payments", () => {
    expect(parseSquarePaymentsList({ payments: [RAW_PAYMENT, { id: 1 }], cursor: "next" })).toEqual({
      payments: [parseSquarePayment(RAW_PAYMENT)],
      cursor: "next"
    });
    expect(parseSquarePaymentsList({ payments: "nope", cursor: "" })).toEqual({
      payments: [],
      cursor: null
    });
    expect(parseSquarePaymentsList(null)).toEqual({ payments: [], cursor: null });
    expect(parseSquarePaymentsList({})).toEqual({ payments: [], cursor: null });
  });
});

describe("Square customer contact parsing", () => {
  it("normalizes phones to E.164", () => {
    const phoneOf = (phone_number: string | null) =>
      parseSquareCustomerContact({ customer: { phone_number } }).phone;
    expect(phoneOf(null)).toBeNull();
    expect(phoneOf("+1 (480) 555-0100")).toBe("+14805550100");
    expect(phoneOf("+44 20 7946 0958")).toBe("+442079460958");
    expect(phoneOf("+123")).toBeNull();
    expect(phoneOf("(480) 555-0100")).toBe("+14805550100");
    expect(phoneOf("1-480-555-0100")).toBe("+14805550100");
    expect(phoneOf("555-0100")).toBeNull();
    expect(phoneOf("23456789012")).toBeNull();
  });

  it("reads email and phone off a customer object", () => {
    expect(
      parseSquareCustomerContact({
        customer: { email_address: " Liz@Example.com", phone_number: "4805550100" }
      })
    ).toEqual({ email: "liz@example.com", phone: "+14805550100" });
    expect(parseSquareCustomerContact({ customer: {} })).toEqual({ email: null, phone: null });
    expect(parseSquareCustomerContact({ customer: null })).toEqual({ email: null, phone: null });
    expect(parseSquareCustomerContact(null)).toEqual({ email: null, phone: null });
  });
});

describe("Square payments API calls", () => {
  it("lists a page with begin_time and cursor", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { payments: [RAW_PAYMENT], cursor: "c2" })
    );
    const page = await listSquarePaymentsPage(
      conn(),
      { beginTime: "2026-09-22T00:00:00.000Z", cursor: "c1" },
      fetchImpl
    );
    expect(page.payments).toHaveLength(1);
    expect(page.cursor).toBe("c2");
    const url = String((fetchImpl.mock.calls[0] as unknown[])[0]);
    expect(url).toContain("/v2/payments?");
    expect(url).toContain("begin_time=2026-09-22T00%3A00%3A00.000Z");
    expect(url).toContain("sort_order=ASC");
    expect(url).toContain("cursor=c1");

    const first = vi.fn(async () => jsonResponse(200, { payments: [] }));
    await listSquarePaymentsPage(conn(), { beginTime: "2026-09-22T00:00:00.000Z", cursor: null }, first);
    expect(String((first.mock.calls[0] as unknown[])[0])).not.toContain("cursor=");
  });

  it("surfaces a 403 with its Square error entries", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(403, {
        errors: [{ category: "AUTHENTICATION_ERROR", code: "INSUFFICIENT_SCOPES" }]
      })
    );
    await expect(
      listSquarePaymentsPage(conn(), { beginTime: "2026-09-22T00:00:00.000Z", cursor: null }, fetchImpl)
    ).rejects.toMatchObject({
      status: 403,
      squareErrors: [{ category: "AUTHENTICATION_ERROR", code: "INSUFFICIENT_SCOPES" }]
    });
  });

  it("reads one payment and one customer contact", async () => {
    const paymentFetch = vi.fn(async () => jsonResponse(200, { payment: RAW_PAYMENT }));
    const got = await getSquarePayment(conn(), "PAY 1", paymentFetch);
    expect(got.payment?.id).toBe("PAY1");
    expect(String((paymentFetch.mock.calls[0] as unknown[])[0])).toContain("/v2/payments/PAY%201");

    const emptyFetch = vi.fn(async () => jsonResponse(200, undefined));
    await expect(getSquarePayment(conn(), "PAY1", emptyFetch)).resolves.toMatchObject({
      payment: null
    });

    const customerFetch = vi.fn(async () =>
      jsonResponse(200, {
        customer: { email_address: "liz@example.com", phone_number: "+14805550100" }
      })
    );
    await expect(getSquareCustomerContact(conn(), "CUST1", customerFetch)).resolves.toMatchObject({
      email: "liz@example.com",
      phone: "+14805550100"
    });
    expect(String((customerFetch.mock.calls[0] as unknown[])[0])).toContain("/v2/customers/CUST1");
  });
});

type Result = { data: unknown; error: unknown };

function chain(result: Result) {
  const c: Record<string, unknown> = {};
  for (const m of ["select", "eq", "in"]) c[m] = vi.fn(() => c);
  c.upsert = vi.fn(() => Promise.resolve(result));
  (c as { then: unknown }).then = (
    resolve: (v: Result) => unknown,
    reject: (e: unknown) => unknown
  ) => Promise.resolve(result).then(resolve, reject);
  return c as Record<string, ReturnType<typeof vi.fn>> & PromiseLike<Result>;
}

function mockDb(queue: Result[]) {
  const remaining = [...queue];
  const chains: ReturnType<typeof chain>[] = [];
  const from = vi.fn(() => {
    const result = remaining.shift() ?? { data: null, error: { message: "no mock" } };
    const c = chain(result);
    chains.push(c);
    return c;
  });
  return { from, chains };
}

function record(over: Partial<SquarePaymentRecord> = {}): SquarePaymentRecord {
  return {
    id: "PAY1",
    orderId: "ORD1",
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

describe("upsertSquarePayments", () => {
  it("classifies checkout rows by payment id, then order id, else POS", async () => {
    const db = mockDb([
      // checkout matches by square_payment_id
      {
        data: [
          { id: "chk-1", square_payment_id: "PAY1", square_order_id: "ORD1" },
          { id: "chk-x", square_payment_id: "PAY9", square_order_id: null }
        ],
        error: null
      },
      // checkout matches by square_order_id
      {
        data: [{ id: "chk-2", square_payment_id: null, square_order_id: "ORD2" }],
        error: null
      },
      // existing ledger rows
      { data: [], error: null },
      // upsert
      { data: null, error: null }
    ]);
    const written = await upsertSquarePayments(
      BIZ,
      [
        { ...record(), buyerPhone: null },
        { ...record({ id: "PAY2", orderId: "ORD2" }), buyerPhone: "+14805550100" },
        { ...record({ id: "PAY3", orderId: null }), buyerPhone: null }
      ],
      db as never,
      new Date("2026-12-21T00:00:00Z")
    );
    expect(written).toBe(3);
    const upsertArg = db.chains[3].upsert.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(upsertArg.map((r) => r.booking_payment_id)).toEqual(["chk-1", "chk-2", null]);
    expect(db.chains[3].upsert.mock.calls[0][1]).toEqual({
      onConflict: "business_id,square_payment_id"
    });
    expect(upsertArg[0]).toMatchObject({
      business_id: BIZ,
      square_payment_id: "PAY1",
      amount_cents: 10000,
      created_at_square: "2026-12-20T18:00:00Z",
      synced_at: "2026-12-21T00:00:00.000Z"
    });
  });

  it("preserves resolved contact channels and classification on re-upsert", async () => {
    const db = mockDb([
      { data: [], error: null },
      { data: [], error: null },
      {
        data: [
          {
            square_payment_id: "PAY1",
            buyer_email: "liz@example.com",
            buyer_phone: "+14805550100",
            buyer_redacted: false,
            booking_payment_id: "chk-9"
          }
        ],
        error: null
      },
      { data: null, error: null }
    ]);
    await upsertSquarePayments(BIZ, [{ ...record(), buyerPhone: null }], db as never);
    const row = (db.chains[3].upsert.mock.calls[0][0] as Array<Record<string, unknown>>)[0];
    expect(row).toMatchObject({
      buyer_email: "liz@example.com",
      buyer_phone: "+14805550100",
      booking_payment_id: "chk-9"
    });
  });

  it("never re-populates a redacted buyer identity", async () => {
    const db = mockDb([
      { data: [], error: null },
      { data: [], error: null },
      {
        data: [
          {
            square_payment_id: "PAY1",
            buyer_email: null,
            buyer_phone: null,
            buyer_redacted: true,
            booking_payment_id: null
          }
        ],
        error: null
      },
      { data: null, error: null }
    ]);
    await upsertSquarePayments(
      BIZ,
      [
        {
          ...record({ customerId: "C1", buyerEmail: "liz@example.com" }),
          buyerPhone: "+14805550100"
        }
      ],
      db as never
    );
    const row = (db.chains[3].upsert.mock.calls[0][0] as Array<Record<string, unknown>>)[0];
    expect(row).toMatchObject({
      buyer_email: null,
      buyer_phone: null,
      customer_id: null,
      buyer_redacted: true
    });
  });

  it("skips the order read when no payment has an order, and no-ops on empty", async () => {
    const db = mockDb([
      { data: null, error: null },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    await expect(upsertSquarePayments(BIZ, [], db as never)).resolves.toBe(0);
    expect(db.from).not.toHaveBeenCalled();
    await upsertSquarePayments(
      BIZ,
      [{ ...record({ orderId: null }), buyerPhone: null }],
      db as never
    );
    // payment-id match read, existing read, upsert: no order read.
    expect(db.from).toHaveBeenCalledTimes(3);
  });

  it("throws on match, existing, and upsert failures; defaults the client", async () => {
    const matchFail = mockDb([{ data: null, error: { message: "match down" } }]);
    await expect(
      upsertSquarePayments(BIZ, [{ ...record(), buyerPhone: null }], matchFail as never)
    ).rejects.toThrow("upsertSquarePayments matches: match down");

    const existingFail = mockDb([
      { data: [], error: null },
      { data: [], error: null },
      { data: null, error: { message: "existing down" } }
    ]);
    await expect(
      upsertSquarePayments(BIZ, [{ ...record(), buyerPhone: null }], existingFail as never)
    ).rejects.toThrow("upsertSquarePayments existing: existing down");

    const upsertFail = mockDb([
      { data: [], error: null },
      { data: [], error: null },
      { data: [], error: null },
      { data: null, error: { message: "upsert down" } }
    ]);
    await expect(
      upsertSquarePayments(BIZ, [{ ...record(), buyerPhone: null }], upsertFail as never)
    ).rejects.toThrow("upsertSquarePayments: upsert down");

    const db = mockDb([
      { data: [], error: null },
      { data: [], error: null },
      { data: [], error: null },
      { data: null, error: null }
    ]);
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await expect(
      upsertSquarePayments(BIZ, [{ ...record(), buyerPhone: null }])
    ).resolves.toBe(1);
  });
});
