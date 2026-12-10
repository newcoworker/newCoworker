import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/mcp/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/auth")>();
  return {
    ...actual,
    resolveMcpBusinessId: vi.fn(async (_auth, explicit?: string) => explicit ?? "biz-1"),
    requireMcpBusinessRole: vi.fn(async () => "owner")
  };
});
vi.mock("@/lib/booking-page/db", () => ({
  listLedgerBookingsPage: vi.fn(),
  getLedgerBookingById: vi.fn()
}));
vi.mock("@/lib/voice-tools/connections", () => ({
  resolveCalendarConnection: vi.fn()
}));
vi.mock("@/lib/booking-page/meeting-types", () => ({
  listMeetingTypes: vi.fn()
}));
vi.mock("@/lib/calendar-tools/handlers", () => ({
  resolveToolTimezone: vi.fn(),
  formatBookingStartLocal: vi.fn()
}));

import { requireMcpBusinessRole } from "@/lib/mcp/auth";
import { getLedgerBookingById, listLedgerBookingsPage } from "@/lib/booking-page/db";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import { listMeetingTypes } from "@/lib/booking-page/meeting-types";
import { formatBookingStartLocal, resolveToolTimezone } from "@/lib/calendar-tools/handlers";
import { bookingsTools } from "@/lib/mcp/tools/bookings";
import { runTool } from "./helpers/run-mcp-tool";

const calendarListBookingsTool = bookingsTools.find((tool) => tool.name === "calendar_list_bookings");
const calendarGetBookingTool = bookingsTools.find((tool) => tool.name === "calendar_get_booking");
if (!calendarListBookingsTool || !calendarGetBookingTool) {
  throw new Error("calendar_list_bookings and calendar_get_booking must both be registered");
}

const AUTH = { userId: "user-1", email: "owner@biz.com" };

const ROW = {
  id: "bk-1",
  attendee_key: "phone:+14805551234",
  attendee_name: "Ada Lovelace",
  attendee_email: "ada@example.com",
  start_at: "2026-12-10T15:00:00.000Z",
  event_id: "evt-1",
  zoom_meeting_id: null,
  meet_join_url: "https://zoom.us/j/123",
  attendance_status: null,
  meeting_type_id: "mt-1"
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMcpBusinessRole).mockResolvedValue("owner");
  vi.mocked(resolveToolTimezone).mockResolvedValue("America/Phoenix");
  vi.mocked(formatBookingStartLocal).mockImplementation(
    (startIso: string, timeZone: string) => `${startIso} in ${timeZone}`
  );
  vi.mocked(resolveCalendarConnection).mockResolvedValue({
    provider: "google",
    providerConfigKey: "google",
    connectionId: "conn-1"
  } as Awaited<ReturnType<typeof resolveCalendarConnection>>);
  vi.mocked(listMeetingTypes).mockResolvedValue([
    { id: "mt-1", name: "Discovery call" } as Awaited<
      ReturnType<typeof listMeetingTypes>
    >[number]
  ]);
});

