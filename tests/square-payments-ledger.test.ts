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
  parseCustomerIds,
  parseSquareCustomerContact,
  parseSquarePayment,
  parseSquarePaymentsList,
  type SquarePaymentRecord
} from "@/lib/square/payloads";
import {
  findSquareCustomerIds,
  getSquareCustomerContact,
  getSquarePayment,
  listSquarePaymentsPage
} from "@/lib/square/api";
import type { SquareConnectionRow } from "@/lib/db/square-connections";
import {
  filterSquarePaymentsToCheckoutMatches,
  listSquarePaymentOwnerBusinessIds,
  listSquarePaymentsNeedingBuyerContact,
  markSquarePaymentBuyerContactAttempted,
  updateSquarePaymentBuyerContact,
  upsertSquarePayments
} from "@/lib/db/square-payment-ledger";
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

describe("Square customer search", () => {
  it("parses every customer id, skipping malformed entries", () => {
    expect(
      parseCustomerIds({
        customers: [{ id: "C1" }, { id: "" }, { id: 7 }, null, "x", { id: "C2" }]
      })
    ).toEqual(["C1", "C2"]);
    expect(parseCustomerIds({ customers: "nope" })).toEqual([]);
    expect(parseCustomerIds(null)).toEqual([]);
    expect(parseCustomerIds("x")).toEqual([]);
    expect(parseCustomerIds({})).toEqual([]);
  });

  it("searches by each email and phone, deduping ids", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = vi.fn(async (_url: string, init?: { body?: string }) => {
      bodies.push(JSON.parse(init?.body ?? "{}"));
      return jsonResponse(200, {
        customers: bodies.length === 1 ? [{ id: "C1" }, { id: "C2" }] : [{ id: "C2" }]
      });
    });
    const found = await findSquareCustomerIds(
      conn(),
      { emails: ["liz@example.com"], phones: ["+14805550100"] },
      fetchImpl as never
    );
    expect(found.customerIds).toEqual(["C1", "C2"]);
    expect(bodies).toEqual([
      { query: { filter: { email_address: { exact: "liz@example.com" } } } },
      { query: { filter: { phone_number: { exact: "+14805550100" } } } }
    ]);

    const none = vi.fn(async () => jsonResponse(200, { customers: [] }));
    await expect(
      findSquareCustomerIds(conn(), { emails: [], phones: [] }, none as never)
    ).resolves.toMatchObject({ customerIds: [] });
    expect(none).not.toHaveBeenCalled();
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
    expect(url).toContain("location_id=LOC");

    const first = vi.fn(async () => jsonResponse(200, { payments: [] }));
    await listSquarePaymentsPage(conn(), { beginTime: "2026-09-22T00:00:00.000Z", cursor: null }, first);
    expect(String((first.mock.calls[0] as unknown[])[0])).not.toContain("cursor=");

    const unscoped = vi.fn(async () => jsonResponse(200, { payments: [] }));
    await listSquarePaymentsPage(
      conn({ locationId: "" }),
      { beginTime: "2026-09-22T00:00:00.000Z", cursor: null },
      unscoped
    );
    expect(String((unscoped.mock.calls[0] as unknown[])[0])).not.toContain("location_id=");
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
  for (const m of ["select", "eq", "in", "not", "is", "order", "limit", "update"]) {
    c[m] = vi.fn(() => c);
  }
  c.upsert = vi.fn(() => Promise.resolve(result));
  (c as { then: unknown }).then = (
    resolve: (v: Result) => unknown,
    reject: (e: unknown) => unknown
  ) => Promise.resolve(result).then(resolve, reject);
  return c as Record<string, ReturnType<typeof vi.fn>> & PromiseLike<Result>;
}

function mockDb(queue: Result[], rpcQueue: Result[] = []) {
  const remaining = [...queue];
  const rpcRemaining = [...rpcQueue];
  const chains: ReturnType<typeof chain>[] = [];
  const from = vi.fn(() => {
    const result = remaining.shift() ?? { data: null, error: { message: "no mock" } };
    const c = chain(result);
    chains.push(c);
    return c;
  });
  const rpc = vi.fn((..._args: unknown[]) =>
    Promise.resolve(rpcRemaining.shift() ?? { data: null, error: null })
  );
  return { from, chains, rpc };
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
  it("classifies checkout rows by payment id, then order id, else POS, via the RPC", async () => {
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
      }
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
    expect(db.rpc).toHaveBeenCalledTimes(1);
    expect(db.rpc.mock.calls[0][0]).toBe("upsert_square_payments");
    const arg = db.rpc.mock.calls[0][1] as {
      p_business_id: string;
      p_rows: Array<Record<string, unknown>>;
    };
    expect(arg.p_business_id).toBe(BIZ);
    expect(arg.p_rows.map((r) => r.booking_payment_id)).toEqual(["chk-1", "chk-2", null]);
    expect(arg.p_rows[0]).toMatchObject({
      square_payment_id: "PAY1",
      amount_cents: 10000,
      created_at_square: "2026-12-20T18:00:00Z",
      synced_at: "2026-12-21T00:00:00.000Z"
    });
    // No buyer_redacted in the payload: the RPC owns that column, so a
    // concurrent erasure can never be cleared by an in-flight sync.
    expect(arg.p_rows[0]).not.toHaveProperty("buyer_redacted");
    expect(arg.p_rows[0]).not.toHaveProperty("business_id");
  });

  it("passes buyer identity through for the RPC to merge atomically", async () => {
    // The stale-snapshot and concurrent-erasure merges live in the
    // upsert_square_payments SQL (covered by the worker-integration
    // itest); the wrapper contract is that identity fields ride along
    // untouched and the row count comes back.
    const db = mockDb([
      { data: [], error: null },
      { data: [], error: null }
    ]);
    const written = await upsertSquarePayments(
      BIZ,
      [
        {
          ...record({ customerId: "C1", buyerEmail: "liz@example.com" }),
          buyerPhone: "+14805550100"
        }
      ],
      db as never
    );
    expect(written).toBe(1);
    const arg = db.rpc.mock.calls[0][1] as { p_rows: Array<Record<string, unknown>> };
    expect(arg.p_rows[0]).toMatchObject({
      customer_id: "C1",
      buyer_email: "liz@example.com",
      buyer_phone: "+14805550100"
    });
  });

  it("skips the order read when no payment has an order, and no-ops on empty", async () => {
    const db = mockDb([{ data: null, error: null }]);
    await expect(upsertSquarePayments(BIZ, [], db as never)).resolves.toBe(0);
    expect(db.from).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
    await upsertSquarePayments(
      BIZ,
      [{ ...record({ orderId: null }), buyerPhone: null }],
      db as never
    );
    // Payment-id match read only: no order read, no existing-row read.
    expect(db.from).toHaveBeenCalledTimes(1);
    expect(db.rpc).toHaveBeenCalledTimes(1);
  });

  it("throws on match and RPC failures; defaults the client", async () => {
    const matchFail = mockDb([{ data: null, error: { message: "match down" } }]);
    await expect(
      upsertSquarePayments(BIZ, [{ ...record(), buyerPhone: null }], matchFail as never)
    ).rejects.toThrow("upsertSquarePayments matches: match down");

    const rpcFail = mockDb(
      [
        { data: [], error: null },
        { data: [], error: null }
      ],
      [{ data: null, error: { message: "rpc down" } }]
    );
    await expect(
      upsertSquarePayments(BIZ, [{ ...record(), buyerPhone: null }], rpcFail as never)
    ).rejects.toThrow("upsertSquarePayments: rpc down");

    const db = mockDb([
      { data: [], error: null },
      { data: [], error: null }
    ]);
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await expect(
      upsertSquarePayments(BIZ, [{ ...record(), buyerPhone: null }])
    ).resolves.toBe(1);
  });
});

