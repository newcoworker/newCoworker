/**
 * Tests for the Calendly provider cores (src/lib/calendar-tools/calendly.ts):
 * event-type selection, available-times slot mapping (with Calendly's
 * future-start / 7-day window clamps), single-use scheduling-link creation
 * for the booking tool, and the direct-PAT-only transport guard (the Nango
 * proxy transport was removed in the 2026-07 dead-code sweep).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/calendly/client", () => ({ calendlyDirectRequest: vi.fn() }));
vi.mock("@/lib/db/calendly-connections", () => ({
  getActiveCalendlyConnection: vi.fn(),
  getCalendlyConnectionById: vi.fn(async () => null)
}));

import {
  CALENDLY_MAX_WINDOW_MS,
  CALENDLY_MIN_LEAD_MS,
  cancelCalendlyAppointment,
  createCalendlyBookingLink,
  createCalendlyRescheduleLink,
  findCalendlyScheduledEvent,
  findCalendlySlots,
  pickCalendlyEventType
} from "@/lib/calendar-tools/calendly";
import { calendlyDirectRequest } from "@/lib/calendly/client";
import { getActiveCalendlyConnection } from "@/lib/db/calendly-connections";

const BIZ = "11111111-1111-4111-8111-111111111111";

/** The direct PAT connection, the only Calendly transport. */
const CONN = {
  provider: "calendly",
  connectionId: "calendly-row-1",
  providerConfigKey: "calendly-direct"
} as never;

/** A legacy Nango-key conn: must map to "not usable" without any API call. */
const LEGACY_NANGO_CONN = {
  provider: "calendly",
  connectionId: "conn-3",
  providerConfigKey: "calendly"
} as never;

const DIRECT_ROW = {
  id: "calendly-row-1",
  business_id: BIZ,
  accessToken: "pat-secret",
  is_active: true
} as never;

const NOW = Date.parse("2026-06-12T09:00:00.000Z");

const USER_URI = "https://api.calendly.com/users/USER1";

function usersMeResponse(uri: unknown = USER_URI) {
  return { data: { resource: { uri } } } as never;
}

function eventTypesResponse(
  collection: Array<Record<string, unknown>> | undefined
) {
  return { data: { collection } } as never;
}

/** Queue the /users/me + /event_types responses that every path issues. */
function mockUserAndEventTypes(collection: Array<Record<string, unknown>>) {
  vi.mocked(calendlyDirectRequest)
    .mockResolvedValueOnce(usersMeResponse())
    .mockResolvedValueOnce(eventTypesResponse(collection));
}

/** The requested start is an open Calendly time, so a link may be minted. */
function mockAvailableAt(startIso: string) {
  vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
    data: { collection: [{ status: "available", start_time: startIso }] }
  } as never);
}

const BOOK_START = "2026-06-12T17:00:00.000Z";

/* The direct row is active by default; individual tests override. */

