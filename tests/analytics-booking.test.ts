import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/residency/read", () => ({
  isVpsReadMode: vi.fn(async () => false),
  readMovedRows: vi.fn(async () => [])
}));

import {
  buildBookingAnalytics,
  getBookingAnalytics
} from "@/lib/analytics/booking-analytics";

type BookingAnalyticsInputs = Parameters<typeof buildBookingAnalytics>[0];
type BookingAnalyticsRow = BookingAnalyticsInputs["rows"][number];
import { bookingLinksCsv, bookingsCsv, promoTagsCsv } from "@/lib/analytics/export";
import {
  bookingRefFromParams,
  resolveBookingLinkId,
  sanitizeBookingLinkCode,
  sanitizeBookingRef
} from "@/lib/booking-page/attribution";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { isVpsReadMode, readMovedRows } from "@/lib/residency/read";
import { logger } from "@/lib/logger";

const BIZ = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-21T12:00:00.000Z");

function row(over: Partial<BookingAnalyticsRow> = {}): BookingAnalyticsRow {
  return {
    id: "row-1",
    attendee_key: "phone:+14805550100",
    attendee_email: null,
    start_at: "2026-12-20T15:00:00.000Z",
    created_at: "2026-12-19T15:00:00.000Z",
    event_id: "evt-1",
    attendance_status: null,
    cancelled_at: null,
    cancelled_source: null,
    booking_source: "booking_page",
    booking_page_id: "page-1",
    assignee_member_id: "member-1",
    booking_ref: "spring-promo",
    booking_link_id: null,
    payment_status: null,
    ...over
  };
}

function inputs(over: Partial<BookingAnalyticsInputs> = {}): BookingAnalyticsInputs {
  return {
    rows: [],
    priorAttendeeKeys: new Set(),
    pageLabels: new Map([["page-1", "Spring Page"]]),
    assigneeNames: new Map([["member-1", "Ana"]]),
    contacts: [],
    squareBookedEventIds: new Set(),
    smsLinks: [],
    smsLinkClicks: new Map(),
    flowNames: new Map(),
    now: NOW,
    windowDays: 30,
    clipped: false,
    ...over
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isVpsReadMode).mockResolvedValue(false);
  vi.mocked(readMovedRows).mockResolvedValue([]);
});

describe("buildBookingAnalytics outcomes and breakdowns", () => {
  it("counts booked incl cancelled, upcoming, attendance, rate, new/returning, rebooking", () => {
    const view = buildBookingAnalytics(
      inputs({
        rows: [
          row({ id: "a", attendance_status: "attended", payment_status: "paid" }),
          row({
            id: "b",
            start_at: "2026-12-19T15:00:00.000Z",
            event_id: "evt-2",
            attendance_status: "no_show"
          }),
          row({
            id: "c",
            attendee_key: "phone:+14805550101",
            start_at: "2026-12-18T15:00:00.000Z",
            event_id: "evt-3",
            cancelled_at: "2026-12-17T15:00:00.000Z",
            cancelled_source: "manage_link"
          }),
          row({
            id: "d",
            attendee_key: "phone:+14805550102",
            start_at: "2026-12-25T15:00:00.000Z",
            event_id: "evt-4",
            booking_source: null,
            booking_page_id: null,
            assignee_member_id: null,
            booking_ref: null
          }),
          row({
            id: "e",
            attendee_key: "phone:+14805550103",
            start_at: "2026-12-17T15:00:00.000Z",
            event_id: "evt-5",
            booking_source: "dashboard",
            booking_page_id: "page-missing",
            assignee_member_id: "member-gone",
            booking_ref: "other-ref"
          }),
          // Unconfirmed hold and out-of-population rows never count.
          row({ id: "hold", event_id: null }),
          row({ id: "old", start_at: "2026-10-01T15:00:00.000Z", event_id: "evt-old" }),
          row({ id: "far", start_at: "2027-02-01T15:00:00.000Z", event_id: "evt-far" })
        ],
        priorAttendeeKeys: new Set(["phone:+14805550100"]),
        clipped: true
      })
    );
    expect(view.booked).toBe(4);
    expect(view.upcoming).toBe(1);
    expect(view.attended).toBe(1);
    expect(view.noShow).toBe(1);
    expect(view.notMarked).toBe(1);
    expect(view.cancelled).toBe(1);
    expect(view.cancellationRate).toBe(0.25);
    expect(view.attendanceAllUnmarked).toBe(false);
    expect(view.newAttendees).toBe(2);
    expect(view.returningAttendees).toBe(1);
    expect(view.rebookingNumerator).toBe(1);
    expect(view.rebookingDenominator).toBe(3);
    expect(view.clipped).toBe(true);
    expect(view.byPage).toEqual([
      { label: "Spring Page", booked: 3, attended: 1, noShow: 1, cancelled: 1, upcoming: 0 },
      { label: "Booking page", booked: 1, attended: 0, noShow: 0, cancelled: 0, upcoming: 0 }
    ]);
    expect(view.bySource).toEqual([
      { label: "Booking page", booked: 3, attended: 1, noShow: 1, cancelled: 1, upcoming: 0 },
      { label: "Dashboard", booked: 1, attended: 0, noShow: 0, cancelled: 0, upcoming: 0 },
      { label: "Assistant / external", booked: 0, attended: 0, noShow: 0, cancelled: 0, upcoming: 1 }
    ]);
    expect(view.byAssignee.map((r) => r.label)).toEqual(["Ana", "Former teammate", "Unassigned"]);
    expect(view.byRef).toEqual([
      { label: "spring-promo", booked: 3, attended: 1, noShow: 1, cancelled: 1, upcoming: 0 },
      { label: "other-ref", booked: 1, attended: 0, noShow: 0, cancelled: 0, upcoming: 0 }
    ]);
  });

  it("breakdown totals match overview with upcoming and future-cancelled rows", () => {
    const view = buildBookingAnalytics(
      inputs({
        rows: [
          row({ id: "past", attendance_status: "attended" }),
          row({
            id: "past-tie",
            attendee_key: "phone:+14805550104",
            event_id: "evt-past-tie",
            booking_ref: "aaa-ref"
          }),
          row({
            id: "future",
            attendee_key: "phone:+14805550101",
            start_at: "2026-12-25T15:00:00.000Z",
            event_id: "evt-future"
          }),
          row({
            id: "future-cancelled",
            attendee_key: "phone:+14805550102",
            start_at: "2026-12-26T15:00:00.000Z",
            event_id: "evt-future-cancelled",
            cancelled_at: "2026-12-21T10:00:00.000Z",
            cancelled_source: "manage_link",
            booking_ref: "cancelled-only-ref"
          })
        ]
      })
    );
    expect(view.booked).toBe(2);
    expect(view.cancelled).toBe(0);
    expect(view.upcoming).toBe(1);
    // Upcoming counts in breakdown upcoming only, never breakdown booked;
    // the future-cancelled row counts nowhere and its ref gets no bucket.
    expect(view.byRef).toEqual([
      { label: "aaa-ref", booked: 1, attended: 0, noShow: 0, cancelled: 0, upcoming: 0 },
      { label: "spring-promo", booked: 1, attended: 1, noShow: 0, cancelled: 0, upcoming: 1 }
    ]);
    for (const rows of [view.byPage, view.bySource, view.byAssignee]) {
      expect(rows.reduce((n, r) => n + r.booked, 0)).toBe(view.booked);
      expect(rows.reduce((n, r) => n + r.cancelled, 0)).toBe(view.cancelled);
      expect(rows.reduce((n, r) => n + r.upcoming, 0)).toBe(view.upcoming);
      expect(rows.reduce((n, r) => n + r.attended, 0)).toBe(view.attended);
      expect(rows.reduce((n, r) => n + r.noShow, 0)).toBe(view.noShow);
    }
  });

  it("empty population: zeroed, null rate, no hint", () => {
    const view = buildBookingAnalytics(inputs());
    expect(view).toMatchObject({
      booked: 0,
      upcoming: 0,
      cancellationRate: null,
      attendanceAllUnmarked: false,
      byPage: [],
      byTag: [],
      smsLinkGroups: []
    });
  });

  it("attendance hint when every past live booking is unmarked", () => {
    const view = buildBookingAnalytics(inputs({ rows: [row()] }));
    expect(view.attendanceAllUnmarked).toBe(true);
    expect(view.notMarked).toBe(1);
  });

});

