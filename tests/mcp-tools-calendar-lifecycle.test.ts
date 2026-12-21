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
  getLedgerBookingById: vi.fn()
}));
vi.mock("@/lib/calendar-tools/reschedule", () => ({
  rescheduleCalendarAppointment: vi.fn(),
  cancelCalendarAppointment: vi.fn()
}));
vi.mock("@/lib/calendar-tools/handlers", () => ({
  resolveToolTimezone: vi.fn(),
  formatBookingStartLocal: vi.fn()
}));

import { requireMcpBusinessRole } from "@/lib/mcp/auth";
import { getLedgerBookingById } from "@/lib/booking-page/db";
import { formatBookingStartLocal, resolveToolTimezone } from "@/lib/calendar-tools/handlers";
import {
  cancelCalendarAppointment,
  rescheduleCalendarAppointment
} from "@/lib/calendar-tools/reschedule";
import { calendarLifecycleTools } from "@/lib/mcp/tools/calendar";
import { runTool } from "./helpers/run-mcp-tool";

function lifecycleTool(name: string) {
  const tool = calendarLifecycleTools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`missing ${name}`);
  return tool;
}

const calendarRescheduleAppointmentTool = lifecycleTool("calendar_reschedule_appointment");
const calendarCancelAppointmentTool = lifecycleTool("calendar_cancel_appointment");

const AUTH = { userId: "user-1", email: "owner@biz.com" };

const ROW = {
  id: "bk-1",
  attendee_key: "phone:+14805551234",
  attendee_name: "Ada Lovelace",
  attendee_email: "ada@example.com",
  start_at: "2026-12-10T15:00:00.000Z",
  event_id: "evt-1",
  zoom_meeting_id: null,
  meet_join_url: null,
  attendance_status: null,
  meeting_type_id: null
};

const ARGS = {
  bookingId: "bk-1",
  newStartIso: "2026-12-11T15:00:00.000Z",
  newEndIso: "2026-12-11T15:30:00.000Z"
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMcpBusinessRole).mockResolvedValue("owner");
  vi.mocked(resolveToolTimezone).mockResolvedValue("America/Phoenix");
  vi.mocked(formatBookingStartLocal).mockImplementation(
    (startIso: string, timeZone: string) => `${startIso} in ${timeZone}`
  );
  vi.mocked(getLedgerBookingById).mockResolvedValue(ROW);
});

describe("lifecycle failure guidance", () => {
  it("maps the lifecycle core's detail codes to guidance", async () => {
    const cases: Array<{ detail?: string; expected: RegExp | string }> = [
      { detail: "calendar_not_connected", expected: /Integrations page/ },
      { detail: "booking_not_found", expected: /calendar_list_bookings/ },
      { detail: "invalid_window", expected: /end time must be after the new start time/ },
      { detail: "calendar_reschedule_failed", expected: /appointment is unchanged/ },
      { detail: "calendar_cancel_failed", expected: /appointment is unchanged/ },
      { detail: "unknown_detail", expected: "Calendar request failed (unknown_detail)." },
      { expected: "Calendar request failed." }
    ];
    for (const { detail, expected } of cases) {
      vi.mocked(rescheduleCalendarAppointment).mockResolvedValue({
        ok: false,
        ...(detail ? { detail } : {})
      });
      await expect(runTool(calendarRescheduleAppointmentTool, ARGS, AUTH)).rejects.toThrow(
        expected
      );
    }
  });
});