const THIRTY_MIN = {
  uri: "https://api.calendly.com/event_types/ET30",
  name: "Intro Call",
  duration: 30,
  scheduling_url: "https://calendly.com/acme/intro"
};
const SIXTY_MIN = {
  uri: "https://api.calendly.com/event_types/ET60",
  name: "Consultation",
  duration: 60,
  scheduling_url: "https://calendly.com/acme/consult"
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.mocked(getActiveCalendlyConnection).mockResolvedValue(DIRECT_ROW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("pickCalendlyEventType", () => {
  it("is not_connected when the /users/me proxy call is refused", async () => {
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(null as never);
    expect(await pickCalendlyEventType(BIZ, CONN, 30)).toBe("not_connected");
  });

  it("is not_connected when /users/me has no usable uri", async () => {
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(usersMeResponse(""));
    expect(await pickCalendlyEventType(BIZ, CONN, 30)).toBe("not_connected");

    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({ data: {} } as never);
    expect(await pickCalendlyEventType(BIZ, CONN, 30)).toBe("not_connected");
  });

  it("is not_connected when the /event_types proxy call is refused", async () => {
    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce(usersMeResponse())
      .mockResolvedValueOnce(null as never);
    expect(await pickCalendlyEventType(BIZ, CONN, 30)).toBe("not_connected");
  });

  it("queries event types filtered to the resolved user", async () => {
    mockUserAndEventTypes([THIRTY_MIN]);
    await pickCalendlyEventType(BIZ, CONN, 30);
    expect(vi.mocked(calendlyDirectRequest)).toHaveBeenNthCalledWith(
      2,
      "pat-secret",
      expect.objectContaining({
        endpoint: "/event_types",
        params: expect.objectContaining({ user: USER_URI, active: "true" })
      })
    );
  });

  it("is no_event_types when the collection is missing or empty", async () => {
    mockUserAndEventTypes([]);
    expect(await pickCalendlyEventType(BIZ, CONN, 30)).toBe("no_event_types");

    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce(usersMeResponse())
      .mockResolvedValueOnce({ data: {} } as never);
    expect(await pickCalendlyEventType(BIZ, CONN, 30)).toBe("no_event_types");
  });

  it("drops entries without a uri and explicitly inactive entries", async () => {
    mockUserAndEventTypes([
      { name: "no uri", duration: 30 },
      { ...THIRTY_MIN, active: false }
    ]);
    expect(await pickCalendlyEventType(BIZ, CONN, 30)).toBe("no_event_types");
  });

  it("picks the event type whose duration is closest to the request (tie → first listed)", async () => {
    mockUserAndEventTypes([THIRTY_MIN, SIXTY_MIN]);
    const picked = await pickCalendlyEventType(BIZ, CONN, 50);
    expect(picked).not.toBeTypeOf("string");
    expect((picked as { eventType: { uri: string } }).eventType.uri).toBe(SIXTY_MIN.uri);

    // Tie: 45 is equidistant from 30 and 60 → the first listed wins.
    mockUserAndEventTypes([THIRTY_MIN, SIXTY_MIN]);
    const tied = await pickCalendlyEventType(BIZ, CONN, 45);
    expect((tied as { eventType: { uri: string } }).eventType.uri).toBe(THIRTY_MIN.uri);
  });

  it("defaults a missing name/duration/scheduling_url", async () => {
    mockUserAndEventTypes([{ uri: "https://api.calendly.com/event_types/ETX" }]);
    const picked = await pickCalendlyEventType(BIZ, CONN, 30);
    expect(picked).toEqual({
      eventType: {
        uri: "https://api.calendly.com/event_types/ETX",
        name: "Appointment",
        duration: 30,
        schedulingUrl: null
      }
    });
  });

  it("treats a non-positive duration as the 30-minute default", async () => {
    mockUserAndEventTypes([{ ...THIRTY_MIN, duration: 0 }]);
    const picked = await pickCalendlyEventType(BIZ, CONN, 30);
    expect((picked as { eventType: { duration: number } }).eventType.duration).toBe(30);
  });
});

describe("findCalendlySlots", () => {
  const WINDOW = {
    windowStart: new Date(NOW + 60 * 60_000), // 10:00Z
    windowEnd: new Date(NOW + 26 * 60 * 60_000), // next day 11:00Z
    durationMinutes: 30,
    timezone: "America/Phoenix"
  };

  it("propagates not_connected from event-type selection", async () => {
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(null as never);
    expect(await findCalendlySlots(BIZ, CONN, WINDOW)).toEqual({
      ok: false,
      detail: "calendar_not_connected"
    });
  });

  it("surfaces an account with no active event types", async () => {
    mockUserAndEventTypes([]);
    expect(await findCalendlySlots(BIZ, CONN, WINDOW)).toEqual({
      ok: false,
      detail: "calendly_no_event_types"
    });
  });

  it("rejects a window entirely in the past", async () => {
    mockUserAndEventTypes([THIRTY_MIN]);
    const result = await findCalendlySlots(BIZ, CONN, {
      ...WINDOW,
      windowStart: new Date(NOW - 2 * 60 * 60_000),
      windowEnd: new Date(NOW - 60 * 60_000)
    });
    expect(result).toEqual({ ok: false, detail: "invalid_window" });
  });

  it("is not connected when the available-times proxy call is refused", async () => {
    mockUserAndEventTypes([THIRTY_MIN]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(null as never);
    expect(await findCalendlySlots(BIZ, CONN, WINDOW)).toEqual({
      ok: false,
      detail: "calendar_not_connected"
    });
  });

  it("maps available times to slots with the event type's duration", async () => {
    mockUserAndEventTypes([THIRTY_MIN, SIXTY_MIN]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: {
        collection: [
          { status: "available", start_time: "2026-06-12T15:00:00.000Z" },
          { status: "available", start_time: "2026-06-12T16:00:00.000Z" }
        ]
      }
    } as never);
    const result = await findCalendlySlots(BIZ, CONN, {
      ...WINDOW,
      durationMinutes: 55,
      purpose: "estimate"
    });
    expect(result).toEqual({
      ok: true,
      data: {
        slots: [
          {
            startIso: "2026-06-12T15:00:00.000Z",
            endIso: "2026-06-12T16:00:00.000Z"
          },
          {
            startIso: "2026-06-12T16:00:00.000Z",
            endIso: "2026-06-12T17:00:00.000Z"
          }
        ],
        timezone: "America/Phoenix",
        purpose: "estimate",
        durationMinutes: 60, // the SIXTY_MIN event type won for a 55-min ask
        provider: "calendly",
        eventTypeName: "Consultation",
        schedulingUrl: "https://calendly.com/acme/consult"
      }
    });
  });

  it("clamps each request to 7 days and reads a second week when the first is empty", async () => {
    mockUserAndEventTypes([THIRTY_MIN]);
    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce({ data: { collection: [] } } as never)
      .mockResolvedValueOnce({
        data: {
          collection: [{ status: "available", start_time: "2026-06-20T15:00:00.000Z" }]
        }
      } as never);
    const result = await findCalendlySlots(BIZ, CONN, {
      ...WINDOW,
      windowStart: new Date(NOW - 60 * 60_000), // in the past → clamped forward
      windowEnd: new Date(NOW + 30 * 24 * 60 * 60_000) // past 14 days → two weeks, then stop
    });
    const timesCalls = vi
      .mocked(calendlyDirectRequest)
      .mock.calls.filter((call) => call[1].endpoint === "/event_type_available_times");
    expect(timesCalls).toHaveLength(2);
    const first = timesCalls[0][1] as unknown as { params: { start_time: string; end_time: string } };
    const second = timesCalls[1][1] as unknown as { params: { start_time: string; end_time: string } };
    const firstStart = Date.parse(first.params.start_time);
    const firstEnd = Date.parse(first.params.end_time);
    const secondStart = Date.parse(second.params.start_time);
    const secondEnd = Date.parse(second.params.end_time);
    expect(firstStart).toBe(NOW + CALENDLY_MIN_LEAD_MS);
    expect(firstEnd).toBe(firstStart + CALENDLY_MAX_WINDOW_MS);
    expect(secondStart).toBe(firstEnd);
    expect(secondEnd).toBe(firstStart + CALENDLY_MAX_WINDOW_MS * 2);
    expect((result.data as { slots: Array<{ startIso: string }> }).slots.map((s) => s.startIso)).toEqual([
      "2026-06-20T15:00:00.000Z"
    ]);
  });

  it("does not read a second week once three open times are in hand", async () => {
    mockUserAndEventTypes([THIRTY_MIN]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: {
        collection: [
          { status: "available", start_time: "2026-06-12T15:00:00.000Z" },
          { status: "available", start_time: "2026-06-12T16:00:00.000Z" },
          { status: "available", start_time: "2026-06-12T17:00:00.000Z" },
          { status: "available", start_time: "2026-06-12T18:00:00.000Z" }
        ]
      }
    } as never);
    await findCalendlySlots(BIZ, CONN, {
      ...WINDOW,
      windowEnd: new Date(NOW + 30 * 24 * 60 * 60_000)
    });
    const timesCalls = vi
      .mocked(calendlyDirectRequest)
      .mock.calls.filter((call) => call[1].endpoint === "/event_type_available_times");
    expect(timesCalls).toHaveLength(1);
  });

  it("keeps the first week's slots when the second week cannot be read", async () => {
    mockUserAndEventTypes([THIRTY_MIN]);
    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce({
        data: { collection: [{ status: "available", start_time: "2026-06-12T15:00:00.000Z" }] }
      } as never)
      .mockResolvedValueOnce(null as never);
    const kept = await findCalendlySlots(BIZ, CONN, {
      ...WINDOW,
      windowEnd: new Date(NOW + 30 * 24 * 60 * 60_000)
    });
    expect(kept.ok).toBe(true);
    expect((kept.data as { slots: unknown[] }).slots).toHaveLength(1);

    mockUserAndEventTypes([THIRTY_MIN]);
    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce({ data: { collection: [] } } as never)
      .mockResolvedValueOnce(null as never);
    const missed = await findCalendlySlots(BIZ, CONN, {
      ...WINDOW,
      windowEnd: new Date(NOW + 30 * 24 * 60 * 60_000)
    });
    expect(missed).toEqual({ ok: false, detail: "calendar_not_connected" });
  });

  it("filters unavailable/malformed times, keeps status-less ones, and caps at 3 slots", async () => {
    mockUserAndEventTypes([THIRTY_MIN]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: {
        collection: [
          { status: "unavailable", start_time: "2026-06-12T14:00:00.000Z" },
          { status: "available" }, // no start_time → dropped
          { start_time: "2026-06-12T15:00:00.000Z" }, // status-less → kept
          { status: "available", start_time: "2026-06-12T16:00:00.000Z" },
          { status: "available", start_time: "2026-06-12T17:00:00.000Z" },
          { status: "available", start_time: "2026-06-12T18:00:00.000Z" }
        ]
      }
    } as never);
    const result = await findCalendlySlots(BIZ, CONN, WINDOW);
    const data = result.data as { slots: Array<{ startIso: string }>; purpose: null };
    expect(data.slots.map((s) => s.startIso)).toEqual([
      "2026-06-12T15:00:00.000Z",
      "2026-06-12T16:00:00.000Z",
      "2026-06-12T17:00:00.000Z"
    ]);
    expect(data.purpose).toBeNull();
  });

  it("tolerates a body without a collection", async () => {
    mockUserAndEventTypes([THIRTY_MIN]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({ data: {} } as never);
    const result = await findCalendlySlots(BIZ, CONN, WINDOW);
    expect(result.ok).toBe(true);
    expect((result.data as { slots: unknown[] }).slots).toEqual([]);
  });
});

describe("createCalendlyBookingLink", () => {
  const ARGS = {
    startIso: "2026-06-12T17:00:00.000Z",
    endIso: "2026-06-12T17:30:00.000Z"
  };

  it("propagates not_connected from event-type selection", async () => {
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(null as never);
    expect(await createCalendlyBookingLink(BIZ, CONN, ARGS)).toEqual({
      ok: false,
      detail: "calendar_not_connected"
    });
  });

  it("surfaces an account with no active event types", async () => {
    mockUserAndEventTypes([]);
    expect(await createCalendlyBookingLink(BIZ, CONN, ARGS)).toEqual({
      ok: false,
      detail: "calendly_no_event_types"
    });
  });

  it("creates a single-use scheduling link for the best-matching event type", async () => {
    mockUserAndEventTypes([THIRTY_MIN, SIXTY_MIN]);
    mockAvailableAt(BOOK_START);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: { resource: { booking_url: "https://calendly.com/d/one-off" } }
    } as never);
    const result = await createCalendlyBookingLink(BIZ, CONN, ARGS);
    expect(result).toEqual({
      ok: true,
      detail: "booking_link_created",
      data: {
        eventId: null,
        htmlLink: "https://calendly.com/d/one-off",
        provider: "calendly",
        calendar: "calendly",
        bookingLink: "https://calendly.com/d/one-off",
        eventTypeName: "Intro Call",
        verifiedStartIso: BOOK_START
      }
    });
    expect(vi.mocked(calendlyDirectRequest)).toHaveBeenNthCalledWith(4, "pat-secret", {
      endpoint: "/scheduling_links",
      method: "POST",
      data: { max_event_count: 1, owner: THIRTY_MIN.uri, owner_type: "EventType" }
    });
  });

  it("accepts a start within two minutes and ignores unavailable or unreadable rows", async () => {
    mockUserAndEventTypes([THIRTY_MIN]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: {
        collection: [
          { status: "unavailable", start_time: BOOK_START },
          { start_time: "not-a-date" },
          { status: "available", start_time: "2026-06-12T17:01:00.000Z" }
        ]
      }
    } as never);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: { resource: { booking_url: "https://calendly.com/d/near" } }
    } as never);
    const result = await createCalendlyBookingLink(BIZ, CONN, ARGS);
    expect(result.ok).toBe(true);
    expect((result.data as { verifiedStartIso: string }).verifiedStartIso).toBe(BOOK_START);
  });

  it("refuses a start that is not in the open times and does not mint a link", async () => {
    mockUserAndEventTypes([THIRTY_MIN]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: {
        collection: [{ status: "available", start_time: "2026-06-12T18:00:00.000Z" }]
      }
    } as never);
    const result = await createCalendlyBookingLink(BIZ, CONN, ARGS);
    expect(result.ok).toBe(false);
    expect(result.detail).toBe("slot_unavailable");
    expect(result.message).toContain("Do not say that time works");
    expect((result.data as { slots: Array<{ startIso: string }> }).slots[0].startIso).toBe(
      "2026-06-12T18:00:00.000Z"
    );
    expect(vi.mocked(calendlyDirectRequest).mock.calls.map((call) => call[1].endpoint)).not.toContain(
      "/scheduling_links"
    );
  });

  it("does not mint a link for a start that is already in the past", async () => {
    const result = await createCalendlyBookingLink(BIZ, CONN, {
      startIso: "2020-01-01T17:00:00.000Z",
      endIso: "2020-01-01T17:30:00.000Z"
    });
    expect(result).toMatchObject({ ok: false, detail: "invalid_window" });
    expect(vi.mocked(calendlyDirectRequest)).not.toHaveBeenCalled();
  });

  it("clamps a degenerate window to a 1-minute duration ask", async () => {
    mockUserAndEventTypes([THIRTY_MIN, SIXTY_MIN]);
    mockAvailableAt(BOOK_START);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: { resource: { booking_url: "https://calendly.com/d/x" } }
    } as never);
    // endIso before startIso → Math.max clamps to 1 minute → 30-min type wins.
    const result = await createCalendlyBookingLink(BIZ, CONN, {
      startIso: "2026-06-12T17:00:00.000Z",
      endIso: "2026-06-12T16:00:00.000Z"
    });
    expect(result.ok).toBe(true);
    const link = vi.mocked(calendlyDirectRequest).mock.calls[3][1] as {
      data: { owner: string };
    };
    expect(link.data.owner).toBe(THIRTY_MIN.uri);
  });

  it("is not connected when the available-times call is refused", async () => {
    mockUserAndEventTypes([THIRTY_MIN]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(null as never);
    expect(await createCalendlyBookingLink(BIZ, CONN, ARGS)).toEqual({
      ok: false,
      detail: "calendar_not_connected"
    });
    expect(vi.mocked(calendlyDirectRequest).mock.calls.map((call) => call[1].endpoint)).not.toContain(
      "/scheduling_links"
    );
  });

  it("treats a missing available-times body as no open slots", async () => {
    mockUserAndEventTypes([THIRTY_MIN]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({ data: null } as never);
    const missingBody = await createCalendlyBookingLink(BIZ, CONN, ARGS);
    expect(missingBody).toMatchObject({ ok: false, detail: "slot_unavailable" });
    expect((missingBody.data as { slots: unknown[] }).slots).toEqual([]);

    mockUserAndEventTypes([THIRTY_MIN]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({ data: {} } as never);
    const missingCollection = await createCalendlyBookingLink(BIZ, CONN, ARGS);
    expect(missingCollection).toMatchObject({ ok: false, detail: "slot_unavailable" });
    expect(vi.mocked(calendlyDirectRequest).mock.calls.map((call) => call[1].endpoint)).not.toContain(
      "/scheduling_links"
    );
  });

  it("is not connected when the scheduling-link proxy call is refused", async () => {
    mockUserAndEventTypes([THIRTY_MIN]);
    mockAvailableAt(BOOK_START);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(null as never);
    expect(await createCalendlyBookingLink(BIZ, CONN, ARGS)).toEqual({
      ok: false,
      detail: "calendar_not_connected"
    });
  });

  it("fails when Calendly returns no booking_url", async () => {
    mockUserAndEventTypes([THIRTY_MIN]);
    mockAvailableAt(BOOK_START);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({ data: {} } as never);
    expect(await createCalendlyBookingLink(BIZ, CONN, ARGS)).toEqual({
      ok: false,
      detail: "calendar_book_failed"
    });

    mockUserAndEventTypes([THIRTY_MIN]);
    mockAvailableAt(BOOK_START);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: { resource: { booking_url: "" } }
    } as never);
    expect(await createCalendlyBookingLink(BIZ, CONN, ARGS)).toEqual({
      ok: false,
      detail: "calendar_book_failed"
    });
  });
});

