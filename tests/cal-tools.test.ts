import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/cal-connections", () => ({
  getCalConnectionByBusiness: vi.fn()
}));
vi.mock("@/lib/cal/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cal/client")>();
  return {
    ...actual,
    listCalEventTypes: vi.fn(),
    listCalSlotStarts: vi.fn(),
    createCalBooking: vi.fn(),
    cancelCalBooking: vi.fn(),
    rescheduleCalBooking: vi.fn(),
    selectCalEventType: vi.fn(),
    listCalUpcomingBookings: vi.fn()
  };
});
vi.mock("@/lib/ai-flows/webhook-events", () => ({
  processWebhookFlowEvent: vi.fn(async () => ({ enqueued: 1 }))
}));
vi.mock("@/lib/ai-flows/booking-goal-fire", () => ({
  fireBookingGoalsForIdentities: vi.fn(async () => ({ goalsFired: 1, jumpedRuns: 1 }))
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => ({ from: vi.fn() }))
}));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/calendar-tools/written-calendar-sync", () => ({
  syncWrittenCalendarsForEvent: vi.fn(async () => [])
}));

import { getCalConnectionByBusiness } from "@/lib/db/cal-connections";
import {
  CalApiError,
  cancelCalBooking,
  createCalBooking,
  listCalEventTypes,
  listCalSlotStarts,
  listCalUpcomingBookings,
  rescheduleCalBooking,
  selectCalEventType
} from "@/lib/cal/client";
import {
  bookCalAppointment,
  cancelCalAppointment,
  findCalSlots,
  listCalUpcomingForAttendee,
  rescheduleCalAppointment
} from "@/lib/calendar-tools/cal";
import { processCalWebhook } from "@/lib/cal/webhook";
import { syncWrittenCalendarsForEvent } from "@/lib/calendar-tools/written-calendar-sync";
import { logger } from "@/lib/logger";
import { processWebhookFlowEvent } from "@/lib/ai-flows/webhook-events";
import { fireBookingGoalsForIdentities } from "@/lib/ai-flows/booking-goal-fire";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { createHmac } from "node:crypto";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONN = { id: "cal-1", default_event_type_id: null, time_zone: "America/New_York", webhookSecret: "secret" };

