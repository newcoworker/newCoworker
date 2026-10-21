import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/setmore-connections", () => ({ getActiveSetmoreConnection: vi.fn() }));
vi.mock("@/lib/setmore/client", () => ({
  SetmoreApiError: class SetmoreApiError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
      this.name = "SetmoreApiError";
    }
  },
  listSetmoreServices: vi.fn(),
  listSetmoreStaff: vi.fn(),
  searchSetmoreSlots: vi.fn(),
  createSetmoreCustomer: vi.fn(),
  createSetmoreAppointment: vi.fn(),
  rescheduleSetmoreAppointment: vi.fn(),
  cancelSetmoreAppointment: vi.fn()
}));

import { getActiveSetmoreConnection } from "@/lib/db/setmore-connections";
import {
  SetmoreApiError,
  cancelSetmoreAppointment,
  createSetmoreAppointment,
  createSetmoreCustomer,
  listSetmoreServices,
  listSetmoreStaff,
  rescheduleSetmoreAppointment,
  searchSetmoreSlots
} from "@/lib/setmore/client";
import {
  bookSetmoreAppointment,
  cancelSetmoreAppointmentForBusiness,
  findSetmoreSlots,
  rescheduleSetmoreAppointmentForBusiness
} from "@/lib/calendar-tools/setmore";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CONN = {
  id: "sm-1",
  business_id: BIZ,
  refreshToken: "refresh",
  default_service_key: null as string | null,
  default_staff_key: null as string | null,
  account_label: null,
  is_active: true,
  created_at: "",
  updated_at: ""
};

const FIND = {
  windowStart: new Date("2026-06-02T14:00:00.000Z"),
  windowEnd: new Date("2026-06-02T20:00:00.000Z"),
  durationMinutes: 30,
  timezone: "America/Phoenix"
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getActiveSetmoreConnection).mockResolvedValue({ ...CONN });
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-02T12:00:00.000Z"));
});

