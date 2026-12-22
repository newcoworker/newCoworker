/**
 * Square revenue card: builder math (gross/refunds/net, channel split,
 * deposits, per-currency), campaign/tag attribution, the hidden-without-
 * Square rule, the reconnect hint, CSV, and card rendering.
 */
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Pin CENTRAL residency mode, like the deals tests: contacts route
// through the residency layer and the VPS branch is covered elsewhere.
vi.mock("@/lib/residency/read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/residency/read")>();
  return { ...actual, isVpsReadMode: vi.fn(async () => false) };
});
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import {
  buildSquareRevenueOverview,
  getSquareRevenueOverview
} from "@/lib/analytics/square-revenue";

type RevenuePaymentRow = Parameters<typeof buildSquareRevenueOverview>[0]["payments"][number];
import { squareRevenueCsv } from "@/lib/analytics/export";
import { SquareRevenueCard } from "@/components/dashboard/SquareRevenueCard";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

const BIZ = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-21T12:00:00Z");

function payment(over: Partial<RevenuePaymentRow> = {}): RevenuePaymentRow {
  return {
    square_payment_id: "PAY1",
    status: "COMPLETED",
    amount_cents: 10000,
    tip_cents: 0,
    refunded_cents: 0,
    currency: "USD",
    buyer_email: null,
    buyer_phone: null,
    booking_payment_id: null,
    created_at_square: "2026-12-20T18:00:00Z",
    ...over
  };
}

const CONNECTION = {
  payments_synced_at: "2026-12-21T11:17:00.000Z",
  payments_sync_error: null,
  needs_reauth: false
};

function build(over: Partial<Parameters<typeof buildSquareRevenueOverview>[0]> = {}) {
  return buildSquareRevenueOverview({
    payments: [],
    checkouts: [],
    bookings: [],
    contacts: [],
    connection: CONNECTION,
    now: NOW,
    windowDays: 30,
    clipped: false,
    ...over
  });
}