describe("calendar_reschedule_appointment", () => {
  it("moves the ledger booking through the shared core", async () => {
    vi.mocked(rescheduleCalendarAppointment).mockResolvedValue({
      ok: true,
      data: {
        eventId: "evt-1",
        provider: "google",
        startIso: "2026-12-11T15:00:00.000Z",
        endIso: "2026-12-11T15:30:00.000Z",
        rescheduled: true
      }
    });
    const result = await runTool(calendarRescheduleAppointmentTool, ARGS, AUTH);
    expect(getLedgerBookingById).toHaveBeenCalledWith("biz-1", "bk-1");
    expect(rescheduleCalendarAppointment).toHaveBeenCalledWith("biz-1", {
      newStartIso: "2026-12-11T15:00:00.000Z",
      newEndIso: "2026-12-11T15:30:00.000Z",
      attendeeName: "Ada Lovelace",
      attendeeEmail: "ada@example.com",
      attendeePhone: "+14805551234",
      appointmentStartIso: "2026-12-10T15:00:00.000Z",
      claimId: "bk-1",
      timezone: "America/Phoenix"
    });
    expect(requireMcpBusinessRole).toHaveBeenCalledWith(AUTH, "biz-1", "operate_messages");
    expect(result).toEqual({
      rescheduled: true,
      eventId: "evt-1",
      provider: "google",
      startIso: "2026-12-11T15:00:00.000Z",
      endIso: "2026-12-11T15:30:00.000Z",
      startLocal: "2026-12-11T15:00:00.000Z in America/Phoenix",
      timezone: "America/Phoenix"
    });
  });

  it("derives phone and email from the attendee key when the row stores neither", async () => {
    vi.mocked(getLedgerBookingById).mockResolvedValue({
      ...ROW,
      attendee_name: null,
      attendee_email: null,
      attendee_key: "email:ada@example.com"
    });
    vi.mocked(rescheduleCalendarAppointment).mockResolvedValue({
      ok: true,
      data: { eventId: "evt-1", provider: "calendly", rescheduled: true }
    });
    await runTool(calendarRescheduleAppointmentTool, ARGS, AUTH);
    expect(rescheduleCalendarAppointment).toHaveBeenCalledWith(
      "biz-1",
      expect.objectContaining({ attendeeEmail: "ada@example.com" })
    );
    expect(rescheduleCalendarAppointment).not.toHaveBeenCalledWith(
      "biz-1",
      expect.objectContaining({ attendeePhone: expect.anything() })
    );
  });

  it("keeps the ledger key when a stored email would point at someone else", async () => {
    vi.mocked(getLedgerBookingById).mockResolvedValue({
      ...ROW,
      attendee_key: "name:Ada Lovelace",
      attendee_name: null,
      attendee_email: "other@example.com"
    });
    vi.mocked(rescheduleCalendarAppointment).mockResolvedValue({
      ok: true, // pragma: allowlist secret
      data: { provider: "google", rescheduled: true } // pragma: allowlist secret
    });
    await runTool(calendarRescheduleAppointmentTool, ARGS, AUTH);
    expect(rescheduleCalendarAppointment).toHaveBeenCalledWith(
      "biz-1",
      expect.objectContaining({ attendeeName: "Ada Lovelace" })
    );
    expect(rescheduleCalendarAppointment).not.toHaveBeenCalledWith(
      "biz-1",
      expect.objectContaining({ attendeeEmail: expect.anything() })
    );
  });

  it("uses the email stored in the key, not a different column email", async () => {
    vi.mocked(getLedgerBookingById).mockResolvedValue({
      ...ROW,
      attendee_key: "email:ada@example.com",
      attendee_name: null,
      attendee_email: "other@example.com"
    });
    vi.mocked(rescheduleCalendarAppointment).mockResolvedValue({
      ok: true, // pragma: allowlist secret
      data: { provider: "google", rescheduled: true } // pragma: allowlist secret
    });
    await runTool(calendarRescheduleAppointmentTool, ARGS, AUTH);
    expect(rescheduleCalendarAppointment).toHaveBeenCalledWith(
      "biz-1",
      expect.objectContaining({ attendeeEmail: "ada@example.com" })
    );
  });

  it("derives the attendee name from a name key when the row stores no name or email", async () => {
    vi.mocked(getLedgerBookingById).mockResolvedValue({
      ...ROW,
      attendee_name: null,
      attendee_email: null,
      attendee_key: "name:Ada Lovelace"
    });
    vi.mocked(rescheduleCalendarAppointment).mockResolvedValue({
      ok: true, // pragma: allowlist secret
      data: { rescheduled: true } // pragma: allowlist secret
    });
    await runTool(calendarRescheduleAppointmentTool, ARGS, AUTH);
    expect(rescheduleCalendarAppointment).toHaveBeenCalledWith("biz-1", {
      newStartIso: "2026-12-11T15:00:00.000Z",
      newEndIso: "2026-12-11T15:30:00.000Z",
      attendeeName: "Ada Lovelace",
      appointmentStartIso: "2026-12-10T15:00:00.000Z",
      claimId: "bk-1",
      timezone: "America/Phoenix"
    });
  });

  it("returns a Calendly reschedule link instead of claiming a move", async () => {
    vi.mocked(rescheduleCalendarAppointment).mockResolvedValue({
      ok: true,
      detail: "reschedule_link_created",
      data: {
        eventId: "evt-cal",
        provider: "calendly",
        rescheduleLink: "https://calendly.com/reschedule/abc",
        rescheduled: false
      }
    });
    const result = await runTool(calendarRescheduleAppointmentTool, ARGS, AUTH);
    expect(result).toEqual({
      rescheduled: false,
      eventId: "evt-cal",
      provider: "calendly",
      timezone: "America/Phoenix",
      rescheduleLink: "https://calendly.com/reschedule/abc",
      detail: "reschedule_link_created"
    });
    expect(result).not.toHaveProperty("startLocal");
    expect(result).not.toHaveProperty("startIso");
  });

  it("returns a Setmore booking-page link instead of claiming a move", async () => {
    vi.mocked(rescheduleCalendarAppointment).mockResolvedValue({
      ok: true,
      detail: "setmore_link_only",
      data: { provider: "setmore", bookingLink: "https://setmore.com/book/xyz", changed: false }
    });
    const result = await runTool(calendarRescheduleAppointmentTool, ARGS, AUTH);
    expect(result).toMatchObject({
      rescheduled: false,
      provider: "setmore",
      bookingLink: "https://setmore.com/book/xyz",
      detail: "setmore_link_only"
    });
    expect(result).not.toHaveProperty("startLocal");
    expect(result).not.toHaveProperty("startIso");
  });

  it("returns multiple_matches candidates with local start times instead of guessing", async () => {
    vi.mocked(rescheduleCalendarAppointment).mockResolvedValue({
      ok: false,
      detail: "multiple_matches",
      data: {
        candidates: [
          { startIso: "2026-12-10T15:00:00.000Z" },
          { startIso: "2026-12-12T15:00:00.000Z" }
        ]
      },
      message: "Several upcoming appointments match that name."
    });
    const result = await runTool(calendarRescheduleAppointmentTool, ARGS, AUTH);
    expect(result).toEqual({
      rescheduled: false,
      detail: "multiple_matches",
      candidates: [
        {
          startIso: "2026-12-10T15:00:00.000Z",
          startLocal: "2026-12-10T15:00:00.000Z in America/Phoenix"
        },
        {
          startIso: "2026-12-12T15:00:00.000Z",
          startLocal: "2026-12-12T15:00:00.000Z in America/Phoenix"
        }
      ],
      message: expect.stringMatching(/calendar_list_bookings/)
    });
  });

  it("drops candidates with no start time and an empty list when the core sends none", async () => {
    vi.mocked(rescheduleCalendarAppointment).mockResolvedValue({
      ok: false,
      detail: "multiple_matches",
      data: {
        candidates: [{ startIso: null }, { startIso: "2026-12-10T15:00:00.000Z" }]
      }
    });
    const filtered = await runTool(calendarRescheduleAppointmentTool, ARGS, AUTH);
    expect(filtered).toMatchObject({
      candidates: [
        {
          startIso: "2026-12-10T15:00:00.000Z",
          startLocal: "2026-12-10T15:00:00.000Z in America/Phoenix"
        }
      ]
    });

    vi.mocked(rescheduleCalendarAppointment).mockResolvedValue({
      ok: false,
      detail: "multiple_matches"
    });
    const empty = await runTool(calendarRescheduleAppointmentTool, ARGS, AUTH);
    expect(empty).toMatchObject({ rescheduled: false, detail: "multiple_matches", candidates: [] });
  });

  it("answers a missing or foreign-business id as not found", async () => {
    vi.mocked(getLedgerBookingById).mockResolvedValue(null);
    await expect(runTool(calendarRescheduleAppointmentTool, ARGS, AUTH)).rejects.toThrow(
      /No booking with that id for this business/
    );
    expect(rescheduleCalendarAppointment).not.toHaveBeenCalled();
  });

  it("converts core failures into guidance, surfacing the core's own message", async () => {
    vi.mocked(rescheduleCalendarAppointment).mockResolvedValue({
      ok: false,
      detail: "booking_not_found"
    });
    await expect(runTool(calendarRescheduleAppointmentTool, ARGS, AUTH)).rejects.toThrow(
      /calendar_list_bookings/
    );
    vi.mocked(rescheduleCalendarAppointment).mockResolvedValue({
      ok: false,
      detail: "resource_short",
      message: "That time needs the massage room, which is already booked."
    });
    await expect(runTool(calendarRescheduleAppointmentTool, ARGS, AUTH)).rejects.toThrow(
      /massage room/
    );
  });
});