describe("findSetmoreSlots", () => {
  it("uses the owner defaults, then the closest service and the first staff member", async () => {
    vi.mocked(getActiveSetmoreConnection).mockResolvedValue({
      ...CONN,
      default_service_key: "svc-default",
      default_staff_key: "st-default"
    });
    vi.mocked(searchSetmoreSlots).mockResolvedValue([
      { startIso: "2026-06-02T15:00:00.000Z", endIso: "2026-06-02T15:30:00.000Z" },
      { startIso: "2026-06-02T16:00:00.000Z", endIso: "2026-06-02T16:30:00.000Z" },
      { startIso: "2026-06-02T17:00:00.000Z", endIso: "2026-06-02T17:30:00.000Z" },
      { startIso: "2026-06-02T18:00:00.000Z", endIso: "2026-06-02T18:30:00.000Z" }
    ]);
    const pinned = await findSetmoreSlots(BIZ, { ...FIND, serviceId: "  ", purpose: "consult" });
    expect(pinned.ok).toBe(true);
    expect((pinned.data as { slots: unknown[] }).slots).toHaveLength(3);
    expect(searchSetmoreSlots).toHaveBeenCalledWith(
      expect.objectContaining({ default_service_key: "svc-default" }),
      expect.objectContaining({ serviceKey: "svc-default", staffKey: "st-default", timeZone: "America/Phoenix" })
    );
    expect(listSetmoreServices).not.toHaveBeenCalled();

    vi.mocked(getActiveSetmoreConnection).mockResolvedValue({ ...CONN });
    vi.mocked(listSetmoreServices).mockResolvedValue([
      { key: "far", name: "Far", durationMinutes: 120 },
      { key: "near", name: "Near", durationMinutes: 25 }
    ]);
    vi.mocked(listSetmoreStaff).mockResolvedValue([{ key: "st-1", name: "Ada" }]);
    const matched = await findSetmoreSlots(BIZ, FIND);
    expect(matched.data).toMatchObject({ serviceId: "near", serviceName: "Near", staffKey: "st-1", purpose: null });

    vi.mocked(listSetmoreServices).mockResolvedValue([
      { key: "blank", name: "Blank", durationMinutes: null },
      { key: "also", name: "Also", durationMinutes: null },
      { key: "worse", name: "Worse", durationMinutes: 180 }
    ]);
    const blanks = await findSetmoreSlots(BIZ, FIND);
    expect(blanks.data).toMatchObject({ serviceId: "blank" });
  });

  it("reports a missing book, a missing service, a missing staff member, and a past window", async () => {
    vi.mocked(getActiveSetmoreConnection).mockResolvedValue(null);
    expect(await findSetmoreSlots(BIZ, FIND)).toEqual({ ok: false, detail: "calendar_not_connected" });

    vi.mocked(getActiveSetmoreConnection).mockResolvedValue({ ...CONN });
    vi.mocked(listSetmoreServices).mockResolvedValue([]);
    expect(await findSetmoreSlots(BIZ, FIND)).toEqual({ ok: false, detail: "setmore_no_services" });

    vi.mocked(listSetmoreServices).mockResolvedValue([{ key: "only", name: "Only", durationMinutes: null }]);
    vi.mocked(listSetmoreStaff).mockResolvedValue([]);
    expect(await findSetmoreSlots(BIZ, FIND)).toEqual({ ok: false, detail: "setmore_no_staff" });

    vi.mocked(listSetmoreStaff).mockResolvedValue([{ key: "st", name: null }]);
    vi.setSystemTime(new Date("2026-06-02T21:00:00.000Z"));
    expect(await findSetmoreSlots(BIZ, FIND)).toEqual({ ok: false, detail: "invalid_window" });
  });

  it("maps auth and a dormant flag, and rethrows transport errors", async () => {
    vi.mocked(getActiveSetmoreConnection).mockResolvedValue({ ...CONN, default_staff_key: "st" });
    vi.mocked(searchSetmoreSlots).mockRejectedValue(new SetmoreApiError("auth_failed", "no"));
    expect(await findSetmoreSlots(BIZ, { ...FIND, serviceId: "svc" })).toEqual({
      ok: false,
      detail: "setmore_auth_failed"
    });
    vi.mocked(searchSetmoreSlots).mockRejectedValue(new SetmoreApiError("disabled", "off"));
    expect(await findSetmoreSlots(BIZ, { ...FIND, serviceId: "svc" })).toEqual({
      ok: false,
      detail: "calendar_not_connected"
    });
    vi.mocked(searchSetmoreSlots).mockRejectedValue(new Error("down"));
    await expect(findSetmoreSlots(BIZ, { ...FIND, serviceId: "svc" })).rejects.toThrow(/down/);
    vi.mocked(searchSetmoreSlots).mockRejectedValue("nope");
    await expect(findSetmoreSlots(BIZ, { ...FIND, serviceId: "svc" })).rejects.toBe("nope");
    vi.mocked(searchSetmoreSlots).mockRejectedValue(new SetmoreApiError("request_failed", "no"));
    await expect(findSetmoreSlots(BIZ, { ...FIND, serviceId: "svc" })).rejects.toMatchObject({
      code: "request_failed"
    });
  });
});