describe("buildBookingAnalytics tags", () => {
  it("matches by alias then email, dedupes tag casing, counts purchases once, caps at 15", () => {
    const manyTags = Array.from({ length: 20 }, (_, i) => `tag-${String(i).padStart(2, "0")}`);
    const view = buildBookingAnalytics(
      inputs({
        rows: [
          row({ id: "a", attendance_status: "attended", payment_status: "paid" }),
          row({
            id: "b",
            attendee_key: "email:liz@example.com",
            event_id: "evt-square",
            start_at: "2026-12-19T15:00:00.000Z"
          }),
          row({
            id: "c",
            attendee_key: "phone:+14805550999",
            event_id: "evt-3",
            start_at: "2026-12-18T15:00:00.000Z",
            cancelled_at: "2026-12-17T15:00:00.000Z",
            cancelled_source: "assistant"
          }),
          row({ id: "d", attendee_key: "name:nobody", event_id: "evt-4" })
        ],
        contacts: [
          {
            customer_e164: "+14805550111",
            alias_e164s: ["+14805550100"],
            email: "ana@example.com",
            tags: ["VIP", "vip", "  ", ...manyTags]
          },
          {
            customer_e164: "+14805550999",
            alias_e164s: null,
            email: "liz@example.com",
            tags: ["vip"]
          }
        ],
        squareBookedEventIds: new Set(["evt-square"])
      })
    );
    expect(view.byTag).toHaveLength(15);
    expect(view.byTag[0]).toEqual({
      tag: "VIP",
      bookings: 3,
      attended: 1,
      cancelled: 1,
      distinctContacts: 2,
      purchases: 2
    });
  });
});

describe("buildBookingAnalytics SMS link groups", () => {
  it("groups by flow/source, sent window, attributed, inferred within 30 days only", () => {
    const view = buildBookingAnalytics(
      inputs({
        rows: [
          row({ id: "attr", booking_link_id: "link-1" }),
          row({
            id: "inferred",
            attendee_key: "phone:+14805550200",
            event_id: "evt-inf",
            created_at: "2026-12-20T15:00:00.000Z"
          }),
          row({
            id: "too-late",
            attendee_key: "phone:+14805550300",
            event_id: "evt-late",
            created_at: "2026-12-20T15:00:00.000Z"
          }),
          row({
            id: "direct-not-inferred",
            attendee_key: "phone:+14805550200",
            event_id: "evt-direct",
            booking_link_id: "link-unknown",
            created_at: "2026-12-20T15:00:00.000Z"
          })
        ],
        smsLinks: [
          {
            id: "link-1",
            original_url: "https://example.com/book/page",
            to_e164: "+14805550100",
            source: "ai_flow",
            flow_id: "flow-1",
            created_at: "2026-12-10T15:00:00.000Z"
          },
          {
            id: "link-2",
            original_url: "https://example.com/book/page",
            to_e164: "+14805550200",
            source: "ai_flow",
            flow_id: "flow-1",
            created_at: "2026-12-01T15:00:00.000Z"
          },
          {
            id: "link-3",
            original_url: "https://example.com/book/page",
            to_e164: "+14805550300",
            source: "manual",
            flow_id: null,
            created_at: "2026-10-01T15:00:00.000Z"
          },
          {
            id: "link-4",
            original_url: "https://example.com/other",
            to_e164: "+14805550200",
            source: "manual",
            flow_id: null,
            created_at: "2026-12-10T15:00:00.000Z"
          },
          {
            id: "link-5",
            original_url: "https://example.com/book/page",
            to_e164: null,
            source: "ai_flow",
            flow_id: null,
            created_at: "2026-12-11T15:00:00.000Z"
          }
        ],
        smsLinkClicks: new Map([
          ["link-1", 3],
          ["link-3", 9]
        ]),
        flowNames: new Map([["flow-1", "Promo flow"]])
      })
    );
    expect(view.smsLinkGroups).toEqual([
      { label: "Promo flow", sent: 2, clicks: 3, attributed: 1, inferred: 1 },
      { label: "AI flow", sent: 1, clicks: 0, attributed: 0, inferred: 0 }
    ]);
  });
});