// ── Lifecycle: locate / cancel / reschedule-link ─────────────────────────────

const EVENT_URI = "https://api.calendly.com/scheduled_events/EV1";
const RESCHEDULE_URL = "https://calendly.com/reschedulings/abc123";
const PHONE = "+15485773546";

function scheduledEventsResponse(collection: Array<Record<string, unknown>> | undefined) {
  return { data: { collection } } as never;
}

function inviteesResponse(collection: Array<Record<string, unknown>> | undefined) {
  return { data: { collection } } as never;
}

const MATCHING_INVITEE = {
  email: "Joe@Acme.com",
  text_reminder_number: "+1 (548) 577-3546",
  reschedule_url: RESCHEDULE_URL,
  status: "active"
};

/** Queue /users/me + /scheduled_events (the prefix every lifecycle path issues). */
function mockUserAndEvents(collection: Array<Record<string, unknown>> | undefined) {
  vi.mocked(calendlyDirectRequest)
    .mockResolvedValueOnce(usersMeResponse())
    .mockResolvedValueOnce(scheduledEventsResponse(collection));
}

describe("findCalendlyScheduledEvent", () => {
  it("is not_found immediately when the caller has no phone or email", async () => {
    expect(await findCalendlyScheduledEvent(BIZ, CONN, {})).toBe("not_found");
    expect(await findCalendlyScheduledEvent(BIZ, CONN, { phone: "  ", email: "" })).toBe(
      "not_found"
    );
    expect(await findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "  " })).toBe("not_found");
    expect(vi.mocked(calendlyDirectRequest)).not.toHaveBeenCalled();
  });

  it("is not_connected when /users/me or the events listing is refused", async () => {
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(null as never);
    expect(await findCalendlyScheduledEvent(BIZ, CONN, { phone: PHONE })).toBe("not_connected");

    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce(usersMeResponse())
      .mockResolvedValueOnce(null as never);
    expect(await findCalendlyScheduledEvent(BIZ, CONN, { phone: PHONE })).toBe("not_connected");
  });

  it("is not_connected when an invitee listing is refused mid-scan", async () => {
    mockUserAndEvents([{ uri: EVENT_URI }]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(null as never);
    expect(await findCalendlyScheduledEvent(BIZ, CONN, { phone: PHONE })).toBe("not_connected");
  });

  it("lists ACTIVE upcoming events for the resolved user, earliest first", async () => {
    mockUserAndEvents([]);
    await findCalendlyScheduledEvent(BIZ, CONN, { phone: PHONE });
    const listCall = vi.mocked(calendlyDirectRequest).mock.calls[1][1] as {
      endpoint: string;
      params: Record<string, string>;
    };
    expect(listCall.endpoint).toBe("/scheduled_events");
    expect(listCall.params).toMatchObject({
      user: USER_URI,
      status: "active",
      sort: "start_time:asc"
    });
    expect(Date.parse(listCall.params.min_start_time)).toBe(NOW);
  });

  it("reads a named event directly, even with no phone or email", async () => {
    const EV2_URI = "https://api.calendly.com/scheduled_events/EV2";
    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce({ data: { resource: { uri: EV2_URI, status: "active" } } } as never)
      .mockResolvedValueOnce(
        inviteesResponse([null as never, { email: "ada@example.com", status: "active" }])
      );
    const found = await findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV2" });
    expect(found).toEqual({
      event: { eventUri: EV2_URI, eventUuid: "EV2", rescheduleUrl: null }
    });
    const eventCall = vi.mocked(calendlyDirectRequest).mock.calls[0][1] as { endpoint: string };
    expect(eventCall.endpoint).toBe("/scheduled_events/EV2");
    expect(vi.mocked(calendlyDirectRequest).mock.calls.some((c) => {
      const req = c[1] as { endpoint?: string };
      return req.endpoint === "/scheduled_events";
    })).toBe(false);
  });

  it("prefers the invitee whose phone matches the named event", async () => {
    const EV2_URI = "https://api.calendly.com/scheduled_events/EV2";
    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce({ data: { resource: { uri: EV2_URI, status: "active" } } } as never)
      .mockResolvedValueOnce(
        inviteesResponse([
          { email: "other@example.com", reschedule_url: "https://calendly.com/reschedulings/other" },
          MATCHING_INVITEE
        ])
      );
    const found = await findCalendlyScheduledEvent(BIZ, CONN, {
      phone: PHONE,
      eventUuid: "EV2"
    });
    expect(found).toEqual({
      event: { eventUri: EV2_URI, eventUuid: "EV2", rescheduleUrl: RESCHEDULE_URL }
    });
  });

  it("does not hand back another invitee's link when the phone and email miss", async () => {
    const EV2_URI = "https://api.calendly.com/scheduled_events/EV2";
    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce({ data: { resource: { uri: EV2_URI, status: "active" } } } as never)
      .mockResolvedValueOnce(
        inviteesResponse([
          {
            email: "other@example.com",
            text_reminder_number: "+15550001111",
            reschedule_url: "https://calendly.com/reschedulings/other"
          }
        ])
      );
    expect(
      await findCalendlyScheduledEvent(BIZ, CONN, {
        phone: PHONE,
        email: "ada@example.com",
        eventUuid: "EV2"
      })
    ).toBe("not_found");

    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce({ data: { resource: { uri: EV2_URI, status: "active" } } } as never)
      .mockResolvedValueOnce(
        inviteesResponse([
          { email: "other@example.com", reschedule_url: "https://calendly.com/reschedulings/other" }
        ])
      );
    expect(
      await findCalendlyScheduledEvent(BIZ, CONN, { email: "ada@example.com", eventUuid: "EV2" })
    ).toBe("not_found");
  });

  it("uses the email match on a named event when the phone does not match", async () => {
    const EV2_URI = "https://api.calendly.com/scheduled_events/EV2";
    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce({ data: { resource: { uri: EV2_URI, status: "active" } } } as never)
      .mockResolvedValueOnce(
        inviteesResponse([
          { email: "someone@example.com", text_reminder_number: "+15550001111" },
          { email: "Joe@Acme.com", reschedule_url: RESCHEDULE_URL }
        ])
      );
    const found = await findCalendlyScheduledEvent(BIZ, CONN, {
      phone: PHONE,
      email: "joe@acme.com",
      eventUuid: "EV2"
    });
    expect(found).toEqual({
      event: { eventUri: EV2_URI, eventUuid: "EV2", rescheduleUrl: RESCHEDULE_URL }
    });
  });

  it("a named event that Calendly does not have, or that is already canceled, is not found", async () => {
    vi.mocked(calendlyDirectRequest).mockRejectedValueOnce(
      Object.assign(new Error("missing"), { status: 404 })
    );
    expect(
      await findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV9" })
    ).toBe("not_found");

    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: { resource: { uri: EVENT_URI, status: "canceled" } }
    } as never);
    expect(
      await findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV1" })
    ).toBe("not_found");

    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: { resource: { status: "active" } }
    } as never);
    expect(
      await findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV1" })
    ).toBe("not_found");

    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: { resource: { uri: "", status: "active" } }
    } as never);
    expect(
      await findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV1" })
    ).toBe("not_found");

    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({ data: null } as never);
    expect(
      await findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV1" })
    ).toBe("not_found");

    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce({ data: { resource: { uri: EVENT_URI, status: "active" } } } as never)
      .mockResolvedValueOnce(inviteesResponse([{ status: "canceled" }]));
    expect(
      await findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV1" })
    ).toBe("not_found");

    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce({ data: { resource: { uri: EVENT_URI, status: "active" } } } as never)
      .mockResolvedValueOnce({ data: {} } as never);
    expect(
      await findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV1" })
    ).toBe("not_found");

    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce({ data: { resource: { uri: EVENT_URI, status: "active" } } } as never)
      .mockResolvedValueOnce({ data: null } as never);
    expect(
      await findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV1" })
    ).toBe("not_found");
  });

  it("a refused read of a named event is not connected, and other failures propagate", async () => {
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(null as never);
    expect(
      await findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV1" })
    ).toBe("not_connected");

    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce({ data: { resource: { uri: EVENT_URI, status: "active" } } } as never)
      .mockResolvedValueOnce(null as never);
    expect(
      await findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV1" })
    ).toBe("not_connected");

    vi.mocked(calendlyDirectRequest).mockRejectedValueOnce(
      Object.assign(new Error("boom"), { status: 500 })
    );
    await expect(
      findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV1" })
    ).rejects.toThrow(/boom/);

    vi.mocked(calendlyDirectRequest).mockRejectedValueOnce(new Error("plain"));
    await expect(
      findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV1" })
    ).rejects.toThrow(/plain/);

    vi.mocked(calendlyDirectRequest).mockRejectedValueOnce("nope");
    await expect(
      findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV1" })
    ).rejects.toBe("nope");

    vi.mocked(calendlyDirectRequest).mockRejectedValueOnce(null);
    await expect(
      findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV1" })
    ).rejects.toBeNull();

    vi.mocked(calendlyDirectRequest).mockRejectedValueOnce({ status: "404" });
    await expect(
      findCalendlyScheduledEvent(BIZ, CONN, { eventUuid: "EV1" })
    ).rejects.toEqual({ status: "404" });
  });

  it("matches an invitee by SMS number digits (formatting-insensitive)", async () => {
    mockUserAndEvents([{ uri: EVENT_URI }]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(
      // Email-less invitee: SMS number alone must carry the match.
      inviteesResponse([{ ...MATCHING_INVITEE, email: undefined }])
    );
    const found = await findCalendlyScheduledEvent(BIZ, CONN, { phone: PHONE });
    expect(found).toEqual({
      event: { eventUri: EVENT_URI, eventUuid: "EV1", rescheduleUrl: RESCHEDULE_URL }
    });
  });

  it("matches across country-code variants (national vs E.164) but never on loose suffixes", async () => {
    // Calendly stored the NATIONAL form; our side holds E.164, still a match.
    mockUserAndEvents([{ uri: EVENT_URI }]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(
      inviteesResponse([{ ...MATCHING_INVITEE, text_reminder_number: "(548) 577-3546" }])
    );
    expect(await findCalendlyScheduledEvent(BIZ, CONN, { phone: PHONE })).not.toBe("not_found");

    // The reverse: Calendly stored E.164, the caller passed the national form.
    mockUserAndEvents([{ uri: EVENT_URI }]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(
      inviteesResponse([MATCHING_INVITEE])
    );
    expect(
      await findCalendlyScheduledEvent(BIZ, CONN, { phone: "548-577-3546" })
    ).not.toBe("not_found");

    // A DIFFERENT number sharing no suffix must not match.
    mockUserAndEvents([{ uri: EVENT_URI }]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(
      inviteesResponse([{ ...MATCHING_INVITEE, text_reminder_number: "+15550001111" }])
    );
    expect(await findCalendlyScheduledEvent(BIZ, CONN, { phone: PHONE })).toBe("not_found");

    // Short strings (below 7 digits) only match on EXACT equality, a bare
    // suffix of a real number is too ambiguous to act on.
    mockUserAndEvents([{ uri: EVENT_URI }]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(
      inviteesResponse([{ ...MATCHING_INVITEE, text_reminder_number: "773546" }])
    );
    expect(await findCalendlyScheduledEvent(BIZ, CONN, { phone: PHONE })).toBe("not_found");

    mockUserAndEvents([{ uri: EVENT_URI }]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(
      inviteesResponse([{ ...MATCHING_INVITEE, text_reminder_number: "773546" }])
    );
    expect(
      await findCalendlyScheduledEvent(BIZ, CONN, { phone: "77-35-46" })
    ).not.toBe("not_found");
  });

  it("phone match beats an earlier email-only match when both identities are supplied", async () => {
    const EV2_URI = "https://api.calendly.com/scheduled_events/EV2";
    mockUserAndEvents([{ uri: EVENT_URI }, { uri: EV2_URI }]);
    vi.mocked(calendlyDirectRequest)
      // EV1 (earlier): the supplied email but a DIFFERENT SMS number, this
      // is someone else's booking under a shared/stale email.
      .mockResolvedValueOnce(
        inviteesResponse([
          { email: "joe@acme.com", text_reminder_number: "+15550001111", reschedule_url: "x" }
        ])
      )
      // EV2 (later): the surface-verified phone.
      .mockResolvedValueOnce(inviteesResponse([MATCHING_INVITEE]));
    const found = await findCalendlyScheduledEvent(BIZ, CONN, {
      phone: PHONE,
      email: "joe@acme.com"
    });
    expect(found).toEqual({
      event: { eventUri: EV2_URI, eventUuid: "EV2", rescheduleUrl: RESCHEDULE_URL }
    });
  });

  it("falls back to the EARLIEST email match when no event matches the phone", async () => {
    const EV2_URI = "https://api.calendly.com/scheduled_events/EV2";
    mockUserAndEvents([{ uri: EVENT_URI }, { uri: EV2_URI }]);
    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce(
        inviteesResponse([{ email: "joe@acme.com", reschedule_url: RESCHEDULE_URL }])
      )
      // A second email match later must not displace the earliest one.
      .mockResolvedValueOnce(inviteesResponse([{ email: "joe@acme.com", reschedule_url: "y" }]));
    const found = await findCalendlyScheduledEvent(BIZ, CONN, {
      phone: PHONE,
      email: "joe@acme.com"
    });
    expect(found).toEqual({
      event: { eventUri: EVENT_URI, eventUuid: "EV1", rescheduleUrl: RESCHEDULE_URL }
    });
  });

  it("matches an invitee by email case-insensitively", async () => {
    mockUserAndEvents([{ uri: EVENT_URI }]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(
      inviteesResponse([MATCHING_INVITEE])
    );
    const found = await findCalendlyScheduledEvent(BIZ, CONN, { email: "joe@acme.com" });
    expect(found).not.toBe("not_found");
  });

  it("skips canceled invitees, other people's events, uri-less rows, and malformed bodies", async () => {
    mockUserAndEvents([
      { start_time: "2026-06-13T15:00:00Z" }, // no uri → skipped
      { uri: "https://api.calendly.com/scheduled_events/" }, // empty uuid → skipped
      { uri: "https://api.calendly.com/scheduled_events/OTHER" },
      { uri: EVENT_URI }
    ]);
    vi.mocked(calendlyDirectRequest)
      // OTHER: a canceled matching invitee and a stranger, neither counts.
      .mockResolvedValueOnce(
        inviteesResponse([
          { ...MATCHING_INVITEE, status: "canceled" },
          { email: "someone@else.com", text_reminder_number: "+15550001111" }
        ])
      )
      // EV1: matching invitee without a reschedule_url (null is preserved).
      .mockResolvedValueOnce(
        inviteesResponse([{ email: "joe@acme.com", reschedule_url: "" }])
      );
    const found = await findCalendlyScheduledEvent(BIZ, CONN, {
      phone: PHONE,
      email: "joe@acme.com"
    });
    expect(found).toEqual({
      event: { eventUri: EVENT_URI, eventUuid: "EV1", rescheduleUrl: null }
    });
  });

  it("never matches on empty invitee fields and tolerates missing collections", async () => {
    mockUserAndEvents([{ uri: EVENT_URI }, { uri: "https://api.calendly.com/scheduled_events/EV2" }]);
    vi.mocked(calendlyDirectRequest)
      // Invitee with NO phone must not match a phone-only caller; body
      // without a collection is an empty scan, not a crash.
      .mockResolvedValueOnce(inviteesResponse([{ email: "joe@acme.com" }]))
      .mockResolvedValueOnce({ data: {} } as never);
    expect(await findCalendlyScheduledEvent(BIZ, CONN, { phone: PHONE })).toBe("not_found");
  });

  it("tolerates an events body without a collection", async () => {
    mockUserAndEvents(undefined);
    expect(await findCalendlyScheduledEvent(BIZ, CONN, { phone: PHONE })).toBe("not_found");
  });
});

describe("cancelCalendlyAppointment", () => {
  it("maps locate outcomes: not_connected and not_found", async () => {
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(null as never);
    expect(await cancelCalendlyAppointment(BIZ, CONN, { phone: PHONE })).toEqual({
      ok: false,
      detail: "calendar_not_connected"
    });

    mockUserAndEvents([]);
    expect(await cancelCalendlyAppointment(BIZ, CONN, { phone: PHONE })).toEqual({
      ok: false,
      detail: "booking_not_found"
    });
  });

  it("POSTs a real cancellation for the located event", async () => {
    mockUserAndEvents([{ uri: EVENT_URI }]);
    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce(inviteesResponse([MATCHING_INVITEE]))
      .mockResolvedValueOnce({ data: { resource: {} } } as never);

    const result = await cancelCalendlyAppointment(BIZ, CONN, { phone: PHONE });
    expect(result).toEqual({
      ok: true,
      data: { eventId: "EV1", provider: "calendly", canceled: true }
    });
    const cancelCall = vi.mocked(calendlyDirectRequest).mock.calls[3][1] as {
      endpoint: string;
      method: string;
    };
    expect(cancelCall.endpoint).toBe("/scheduled_events/EV1/cancellation");
    expect(cancelCall.method).toBe("POST");
  });

  it("a refused cancellation POST is a FAILED MUTATION, never calendar_not_connected", async () => {
    // The locate steps just succeeded, misreporting a missing calendar
    // would steer the model to "you cannot cancel any appointment".
    mockUserAndEvents([{ uri: EVENT_URI }]);
    vi.mocked(calendlyDirectRequest)
      .mockResolvedValueOnce(inviteesResponse([MATCHING_INVITEE]))
      .mockResolvedValueOnce(null as never);
    expect(await cancelCalendlyAppointment(BIZ, CONN, { phone: PHONE })).toEqual({
      ok: false,
      detail: "calendar_cancel_failed"
    });
  });
});

describe("createCalendlyRescheduleLink", () => {
  it("maps locate outcomes: not_connected and not_found", async () => {
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(null as never);
    expect(await createCalendlyRescheduleLink(BIZ, CONN, { phone: PHONE })).toEqual({
      ok: false,
      detail: "calendar_not_connected"
    });

    mockUserAndEvents([]);
    expect(await createCalendlyRescheduleLink(BIZ, CONN, { phone: PHONE })).toEqual({
      ok: false,
      detail: "booking_not_found"
    });
  });

  it("returns the invitee's reschedule link with the NOT-done detail", async () => {
    mockUserAndEvents([{ uri: EVENT_URI }]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(
      inviteesResponse([MATCHING_INVITEE])
    );
    expect(await createCalendlyRescheduleLink(BIZ, CONN, { phone: PHONE })).toEqual({
      ok: true,
      detail: "reschedule_link_created",
      data: {
        eventId: "EV1",
        provider: "calendly",
        rescheduleLink: RESCHEDULE_URL,
        rescheduled: false
      }
    });
  });

  it("fails (not fabricates) when the matched invitee has no reschedule_url", async () => {
    mockUserAndEvents([{ uri: EVENT_URI }]);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce(
      inviteesResponse([{ ...MATCHING_INVITEE, reschedule_url: undefined }])
    );
    expect(await createCalendlyRescheduleLink(BIZ, CONN, { phone: PHONE })).toEqual({
      ok: false,
      detail: "calendar_reschedule_failed"
    });
  });
});
describe("multi-account row selection (conn.connectionId)", () => {
  // Persistent per-test impls (a flow makes SEVERAL transport calls), reset
  // to the not-found default afterward so nothing leaks into later suites.
  afterEach(async () => {
    const { getCalendlyConnectionById } = await import("@/lib/db/calendly-connections");
    vi.mocked(getCalendlyConnectionById).mockReset();
    vi.mocked(getCalendlyConnectionById).mockImplementation(async () => null);
  });

  it("uses the NAMED row's PAT when the id resolves (never the primary)", async () => {
    const { getCalendlyConnectionById } = await import("@/lib/db/calendly-connections");
    vi.mocked(getCalendlyConnectionById).mockResolvedValue({
      ...(DIRECT_ROW as Record<string, unknown>),
      id: "calendly-row-2",
      accessToken: "pat-liz"
    } as never);
    mockUserAndEventTypes([THIRTY_MIN]);
    mockAvailableAt(BOOK_START);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: { resource: { booking_url: "https://calendly.com/d/direct" } }
    } as never);
    const result = await createCalendlyBookingLink(BIZ, CONN, {
      startIso: "2026-06-12T17:00:00.000Z",
      endIso: "2026-06-12T17:30:00.000Z"
    });
    expect(result.ok).toBe(true);
    expect(vi.mocked(calendlyDirectRequest)).toHaveBeenNthCalledWith(1, "pat-liz", {
      endpoint: "/users/me",
      method: "GET"
    });
    // The primary lookup never ran: the row id decided.
    expect(getActiveCalendlyConnection).not.toHaveBeenCalled();
  });

  it("REFUSES a resolved-but-disabled row instead of falling back to the primary", async () => {
    const { getCalendlyConnectionById } = await import("@/lib/db/calendly-connections");
    vi.mocked(getCalendlyConnectionById).mockResolvedValue({
      ...(DIRECT_ROW as Record<string, unknown>),
      is_active: false
    } as never);
    expect(
      await createCalendlyBookingLink(BIZ, CONN, {
        startIso: "2026-06-12T17:00:00.000Z",
        endIso: "2026-06-12T17:30:00.000Z"
      })
    ).toEqual({ ok: false, detail: "calendar_lookup_failed" });
    expect(vi.mocked(calendlyDirectRequest)).not.toHaveBeenCalled();
    expect(getActiveCalendlyConnection).not.toHaveBeenCalled();
  });

  it("REFUSES a needs_reauth row without calling Calendly", async () => {
    const { getCalendlyConnectionById } = await import("@/lib/db/calendly-connections");
    vi.mocked(getCalendlyConnectionById).mockResolvedValue({
      ...(DIRECT_ROW as Record<string, unknown>),
      is_active: true,
      needs_reauth: true
    } as never);
    expect(
      await createCalendlyBookingLink(BIZ, CONN, {
        startIso: "2026-06-12T17:00:00.000Z",
        endIso: "2026-06-12T17:30:00.000Z"
      })
    ).toEqual({ ok: false, detail: "calendar_lookup_failed" });
    expect(vi.mocked(calendlyDirectRequest)).not.toHaveBeenCalled();
    expect(getActiveCalendlyConnection).not.toHaveBeenCalled();
  });

  it("a needs_reauth primary is a failed read, not another account's slots", async () => {
    const { getCalendlyConnectionById } = await import("@/lib/db/calendly-connections");
    vi.mocked(getCalendlyConnectionById).mockResolvedValue({
      ...(DIRECT_ROW as Record<string, unknown>),
      is_active: true,
      needs_reauth: true,
      account_email: "redacted11@example.com"
    } as never);
    expect(
      await findCalendlySlots(BIZ, CONN, {
        windowStart: new Date(NOW),
        windowEnd: new Date(NOW + 60 * 60_000),
        durationMinutes: 30,
        timezone: "UTC"
      })
    ).toEqual({ ok: false, detail: "calendar_lookup_failed" });
    expect(vi.mocked(calendlyDirectRequest)).not.toHaveBeenCalled();
    expect(getActiveCalendlyConnection).not.toHaveBeenCalled();
  });

  it("treats a row lookup error as no readable calendar", async () => {
    const { getCalendlyConnectionById } = await import("@/lib/db/calendly-connections");
    vi.mocked(getCalendlyConnectionById).mockRejectedValue(new Error("db down"));
    vi.mocked(getActiveCalendlyConnection).mockResolvedValue(null);
    expect(
      await findCalendlySlots(BIZ, CONN, {
        windowStart: new Date(NOW),
        windowEnd: new Date(NOW + 60 * 60_000),
        durationMinutes: 30,
        timezone: "UTC"
      })
    ).toEqual({ ok: false, detail: "calendar_not_connected" });
    vi.mocked(getCalendlyConnectionById).mockResolvedValue(null);
  });

  it("a conn with NO id at all goes straight to the primary (no byId probe)", async () => {
    const { getCalendlyConnectionById } = await import("@/lib/db/calendly-connections");
    mockUserAndEventTypes([THIRTY_MIN]);
    mockAvailableAt(BOOK_START);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: { resource: { booking_url: "https://calendly.com/d/direct" } }
    } as never);
    const result = await createCalendlyBookingLink(
      BIZ,
      { provider: "calendly", providerConfigKey: "calendly-direct", connectionId: "" } as never,
      { startIso: "2026-06-12T17:00:00.000Z", endIso: "2026-06-12T17:30:00.000Z" }
    );
    expect(result.ok).toBe(true);
    expect(getCalendlyConnectionById).not.toHaveBeenCalled();
    expect(getActiveCalendlyConnection).toHaveBeenCalled();
  });

  it("falls back to the primary when the id matches no row (legacy conns, test shapes)", async () => {
    const { getCalendlyConnectionById } = await import("@/lib/db/calendly-connections");
    vi.mocked(getCalendlyConnectionById).mockRejectedValue(new Error("invalid uuid"));
    mockUserAndEventTypes([THIRTY_MIN]);
    mockAvailableAt(BOOK_START);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: { resource: { booking_url: "https://calendly.com/d/direct" } }
    } as never);
    const result = await createCalendlyBookingLink(BIZ, CONN, {
      startIso: "2026-06-12T17:00:00.000Z",
      endIso: "2026-06-12T17:30:00.000Z"
    });
    expect(result.ok).toBe(true);
    expect(vi.mocked(calendlyDirectRequest)).toHaveBeenNthCalledWith(1, "pat-secret", {
      endpoint: "/users/me",
      method: "GET"
    });
  });
});