describe("ledger helpers", () => {
  it("filters to checkout-matched payments only", async () => {
    const db = mockDb([
      {
        data: [{ id: "chk-1", square_payment_id: "PAY1", square_order_id: null }],
        error: null
      },
      {
        data: [{ id: "chk-2", square_payment_id: null, square_order_id: "ORD2" }],
        error: null
      }
    ]);
    const kept = await filterSquarePaymentsToCheckoutMatches(
      BIZ,
      [
        { ...record(), buyerPhone: null },
        { ...record({ id: "PAY2", orderId: "ORD2" }), buyerPhone: null },
        { ...record({ id: "PAY3", orderId: "ORD3" }), buyerPhone: null },
        { ...record({ id: "PAY4", orderId: null }), buyerPhone: null }
      ],
      db as never
    );
    expect(kept.map((p) => p.id)).toEqual(["PAY1", "PAY2"]);

    const empty = mockDb([]);
    await expect(filterSquarePaymentsToCheckoutMatches(BIZ, [], empty as never)).resolves.toEqual(
      []
    );
    expect(empty.from).not.toHaveBeenCalled();

    const def = mockDb([{ data: [], error: null }]);
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(def as never);
    await expect(
      filterSquarePaymentsToCheckoutMatches(BIZ, [
        { ...record({ orderId: null }), buyerPhone: null }
      ])
    ).resolves.toEqual([]);
  });

  it("lists distinct owner businesses for a payment", async () => {
    const db = mockDb([
      {
        data: [{ business_id: "biz-a" }, { business_id: "biz-a" }, { business_id: "biz-b" }],
        error: null
      }
    ]);
    await expect(listSquarePaymentOwnerBusinessIds("PAY1", db as never)).resolves.toEqual([
      "biz-a",
      "biz-b"
    ]);
    expect(db.chains[0].eq).toHaveBeenCalledWith("square_payment_id", "PAY1");

    const none = mockDb([{ data: null, error: null }]);
    await expect(listSquarePaymentOwnerBusinessIds("PAY9", none as never)).resolves.toEqual([]);

    const fail = mockDb([{ data: null, error: { message: "owners down" } }]);
    await expect(listSquarePaymentOwnerBusinessIds("PAY1", fail as never)).rejects.toThrow(
      "listSquarePaymentOwnerBusinessIds: owners down"
    );

    const def = mockDb([{ data: [], error: null }]);
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(def as never);
    await expect(listSquarePaymentOwnerBusinessIds("PAY1")).resolves.toEqual([]);
  });

  it("lists rows needing buyer contact, never-attempted first, capped", async () => {
    const db = mockDb([
      {
        data: [
          { square_payment_id: "PAY2", customer_id: "C2" },
          { square_payment_id: "PAY1", customer_id: "C1" }
        ],
        error: null
      }
    ]);
    await expect(listSquarePaymentsNeedingBuyerContact(BIZ, 50, db as never)).resolves.toEqual([
      { squarePaymentId: "PAY2", customerId: "C2" },
      { squarePaymentId: "PAY1", customerId: "C1" }
    ]);
    expect(db.chains[0].eq).toHaveBeenCalledWith("buyer_redacted", false);
    expect(db.chains[0].not).toHaveBeenCalledWith("customer_id", "is", null);
    expect(db.chains[0].is).toHaveBeenCalledWith("buyer_email", null);
    expect(db.chains[0].is).toHaveBeenCalledWith("buyer_phone", null);
    // Unresolved rows rotate behind never-attempted ones instead of
    // starving older rows; retries go oldest-attempt first.
    expect(db.chains[0].order).toHaveBeenCalledWith("buyer_contact_attempted_at", {
      ascending: true,
      nullsFirst: true
    });
    expect(db.chains[0].order).toHaveBeenCalledWith("created_at_square", {
      ascending: false
    });
    expect(db.chains[0].limit).toHaveBeenCalledWith(50);

    const none = mockDb([{ data: null, error: null }]);
    await expect(listSquarePaymentsNeedingBuyerContact(BIZ, 5, none as never)).resolves.toEqual(
      []
    );

    const fail = mockDb([{ data: null, error: { message: "backlog down" } }]);
    await expect(listSquarePaymentsNeedingBuyerContact(BIZ, 5, fail as never)).rejects.toThrow(
      "listSquarePaymentsNeedingBuyerContact: backlog down"
    );

    const def = mockDb([{ data: [], error: null }]);
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(def as never);
    await expect(listSquarePaymentsNeedingBuyerContact(BIZ, 5)).resolves.toEqual([]);
  });

  it("fills buyer contact only on a still-unredacted, still-empty row", async () => {
    const db = mockDb([{ data: [{ id: "row-1" }], error: null }]);
    await expect(
      updateSquarePaymentBuyerContact(
        BIZ,
        "PAY1",
        { email: "liz@example.com", phone: "+14805550100" },
        db as never
      )
    ).resolves.toBe(true);
    expect(db.chains[0].update).toHaveBeenCalledWith({
      buyer_email: "liz@example.com",
      buyer_phone: "+14805550100"
    });
    expect(db.chains[0].eq).toHaveBeenCalledWith("buyer_redacted", false);
    expect(db.chains[0].is).toHaveBeenCalledWith("buyer_email", null);
    expect(db.chains[0].is).toHaveBeenCalledWith("buyer_phone", null);

    const raced = mockDb([{ data: [], error: null }]);
    await expect(
      updateSquarePaymentBuyerContact(BIZ, "PAY1", { email: null, phone: null }, raced as never)
    ).resolves.toBe(false);

    const nullData = mockDb([{ data: null, error: null }]);
    await expect(
      updateSquarePaymentBuyerContact(BIZ, "PAY1", { email: null, phone: null }, nullData as never)
    ).resolves.toBe(false);

    const fail = mockDb([{ data: null, error: { message: "fill down" } }]);
    await expect(
      updateSquarePaymentBuyerContact(BIZ, "PAY1", { email: null, phone: null }, fail as never)
    ).rejects.toThrow("updateSquarePaymentBuyerContact: fill down");

    const def = mockDb([{ data: [{ id: "row-1" }], error: null }]);
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(def as never);
    await expect(
      updateSquarePaymentBuyerContact(BIZ, "PAY1", { email: "a@b.co", phone: null })
    ).resolves.toBe(true);
  });

  it("stamps the buyer-contact attempt only on a still-unredacted, still-empty row", async () => {
    const now = new Date("2026-12-22T12:00:00Z");
    const db = mockDb([{ data: [{ id: "row-1" }], error: null }]);
    await expect(
      markSquarePaymentBuyerContactAttempted(BIZ, "PAY1", now, db as never)
    ).resolves.toBe(true);
    expect(db.chains[0].update).toHaveBeenCalledWith({
      buyer_contact_attempted_at: "2026-12-22T12:00:00.000Z"
    });
    expect(db.chains[0].eq).toHaveBeenCalledWith("business_id", BIZ);
    expect(db.chains[0].eq).toHaveBeenCalledWith("square_payment_id", "PAY1");
    expect(db.chains[0].eq).toHaveBeenCalledWith("buyer_redacted", false);
    expect(db.chains[0].is).toHaveBeenCalledWith("buyer_email", null);
    expect(db.chains[0].is).toHaveBeenCalledWith("buyer_phone", null);

    const raced = mockDb([{ data: [], error: null }]);
    await expect(
      markSquarePaymentBuyerContactAttempted(BIZ, "PAY1", now, raced as never)
    ).resolves.toBe(false);

    const nullData = mockDb([{ data: null, error: null }]);
    await expect(
      markSquarePaymentBuyerContactAttempted(BIZ, "PAY1", now, nullData as never)
    ).resolves.toBe(false);

    const fail = mockDb([{ data: null, error: { message: "stamp down" } }]);
    await expect(
      markSquarePaymentBuyerContactAttempted(BIZ, "PAY1", now, fail as never)
    ).rejects.toThrow("markSquarePaymentBuyerContactAttempted: stamp down");

    const def = mockDb([{ data: [{ id: "row-1" }], error: null }]);
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(def as never);
    await expect(markSquarePaymentBuyerContactAttempted(BIZ, "PAY1")).resolves.toBe(true);
  });
});