type Res = { data: unknown; error: { message: string } | null };
function fakeDb(byTable: Record<string, Res[]>) {
  const queues = new Map(Object.entries(byTable).map(([k, v]) => [k, [...v]]));
  const calls: Array<{ table: string; method: string; args: unknown[] }> = [];
  const from = (table: string) => {
    const builder: Record<string, unknown> = {};
    const next = () => queues.get(table)?.shift() ?? { data: null, error: null };
    for (const m of ["select", "eq", "not", "is", "gte", "lt", "order", "limit", "ilike", "in", "or"]) {
      builder[m] = (...args: unknown[]) => {
        calls.push({ table, method: m, args });
        return builder;
      };
    }
    builder.maybeSingle = () => Promise.resolve(next());
    builder.then = (resolve: (v: Res) => unknown) => Promise.resolve(next()).then(resolve);
    return builder;
  };
  return { db: { from } as never, calls };
}

function fetcherDb(over: Record<string, Res[]> = {}) {
  return fakeDb({
    calendar_booking_dedupe: [
      { data: [row({ booking_link_id: "link-1" })], error: null },
      { data: [{ attendee_key: "phone:+14805550100" }], error: null }
    ],
    booking_pages: [{ data: [{ id: "page-1", brand_name: null, slug: "spring" }], error: null }],
    ai_flow_team_members: [{ data: [{ id: "member-1", name: "Ana" }], error: null }],
    businesses: [{ data: { name: "Acme" }, error: null }],
    square_booking_payments: [{ data: [{ booked_event_id: "evt-1" }, { booked_event_id: null }], error: null }],
    sms_links: [
      {
        data: [
          {
            id: "link-1",
            original_url: "https://example.com/book/spring",
            to_e164: "+14805550100",
            source: "ai_flow",
            flow_id: "flow-1",
            created_at: "2026-12-10T15:00:00.000Z"
          }
        ],
        error: null
      }
    ],
    ai_flows: [{ data: [{ id: "flow-1", name: "Promo flow" }], error: null }],
    sms_link_clicks: [{ data: [{ link_id: "link-1" }, { link_id: "link-1" }], error: null }],
    contacts: [
      {
        data: [
          {
            customer_e164: "+14805550100",
            alias_e164s: [],
            email: null,
            tags: ["vip"]
          }
        ],
        error: null
      }
    ],
    ...over
  });
}