describe("Cal.com calendar tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listCalEventTypes).mockReset();
    vi.mocked(selectCalEventType).mockReset();
  });

  it("finds slots and reports a missing book or auth failure", async () => {
    vi.mocked(getCalConnectionByBusiness).mockResolvedValue(null as never);
    await expect(
      findCalSlots(BIZ, {
        windowStart: new Date("2026-09-26T15:00:00.000Z"),
        windowEnd: new Date("2027-09-26T18:00:00.000Z"),
        durationMinutes: 30,
        timezone: "America/New_York"
      })
    ).resolves.toEqual({ ok: false, detail: "calendar_not_connected" });

    vi.mocked(getCalConnectionByBusiness).mockResolvedValue(CONN as never);
    await expect(
      findCalSlots(BIZ, {
        windowStart: new Date("2026-09-26T18:00:00.000Z"),
        windowEnd: new Date("2026-09-26T15:00:00.000Z"),
        durationMinutes: 30,
        timezone: "America/New_York"
      })
    ).resolves.toEqual({ ok: false, detail: "invalid_window" });

    vi.mocked(listCalEventTypes).mockResolvedValue([]);
    vi.mocked(selectCalEventType).mockReturnValue("no_types");
    await expect(
      findCalSlots(BIZ, {
        windowStart: new Date("2020-01-01T00:00:00.000Z"),
        windowEnd: new Date("2027-09-26T18:00:00.000Z"),
        durationMinutes: 30,
        timezone: "America/New_York"
      })
    ).resolves.toEqual({ ok: false, detail: "cal_no_event_types" });

    vi.mocked(selectCalEventType).mockReturnValue({ id: "9", title: "Intro", lengthMinutes: 30 });
    vi.mocked(listCalSlotStarts).mockResolvedValue([
      "not-a-date",
      "2027-09-26T16:00:00.000Z",
      "2027-09-26T16:30:00.000Z",
      "2027-09-26T17:00:00.000Z",
      "2027-09-26T17:30:00.000Z"
    ]);
    const found = await findCalSlots(BIZ, {
      windowStart: new Date("2027-09-26T15:00:00.000Z"),
      windowEnd: new Date("2027-09-26T18:00:00.000Z"),
      durationMinutes: 30,
      timezone: "America/New_York"
    });
    expect(found.ok).toBe(true);
    expect((found.data as { purpose: unknown }).purpose).toBeNull();
    expect((found.data as { slots: unknown[] }).slots).toHaveLength(3);

    vi.mocked(listCalEventTypes).mockRejectedValue(new CalApiError("needs_reauth", "no"));
    await expect(
      findCalSlots(BIZ, {
        windowStart: new Date("2020-01-01T00:00:00.000Z"),
        windowEnd: new Date("2027-09-26T18:00:00.000Z"),
        durationMinutes: 30,
        timezone: "America/New_York"
      })
    ).resolves.toEqual({ ok: false, detail: "cal_auth_failed" });

    vi.mocked(listCalEventTypes).mockRejectedValue(new Error("boom"));
    await expect(
      findCalSlots(BIZ, {
        windowStart: new Date("2020-01-01T00:00:00.000Z"),
        windowEnd: new Date("2027-09-26T18:00:00.000Z"),
        durationMinutes: 30,
        timezone: "America/New_York"
      })
    ).rejects.toThrow("boom");
  });

  it("books, cancels, and reschedules", async () => {
    vi.mocked(getCalConnectionByBusiness).mockResolvedValue(null as never);
    await expect(
      bookCalAppointment(BIZ, {
        startIso: "2026-09-26T16:00:00.000Z",
        endIso: "2026-09-26T16:30:00.000Z",
        attendeeName: "Ada",
        summary: "Intro"
      })
    ).resolves.toEqual({ ok: false, detail: "calendar_not_connected" });
    vi.mocked(getCalConnectionByBusiness).mockResolvedValue(CONN as never);
    vi.mocked(selectCalEventType).mockReturnValue("no_types");
    await expect(
      bookCalAppointment(BIZ, {
        startIso: "2026-09-26T16:00:00.000Z",
        endIso: "2026-09-26T16:30:00.000Z",
        attendeeName: "Ada",
        summary: "Intro"
      })
    ).resolves.toEqual({ ok: false, detail: "cal_no_event_types" });
    vi.mocked(getCalConnectionByBusiness).mockResolvedValue({ ...CONN, time_zone: null } as never);
    vi.mocked(selectCalEventType).mockReturnValue({ id: "9", title: "Intro", lengthMinutes: 30 });
    vi.mocked(createCalBooking).mockResolvedValue("bk_1");
    const booked = await bookCalAppointment(
      BIZ,
      {
        startIso: "2026-09-26T16:00:00.000Z",
        endIso: "2026-09-26T16:30:00.000Z",
        attendeeName: "Ada Lovelace",
        summary: "Intro"
      }
    );
    expect(booked).toMatchObject({ ok: true, data: { inviteEmail: null } });
    const bookedWithEmail = await bookCalAppointment(
      BIZ,
      {
        startIso: "2026-09-26T16:00:00.000Z",
        endIso: "2026-09-26T16:30:00.000Z",
        attendeeName: "Ada Lovelace",
        attendeeEmail: "a@b.co",
        summary: "Intro",
        notes: "from Quinn"
      },
      "+15551212"
    );
    expect(bookedWithEmail).toMatchObject({ ok: true, data: { eventId: "bk_1", provider: "cal", inviteEmail: "a@b.co" } });

    vi.mocked(createCalBooking).mockRejectedValue(new Error("boom"));
    await expect(
      bookCalAppointment(BIZ, {
        startIso: "2026-09-26T16:00:00.000Z",
        endIso: "2026-09-26T16:30:00.000Z",
        attendeeName: "Ada",
        summary: "Intro"
      })
    ).rejects.toThrow("boom");
    vi.mocked(createCalBooking).mockRejectedValue(new CalApiError("needs_reauth", "no"));
    await expect(
      bookCalAppointment(BIZ, {
        startIso: "2026-09-26T16:00:00.000Z",
        endIso: "2026-09-26T16:30:00.000Z",
        attendeeName: "Ada",
        summary: "Intro"
      })
    ).resolves.toEqual({ ok: false, detail: "cal_auth_failed" });
    vi.mocked(createCalBooking).mockResolvedValue(null);
    await expect(
      bookCalAppointment(BIZ, {
        startIso: "2026-09-26T16:00:00.000Z",
        endIso: "2026-09-26T16:30:00.000Z",
        attendeeName: "",
        summary: ""
      })
    ).resolves.toEqual({ ok: false, detail: "cal_book_failed" });

    vi.mocked(getCalConnectionByBusiness).mockResolvedValue(null as never);
    await expect(cancelCalAppointment(BIZ, "bk_1")).resolves.toEqual({ ok: false, detail: "calendar_not_connected" });
    vi.mocked(getCalConnectionByBusiness).mockResolvedValue(CONN as never);
    vi.mocked(cancelCalBooking).mockResolvedValue(undefined);
    await expect(cancelCalAppointment(BIZ, "bk_1")).resolves.toMatchObject({ ok: true });
    vi.mocked(cancelCalBooking).mockRejectedValue(new CalApiError("needs_reauth", "no"));
    await expect(cancelCalAppointment(BIZ, "bk_1")).resolves.toEqual({ ok: false, detail: "cal_auth_failed" });
    vi.mocked(cancelCalBooking).mockRejectedValue(new Error("boom"));
    await expect(cancelCalAppointment(BIZ, "bk_1")).rejects.toThrow("boom");
    vi.mocked(rescheduleCalBooking).mockResolvedValue("bk_2");
    await expect(rescheduleCalAppointment(BIZ, "bk_1", "2026-09-27T16:00:00.000Z")).resolves.toMatchObject({
      ok: true,
      data: { eventId: "bk_2" }
    });
    vi.mocked(getCalConnectionByBusiness).mockResolvedValue(null as never);
    await expect(rescheduleCalAppointment(BIZ, "bk_1", "2026-09-27T16:00:00.000Z")).resolves.toEqual({
      ok: false,
      detail: "calendar_not_connected"
    });
    vi.mocked(getCalConnectionByBusiness).mockResolvedValue(CONN as never);
    vi.mocked(rescheduleCalBooking).mockRejectedValue(new CalApiError("needs_reauth", "no"));
    await expect(rescheduleCalAppointment(BIZ, "bk_1", "2026-09-27T16:00:00.000Z")).resolves.toEqual({
      ok: false,
      detail: "cal_auth_failed"
    });
    vi.mocked(rescheduleCalBooking).mockRejectedValue(new Error("boom"));
    await expect(rescheduleCalAppointment(BIZ, "bk_1", "2026-09-27T16:00:00.000Z")).rejects.toThrow("boom");
  });
});