describe("book, move, and cancel", () => {
  const BOOK = {
    startIso: "2026-06-02T15:00:00.000Z",
    endIso: "2026-06-02T15:30:00.000Z",
    summary: "Estimate",
    attendeeName: "Ada Lovelace",
    attendeeEmail: "ada@example.com",
    notes: "gate code"
  };

  it("creates the customer and the appointment", async () => {
    vi.mocked(getActiveSetmoreConnection).mockResolvedValue({
      ...CONN,
      default_service_key: "svc",
      default_staff_key: "st"
    });
    vi.mocked(createSetmoreCustomer).mockResolvedValue("cust-1");
    vi.mocked(createSetmoreAppointment).mockResolvedValue("appt-1");
    const booked = await bookSetmoreAppointment(BIZ, BOOK, "+15551212");
    expect(booked).toMatchObject({
      ok: true,
      data: { eventId: "appt-1", provider: "setmore", serviceId: "svc" }
    });
    expect(createSetmoreCustomer).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ firstName: "Ada", lastName: "Lovelace", phone: "+15551212" })
    );
    expect(createSetmoreAppointment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ customerKey: "cust-1", comment: "Estimate\ngate code" })
    );

    await bookSetmoreAppointment(BIZ, { ...BOOK, attendeeName: "Cher", attendeePhone: "+15550001", notes: "  " });
    expect(createSetmoreCustomer).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ firstName: "Cher", lastName: "Customer", phone: "+15550001" })
    );

    await bookSetmoreAppointment(BIZ, { ...BOOK, attendeeName: "  ", notes: "" });
    expect(createSetmoreCustomer).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ firstName: "Guest", lastName: "Customer" })
    );

    await bookSetmoreAppointment(BIZ, {
      startIso: BOOK.startIso,
      endIso: BOOK.startIso,
      summary: "Estimate",
      attendeeName: "Ada Lovelace"
    });
    expect(createSetmoreCustomer).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        firstName: "Ada",
        lastName: "Lovelace",
        email: null,
        phone: null
      })
    );
  });

  it("refuses when the book, service, or staff is missing, and maps auth", async () => {
    vi.mocked(getActiveSetmoreConnection).mockResolvedValueOnce(null);
    expect(await bookSetmoreAppointment(BIZ, BOOK)).toEqual({ ok: false, detail: "calendar_not_connected" });

    vi.mocked(getActiveSetmoreConnection).mockResolvedValue({ ...CONN });
    vi.mocked(listSetmoreServices).mockResolvedValue([]);
    expect(await bookSetmoreAppointment(BIZ, BOOK)).toEqual({ ok: false, detail: "setmore_no_services" });

    vi.mocked(listSetmoreServices).mockResolvedValue([{ key: "svc", name: null, durationMinutes: 30 }]);
    vi.mocked(listSetmoreStaff).mockResolvedValue([]);
    expect(await bookSetmoreAppointment(BIZ, BOOK)).toEqual({ ok: false, detail: "setmore_no_staff" });

    vi.mocked(getActiveSetmoreConnection).mockResolvedValue({ ...CONN, default_service_key: "svc", default_staff_key: "st" });
    vi.mocked(createSetmoreCustomer).mockRejectedValue(new SetmoreApiError("auth_failed", "no"));
    expect(await bookSetmoreAppointment(BIZ, BOOK)).toEqual({ ok: false, detail: "setmore_auth_failed" });
    vi.mocked(createSetmoreCustomer).mockRejectedValue(new Error("down"));
    await expect(bookSetmoreAppointment(BIZ, BOOK)).rejects.toThrow(/down/);
  });

  it("moves and cancels the ledger appointment", async () => {
    vi.mocked(getActiveSetmoreConnection).mockResolvedValueOnce(null);
    expect(await rescheduleSetmoreAppointmentForBusiness(BIZ, "appt-1", BOOK.startIso, BOOK.endIso)).toEqual({
      ok: false,
      detail: "calendar_not_connected"
    });
    vi.mocked(getActiveSetmoreConnection).mockResolvedValue({
      ...CONN,
      default_service_key: "svc",
      default_staff_key: "st"
    });
    const moved = await rescheduleSetmoreAppointmentForBusiness(BIZ, "appt-1", BOOK.startIso, BOOK.endIso);
    expect(moved).toMatchObject({ ok: true, data: { eventId: "appt-1", provider: "setmore", rescheduled: true } });
    expect(rescheduleSetmoreAppointment).toHaveBeenCalledWith(expect.anything(), "appt-1", {
      startIso: new Date(BOOK.startIso).toISOString(),
      endIso: new Date(BOOK.endIso).toISOString()
    });
    vi.mocked(rescheduleSetmoreAppointment).mockRejectedValueOnce(new SetmoreApiError("disabled", "off"));
    expect(await rescheduleSetmoreAppointmentForBusiness(BIZ, "appt-1", BOOK.startIso, BOOK.endIso)).toEqual({
      ok: false,
      detail: "calendar_not_connected"
    });
    vi.mocked(rescheduleSetmoreAppointment).mockRejectedValueOnce(new Error("down"));
    await expect(
      rescheduleSetmoreAppointmentForBusiness(BIZ, "appt-1", BOOK.startIso, BOOK.endIso)
    ).rejects.toThrow(/down/);

    vi.mocked(getActiveSetmoreConnection).mockResolvedValueOnce(null);
    expect(await cancelSetmoreAppointmentForBusiness(BIZ, "appt-1")).toEqual({
      ok: false,
      detail: "calendar_not_connected"
    });
    const canceled = await cancelSetmoreAppointmentForBusiness(BIZ, "appt-1");
    expect(canceled).toMatchObject({ ok: true, data: { cancelled: true, provider: "setmore" } });
    expect(cancelSetmoreAppointment).toHaveBeenCalledWith(expect.anything(), "appt-1");
    vi.mocked(cancelSetmoreAppointment).mockRejectedValueOnce(new SetmoreApiError("auth_failed", "no"));
    expect(await cancelSetmoreAppointmentForBusiness(BIZ, "appt-1")).toEqual({
      ok: false,
      detail: "setmore_auth_failed"
    });
    vi.mocked(cancelSetmoreAppointment).mockRejectedValueOnce("nope");
    await expect(cancelSetmoreAppointmentForBusiness(BIZ, "appt-1")).rejects.toBe("nope");
  });
});