describe("buildSquareRevenueOverview", () => {
  it("splits online, in-person, and deposits with gross, refunds, net", () => {
    const view = build({
      payments: [
        // Online full checkout, tipped, partly refunded.
        payment({
          square_payment_id: "ON1",
          booking_payment_id: "chk-1",
          amount_cents: 10000,
          tip_cents: 1000,
          refunded_cents: 2000
        }),
        // Online deposit.
        payment({ square_payment_id: "ON2", booking_payment_id: "chk-2", amount_cents: 5000 }),
        // In-person POS.
        payment({ square_payment_id: "POS1", amount_cents: 8000, refunded_cents: 8000 }),
        // Not completed and out of window: excluded.
        payment({ square_payment_id: "PEND", status: "PENDING", amount_cents: 99900 }),
        payment({
          square_payment_id: "OLD",
          amount_cents: 99900,
          created_at_square: "2026-10-01T00:00:00Z"
        }),
        payment({
          square_payment_id: "FUTURE",
          amount_cents: 99900,
          created_at_square: "2026-12-22T00:00:00Z"
        }),
        payment({ square_payment_id: "BAD", created_at_square: "not-a-date" })
      ],
      checkouts: [
        { id: "chk-1", kind: "full", booked_event_id: "evt-1" },
        { id: "chk-2", kind: "deposit", booked_event_id: "evt-2" }
      ]
    });
    expect(view.paymentCount).toBe(3);
    expect(view.currencies).toEqual([
      {
        currency: "USD",
        payments: 3,
        grossCents: 24000,
        tipCents: 1000,
        refundedCents: 10000,
        netCents: 14000,
        online: { payments: 2, grossCents: 16000, refundedCents: 2000, netCents: 14000 },
        inPerson: { payments: 1, grossCents: 8000, refundedCents: 8000, netCents: 0 },
        deposits: { payments: 1, grossCents: 5000, refundedCents: 0, netCents: 5000 }
      }
    ]);
    expect(view.hasConnection).toBe(true);
    expect(view.lastSyncedAt).toBe("2026-12-21T11:17:00.000Z");
    expect(view.needsReconnect).toBe(false);
  });

  it("keeps currencies separate and sorts by gross", () => {
    const view = build({
      payments: [
        payment({ square_payment_id: "A", currency: "eur", amount_cents: 100 }),
        payment({ square_payment_id: "B", currency: "USD", amount_cents: 500 }),
        payment({ square_payment_id: "C", currency: " ", amount_cents: 50 }),
        payment({ square_payment_id: "D", currency: "CAD", amount_cents: 550 })
      ]
    });
    expect(view.currencies.map((c) => c.currency)).toEqual(["CAD", "USD", "EUR"]);
    expect(view.currencies[0].grossCents).toBe(550);
  });

  it("attributes checkout payments through the booked event to ref and tags", () => {
    const view = build({
      payments: [
        payment({ square_payment_id: "ON1", booking_payment_id: "chk-1", amount_cents: 10000 })
      ],
      checkouts: [{ id: "chk-1", kind: "full", booked_event_id: "evt-1" }],
      bookings: [
        {
          event_id: "evt-1",
          attendee_key: "phone:+14805550100",
          attendee_email: "liz@example.com",
          booking_ref: "fall-promo",
          start_at: "2026-12-20T17:00:00Z"
        }
      ],
      contacts: [
        {
          customer_e164: "+14805550100",
          alias_e164s: ["+14805550101"],
          email: "liz@example.com",
          tags: ["VIP", "vip", " Fall "]
        }
      ]
    });
    expect(view.byRef).toEqual([
      {
        label: "fall-promo",
        currency: "USD",
        payments: 1,
        grossCents: 10000,
        refundedCents: 0,
        netCents: 10000
      }
    ]);
    expect(view.byTag.map((r) => r.label).sort()).toEqual(["Fall", "VIP"]);
    expect(view.unattributed).toEqual([]);
  });

  it("matches POS payments to the latest nearby booking by email or phone", () => {
    const view = build({
      payments: [
        payment({
          square_payment_id: "POS1",
          buyer_email: "Liz@Example.com",
          amount_cents: 8000,
          created_at_square: "2026-12-20T18:00:00Z"
        }),
        payment({
          square_payment_id: "POS2",
          buyer_phone: "+14805550101",
          amount_cents: 6000,
          created_at_square: "2026-12-20T18:00:00Z"
        })
      ],
      bookings: [
        {
          event_id: null,
          attendee_key: "email:other@example.com",
          attendee_email: null,
          booking_ref: "no-event",
          start_at: "2026-12-20T17:00:00Z"
        },
        {
          event_id: "evt-new",
          attendee_key: "phone:+14805550101",
          attendee_email: "liz@example.com",
          booking_ref: "new-ref",
          start_at: "2026-12-20T17:00:00Z"
        },
        {
          event_id: "evt-old",
          attendee_key: "email:liz@example.com",
          attendee_email: null,
          booking_ref: "old-ref",
          start_at: "2026-11-01T17:00:00Z"
        },
        {
          // Too far before the payment to credit.
          event_id: "evt-ancient",
          attendee_key: "phone:+14805550101",
          attendee_email: null,
          booking_ref: "ancient-ref",
          start_at: "2026-08-01T17:00:00Z"
        },
        {
          // More than a day after the payment.
          event_id: "evt-future",
          attendee_key: "email:liz@example.com",
          attendee_email: null,
          booking_ref: "future-ref",
          start_at: "2026-12-25T17:00:00Z"
        }
      ],
      contacts: [
        {
          customer_e164: "+14805550100",
          alias_e164s: ["+14805550101"],
          email: "liz@example.com",
          tags: ["Regular"]
        }
      ]
    });
    expect(view.byRef).toEqual([
      {
        label: "new-ref",
        currency: "USD",
        payments: 2,
        grossCents: 14000,
        refundedCents: 0,
        netCents: 14000
      }
    ]);
    expect(view.byTag).toEqual([
      {
        label: "Regular",
        currency: "USD",
        payments: 2,
        grossCents: 14000,
        refundedCents: 0,
        netCents: 14000
      }
    ]);
  });

  it("matches a POS payment from an alias phone to the primary-number booking", () => {
    const view = build({
      payments: [
        payment({
          square_payment_id: "POS1",
          // Alias number: the booking carries the primary.
          buyer_phone: "+14805550199",
          amount_cents: 8000,
          created_at_square: "2026-12-20T18:00:00Z"
        })
      ],
      bookings: [
        {
          event_id: "evt-1",
          attendee_key: "phone:+14805550100",
          attendee_email: null,
          booking_ref: "alias-ref",
          start_at: "2026-12-20T17:00:00Z"
        }
      ],
      contacts: [
        {
          customer_e164: "+14805550100",
          alias_e164s: ["+14805550199"],
          email: null,
          tags: ["Regular"]
        }
      ]
    });
    expect(view.byRef.map((r) => r.label)).toEqual(["alias-ref"]);
    expect(view.byTag.map((r) => r.label)).toEqual(["Regular"]);
    expect(view.unattributed).toEqual([]);
  });

  it("falls back to the contact directly, then to unattributed", () => {
    const view = build({
      payments: [
        payment({ square_payment_id: "POS1", buyer_email: "liz@example.com", amount_cents: 3000 }),
        payment({ square_payment_id: "POS2", amount_cents: 2000, refunded_cents: 500 })
      ],
      contacts: [
        {
          customer_e164: "+14805550100",
          alias_e164s: null,
          email: "liz@example.com",
          tags: ["Regular"]
        },
        {
          customer_e164: "+14805550102",
          alias_e164s: null,
          email: null,
          tags: null
        }
      ]
    });
    expect(view.byTag.map((r) => r.label)).toEqual(["Regular"]);
    expect(view.byRef).toEqual([
      {
        label: "Unattributed",
        currency: "USD",
        payments: 2,
        grossCents: 5000,
        refundedCents: 500,
        netCents: 4500
      }
    ]);
    expect(view.unattributed).toEqual([
      {
        label: "Unattributed",
        currency: "USD",
        payments: 1,
        grossCents: 2000,
        refundedCents: 500,
        netCents: 1500
      }
    ]);
  });

  it("flags the reconnect hint on insufficient scopes or needs_reauth", () => {
    expect(
      build({
        connection: { ...CONNECTION, payments_sync_error: "insufficient_scopes" }
      }).needsReconnect
    ).toBe(true);
    expect(build({ connection: { ...CONNECTION, needs_reauth: true } }).needsReconnect).toBe(
      true
    );
    expect(
      build({ connection: { ...CONNECTION, payments_sync_error: "sync_failed" } }).needsReconnect
    ).toBe(false);
    const noConnection = build({ connection: null });
    expect(noConnection.hasConnection).toBe(false);
    expect(noConnection.lastSyncedAt).toBeNull();
    expect(noConnection.needsReconnect).toBe(false);
  });

  it("caps tag rows at the top 15 by net", () => {
    const contacts = Array.from({ length: 20 }, (_, i) => ({
      customer_e164: `+148055501${String(i).padStart(2, "0")}`,
      alias_e164s: null,
      email: `c${i}@example.com`,
      tags: [`tag-${i}`]
    }));
    const payments = contacts.map((contact, i) =>
      payment({
        square_payment_id: `P${i}`,
        buyer_email: contact.email,
        amount_cents: (i + 1) * 100
      })
    );
    const view = build({ payments, contacts });
    expect(view.byTag).toHaveLength(15);
    expect(view.byTag[0].label).toBe("tag-19");
  });
});