describe("Cal.com webhook processor", () => {
  it("rejects a bad signature and ignores unknown triggers", async () => {
    await expect(processCalWebhook(BIZ, "{}", null, null)).resolves.toEqual({ ok: false, reason: "bad_signature" });
    const body = JSON.stringify({ triggerEvent: "FORM_SUBMITTED" });
    const sig = createHmac("sha256", "secret").update(body).digest("hex");
    await expect(processCalWebhook(BIZ, body, sig, "secret")).resolves.toEqual({
      ok: true,
      ignored: "FORM_SUBMITTED"
    });
    const badBody = "nope";
    const badSig = createHmac("sha256", "secret").update(badBody).digest("hex");
    await expect(processCalWebhook(BIZ, badBody, badSig, "secret")).resolves.toEqual({ ok: true, ignored: "unparsed" });
    const created = JSON.stringify({
      triggerEvent: "BOOKING_CREATED",
      payload: { uid: "bk_1", title: "Intro", attendees: [{ name: "Ada", email: "a@b.co" }] }
    });
    const createdSig = createHmac("sha256", "secret").update(created).digest("hex");
    await expect(processCalWebhook(BIZ, created, createdSig, "secret")).resolves.toEqual({ ok: true });
    const bare = JSON.stringify({ triggerEvent: "BOOKING_CREATED", bookingId: 4, startTime: "2027-01-01T00:00:00.000Z" });
    const bareSig = createHmac("sha256", "secret").update(bare).digest("hex");
    await expect(processCalWebhook(BIZ, bare, bareSig, "secret")).resolves.toEqual({ ok: true });
    const empty = JSON.stringify(null);
    const emptySig = createHmac("sha256", "secret").update(empty).digest("hex");
    await expect(processCalWebhook(BIZ, empty, emptySig, "secret")).resolves.toEqual({ ok: true, ignored: "unparsed" });
    const noUid = JSON.stringify({ triggerEvent: "BOOKING_CREATED" });
    const noUidSig = createHmac("sha256", "secret").update(noUid).digest("hex");
    await expect(processCalWebhook(BIZ, noUid, noUidSig, "secret")).resolves.toEqual({ ok: true });
    const noTrigger = JSON.stringify({ payload: {} });
    const noTriggerSig = createHmac("sha256", "secret").update(noTrigger).digest("hex");
    await expect(processCalWebhook(BIZ, noTrigger, noTriggerSig, "secret")).resolves.toEqual({
      ok: true,
      ignored: "unparsed"
    });
    expect(processWebhookFlowEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ source: "cal_com", eventId: "bk_1" })
    );
    expect(fireBookingGoalsForIdentities).toHaveBeenCalledTimes(1);
    expect(fireBookingGoalsForIdentities).toHaveBeenCalledWith(
      expect.anything(),
      BIZ,
      [expect.objectContaining({ email: "a@b.co", name: "Ada" })]
    );
    expect(createSupabaseServiceClient).toHaveBeenCalled();
    const cancelled = JSON.stringify({
      triggerEvent: "BOOKING_CANCELLED",
      payload: { uid: "bk_9", attendees: [{ email: "a@b.co", phoneNumber: "+15551212" }] }
    });
    const cancelledSig = createHmac("sha256", "secret").update(cancelled).digest("hex");
    await processCalWebhook(BIZ, cancelled, cancelledSig, "secret");
    expect(fireBookingGoalsForIdentities).toHaveBeenCalledTimes(1);
    expect(syncWrittenCalendarsForEvent).toHaveBeenCalledTimes(1);
    expect(syncWrittenCalendarsForEvent).toHaveBeenCalledWith(BIZ, "bk_9", { kind: "cancel" });
    vi.mocked(fireBookingGoalsForIdentities).mockRejectedValueOnce("goal down");
    const again = JSON.stringify({
      triggerEvent: "BOOKING_RESCHEDULED",
      payload: { uid: "bk_3", attendees: [{ name: "Ada", email: "a@b.co", phone: "+15551212" }] }
    });
    const againSig = createHmac("sha256", "secret").update(again).digest("hex");
    await expect(processCalWebhook(BIZ, again, againSig, "secret")).resolves.toEqual({ ok: true });
    expect(syncWrittenCalendarsForEvent).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "cal webhook: reschedule has no window, copies stay",
      expect.objectContaining({ businessId: BIZ, bookingUid: "bk_3" })
    );
    vi.mocked(fireBookingGoalsForIdentities).mockRejectedValueOnce(new Error("goal down"));
    const createdAgain = JSON.stringify({
      triggerEvent: "BOOKING_CREATED",
      payload: { uid: "bk_4", attendees: [{ email: "a@b.co" }] }
    });
    const createdAgainSig = createHmac("sha256", "secret").update(createdAgain).digest("hex");
    await expect(processCalWebhook(BIZ, createdAgain, createdAgainSig, "secret")).resolves.toEqual({ ok: true });
  });

  it("matches a page booking by the SMS reminder number when the attendee has no phone", async () => {
    const body = JSON.stringify({
      triggerEvent: "BOOKING_CREATED",
      payload: {
        uid: "bk_tia",
        attendees: [{ name: "Tia Jordan", email: "tia@truhealthpc.com" }],
        bookingFieldsResponses: { smsReminderNumber: "+17706306281", location: "Cal Video" }
      }
    });
    const sig = createHmac("sha256", "secret").update(body).digest("hex");
    await expect(processCalWebhook(BIZ, body, sig, "secret")).resolves.toEqual({ ok: true });
    expect(fireBookingGoalsForIdentities).toHaveBeenCalledWith(expect.anything(), BIZ, [
      { email: "tia@truhealthpc.com", phone: "+17706306281", name: "Tia Jordan" }
    ]);
  });

  it("still accepts the delivery when copy sync throws", async () => {
    vi.mocked(syncWrittenCalendarsForEvent).mockRejectedValueOnce(new Error("copy down"));
    const cancelled = JSON.stringify({
      triggerEvent: "BOOKING_CANCELLED",
      payload: { uid: "bk_throw", attendees: [{ email: "a@b.co" }] }
    });
    const sig = createHmac("sha256", "secret").update(cancelled).digest("hex");
    await expect(processCalWebhook(BIZ, cancelled, sig, "secret")).resolves.toEqual({ ok: true });
    expect(logger.warn).toHaveBeenCalledWith(
      "cal webhook: copy sync failed",
      expect.objectContaining({ bookingUid: "bk_throw", error: "copy down" })
    );

    vi.mocked(syncWrittenCalendarsForEvent).mockRejectedValueOnce("copy string");
    const again = JSON.stringify({
      triggerEvent: "BOOKING_CANCELLED",
      payload: { uid: "bk_throw_2", attendees: [{ email: "a@b.co" }] }
    });
    const againSig = createHmac("sha256", "secret").update(again).digest("hex");
    await expect(processCalWebhook(BIZ, again, againSig, "secret")).resolves.toEqual({ ok: true });
    expect(logger.warn).toHaveBeenCalledWith(
      "cal webhook: copy sync failed",
      expect.objectContaining({ error: "copy string" })
    );
  });

  it("moves copies when a reschedule names both ends, and leaves them when the end is missing", async () => {
    const moved = JSON.stringify({
      triggerEvent: "BOOKING_RESCHEDULED",
      payload: {
        uid: "bk_move",
        startTime: "2026-09-01T15:00:00.000Z",
        endTime: "2026-09-01T15:30:00.000Z",
        attendees: [{ email: "a@b.co" }]
      }
    });
    const movedSig = createHmac("sha256", "secret").update(moved).digest("hex");
    await expect(processCalWebhook(BIZ, moved, movedSig, "secret")).resolves.toEqual({ ok: true });
    expect(syncWrittenCalendarsForEvent).toHaveBeenCalledWith(BIZ, "bk_move", {
      kind: "reschedule",
      startIso: "2026-09-01T15:00:00.000Z",
      endIso: "2026-09-01T15:30:00.000Z"
    });

    vi.mocked(syncWrittenCalendarsForEvent).mockClear();
    const noEnd = JSON.stringify({
      triggerEvent: "BOOKING_RESCHEDULED",
      payload: {
        uid: "bk_no_end",
        startTime: "2026-09-01T15:00:00.000Z",
        attendees: [{ email: "a@b.co" }]
      }
    });
    const noEndSig = createHmac("sha256", "secret").update(noEnd).digest("hex");
    await expect(processCalWebhook(BIZ, noEnd, noEndSig, "secret")).resolves.toEqual({ ok: true });
    expect(syncWrittenCalendarsForEvent).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "cal webhook: reschedule has no window, copies stay",
      expect.objectContaining({ bookingUid: "bk_no_end" })
    );
  });
});

