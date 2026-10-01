import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/cal-connections", () => ({
  getCalConnectionById: vi.fn(),
  updateCalTokens: vi.fn(),
  markCalHealthy: vi.fn()
}));
vi.mock("@/lib/connections/reauth", () => ({
  markConnectionNeedsReauth: vi.fn()
}));
vi.mock("@/lib/cal/oauth", () => ({
  refreshCalTokens: vi.fn(),
  CalOAuthError: class CalOAuthError extends Error {
    code: string;
    status?: number;
    constructor(code: string, message: string, status?: number) {
      super(message);
      this.code = code;
      this.status = status;
    }
  }
}));

import { markConnectionNeedsReauth } from "@/lib/connections/reauth";
import { CalOAuthError, refreshCalTokens } from "@/lib/cal/oauth";
import { markCalHealthy, updateCalTokens } from "@/lib/db/cal-connections";
import {
  CalApiError,
  calBookingPhone,
  cancelCalBooking,
  createCalBooking,
  createCalWebhook,
  fetchCalProfile,
  listCalEventTypes,
  listCalSlotStarts,
  listCalUpcomingBookings,
  rescheduleCalBooking
} from "@/lib/cal/client";

const CONN = {
  id: "cal-1",
  accessToken: "access",
  refreshToken: "refresh",
  token_expires_at: "2099-01-01T00:00:00.000Z",
  needs_reauth: false
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

describe("Cal.com API client", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lists, books, cancels, reschedules, and registers a webhook", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/event-types")) {
          return jsonResponse({
            data: {
              eventTypes: [
                { id: "4", slug: "chat", length: 45 },
                { id: 1, title: "Intro", lengthInMinutes: 30 },
                { nope: true }
              ]
            }
          });
        }
        if (String(url).includes("/slots")) {
          return jsonResponse({ data: { day: [{ start: "2027-01-01T15:00:00.000Z" }, { start: "" }], note: "skip" } });
        }
        if (String(url).includes("/cancel")) return jsonResponse({ status: "success" });
        if (String(url).includes("/reschedule")) return jsonResponse({ data: { uid: "bk_2" } });
        if (String(url).includes("/webhooks")) return jsonResponse({ data: { id: "wh_1" } });
        if (String(url).includes("/bookings")) return jsonResponse({ data: { uid: "bk_1" } });
        return jsonResponse({}, 500);
      })
    );
    await expect(listCalEventTypes(CONN as never)).resolves.toEqual([
      { id: "4", title: "chat", lengthMinutes: 45 },
      { id: "1", title: "Intro", lengthMinutes: 30 }
    ]);
    await expect(
      listCalSlotStarts(CONN as never, {
        eventTypeId: "1",
        startIso: "2027-01-01T00:00:00.000Z",
        endIso: "2027-01-02T00:00:00.000Z",
        timeZone: "UTC"
      })
    ).resolves.toEqual(["2027-01-01T15:00:00.000Z"]);
    await expect(
      createCalBooking(CONN as never, {
        eventTypeId: "1",
        startIso: "2027-01-01T15:00:00.000Z",
        name: "Ada",
        email: "a@b.co",
        timeZone: "UTC",
        phone: "+1555",
        notes: "hi"
      })
    ).resolves.toBe("bk_1");
    await expect(
      createCalBooking(CONN as never, {
        eventTypeId: "not-a-number",
        startIso: "2027-01-01T15:00:00.000Z",
        name: "Ada",
        email: "a@b.co",
        timeZone: "UTC",
        phone: null,
        notes: null
      })
    ).resolves.toBe("bk_1");
    await cancelCalBooking(CONN as never, "bk_1");
    await expect(rescheduleCalBooking(CONN as never, "bk_1", "2027-01-02T15:00:00.000Z")).resolves.toBe("bk_2");
    await expect(createCalWebhook(CONN as never, { subscriberUrl: "https://example.com/hook", secret: "s" })).resolves.toBe(
      "wh_1"
    );
    expect(markCalHealthy).toHaveBeenCalled();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/reschedule")) return jsonResponse({ data: {} });
        return jsonResponse({ data: [] });
      })
    );
    await expect(rescheduleCalBooking(CONN as never, "bk_1", "2027-01-02T15:00:00.000Z")).resolves.toBe("bk_1");
  });

  it("lists upcoming bookings by email and from an unfiltered page", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const href = String(url);
      if (href.includes("attendeeEmail")) {
        return jsonResponse({
          data: [
            { uid: "bk_1", start: "2027-06-01T15:00:00.000Z", title: "Intro", attendees: [{ email: "a@b.co", phoneNumber: "+1555" }] },
            { id: 9 },
            { uid: "no-start" },
            { title: "no start" },
            { uid: "blank-phone", start: "2027-08-01T15:00:00.000Z", attendees: [{ phoneNumber: "  ", phone: "555" }] },
            { uid: "weird-attendees", start: "2027-08-02T15:00:00.000Z", attendees: "nope" }
          ]
        });
      }
      return jsonResponse({
        data: {
          bookings: [
            { id: 4, startTime: "2027-07-01T15:00:00.000Z", attendees: [{ phone: "555" }] },
            { nope: true }
          ]
        }
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(listCalUpcomingBookings(CONN as never, " A@b.co ")).resolves.toEqual([
      {
        eventId: "bk_1",
        startIso: "2027-06-01T15:00:00.000Z",
        title: "Intro",
        attendeeEmail: "a@b.co",
        attendeePhone: "+1555"
      },
      {
        eventId: "blank-phone",
        startIso: "2027-08-01T15:00:00.000Z",
        title: null,
        attendeeEmail: null,
        attendeePhone: "555"
      },
      {
        eventId: "weird-attendees",
        startIso: "2027-08-02T15:00:00.000Z",
        title: null,
        attendeeEmail: null,
        attendeePhone: null
      }
    ]);
    expect(String(fetchMock.mock.calls[0][0])).toContain("attendeeEmail=A%40b.co");
    await expect(listCalUpcomingBookings(CONN as never, null)).resolves.toEqual([
      {
        eventId: "4",
        startIso: "2027-07-01T15:00:00.000Z",
        title: null,
        attendeeEmail: null,
        attendeePhone: "555"
      }
    ]);
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ data: {} })));
    await expect(listCalUpcomingBookings(CONN as never, "")).resolves.toEqual([]);
  });

  it("reads the SMS reminder number when the attendee object has no phone", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          data: [
            {
              uid: "direct",
              start: "2027-06-01T15:00:00.000Z",
              attendees: [{ phoneNumber: "+1555", phone: "ignored" }],
              bookingFieldsResponses: { smsReminderNumber: "+1999" }
            },
            {
              uid: "reminder",
              start: "2027-06-02T15:00:00.000Z",
              attendees: [{ phoneNumber: "  " }],
              bookingFieldsResponses: { location: "zoom", smsReminderNumber: "+17706306281" }
            },
            {
              uid: "responses",
              start: "2027-06-03T15:00:00.000Z",
              responses: { smsReminderNumber: { value: "+15551111" }, location: { value: "zoom" } }
            },
            {
              uid: "user-fields",
              start: "2027-06-04T15:00:00.000Z",
              bookingFieldsResponses: null,
              responses: { attendeePhoneNumber: { value: "  " } },
              userFieldsResponses: { phone: "555000" }
            },
            {
              uid: "empty",
              start: "2027-06-05T15:00:00.000Z",
              bookingFieldsResponses: { smsReminderNumber: { value: 12 }, notes: "x" },
              responses: "nope",
              userFieldsResponses: 4
            },
            {
              uid: "blank-field",
              start: "2027-06-06T15:00:00.000Z",
              attendees: ["nope"],
              bookingFieldsResponses: { phone: "" }
            },
            {
              uid: "attendee-phone",
              start: "2027-06-07T15:00:00.000Z",
              attendees: [{ phoneNumber: null, phone: "+1222" }]
            },
            {
              uid: "attendee-object",
              start: "2027-06-08T15:00:00.000Z",
              attendees: [{ phone: { value: "+1444" } }]
            }
          ]
        })
      )
    );
    const rows = await listCalUpcomingBookings(CONN as never, null);
    expect(rows.map((row) => [row.eventId, row.attendeePhone])).toEqual([
      ["direct", "+1555"],
      ["reminder", "+17706306281"],
      ["responses", "+15551111"],
      ["user-fields", "555000"],
      ["empty", null],
      ["blank-field", null],
      ["attendee-phone", "+1222"],
      ["attendee-object", "+1444"]
    ]);
    expect(calBookingPhone({})).toBeNull();
    expect(calBookingPhone({ responses: { phone: { value: "" } } })).toBeNull();
  });

  it("refreshes an expiring token and marks reconnect on rejection", async () => {
    const expiring = { ...CONN, token_expires_at: "2000-01-01T00:00:00.000Z" };
    vi.mocked(refreshCalTokens).mockResolvedValue({
      accessToken: "new",
      refreshToken: "new-r",
      expiresAt: new Date("2099-01-01T00:00:00.000Z")
    });
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ data: [] })));
    await listCalEventTypes(expiring as never);
    expect(updateCalTokens).toHaveBeenCalled();

    vi.mocked(refreshCalTokens).mockRejectedValue(new CalOAuthError("invalid_grant", "dead", 400));
    const stillExpired = { ...CONN, token_expires_at: "2000-01-01T00:00:00.000Z" };
    await expect(listCalEventTypes(stillExpired as never)).rejects.toBeInstanceOf(CalApiError);
    expect(markConnectionNeedsReauth).toHaveBeenCalledWith("cal_connections", "cal-1");

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "no" }, 401)));
    vi.mocked(refreshCalTokens).mockResolvedValue({
      accessToken: "new",
      refreshToken: "new-r",
      expiresAt: new Date("2099-01-01T00:00:00.000Z")
    });
    const fresh = { ...CONN, token_expires_at: "2099-01-01T00:00:00.000Z" };
    await expect(listCalEventTypes(fresh as never)).rejects.toMatchObject({ code: "needs_reauth" });

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "no" }, 500)));
    await expect(listCalEventTypes(fresh as never)).rejects.toMatchObject({ code: "request_failed" });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      })
    );
    await expect(listCalEventTypes(fresh as never)).rejects.toMatchObject({ code: "upstream_timeout" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("down");
      })
    );
    await expect(listCalEventTypes(fresh as never)).rejects.toMatchObject({ code: "upstream_unreachable" });
    vi.mocked(refreshCalTokens).mockRejectedValue(new Error("blip"));
    await expect(listCalEventTypes(stillExpired as never)).rejects.toThrow("blip");

    await expect(listCalEventTypes({ ...CONN, needs_reauth: true, accessToken: "" } as never)).rejects.toMatchObject({
      code: "needs_reauth"
    });
  });

  it("reads a profile and loads a stored connection", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ data: { id: 3, email: "a@b.co", name: "Ada" } })));
    await expect(fetchCalProfile("tok")).resolves.toMatchObject({ email: "a@b.co" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ timeFormat: "America/Chicago", email: "  " }))
    );
    await expect(fetchCalProfile("tok")).resolves.toMatchObject({ id: null, timeZone: "America/Chicago", email: null });
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({}, 500)));
    await expect(fetchCalProfile("tok")).resolves.toMatchObject({ email: null });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("down");
      })
    );
    await expect(fetchCalProfile("tok")).resolves.toMatchObject({ id: null });
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(null)));
    await expect(fetchCalProfile("tok")).resolves.toMatchObject({ email: null });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/event-types")) {
          return jsonResponse({ data: [{ id: 2, title: "Array", lengthInMinutes: 15 }] });
        }
        if (String(url).includes("/bookings")) return jsonResponse({ id: 9 });
        return jsonResponse({ data: [] });
      })
    );
    await expect(listCalEventTypes(CONN as never)).resolves.toEqual([{ id: "2", title: "Array", lengthMinutes: 15 }]);
    await expect(
      createCalBooking(CONN as never, {
        eventTypeId: "2",
        startIso: "2027-01-01T15:00:00.000Z",
        name: "Ada",
        email: "a@b.co",
        timeZone: "UTC",
        phone: null,
        notes: null
      })
    ).resolves.toBe("9");
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ data: "nope" })));
    await expect(listCalEventTypes(CONN as never)).resolves.toEqual([]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not-json", { status: 200 })));
    await expect(listCalEventTypes(CONN as never)).resolves.toEqual([]);
    await expect(fetchCalProfile("tok")).resolves.toMatchObject({ id: null });
    const realTimeout = global.setTimeout;
    vi.spyOn(global, "setTimeout").mockImplementation(((fn: TimerHandler) => {
      if (typeof fn === "function") fn();
      return realTimeout(() => undefined, 0);
    }) as unknown as typeof setTimeout);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      })
    );
    await expect(listCalEventTypes(CONN as never)).rejects.toMatchObject({ code: "upstream_timeout" });
    await expect(fetchCalProfile("tok")).resolves.toMatchObject({ id: null });
    vi.spyOn(global, "setTimeout").mockRestore();
  });
});