describe("getBookingAnalytics", () => {
  it("joins pages, members, square, links, flows, clicks, contacts (central)", async () => {
    const { db, calls } = fetcherDb();
    const view = await getBookingAnalytics(BIZ, { client: db, now: NOW });
    expect(view.booked).toBe(1);
    expect(view.returningAttendees).toBe(1);
    expect(view.byPage[0].label).toBe("spring");
    expect(view.byTag[0]).toMatchObject({ tag: "vip", purchases: 1 });
    expect(view.smsLinkGroups).toEqual([
      { label: "Promo flow", sent: 1, clicks: 2, attributed: 1, inferred: 0 }
    ]);
    // Prefetch clicks excluded at the query.
    expect(calls).toContainEqual({
      table: "sms_link_clicks",
      method: "eq",
      args: ["likely_prefetch", false]
    });
    expect(calls.some((c) => c.table === "contacts" && c.method === "or")).toBe(true);
  });

  it("VPS mode reads contacts through the residency layer", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    vi.mocked(readMovedRows).mockResolvedValue([
      { customer_e164: "+14805550100", alias_e164s: [], email: null, tags: ["vip"] }
    ] as never);
    const { db } = fetcherDb();
    const view = await getBookingAnalytics(BIZ, { client: db, now: NOW });
    expect(view.byTag[0].tag).toBe("vip");
    expect(readMovedRows).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ table: "contacts" })
    );
  });

  it("throws with a label on a read failure", async () => {
    const { db } = fetcherDb({
      calendar_booking_dedupe: [{ data: null, error: { message: "boom" } }]
    });
    await expect(getBookingAnalytics(BIZ, { client: db, now: NOW })).rejects.toThrow(
      "getBookingAnalytics bookings: boom"
    );
  });

  it("builds its own client when none is passed", async () => {
    const { db } = fetcherDb();
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db);
    const view = await getBookingAnalytics(BIZ, { now: NOW });
    expect(view.booked).toBe(1);
  });

  it("prior and clicks read failures throw with labels", async () => {
    const prior = fetcherDb({
      calendar_booking_dedupe: [
        { data: [row()], error: null },
        { data: null, error: { message: "prior boom" } }
      ]
    });
    await expect(getBookingAnalytics(BIZ, { client: prior.db, now: NOW })).rejects.toThrow(
      "getBookingAnalytics prior: prior boom"
    );
    const clicks = fetcherDb({
      sms_link_clicks: [{ data: null, error: { message: "click boom" } }]
    });
    await expect(getBookingAnalytics(BIZ, { client: clicks.db, now: NOW })).rejects.toThrow(
      "getBookingAnalytics clicks: click boom"
    );
  });

  it("VPS mode email-only bookings read contacts by email", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    vi.mocked(readMovedRows).mockResolvedValue([
      { customer_e164: "+14805550111", alias_e164s: [], email: "liz@example.com", tags: ["vip"] }
    ] as never);
    const { db } = fetcherDb({
      calendar_booking_dedupe: [
        {
          data: [row({ attendee_key: "email:liz@example.com", booking_link_id: null })],
          error: null
        },
        { data: [], error: null }
      ],
      sms_links: [{ data: [], error: null }]
    });
    const view = await getBookingAnalytics(BIZ, { client: db, now: NOW });
    expect(view.byTag[0].tag).toBe("vip");
    expect(readMovedRows).toHaveBeenCalledTimes(1);
    expect(readMovedRows).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        filters: expect.arrayContaining([
          expect.objectContaining({ column: "email", op: "in" })
        ])
      })
    );
  });

  it("backfills a stamped link older than the windowed scan (advance booking)", async () => {
    const advance = {
      calendar_booking_dedupe: [
        {
          data: [
            row({
              start_at: "2027-01-10T15:00:00.000Z",
              created_at: "2026-10-02T15:00:00.000Z",
              booking_link_id: "link-old"
            })
          ],
          error: null
        },
        { data: [], error: null }
      ],
      // Windowed scan misses the October link; the backfill fetch finds it.
      sms_links: [
        { data: [], error: null },
        {
          data: [
            {
              id: "link-old",
              original_url: "https://example.com/book/spring",
              to_e164: "+14805550100",
              source: "ai_flow",
              flow_id: "flow-old",
              created_at: "2026-10-01T15:00:00.000Z"
            }
          ],
          error: null
        }
      ],
      ai_flows: [{ data: [{ id: "flow-old", name: "Old promo" }], error: null }]
    };
    const { db, calls } = fetcherDb(advance);
    const view = await getBookingAnalytics(BIZ, { client: db, now: NOW });
    // Direct credit lands under the backfilled link's flow; sent/clicks
    // stay window-gated so the old link does not inflate in-window sends.
    expect(view.smsLinkGroups).toEqual([
      { label: "Old promo", sent: 0, clicks: 0, attributed: 1, inferred: 0 }
    ]);
    expect(calls).toContainEqual({ table: "sms_links", method: "in", args: ["id", ["link-old"]] });
    expect(calls).toContainEqual({
      table: "sms_links",
      method: "ilike",
      args: ["original_url", "%/book/%"]
    });

    // Backfill read failure throws with the links label; a null payload
    // reads as no backfilled links.
    const failing = fetcherDb({
      ...advance,
      sms_links: [
        { data: [], error: null },
        { data: null, error: { message: "backfill boom" } }
      ]
    });
    await expect(getBookingAnalytics(BIZ, { client: failing.db, now: NOW })).rejects.toThrow(
      "getBookingAnalytics links: backfill boom"
    );
    const nullBackfill = fetcherDb({
      ...advance,
      sms_links: [
        { data: [], error: null },
        { data: null, error: null }
      ]
    });
    expect(
      (await getBookingAnalytics(BIZ, { client: nullBackfill.db, now: NOW })).smsLinkGroups
    ).toEqual([]);
  });

  it("chunks id lists and keeps backfilled old links out of the click scan", async () => {
    // 401 in-window links force three click-scan batches (200/200/1);
    // 201 stamped links missing from the scan force two backfill
    // batches (200/1). The backfilled links predate the window, so
    // their ids must not appear in any click-scan batch: their clicks
    // are window-gated out of the builder and would only consume the
    // click cap.
    const inWindowLinks = Array.from({ length: 401 }, (_, i) => ({
      id: `link-${i}`,
      original_url: "https://example.com/book/spring",
      to_e164: null,
      source: "manual",
      flow_id: null,
      created_at: "2026-12-10T15:00:00.000Z"
    }));
    const oldLinks = Array.from({ length: 201 }, (_, i) => ({
      id: `old-${i}`,
      original_url: "https://example.com/book/spring",
      to_e164: null,
      source: "manual",
      flow_id: null,
      created_at: "2026-10-01T15:00:00.000Z"
    }));
    const { db, calls } = fetcherDb({
      calendar_booking_dedupe: [
        {
          data: oldLinks.map((l, i) =>
            row({ id: `r${i}`, event_id: `e${i}`, booking_link_id: l.id })
          ),
          error: null
        },
        { data: [], error: null }
      ],
      sms_links: [
        { data: inWindowLinks, error: null },
        { data: oldLinks.slice(0, 200), error: null },
        { data: oldLinks.slice(200), error: null }
      ],
      ai_flows: [{ data: [], error: null }],
      sms_link_clicks: [
        { data: [{ link_id: "link-0" }], error: null },
        { data: [{ link_id: "link-200" }], error: null },
        { data: [{ link_id: "link-400" }], error: null }
      ],
      contacts: [{ data: [], error: null }]
    });
    const view = await getBookingAnalytics(BIZ, { client: db, now: NOW });
    const backfillBatches = calls
      .filter((c) => c.table === "sms_links" && c.method === "in")
      .map((c) => (c.args[1] as string[]).length);
    expect(backfillBatches).toEqual([200, 1]);
    const clickBatches = calls
      .filter((c) => c.table === "sms_link_clicks" && c.method === "in")
      .map((c) => c.args[1] as string[]);
    expect(clickBatches.map((b) => b.length)).toEqual([200, 200, 1]);
    expect(clickBatches.flat().some((id) => id.startsWith("old-"))).toBe(false);
    expect(view.clipped).toBe(false);
    expect(view.smsLinkGroups).toEqual([
      { label: "manual", sent: 401, clicks: 3, attributed: 201, inferred: 0 }
    ]);
  });

  it("central contact lookup chunks phones and emails; reserved-char email stays in .in()", async () => {
    const reserved = "weird,)@example.com";
    const rows = Array.from({ length: 401 }, (_, i) =>
      row({
        id: `r${i}`,
        event_id: `e${i}`,
        attendee_key: `phone:+1480555${String(i).padStart(4, "0")}`,
        attendee_email: i === 0 ? reserved : i <= 200 ? `user${i}@example.com` : null,
        booking_link_id: null
      })
    );
    const vip = {
      customer_e164: "+14805550000",
      alias_e164s: [],
      email: reserved,
      tags: ["vip"]
    };
    const { db, calls } = fetcherDb({
      calendar_booking_dedupe: [
        { data: rows, error: null },
        { data: [], error: null }
      ],
      sms_links: [{ data: [], error: null }],
      // Phone batches 200/200/1, then email batches 200/1. The email
      // batch returning the same contact merges by customer_e164.
      contacts: [
        { data: [vip], error: null },
        { data: [], error: null },
        { data: [], error: null },
        { data: [vip], error: null },
        { data: [], error: null }
      ]
    });
    const view = await getBookingAnalytics(BIZ, { client: db, now: NOW });
    expect(view.booked).toBe(401);
    expect(view.byTag).toEqual([
      { tag: "vip", bookings: 1, attended: 0, cancelled: 0, distinctContacts: 1, purchases: 0 }
    ]);
    const orCalls = calls.filter((c) => c.table === "contacts" && c.method === "or");
    const phoneBatchSizes = orCalls.map((c) => {
      const match = /customer_e164\.in\.\(([^)]*)\)/.exec(c.args[0] as string);
      return match![1].split(",").length;
    });
    expect(phoneBatchSizes).toEqual([200, 200, 1]);
    // Emails never ride the .or() URL, so reserved characters cannot
    // break the filter grammar.
    expect(orCalls.some((c) => (c.args[0] as string).includes("@"))).toBe(false);
    const emailBatches = calls
      .filter((c) => c.table === "contacts" && c.method === "in")
      .map((c) => c.args[1] as string[]);
    expect(emailBatches.map((b) => b.length)).toEqual([200, 1]);
    expect(emailBatches.flat()).toContain(reserved);
  });

  it("central contact lookup stops batching once the scan limit is merged", async () => {
    const rows = Array.from({ length: 201 }, (_, i) =>
      row({
        id: `r${i}`,
        event_id: `e${i}`,
        attendee_key: `phone:+1480555${String(i).padStart(4, "0")}`,
        attendee_email: i === 0 ? "user0@example.com" : null,
        booking_link_id: null
      })
    );
    const full = Array.from({ length: 5000 }, (_, i) => ({
      customer_e164: `+1999555${String(i).padStart(4, "0")}`,
      alias_e164s: [],
      email: null,
      tags: []
    }));
    const { db, calls } = fetcherDb({
      calendar_booking_dedupe: [
        { data: rows, error: null },
        { data: [], error: null }
      ],
      sms_links: [{ data: [], error: null }],
      contacts: [{ data: full, error: null }]
    });
    await getBookingAnalytics(BIZ, { client: db, now: NOW });
    expect(calls.filter((c) => c.table === "contacts" && c.method === "or")).toHaveLength(1);
    expect(calls.some((c) => c.table === "contacts" && c.method === "in")).toBe(false);
  });

  it("central contact batches keep the full limit so merged dupes cannot crowd out new contacts", async () => {
    const rows = Array.from({ length: 201 }, (_, i) =>
      row({
        id: `r${i}`,
        event_id: `e${i}`,
        attendee_key: `phone:+1480555${String(i).padStart(4, "0")}`,
        attendee_email: null,
        booking_link_id: null
      })
    );
    // First phone batch nearly fills the scan limit; the second batch
    // returns an already-merged contact alongside the new one. A
    // remaining-size limit (5000 - 4999 = 1) would let the duplicate
    // consume the slot and silently drop the new contact.
    const filler = Array.from({ length: 4999 }, (_, i) => ({
      customer_e164: `+1999555${String(i).padStart(4, "0")}`,
      alias_e164s: [],
      email: null,
      tags: []
    }));
    const late = {
      customer_e164: "+14805550200",
      alias_e164s: [],
      email: null,
      tags: ["late"]
    };
    const { db, calls } = fetcherDb({
      calendar_booking_dedupe: [
        { data: rows, error: null },
        { data: [], error: null }
      ],
      sms_links: [{ data: [], error: null }],
      contacts: [
        { data: filler, error: null },
        { data: [filler[0], late], error: null }
      ]
    });
    const view = await getBookingAnalytics(BIZ, { client: db, now: NOW });
    expect(view.byTag).toEqual([
      { tag: "late", bookings: 1, attended: 0, cancelled: 0, distinctContacts: 1, purchases: 0 }
    ]);
    const limits = calls
      .filter((c) => c.table === "contacts" && c.method === "limit")
      .map((c) => c.args[0]);
    expect(limits).toEqual([5000, 5000]);
  });

  it("central email contact failure throws with label; null payload reads empty", async () => {
    const emailRow = {
      calendar_booking_dedupe: [
        {
          data: [row({ attendee_key: "email:liz@example.com", booking_link_id: null })],
          error: null
        },
        { data: [], error: null }
      ],
      sms_links: [{ data: [], error: null }]
    };
    const failing = fetcherDb({
      ...emailRow,
      contacts: [{ data: null, error: { message: "e" } }]
    });
    await expect(getBookingAnalytics(BIZ, { client: failing.db, now: NOW })).rejects.toThrow(
      "getBookingAnalytics contacts: e"
    );
    const nullData = fetcherDb({ ...emailRow, contacts: [{ data: null, error: null }] });
    expect(
      (await getBookingAnalytics(BIZ, { client: nullData.db, now: NOW })).byTag
    ).toEqual([]);
  });

  it("VPS mode contact lookup chunks phones and emails the same way", async () => {
    vi.mocked(isVpsReadMode).mockResolvedValue(true);
    vi.mocked(readMovedRows).mockImplementation(async () => [] as never);
    const rows = Array.from({ length: 201 }, (_, i) =>
      row({
        id: `r${i}`,
        event_id: `e${i}`,
        attendee_key: `phone:+1480555${String(i).padStart(4, "0")}`,
        attendee_email: `user${i}@example.com`,
        booking_link_id: null
      })
    );
    const { db } = fetcherDb({
      calendar_booking_dedupe: [
        { data: rows, error: null },
        { data: [], error: null }
      ],
      sms_links: [{ data: [], error: null }]
    });
    await getBookingAnalytics(BIZ, { client: db, now: NOW });
    const batches = vi
      .mocked(readMovedRows)
      .mock.calls.map((call) => {
        const req = call[1] as unknown as {
          filters: Array<{ column: string; value: unknown }>;
        };
        const filter = req.filters[1];
        return [filter.column, (filter.value as string[]).length] as const;
      });
    expect(batches).toEqual([
      ["customer_e164", 200],
      ["customer_e164", 1],
      ["email", 200],
      ["email", 1]
    ]);
  });

  it("empty tenant: no links/flows/clicks/contacts reads needed", async () => {
    const { db } = fakeDb({
      calendar_booking_dedupe: [
        { data: [], error: null },
        { data: [], error: null }
      ],
      booking_pages: [{ data: [], error: null }],
      ai_flow_team_members: [{ data: [], error: null }],
      businesses: [{ data: null, error: null }],
      square_booking_payments: [{ data: [], error: null }],
      sms_links: [{ data: [], error: null }]
    });
    const view = await getBookingAnalytics(BIZ, { client: db, now: NOW });
    expect(view.booked).toBe(0);
    expect(isVpsReadMode).not.toHaveBeenCalled();
  });
});