describe("calendar_list_bookings", () => {
  it("lists upcoming bookings shaped from ledger rows", async () => {
    vi.mocked(listLedgerBookingsPage).mockResolvedValue({ rows: [ROW], nextCursor: "cur-1" });
    const result = await runTool(calendarListBookingsTool, {}, AUTH);
    expect(listLedgerBookingsPage).toHaveBeenCalledWith("biz-1", {
      limit: undefined,
      cursor: undefined,
      query: undefined,
      from: null,
      to: null
    });
    expect(requireMcpBusinessRole).toHaveBeenCalledWith(AUTH, "biz-1", "operate_messages");
    expect(result).toEqual({
      bookings: [
        {
          bookingId: "bk-1",
          attendeeName: "Ada Lovelace",
          attendeeEmail: "ada@example.com",
          attendeePhone: "+14805551234",
          startIso: "2026-12-10T15:00:00.000Z",
          startLocal: "2026-12-10T15:00:00.000Z in America/Phoenix",
          timezone: "America/Phoenix",
          meetingName: "Discovery call",
          videoJoinUrl: "https://zoom.us/j/123",
          provider: "google"
        }
      ],
      nextCursor: "cur-1"
    });
  });

  it("passes a window, attendee query, cursor, and limit through", async () => {
    vi.mocked(listLedgerBookingsPage).mockResolvedValue({ rows: [], nextCursor: null });
    await runTool(
      calendarListBookingsTool,
      {
        from: "2026-12-08T00:00:00.000Z",
        to: "2026-12-09T00:00:00.000Z",
        attendee: "Ada",
        cursor: "2026-12-08T00:00:00.000Z|bk-0",
        limit: 5
      },
      AUTH
    );
    expect(listLedgerBookingsPage).toHaveBeenCalledWith("biz-1", {
      limit: 5,
      cursor: "2026-12-08T00:00:00.000Z|bk-0",
      query: "Ada",
      from: "2026-12-08T00:00:00.000Z",
      to: "2026-12-09T00:00:00.000Z"
    });
  });

  it("refuses an invalid window bound and an inverted window", async () => {
    await expect(runTool(calendarListBookingsTool, { from: "not-a-time" }, AUTH)).rejects.toThrow(
      /not a valid ISO 8601/
    );
    await expect(
      runTool(
        calendarListBookingsTool,
        { from: "2026-12-09T00:00:00.000Z", to: "2026-12-08T00:00:00.000Z" },
        AUTH
      )
    ).rejects.toThrow(/to time must be after the from time/);
    expect(listLedgerBookingsPage).not.toHaveBeenCalled();
  });

  it("reads platform when no calendar is connected", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue(null);
    vi.mocked(listLedgerBookingsPage).mockResolvedValue({ rows: [ROW], nextCursor: null });
    const result = (await runTool(calendarListBookingsTool, {}, AUTH)) as {
      bookings: Array<{ provider: string }>;
    };
    expect(result.bookings[0].provider).toBe("platform");
  });

  it("derives phone and email from the attendee key, and skips the meeting lookup when no row names one", async () => {
    const emailRow = {
      ...ROW,
      id: "bk-2",
      attendee_key: "email:ada@example.com",
      attendee_name: null,
      attendee_email: null,
      meeting_type_id: null
    };
    const nameRow = {
      ...ROW,
      id: "bk-3",
      attendee_key: "name:ada lovelace",
      attendee_name: null,
      attendee_email: null,
      meeting_type_id: null
    };
    const blankNameRow = {
      ...ROW,
      id: "bk-4",
      attendee_key: "name:",
      attendee_name: "  ",
      attendee_email: null,
      meeting_type_id: null
    };
    vi.mocked(listLedgerBookingsPage).mockResolvedValue({
      rows: [emailRow, nameRow, blankNameRow],
      nextCursor: null
    });
    const result = (await runTool(calendarListBookingsTool, {}, AUTH)) as {
      bookings: Array<{
        attendeeName: string | null;
        attendeePhone: string | null;
        attendeeEmail: string | null;
        meetingName: string | null;
      }>;
    };
    expect(listMeetingTypes).not.toHaveBeenCalled();
    expect(result.bookings[0]).toMatchObject({
      attendeeName: null,
      attendeePhone: null,
      attendeeEmail: "ada@example.com",
      meetingName: null
    });
    expect(result.bookings[1]).toMatchObject({
      attendeeName: "ada lovelace",
      attendeePhone: null,
      attendeeEmail: null,
      meetingName: null
    });
    expect(result.bookings[2]).toMatchObject({
      attendeeName: null,
      attendeePhone: null,
      attendeeEmail: null
    });
  });

  it("accepts a from bound on its own", async () => {
    vi.mocked(listLedgerBookingsPage).mockResolvedValue({ rows: [], nextCursor: null });
    await runTool(calendarListBookingsTool, { from: "2026-12-08T00:00:00.000Z" }, AUTH);
    expect(listLedgerBookingsPage).toHaveBeenCalledWith("biz-1", {
      limit: undefined,
      cursor: undefined,
      query: undefined,
      from: "2026-12-08T00:00:00.000Z",
      to: null
    });
  });

  it("leaves an empty key blank and a missing meeting type unnamed", async () => {
    const phoneRow = {
      ...ROW,
      id: "bk-phone",
      attendee_key: "phone:",
      attendee_email: null,
      meeting_type_id: "mt-missing"
    };
    const emailRow = {
      ...ROW,
      id: "bk-email",
      attendee_key: "email:",
      attendee_email: "",
      meeting_type_id: "mt-1"
    };
    vi.mocked(listMeetingTypes).mockResolvedValue([
      { id: "mt-1", name: "Discovery call" },
      { id: "mt-other", name: "Other" }
    ] as Awaited<ReturnType<typeof listMeetingTypes>>);
    vi.mocked(listLedgerBookingsPage).mockResolvedValue({
      rows: [phoneRow, emailRow],
      nextCursor: null
    });
    const result = (await runTool(calendarListBookingsTool, {}, AUTH)) as {
      bookings: Array<{
        attendeePhone: string | null;
        attendeeEmail: string | null;
        meetingName: string | null;
      }>;
    };
    expect(result.bookings[0]).toMatchObject({
      attendeePhone: null,
      attendeeEmail: null,
      meetingName: null
    });
    expect(result.bookings[1]).toMatchObject({
      attendeePhone: null,
      attendeeEmail: null,
      meetingName: "Discovery call"
    });
  });
});

