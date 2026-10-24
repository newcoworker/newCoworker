/**
 * The database edge for capacity: fail open on a read error, fail closed
 * when the lock says a machine or a person is already taken.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/booking-page/capacity-store", () => ({
  claimCapacity: vi.fn(),
  findDedupeIdByEvent: vi.fn(),
  loadCapacityForMeeting: vi.fn(),
  moveCapacityHolds: vi.fn()
}));
vi.mock("@/lib/booking-page/meeting-types", () => ({ listMeetingTypes: vi.fn() }));
vi.mock("@/lib/booking-page/capacity-calendars", () => ({
  loadStaffCalendarPartition: vi.fn()
}));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import {
  claimCapacity,
  findDedupeIdByEvent,
  loadCapacityForMeeting,
  moveCapacityHolds
} from "@/lib/booking-page/capacity-store";
import { listMeetingTypes } from "@/lib/booking-page/meeting-types";
import { loadStaffCalendarPartition } from "@/lib/booking-page/capacity-calendars";
import { logger } from "@/lib/logger";
import {
  claimMeetingForBooking,
  meetingUsesResources,
  moveBookingCapacity,
  shapeBusyForMeeting
} from "@/lib/booking-page/capacity-booking";

const BIZ = "11111111-1111-4111-8111-111111111111";
const START = new Date("2026-01-05T15:00:00Z");
const END = new Date("2026-01-05T15:30:00Z");
const WINDOW = { start: START, end: END };

const LOADED = {
  plan: {
    requirements: [{ resourceId: "bed", quantity: 1 }],
    resources: [],
    holds: [],
    staffBlocks: [],
    members: [],
    timeOff: []
  },
  resourceRefs: [{ resourceId: "bed", calendarRef: null as string | null }]
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("meetingUsesResources", () => {
  it("is false without a meeting, and true only when requirements exist", async () => {
    expect(await meetingUsesResources(BIZ, null)).toBe(false);
    vi.mocked(loadCapacityForMeeting).mockResolvedValueOnce(null);
    expect(await meetingUsesResources(BIZ, "meet-1")).toBe(false);
    vi.mocked(loadCapacityForMeeting).mockResolvedValueOnce(LOADED);
    expect(await meetingUsesResources(BIZ, "meet-1")).toBe(true);
  });

  it("fails open when the read throws", async () => {
    vi.mocked(loadCapacityForMeeting).mockRejectedValueOnce(new Error("down"));
    expect(await meetingUsesResources(BIZ, "meet-1")).toBe(false);
    vi.mocked(loadCapacityForMeeting).mockRejectedValueOnce("down");
    expect(await meetingUsesResources(BIZ, "meet-1")).toBe(false);
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe("shapeBusyForMeeting", () => {
  it("returns null when nothing names a constrained meeting", async () => {
    expect(await shapeBusyForMeeting({ businessId: BIZ, busy: [], window: WINDOW })).toBeNull();
    vi.mocked(listMeetingTypes).mockResolvedValueOnce([]);
    expect(
      await shapeBusyForMeeting({
        businessId: BIZ,
        meetingName: "Laser facial",
        busy: [],
        window: WINDOW
      })
    ).toBeNull();
    vi.mocked(loadCapacityForMeeting).mockResolvedValueOnce(null);
    expect(
      await shapeBusyForMeeting({
        businessId: BIZ,
        meetingTypeId: "meet-1",
        busy: [],
        window: WINDOW
      })
    ).toBeNull();
  });

  it("keeps the caller's busy list when the meeting has no staff calendar", async () => {
    vi.mocked(loadCapacityForMeeting).mockResolvedValueOnce(LOADED);
    const busy = [{ start: START, end: END }];
    const shaped = await shapeBusyForMeeting({
      businessId: BIZ,
      meetingTypeId: "meet-1",
      busy,
      window: WINDOW,
      padMs: 0
    });
    expect(shaped?.needsStaffCalendars).toBe(false);
    expect(shaped?.busy).toEqual(busy);
    expect(loadStaffCalendarPartition).not.toHaveBeenCalled();
  });

  it("replaces location busy when a staff calendar can be read, and keeps it when the read fails", async () => {
    const linked = {
      ...LOADED,
      resourceRefs: [{ resourceId: "ana", calendarRef: "google:ana" }]
    };
    vi.mocked(loadCapacityForMeeting).mockResolvedValue(linked);
    vi.mocked(listMeetingTypes).mockResolvedValueOnce([
      { id: "meet-1", name: "Laser facial" }
    ] as never);
    vi.mocked(loadStaffCalendarPartition).mockResolvedValueOnce({
      locationBusy: [],
      byRef: [
        {
          ref: "google:ana",
          complete: true,
          busy: [{ start: START, end: END }]
        }
      ]
    });
    const shaped = await shapeBusyForMeeting({
      businessId: BIZ,
      meetingName: "Laser facial",
      busy: [{ start: START, end: END }],
      window: WINDOW,
      excludeDedupeId: "move"
    });
    expect(shaped?.needsStaffCalendars).toBe(true);
    expect(shaped?.plan.staffBlocks).toEqual([
      { resourceId: "ana", start: START, end: END }
    ]);

    vi.mocked(loadStaffCalendarPartition).mockResolvedValueOnce(null);
    const kept = await shapeBusyForMeeting({
      businessId: BIZ,
      meetingTypeId: "meet-1",
      busy: [{ start: START, end: END }],
      window: WINDOW
    });
    expect(kept?.busy).toEqual([{ start: START, end: END }]);
  });

  it("fails open when shaping throws", async () => {
    vi.mocked(loadCapacityForMeeting).mockRejectedValueOnce("nope");
    expect(
      await shapeBusyForMeeting({
        businessId: BIZ,
        meetingTypeId: "meet-1",
        busy: [],
        window: WINDOW
      })
    ).toBeNull();
    vi.mocked(loadCapacityForMeeting).mockRejectedValueOnce(new Error("db"));
    expect(
      await shapeBusyForMeeting({
        businessId: BIZ,
        meetingTypeId: "meet-1",
        busy: [],
        window: WINDOW
      })
    ).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-capacity: slot shaping failed",
      expect.objectContaining({ error: "db" })
    );
  });
});

describe("claimMeetingForBooking", () => {
  beforeEach(() => {
    vi.mocked(listMeetingTypes).mockResolvedValue([
      { id: "meet-1", name: "Laser facial" }
    ] as never);
  });

  it("is a no-op when the meeting is unconstrained", async () => {
    vi.mocked(listMeetingTypes).mockResolvedValueOnce([]);
    expect(
      await claimMeetingForBooking({ businessId: BIZ, summary: "other", start: START, end: END })
    ).toEqual({ ok: true });
    vi.mocked(loadCapacityForMeeting).mockResolvedValueOnce(null);
    expect(
      await claimMeetingForBooking({
        businessId: BIZ,
        meetingTypeId: "meet-1",
        start: START,
        end: END
      })
    ).toEqual({ ok: true });
  });

  it("claims through the ledger row, including one found by event id", async () => {
    vi.mocked(loadCapacityForMeeting).mockResolvedValue(LOADED);
    vi.mocked(claimCapacity).mockResolvedValue({ ok: true, constrained: true });
    expect(
      await claimMeetingForBooking({
        businessId: BIZ,
        meetingTypeId: "meet-1",
        dedupeId: "dedupe-1",
        start: START,
        end: END
      })
    ).toEqual({ ok: true });

    vi.mocked(findDedupeIdByEvent).mockResolvedValueOnce("dedupe-2");
    expect(
      await claimMeetingForBooking({
        businessId: BIZ,
        summary: "Laser facial",
        eventId: "evt-1",
        start: START,
        end: END
      })
    ).toEqual({ ok: true });
    expect(claimCapacity).toHaveBeenCalledWith(BIZ, "dedupe-2", "meet-1", START, END);
  });

  it("refuses when the row or the resource is missing", async () => {
    vi.mocked(loadCapacityForMeeting).mockResolvedValue(LOADED);
    vi.mocked(findDedupeIdByEvent).mockResolvedValueOnce(null);
    const missing = await claimMeetingForBooking({
      businessId: BIZ,
      meetingTypeId: "meet-1",
      eventId: "evt-1",
      start: START,
      end: END
    });
    expect(missing.ok).toBe(false);

    vi.mocked(claimCapacity).mockResolvedValueOnce({
      ok: false,
      reason: "resource_short",
      resource: "Laser"
    });
    const short = await claimMeetingForBooking({
      businessId: BIZ,
      meetingTypeId: "meet-1",
      dedupeId: "dedupe-1",
      start: START,
      end: END
    });
    expect(short).toMatchObject({ ok: false, resource: "Laser" });
    if (!short.ok) expect(short.message).toContain("Laser");

    vi.mocked(claimCapacity).mockResolvedValueOnce({ ok: false, reason: "capacity_check_failed" });
    const bare = await claimMeetingForBooking({
      businessId: BIZ,
      meetingTypeId: "meet-1",
      dedupeId: "dedupe-1",
      start: START,
      end: END
    });
    expect(bare.ok).toBe(false);
    if (!bare.ok) expect(bare.resource).toBeUndefined();

    const noRow = await claimMeetingForBooking({
      businessId: BIZ,
      meetingTypeId: "meet-1",
      start: START,
      end: END
    });
    expect(noRow.ok).toBe(false);
  });

  it("refuses when the attach throws, so the booking is not kept without a lock", async () => {
    vi.mocked(listMeetingTypes).mockRejectedValueOnce(new Error("db"));
    const refused = await claimMeetingForBooking({
      businessId: BIZ,
      summary: "Laser facial",
      start: START,
      end: END
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.message).toContain("could not be reserved");
    vi.mocked(listMeetingTypes).mockRejectedValueOnce("db-string");
    expect(
      await claimMeetingForBooking({ businessId: BIZ, summary: "Laser facial", start: START, end: END })
    ).toMatchObject({ ok: false });
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-capacity: claim attach failed",
      expect.objectContaining({ error: "db-string" })
    );
  });
});

describe("moveBookingCapacity", () => {
  it("is a no-op without a ledger row", async () => {
    expect(await moveBookingCapacity(null, START, END)).toEqual({ ok: true, constrained: false });
  });

  it("returns the lock result, including a shortage", async () => {
    vi.mocked(moveCapacityHolds).mockResolvedValueOnce({ ok: true, constrained: true });
    expect(await moveBookingCapacity("dedupe-1", START, END)).toEqual({
      ok: true,
      constrained: true
    });
    vi.mocked(moveCapacityHolds).mockResolvedValueOnce({
      ok: false,
      reason: "resource_short",
      resource: "Ana"
    });
    const named = await moveBookingCapacity("dedupe-1", START, END);
    expect(named.ok).toBe(false);
    if (!named.ok) expect(named.message).toContain("Ana");
    vi.mocked(moveCapacityHolds).mockResolvedValueOnce({ ok: false, reason: "resource_short" });
    const bare = await moveBookingCapacity("dedupe-1", START, END);
    expect(bare.ok).toBe(false);
    if (!bare.ok) expect(bare.message).toContain("staff or equipment");
  });

  it("refuses when the move throws, so the appointment stays on its old holds", async () => {
    vi.mocked(moveCapacityHolds).mockRejectedValueOnce("down");
    const refused = await moveBookingCapacity("dedupe-1", START, END);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.message).toContain("could not be reserved");
    vi.mocked(moveCapacityHolds).mockRejectedValueOnce(new Error("locked"));
    expect(await moveBookingCapacity("dedupe-1", START, END)).toMatchObject({ ok: false });
    expect(logger.warn).toHaveBeenCalledWith(
      "booking-capacity: move failed",
      expect.objectContaining({ error: "locked" })
    );
  });
});