describe("buildBookingAnalytics branch edges", () => {
  it("unknown source passes through, null tags, unnamed flow, duplicate inferred credit once", () => {
    const view = buildBookingAnalytics(
      inputs({
        rows: [
          row({ id: "a", booking_source: "acuity" }),
          row({
            id: "b",
            attendee_key: "phone:+14805550200",
            event_id: "evt-b",
            created_at: "2026-12-20T15:00:00.000Z"
          }),
          row({
            id: "c",
            attendee_key: "phone:+14805550300",
            event_id: "evt-c",
            booking_link_id: "l3",
            created_at: "2026-12-01T15:00:00.000Z"
          }),
          row({
            id: "d",
            attendee_key: "phone:+14805550400",
            event_id: "evt-d",
            created_at: "2026-12-15T15:00:00.000Z"
          })
        ],
        contacts: [
          { customer_e164: "+14805550100", alias_e164s: null, email: "  ", tags: null }
        ],
        smsLinks: [
          {
            id: "l1",
            original_url: "https://example.com/book/p",
            to_e164: "+14805550200",
            source: "ai_flow",
            flow_id: "flow-unknown",
            created_at: "2026-12-10T15:00:00.000Z"
          },
          {
            id: "l2",
            original_url: "https://example.com/book/p",
            to_e164: "+14805550200",
            source: "ai_flow",
            flow_id: "flow-unknown",
            created_at: "2026-12-11T15:00:00.000Z"
          },
          {
            id: "l3",
            original_url: "https://example.com/book/p",
            to_e164: "+14805550300",
            source: "manual",
            flow_id: null,
            created_at: "2026-11-01T15:00:00.000Z"
          },
          {
            id: "l4",
            original_url: "https://example.com/book/p",
            to_e164: "+14805550400",
            source: "sms_campaign",
            flow_id: null,
            created_at: "2026-11-20T15:00:00.000Z"
          }
        ]
      })
    );
    expect(view.bySource.map((r) => r.label)).toContain("acuity");
    expect(view.byTag).toEqual([]);
    expect(view.smsLinkGroups).toContainEqual({
      label: "manual",
      sent: 0,
      clicks: 0,
      attributed: 1,
      inferred: 0
    });
    expect(view.smsLinkGroups).toContainEqual({
      label: "sms_campaign",
      sent: 0,
      clicks: 0,
      attributed: 0,
      inferred: 1
    });
    expect(view.smsLinkGroups).toContainEqual({
      label: "AI flow",
      sent: 2,
      clicks: 0,
      attributed: 0,
      inferred: 1
    });
  });
});