describe("calendar_get_booking", () => {
  it("returns the one booking by id", async () => {
    vi.mocked(getLedgerBookingById).mockResolvedValue(ROW);
    const result = await runTool(calendarGetBookingTool, { bookingId: "bk-1" }, AUTH);
    expect(getLedgerBookingById).toHaveBeenCalledWith("biz-1", "bk-1");
    expect(requireMcpBusinessRole).toHaveBeenCalledWith(AUTH, "biz-1", "operate_messages");
    expect(result).toEqual({
      bookingId: "bk-1",
      attendeeName: "Ada Lovelace",
      attendeeEmail: "ada@example.com",
      attendeePhone: "+14805551234",
      startIso: "2026-12-10T15:00:00.000Z",
      startLocal: "2026-12-10T15:00:00.000Z in America/Phoenix",
      timezone: "America/Phoenix",
      meetingName: "Discovery call",
      videoJoinUrl: "https://zoom.us/j/123",
      provider: "google"
    });
  });

  it("answers a missing or foreign-business id as not found, without leaking the row", async () => {
    vi.mocked(getLedgerBookingById).mockResolvedValue(null);
    await expect(
      runTool(calendarGetBookingTool, { bookingId: "bk-other-business" }, AUTH)
    ).rejects.toThrow(/No booking with that id for this business/);
    expect(getLedgerBookingById).toHaveBeenCalledWith("biz-1", "bk-other-business");
  });

  it("reads platform and a null meeting name when nothing names the booking", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue(null);
    vi.mocked(getLedgerBookingById).mockResolvedValue({
      ...ROW,
      meeting_type_id: null,
      attendee_email: null,
      attendee_key: "name:ada"
    });
    const result = (await runTool(calendarGetBookingTool, { bookingId: "bk-1" }, AUTH)) as {
      provider: string;
      meetingName: string | null;
      attendeeEmail: string | null;
      attendeePhone: string | null;
    };
    expect(listMeetingTypes).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      provider: "platform",
      meetingName: null,
      attendeeEmail: null,
      attendeePhone: null
    });
  });

  it("leaves the meeting name null when the meeting type is not on the page", async () => {
    vi.mocked(listMeetingTypes).mockResolvedValue([
      { id: "mt-other", name: "Other" }
    ] as Awaited<ReturnType<typeof listMeetingTypes>>);
    vi.mocked(getLedgerBookingById).mockResolvedValue({ ...ROW, meeting_type_id: "mt-missing" });
    const result = (await runTool(calendarGetBookingTool, { bookingId: "bk-1" }, AUTH)) as {
      meetingName: string | null;
    };
    expect(result.meetingName).toBeNull();
  });
});