type Result = { data: unknown; error: unknown };

function chain(result: Result) {
  const c: Record<string, unknown> = {};
  for (const m of ["select", "eq", "in", "gte", "lt", "order", "limit", "not", "or"]) {
    c[m] = vi.fn(() => c);
  }
  c.maybeSingle = vi.fn(async () => result);
  (c as { then: unknown }).then = (
    resolve: (v: Result) => unknown,
    reject: (e: unknown) => unknown
  ) => Promise.resolve(result).then(resolve, reject);
  return c as Record<string, ReturnType<typeof vi.fn>> & PromiseLike<Result>;
}

function mockDb(queue: Result[]) {
  const remaining = [...queue];
  const tables: string[] = [];
  const from = vi.fn((table: string) => {
    tables.push(table);
    return chain(remaining.shift() ?? { data: null, error: { message: "no mock" } });
  });
  return { from, tables };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("getSquareRevenueOverview", () => {
  it("returns null without a connection or payment rows (card hidden)", async () => {
    const db = mockDb([
      { data: null, error: null },
      { data: [], error: null }
    ]);
    await expect(
      getSquareRevenueOverview(BIZ, { client: db as never, now: NOW })
    ).resolves.toBeNull();
  });

  it("shows a connected business with no payments yet", async () => {
    const db = mockDb([
      { data: CONNECTION, error: null },
      { data: [], error: null }
    ]);
    const view = await getSquareRevenueOverview(BIZ, { client: db as never, now: NOW });
    expect(view).toMatchObject({ hasConnection: true, paymentCount: 0, currencies: [] });
  });

  it("shows payment rows even after the connection is gone", async () => {
    const db = mockDb([
      { data: null, error: null },
      { data: [payment()], error: null },
      // bookings
      { data: [], error: null },
      // contacts: no phones or emails, so no contact reads
    ]);
    const view = await getSquareRevenueOverview(BIZ, { client: db as never, now: NOW });
    expect(view).toMatchObject({ hasConnection: false, paymentCount: 1 });
    expect(db.tables).toEqual(["square_connections", "square_payments", "calendar_booking_dedupe"]);
  });

  it("joins checkouts, bookings, and contacts for attribution", async () => {
    const db = mockDb([
      { data: CONNECTION, error: null },
      {
        data: [
          payment({ booking_payment_id: "chk-1", buyer_email: "liz@example.com" }),
          payment({ square_payment_id: "POS1", buyer_phone: "+14805550100" })
        ],
        error: null
      },
      { data: [{ id: "chk-1", kind: "deposit", booked_event_id: "evt-1" }], error: null },
      {
        data: [
          {
            event_id: "evt-1",
            attendee_key: "phone:+14805550100",
            attendee_email: "liz@example.com",
            booking_ref: "fall-promo",
            start_at: "2026-12-20T17:00:00Z"
          }
        ],
        error: null
      },
      // contacts by phone, then by email
      {
        data: [
          {
            customer_e164: "+14805550100",
            alias_e164s: null,
            email: "liz@example.com",
            tags: ["VIP"]
          }
        ],
        error: null
      },
      { data: [], error: null }
    ]);
    const view = await getSquareRevenueOverview(BIZ, { client: db as never, now: NOW });
    expect(view?.currencies[0].deposits.payments).toBe(1);
    expect(view?.byRef[0].label).toBe("fall-promo");
    expect(view?.byTag[0].label).toBe("VIP");
  });

  it("marks clipped scans and throws on read failures", async () => {
    const many = Array.from({ length: 5001 }, (_, i) =>
      payment({ square_payment_id: `P${i}` })
    );
    const db = mockDb([
      { data: CONNECTION, error: null },
      { data: many, error: null },
      { data: [], error: null }
    ]);
    const view = await getSquareRevenueOverview(BIZ, { client: db as never, now: NOW });
    expect(view?.clipped).toBe(true);
    expect(view?.paymentCount).toBe(5000);

    const nullData = mockDb([
      { data: CONNECTION, error: null },
      { data: null, error: null }
    ]);
    await expect(
      getSquareRevenueOverview(BIZ, { client: nullData as never, now: NOW })
    ).resolves.toMatchObject({ paymentCount: 0 });

    const nullJoins = mockDb([
      { data: CONNECTION, error: null },
      { data: [payment({ booking_payment_id: "chk-1" })], error: null },
      { data: null, error: null },
      { data: null, error: null }
    ]);
    await expect(
      getSquareRevenueOverview(BIZ, { client: nullJoins as never, now: NOW })
    ).resolves.toMatchObject({ paymentCount: 1, clipped: false });

    const manyBookings = Array.from({ length: 5001 }, (_, i) => ({
      event_id: `evt-${i}`,
      attendee_key: "email:liz@example.com",
      attendee_email: null,
      booking_ref: null,
      start_at: "2026-12-20T17:00:00Z"
    }));
    const bookingClipped = mockDb([
      { data: CONNECTION, error: null },
      { data: [payment({ buyer_email: "liz@example.com" })], error: null },
      { data: manyBookings, error: null },
      { data: [], error: null }
    ]);
    await expect(
      getSquareRevenueOverview(BIZ, { client: bookingClipped as never, now: NOW })
    ).resolves.toMatchObject({ clipped: true });

    const connFail = mockDb([
      { data: null, error: { message: "conn down" } },
      { data: [], error: null }
    ]);
    await expect(
      getSquareRevenueOverview(BIZ, { client: connFail as never, now: NOW })
    ).rejects.toThrow("getSquareRevenueOverview connection: conn down");

    const payFail = mockDb([
      { data: CONNECTION, error: null },
      { data: null, error: { message: "pay down" } }
    ]);
    await expect(
      getSquareRevenueOverview(BIZ, { client: payFail as never, now: NOW })
    ).rejects.toThrow("getSquareRevenueOverview payments: pay down");

    const checkoutFail = mockDb([
      { data: CONNECTION, error: null },
      { data: [payment({ booking_payment_id: "chk-1" })], error: null },
      { data: null, error: { message: "checkout down" } }
    ]);
    await expect(
      getSquareRevenueOverview(BIZ, { client: checkoutFail as never, now: NOW })
    ).rejects.toThrow("getSquareRevenueOverview checkouts: checkout down");

    const bookingFail = mockDb([
      { data: CONNECTION, error: null },
      { data: [payment()], error: null },
      { data: null, error: { message: "booking down" } }
    ]);
    await expect(
      getSquareRevenueOverview(BIZ, { client: bookingFail as never, now: NOW })
    ).rejects.toThrow("getSquareRevenueOverview bookings: booking down");
  });

  it("fetches advance bookings beyond the window for checkout attribution", async () => {
    const db = mockDb([
      { data: CONNECTION, error: null },
      {
        data: [payment({ booking_payment_id: "chk-1", buyer_email: "liz@example.com" })],
        error: null
      },
      { data: [{ id: "chk-1", kind: "deposit", booked_event_id: "evt-far" }], error: null },
      // Window bookings: the advance booking starts >30 days out, absent.
      { data: [], error: null },
      // Advance booking fetched by event id.
      {
        data: [
          {
            event_id: "evt-far",
            attendee_key: "phone:+14805550100",
            attendee_email: "liz@example.com",
            booking_ref: "advance-ref",
            start_at: "2027-03-01T17:00:00Z"
          }
        ],
        error: null
      },
      // contacts by phone, then by email
      {
        data: [
          {
            customer_e164: "+14805550100",
            alias_e164s: null,
            email: "liz@example.com",
            tags: ["VIP"]
          }
        ],
        error: null
      },
      { data: [], error: null }
    ]);
    const view = await getSquareRevenueOverview(BIZ, { client: db as never, now: NOW });
    expect(view?.currencies[0].deposits.payments).toBe(1);
    expect(view?.byRef[0].label).toBe("advance-ref");
    expect(view?.byTag[0].label).toBe("VIP");
    expect(db.tables.filter((t) => t === "calendar_booking_dedupe")).toHaveLength(2);

    // Advance fetch returning null data, and failing, are both handled.
    const nullAdvance = mockDb([
      { data: CONNECTION, error: null },
      { data: [payment({ booking_payment_id: "chk-1" })], error: null },
      { data: [{ id: "chk-1", kind: "deposit", booked_event_id: "evt-far" }], error: null },
      { data: [], error: null },
      { data: null, error: null }
    ]);
    await expect(
      getSquareRevenueOverview(BIZ, { client: nullAdvance as never, now: NOW })
    ).resolves.toMatchObject({ paymentCount: 1 });

    const advanceFail = mockDb([
      { data: CONNECTION, error: null },
      { data: [payment({ booking_payment_id: "chk-1" })], error: null },
      { data: [{ id: "chk-1", kind: "deposit", booked_event_id: "evt-far" }], error: null },
      { data: [], error: null },
      { data: null, error: { message: "advance down" } }
    ]);
    await expect(
      getSquareRevenueOverview(BIZ, { client: advanceFail as never, now: NOW })
    ).rejects.toThrow("getSquareRevenueOverview bookings: advance down");
  });

  it("defaults the client, now, and window", async () => {
    const db = mockDb([
      { data: null, error: null },
      { data: [], error: null }
    ]);
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    await expect(getSquareRevenueOverview(BIZ)).resolves.toBeNull();
  });
});

describe("squareRevenueCsv", () => {
  it("exports totals, channels, and attribution in cents", () => {
    const view = build({
      payments: [
        payment({ booking_payment_id: "chk-1", amount_cents: 10000, refunded_cents: 1000 }),
        payment({ square_payment_id: "POS1", amount_cents: 5000 })
      ],
      checkouts: [{ id: "chk-1", kind: "deposit", booked_event_id: null }],
      clipped: true
    });
    const csv = squareRevenueCsv(view);
    expect(csv).toContain("section,label,currency,payments,gross_cents,refunded_cents,net_cents");
    expect(csv).toContain("total,All Square payments,USD,2,15000,1000,14000");
    expect(csv).toContain("channel,Online booking checkout,USD,1,10000,1000,9000");
    expect(csv).toContain("channel,In-person / POS,USD,1,5000,0,5000");
    expect(csv).toContain("channel,Deposits (online subset),USD,1,10000,1000,9000");
    expect(csv).toContain("campaign_ref,Unattributed,USD,2,15000,1000,14000");
    expect(csv).toContain("unattributed,Unattributed,USD,2,15000,1000,14000");
    expect(csv).toContain("most recent activity only");
  });

  it("exports contact tag attribution rows", () => {
    const view = build({
      payments: [
        payment({ booking_payment_id: "chk-1", amount_cents: 10000, refunded_cents: 1000 })
      ],
      checkouts: [{ id: "chk-1", kind: "full", booked_event_id: "evt-1" }],
      bookings: [
        {
          event_id: "evt-1",
          attendee_key: "email:liz@example.com",
          attendee_email: "liz@example.com",
          booking_ref: "fall-promo",
          start_at: "2026-12-20T17:00:00Z"
        }
      ],
      contacts: [
        {
          customer_e164: "+14805550100",
          alias_e164s: null,
          email: "liz@example.com",
          tags: ["VIP"]
        }
      ]
    });
    const csv = squareRevenueCsv(view);
    expect(csv).toContain("contact_tag,VIP,USD,1,10000,1000,9000");
  });

  it("exports headers only for a null view", () => {
    expect(squareRevenueCsv(null)).toBe(
      "section,label,currency,payments,gross_cents,refunded_cents,net_cents"
    );
  });
});

describe("SquareRevenueCard", () => {
  it("renders totals, split, attribution, sync time, and reconnect hint", () => {
    const view = build({
      payments: [
        payment({ booking_payment_id: "chk-1", amount_cents: 10000, tip_cents: 500 }),
        payment({ square_payment_id: "POS1", amount_cents: 5000, currency: "EUR" })
      ],
      checkouts: [{ id: "chk-1", kind: "deposit", booked_event_id: "evt-1" }],
      bookings: [
        {
          event_id: "evt-1",
          attendee_key: "email:liz@example.com",
          attendee_email: null,
          booking_ref: "fall-promo",
          start_at: "2026-12-20T17:00:00Z"
        }
      ],
      contacts: [
        {
          customer_e164: "+14805550100",
          alias_e164s: null,
          email: "liz@example.com",
          tags: ["VIP"]
        }
      ],
      connection: { ...CONNECTION, payments_sync_error: "insufficient_scopes" }
    });
    const html = renderToString(createElement(SquareRevenueCard, { view })).replace(/<!-- -->/g, "");
    expect(html).toContain("Square revenue (30 days), owner view");
    expect(html).toContain("Reconnect Square to include in-person sales");
    expect(html).toContain("Last synced 2026-12-21 11:17 UTC");
    expect(html).toContain("$105.00");
    expect(html).toContain("Online booking checkout");
    expect(html).toContain("In-person / POS");
    expect(html).toContain("Deposits (online, balance owed in person)");
    expect(html).toContain("fall-promo");
    expect(html).toContain("VIP");
    expect(html).toContain("Unattributed");
    expect(html).toContain("EUR");
  });

  it("renders the empty state for a connected business", () => {
    const html = renderToString(createElement(SquareRevenueCard, { view: build() })).replace(/<!-- -->/g, "");
    expect(html).toContain("No completed Square payments in the last 30 days.");
    expect(html).not.toContain("Reconnect Square");
  });
});