describe("getBookingAnalytics branch edges", () => {
  it("null payloads read as empty; brand and business-name page labels", async () => {
    const empty = fakeDb({
      calendar_booking_dedupe: [
        { data: null, error: null },
        { data: null, error: null }
      ],
      booking_pages: [{ data: null, error: null }],
      ai_flow_team_members: [{ data: null, error: null }],
      businesses: [{ data: { name: "  " }, error: null }],
      square_booking_payments: [{ data: null, error: null }],
      sms_links: [{ data: null, error: null }]
    });
    expect((await getBookingAnalytics(BIZ, { client: empty.db, now: NOW })).booked).toBe(0);

    const branded = fetcherDb({
      booking_pages: [
        { data: [{ id: "page-1", brand_name: "Brand", slug: null }], error: null }
      ]
    });
    expect((await getBookingAnalytics(BIZ, { client: branded.db, now: NOW })).byPage[0].label).toBe(
      "Brand"
    );
    const fallback = fetcherDb({
      booking_pages: [
        { data: [{ id: "page-1", brand_name: null, slug: null }], error: null }
      ]
    });
    expect(
      (await getBookingAnalytics(BIZ, { client: fallback.db, now: NOW })).byPage[0].label
    ).toBe("Acme");
  });

  it("pages, flows, and contacts failures throw with labels", async () => {
    const pages = fetcherDb({ booking_pages: [{ data: null, error: { message: "p" } }] });
    await expect(getBookingAnalytics(BIZ, { client: pages.db, now: NOW })).rejects.toThrow(
      "getBookingAnalytics pages: p"
    );
    const flows = fetcherDb({ ai_flows: [{ data: null, error: { message: "f" } }] });
    await expect(getBookingAnalytics(BIZ, { client: flows.db, now: NOW })).rejects.toThrow(
      "getBookingAnalytics flows: f"
    );
    const contacts = fetcherDb({ contacts: [{ data: null, error: { message: "c" } }] });
    await expect(getBookingAnalytics(BIZ, { client: contacts.db, now: NOW })).rejects.toThrow(
      "getBookingAnalytics contacts: c"
    );
    const contactsNull = fetcherDb({ contacts: [{ data: null, error: null }] });
    expect(
      (await getBookingAnalytics(BIZ, { client: contactsNull.db, now: NOW })).byTag
    ).toEqual([]);
  });

  it("defaults now; null flows/clicks payloads read as empty", async () => {
    const { db } = fetcherDb({
      ai_flows: [{ data: null, error: null }],
      sms_link_clicks: [{ data: null, error: null }]
    });
    const view = await getBookingAnalytics(BIZ, { client: db });
    expect(view.windowDays).toBe(30);
  });

  it("central email-only contact lookup; scan caps clip", async () => {
    const emailOnly = fetcherDb({
      calendar_booking_dedupe: [
        {
          data: [row({ attendee_key: "email:liz@example.com", booking_link_id: null })],
          error: null
        },
        { data: [], error: null }
      ],
      sms_links: [{ data: [], error: null }],
      contacts: [
        {
          data: [
            {
              customer_e164: "+14805550111",
              alias_e164s: [],
              email: "liz@example.com",
              tags: ["vip"]
            }
          ],
          error: null
        }
      ]
    });
    expect(
      (await getBookingAnalytics(BIZ, { client: emailOnly.db, now: NOW })).byTag[0].tag
    ).toBe("vip");

    const manyRows = Array.from({ length: 5001 }, (_, i) =>
      row({ id: `r${i}`, event_id: `e${i}`, booking_link_id: null })
    );
    const manyLinks = Array.from({ length: 5001 }, (_, i) => ({
      id: `l${i}`,
      original_url: "https://example.com/book/p",
      to_e164: null,
      source: "manual",
      flow_id: null,
      created_at: "2026-12-10T15:00:00.000Z"
    }));
    const clipped = fetcherDb({
      calendar_booking_dedupe: [
        { data: manyRows, error: null },
        {
          data: Array.from({ length: 5001 }, () => ({ attendee_key: "phone:+1" })),
          error: null
        }
      ],
      sms_links: [{ data: manyLinks, error: null }],
      sms_link_clicks: [
        {
          data: Array.from({ length: 10000 }, () => ({ link_id: "l0" })),
          error: null
        }
      ]
    });
    const view = await getBookingAnalytics(BIZ, { client: clipped.db, now: NOW });
    expect(view.clipped).toBe(true);
  });
});

