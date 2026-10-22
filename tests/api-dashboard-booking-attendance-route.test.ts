import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ getAuthUser: vi.fn(), requireBusinessRole: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: vi.fn(() => ({ success: true })) }));
vi.mock("@/lib/bookings/attendance", () => ({ setBookingAttendanceManual: vi.fn() }));

import { PATCH } from "@/app/api/dashboard/booking-attendance/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { setBookingAttendanceManual } from "@/lib/bookings/attendance";

const BIZ = "11111111-1111-4111-8111-111111111111";
const BOOKING = "22222222-2222-4222-8222-222222222222";
const BASE = "http://localhost/api/dashboard/booking-attendance";

const mockUser = vi.mocked(getAuthUser);
const mockRole = vi.mocked(requireBusinessRole);
const mockLimit = vi.mocked(rateLimit);
const mockSet = vi.mocked(setBookingAttendanceManual);

function patch(body: unknown, businessId = BIZ): Promise<Response> {
  return PATCH(
    new Request(`${BASE}?businessId=${businessId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    })
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUser.mockResolvedValue({ id: "u-1", isAdmin: false } as never);
  mockRole.mockResolvedValue(undefined as never);
  mockLimit.mockReturnValue({ success: true } as never);
  mockSet.mockResolvedValue({ ok: true });
});

describe("PATCH /api/dashboard/booking-attendance", () => {
  it("saves a manual attendance value", async () => {
    const res = await patch({ bookingId: BOOKING, attendanceStatus: "no_show" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { attendanceStatus: "no_show" } });
    expect(mockRole).toHaveBeenCalledWith(BIZ, "manage_settings");
    expect(mockSet).toHaveBeenCalledWith(BIZ, BOOKING, "no_show");
  });

  it("lets an admin skip the role check", async () => {
    mockUser.mockResolvedValue({ id: "admin", isAdmin: true } as never);
    expect((await patch({ bookingId: BOOKING, attendanceStatus: "attended" })).status).toBe(200);
    expect(mockRole).not.toHaveBeenCalled();
  });

  it("refuses an anonymous caller and a hot loop", async () => {
    mockUser.mockResolvedValue(null as never);
    expect((await patch({ bookingId: BOOKING, attendanceStatus: "unknown" })).status).toBe(401);

    mockUser.mockResolvedValue({ id: "u-1", isAdmin: false } as never);
    mockLimit.mockReturnValue({ success: false } as never);
    expect((await patch({ bookingId: BOOKING, attendanceStatus: "unknown" })).status).toBe(429);
    expect(mockSet).not.toHaveBeenCalled();
  });

  it("rejects a bad body or business id", async () => {
    expect((await patch({ bookingId: BOOKING })).status).toBe(400);
    expect((await patch({ bookingId: BOOKING, attendanceStatus: "left" })).status).toBe(400);
    expect((await patch({ bookingId: "nope", attendanceStatus: "unknown" })).status).toBe(400);
    expect((await patch({ bookingId: BOOKING, attendanceStatus: "unknown" }, "nope")).status).toBe(
      400
    );
  });

  it("returns 404 when the booking is not on this business, and 500 when the write throws", async () => {
    mockSet.mockResolvedValue({ ok: false, reason: "not_found" });
    expect((await patch({ bookingId: BOOKING, attendanceStatus: "unknown" })).status).toBe(404);

    mockSet.mockRejectedValue(new Error("down"));
    expect((await patch({ bookingId: BOOKING, attendanceStatus: "unknown" })).status).toBe(500);
  });
});