describe("listCalUpcomingForAttendee", () => {
  const NOW = Date.parse("2027-01-01T00:00:00.000Z");
  const row = (over: Record<string, unknown> = {}) => ({
    eventId: "bk_1",
    startIso: "2027-06-01T15:00:00.000Z",
    title: "Intro",
    attendeeEmail: "a@b.co",
    attendeePhone: null,
    ...over
  });

  it("matches email, then phone, and fails open on Cal.com errors", async () => {
    vi.mocked(getCalConnectionByBusiness).mockResolvedValue(null as never);
    await expect(listCalUpcomingForAttendee(BIZ, { phones: [], email: null })).resolves.toEqual({
      ok: false,
      reason: "not_connected"
    });
    vi.mocked(getCalConnectionByBusiness).mockResolvedValue(CONN as never);
    await expect(listCalUpcomingForAttendee(BIZ, { phones: [], email: "  " })).resolves.toEqual({
      ok: true,
      bookings: []
    });
    vi.mocked(listCalUpcomingBookings).mockResolvedValue([
      row({ startIso: "2020-01-01T00:00:00.000Z" }),
      row({ eventId: "bk_1", startIso: "2027-06-01T15:00:00.000Z" }),
      row({ eventId: "later", startIso: "2027-08-01T15:00:00.000Z" }),
      row({ eventId: "sooner", startIso: "2027-02-01T15:00:00.000Z", attendeeEmail: "other@b.co" }),
      row({ eventId: "bad", startIso: "not-a-date" })
    ] as never);
    const byEmail = await listCalUpcomingForAttendee(BIZ, { phones: [], email: "A@b.co" });
    const injected = vi.fn().mockResolvedValue([]);
    await listCalUpcomingForAttendee(
      BIZ,
      { phones: [], email: "a@b.co" },
      {
        getConnection: vi.fn().mockResolvedValue(CONN as never),
        listBookings: injected,
        nowMs: NOW
      }
    );
    expect(injected).toHaveBeenCalledWith(CONN, "a@b.co");
    expect(byEmail.ok && byEmail.bookings.map((b) => b.eventId)).toEqual(["bk_1", "later"]);
    vi.mocked(listCalUpcomingBookings).mockImplementation(async (_conn, email) => {
      if (email) return [row({ attendeeEmail: "nope@b.co", attendeePhone: null })];
      return [
        row({
          eventId: "phone",
          attendeeEmail: null,
          attendeePhone: "+1 (555) 121-2121",
          startIso: "2027-03-01T15:00:00.000Z"
        })
      ];
    });
    const byPhone = await listCalUpcomingForAttendee(
      BIZ,
      { phones: ["5551212121"], email: "missing@b.co" },
      { nowMs: NOW }
    );
    expect(byPhone.ok && byPhone.bookings.map((b) => b.eventId)).toEqual(["phone"]);
    vi.mocked(listCalUpcomingBookings).mockResolvedValue([
      row({ eventId: "only-phone", attendeeEmail: null, attendeePhone: "+15551212", startIso: "2027-04-01T15:00:00.000Z" })
    ] as never);
    const phoneOnly = await listCalUpcomingForAttendee(BIZ, { phones: ["+15551212"], email: null });
    expect(phoneOnly.ok && phoneOnly.bookings.map((b) => b.eventId)).toEqual(["only-phone"]);
    expect(listCalUpcomingBookings).toHaveBeenCalledWith(CONN, null);
    vi.mocked(listCalUpcomingBookings).mockRejectedValue(new CalApiError("needs_reauth", "no"));
    await expect(
      listCalUpcomingForAttendee(BIZ, { phones: ["+15551212121"], email: null }, { nowMs: NOW })
    ).resolves.toEqual({ ok: false, reason: "refused" });
    vi.mocked(listCalUpcomingBookings).mockRejectedValue(new Error("boom"));
    await expect(
      listCalUpcomingForAttendee(BIZ, { phones: [], email: "a@b.co" }, { nowMs: NOW })
    ).rejects.toThrow("boom");
  });
});