describe("booking CSV exports", () => {
  it("bookings, booking_links, promo_tags with clipped note", () => {
    const view = buildBookingAnalytics(
      inputs({
        rows: [row({ booking_link_id: "link-1", attendance_status: "attended" })],
        contacts: [
          { customer_e164: "+14805550100", alias_e164s: [], email: null, tags: ["vip"] }
        ],
        smsLinks: [
          {
            id: "link-1",
            original_url: "https://example.com/book/page",
            to_e164: "+14805550100",
            source: "manual",
            flow_id: null,
            created_at: "2026-12-10T15:00:00.000Z"
          }
        ],
        clipped: true
      })
    );
    expect(bookingsCsv(view)).toContain("page,Spring Page,1,1,0,0,0");
    expect(bookingsCsv(view)).toContain("ref,spring-promo,1,1,0,0,0");
    expect(bookingsCsv(view)).toContain("most recent activity only");
    expect(bookingLinksCsv(view)).toContain("manual,1,0,1,0");
    expect(promoTagsCsv(view)).toContain("vip,1,1,0,1,0");
  });

  it("bookings, booking_links, promo_tags without the clipped note", () => {
    const view = buildBookingAnalytics(inputs({ rows: [row()] }));
    expect(view.clipped).toBe(false);
    expect(bookingsCsv(view)).toContain("page,Spring Page,1,0,0,0,0");
    expect(bookingLinksCsv(view)).toContain("flow_or_source,sent");
    expect(promoTagsCsv(view)).toContain("tag,bookings");
    for (const csv of [bookingsCsv(view), bookingLinksCsv(view), promoTagsCsv(view)]) {
      expect(csv).not.toContain("most recent activity only");
    }
  });

  it("matches a contact by the stamped attendee email, trimmed and lowercased", () => {
    const view = buildBookingAnalytics(
      inputs({
        rows: [
          row({
            attendee_key: "phone:+14805550999",
            attendee_email: " Liz@Example.com ",
            attendance_status: "attended"
          })
        ],
        contacts: [
          {
            customer_e164: "+14805550111",
            alias_e164s: [],
            email: "liz@example.com",
            tags: ["vip"]
          }
        ]
      })
    );
    expect(view.byTag).toEqual([
      { tag: "vip", bookings: 1, attended: 1, cancelled: 0, distinctContacts: 1, purchases: 0 }
    ]);
  });
});