describe("calendar_cancel_appointment", () => {
  const CANCEL_ARGS = { bookingId: "bk-1" };

  it("cancels the ledger booking through the shared core", async () => {
    vi.mocked(cancelCalendarAppointment).mockResolvedValue({
      ok: true,
      data: { eventId: "evt-1", provider: "google", canceled: true }
    });
    const result = await runTool(calendarCancelAppointmentTool, CANCEL_ARGS, AUTH);
    expect(cancelCalendarAppointment).toHaveBeenCalledWith("biz-1", {
      attendeeName: "Ada Lovelace",
      attendeeEmail: "ada@example.com",
      attendeePhone: "+14805551234",
      appointmentStartIso: "2026-12-10T15:00:00.000Z",
      claimId: "bk-1",
      cancelledSource: "mcp"
    });
    expect(result).toEqual({
      canceled: true,
      eventId: "evt-1",
      provider: "google",
      startIso: "2026-12-10T15:00:00.000Z",
      startLocal: "2026-12-10T15:00:00.000Z in America/Phoenix",
      timezone: "America/Phoenix"
    });
  });

  it("returns a Setmore booking-page link instead of claiming a cancellation", async () => {
    vi.mocked(cancelCalendarAppointment).mockResolvedValue({
      ok: true,
      detail: "setmore_link_only",
      data: { provider: "setmore", bookingLink: "https://setmore.com/book/xyz", changed: false }
    });
    const result = await runTool(calendarCancelAppointmentTool, CANCEL_ARGS, AUTH);
    expect(result).toMatchObject({
      canceled: false,
      provider: "setmore",
      bookingLink: "https://setmore.com/book/xyz",
      detail: "setmore_link_only"
    });
  });

  it("returns multiple_matches candidates with local start times instead of guessing", async () => {
    vi.mocked(cancelCalendarAppointment).mockResolvedValue({
      ok: false,
      detail: "multiple_matches",
      data: { candidates: [{ startIso: "2026-12-10T15:00:00.000Z" }] },
      message: "Several upcoming appointments match that name."
    });
    const result = await runTool(calendarCancelAppointmentTool, CANCEL_ARGS, AUTH);
    expect(result).toMatchObject({
      canceled: false,
      detail: "multiple_matches",
      candidates: [
        {
          startIso: "2026-12-10T15:00:00.000Z",
          startLocal: "2026-12-10T15:00:00.000Z in America/Phoenix"
        }
      ]
    });
  });

  it("drops candidates with no start time and an empty list when the core sends none", async () => {
    vi.mocked(cancelCalendarAppointment).mockResolvedValue({
      ok: false,
      detail: "multiple_matches",
      data: { candidates: [{ startIso: null }, { startIso: "2026-12-10T15:00:00.000Z" }] }
    });
    const filtered = await runTool(calendarCancelAppointmentTool, CANCEL_ARGS, AUTH);
    expect(filtered).toMatchObject({
      candidates: [
        {
          startIso: "2026-12-10T15:00:00.000Z",
          startLocal: "2026-12-10T15:00:00.000Z in America/Phoenix"
        }
      ]
    });

    vi.mocked(cancelCalendarAppointment).mockResolvedValue({
      ok: false,
      detail: "multiple_matches"
    });
    const empty = await runTool(calendarCancelAppointmentTool, CANCEL_ARGS, AUTH);
    expect(empty).toMatchObject({ canceled: false, detail: "multiple_matches", candidates: [] });
  });

  it("treats a Setmore cancelled flag as a successful cancel", async () => {
    vi.mocked(cancelCalendarAppointment).mockResolvedValue({
      ok: true, // pragma: allowlist secret
      data: { eventId: "evt-set", provider: "setmore", cancelled: true } // pragma: allowlist secret
    });
    const result = await runTool(calendarCancelAppointmentTool, CANCEL_ARGS, AUTH);
    expect(result).toMatchObject({
      canceled: true, // pragma: allowlist secret
      eventId: "evt-set",
      provider: "setmore"
    });
  });

  it("omits provider when the core does not send one", async () => {
    vi.mocked(cancelCalendarAppointment).mockResolvedValue({
      ok: true, // pragma: allowlist secret
      data: { canceled: true, eventId: "evt-1" } // pragma: allowlist secret
    });
    const result = await runTool(calendarCancelAppointmentTool, CANCEL_ARGS, AUTH);
    expect(result).toMatchObject({ canceled: true, eventId: "evt-1" }); // pragma: allowlist secret
    expect(result).not.toHaveProperty("provider");
  });

  it("surfaces the core's own message when a cancel fails", async () => {
    vi.mocked(cancelCalendarAppointment).mockResolvedValue({
      ok: false,
      detail: "calendar_not_connected",
      message: "Connect a calendar on the Integrations page first."
    });
    await expect(runTool(calendarCancelAppointmentTool, CANCEL_ARGS, AUTH)).rejects.toThrow(
      /Integrations page/
    );
  });

  it("answers a missing or foreign-business id as not found", async () => {
    vi.mocked(getLedgerBookingById).mockResolvedValue(null);
    await expect(runTool(calendarCancelAppointmentTool, CANCEL_ARGS, AUTH)).rejects.toThrow(
      /No booking with that id for this business/
    );
    expect(cancelCalendarAppointment).not.toHaveBeenCalled();
  });

  it("converts a failed cancel into unchanged guidance", async () => {
    vi.mocked(cancelCalendarAppointment).mockResolvedValue({
      ok: false,
      detail: "calendar_cancel_failed"
    });
    await expect(runTool(calendarCancelAppointmentTool, CANCEL_ARGS, AUTH)).rejects.toThrow(
      /appointment is unchanged/
    );
  });
});