describe("direct-PAT-only transport guard", () => {
  it("passes the stored PAT to every direct call", async () => {
    mockUserAndEventTypes([THIRTY_MIN]);
    mockAvailableAt(BOOK_START);
    vi.mocked(calendlyDirectRequest).mockResolvedValueOnce({
      data: { resource: { booking_url: "https://calendly.com/d/direct" } }
    } as never);
    const result = await createCalendlyBookingLink(BIZ, CONN, {
      startIso: "2026-06-12T17:00:00.000Z",
      endIso: "2026-06-12T17:30:00.000Z"
    });
    expect(result.ok).toBe(true);
    expect(vi.mocked(calendlyDirectRequest)).toHaveBeenNthCalledWith(1, "pat-secret", {
      endpoint: "/users/me",
      method: "GET"
    });
  });

  it("is calendar_not_connected when the direct row is missing or inactive", async () => {
    vi.mocked(getActiveCalendlyConnection).mockResolvedValue(null);
    expect(
      await createCalendlyBookingLink(BIZ, CONN, {
        startIso: "2026-06-12T17:00:00.000Z",
        endIso: "2026-06-12T17:30:00.000Z"
      })
    ).toEqual({ ok: false, detail: "calendar_not_connected" });
    expect(vi.mocked(calendlyDirectRequest)).not.toHaveBeenCalled();
  });

  it("maps a legacy Nango-key conn to not-connected without touching the API or the PAT row", async () => {
    expect(
      await createCalendlyBookingLink(BIZ, LEGACY_NANGO_CONN, {
        startIso: "2026-06-12T17:00:00.000Z",
        endIso: "2026-06-12T17:30:00.000Z"
      })
    ).toEqual({ ok: false, detail: "calendar_not_connected" });
    expect(vi.mocked(calendlyDirectRequest)).not.toHaveBeenCalled();
    expect(vi.mocked(getActiveCalendlyConnection)).not.toHaveBeenCalled();
  });
});