describe("attribution sanitizers", () => {
  it("sanitizeBookingRef lowercases, strips, caps, nulls junk", () => {
    expect(sanitizeBookingRef(" Spring-Promo_2026! ")).toBe("spring-promo_2026");
    expect(sanitizeBookingRef("a".repeat(100))).toHaveLength(64);
    expect(sanitizeBookingRef("!!!")).toBeNull();
    expect(sanitizeBookingRef("")).toBeNull();
    expect(sanitizeBookingRef(42)).toBeNull();
    expect(sanitizeBookingRef(null)).toBeNull();
    expect(sanitizeBookingRef(undefined)).toBeNull();
  });

  it("ref wins, invalid ref falls back to utm_campaign", () => {
    expect(bookingRefFromParams({ ref: "Ref", utmCampaign: "utm" })).toBe("ref");
    expect(bookingRefFromParams({ ref: "!!!", utmCampaign: "UTM" })).toBe("utm");
    expect(bookingRefFromParams({})).toBeNull();
  });

  it("link code trims and caps", () => {
    expect(sanitizeBookingLinkCode(" abc ")).toBe("abc");
    expect(sanitizeBookingLinkCode("x".repeat(65))).toBeNull();
    expect(sanitizeBookingLinkCode("")).toBeNull();
    expect(sanitizeBookingLinkCode(7)).toBeNull();
  });

  it("repeated query params (string[]) unwrap to the first valid value", () => {
    expect(sanitizeBookingRef(["Spring-Promo", "other"])).toBe("spring-promo");
    expect(sanitizeBookingRef(["!!!", 7, " Fall "])).toBe("fall");
    expect(sanitizeBookingRef([])).toBeNull();
    expect(sanitizeBookingRef([7, null])).toBeNull();
    expect(bookingRefFromParams({ ref: ["", "Ref"], utmCampaign: ["utm"] })).toBe("ref");
    expect(sanitizeBookingLinkCode([" abc ", "def"])).toBe("abc");
    expect(sanitizeBookingLinkCode(["x".repeat(65), "ok"])).toBe("ok");
    expect(sanitizeBookingLinkCode([])).toBeNull();
    expect(sanitizeBookingLinkCode([7])).toBeNull();
  });
});

describe("resolveBookingLinkId", () => {
  function linkDb(result: Res) {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const builder: Record<string, unknown> = {};
    for (const m of ["select", "eq", "ilike"]) {
      builder[m] = (...args: unknown[]) => {
        calls.push({ method: m, args });
        return builder;
      };
    }
    builder.maybeSingle = () => Promise.resolve(result);
    return { db: { from: () => builder } as never, calls };
  }

  it("resolves a tracked same-business code", async () => {
    const { db, calls } = linkDb({ data: { id: "link-1" }, error: null });
    expect(await resolveBookingLinkId(BIZ, "abc", db)).toBe("link-1");
    expect(calls).toContainEqual({ method: "eq", args: ["business_id", BIZ] });
    expect(calls).toContainEqual({ method: "eq", args: ["tracked", true] });
    // Only booking-page links resolve, so an unrelated tracked short code
    // cannot stamp a booking_link_id that suppresses inferred credit.
    expect(calls).toContainEqual({ method: "ilike", args: ["original_url", "%/book/%"] });
  });

  it("unknown, error, and throw all resolve null", async () => {
    expect(await resolveBookingLinkId(BIZ, "abc", linkDb({ data: null, error: null }).db)).toBeNull();
    expect(
      await resolveBookingLinkId(BIZ, "abc", linkDb({ data: null, error: { message: "boom" } }).db)
    ).toBeNull();
    const throwing = {
      from() {
        throw new Error("reset");
      }
    } as never;
    expect(await resolveBookingLinkId(BIZ, "abc", throwing)).toBeNull();
    const stringThrowing = {
      from() {
        throw "reset";
      }
    } as never;
    expect(await resolveBookingLinkId(BIZ, "abc", stringThrowing)).toBeNull();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("no code short-circuits; default client is built when none passed", async () => {
    expect(await resolveBookingLinkId(BIZ, null)).toBeNull();
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
    const { db } = linkDb({ data: { id: "link-9" }, error: null });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db);
    expect(await resolveBookingLinkId(BIZ, "abc")).toBe("link-9");
  });
});

describe("soft-cancel migration", () => {
  const sql = readFileSync(
    join(process.cwd(), "supabase/migrations/20261221175926_booking_soft_cancel_attribution.sql"),
    "utf8"
  );

  it("adds columns, checks, partial live unique index, and analytics indexes", () => {
    for (const col of ["cancelled_at", "cancelled_source", "cancelled_by", "booking_ref", "booking_link_id"]) {
      expect(sql).toContain(`add column if not exists ${col}`);
    }
    for (const source of [
      "manage_link",
      "assistant",
      "dashboard",
      "mcp",
      "acuity",
      "vagaro",
      "provider_missing",
      "other"
    ]) {
      expect(sql).toContain(`'${source}'`);
    }
    expect(sql).toContain("(cancelled_at is null) = (cancelled_source is null)");
    expect(sql).toContain("char_length(booking_ref) between 1 and 64");
    expect(sql).toContain("drop index if exists public.uq_calendar_booking_dedupe_slot");
    expect(sql).toMatch(
      /create unique index if not exists uq_calendar_booking_dedupe_slot[\s\S]*where cancelled_at is null/
    );
    expect(sql).toContain("idx_calendar_booking_dedupe_page_start");
    expect(sql).toContain("idx_calendar_booking_dedupe_ref_start");
    expect(sql).toContain("grants: none");
    // Reminder claim excludes cancelled rows and keeps its grant.
    expect(sql).toMatch(/claim_booking_reminder[\s\S]*cancelled_at is null/);
    expect(sql).toContain("grant execute on function public.claim_booking_reminder(uuid, text) to service_role");
  });
});
