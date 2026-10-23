/**
 * The invitee manage page offers the same times a reschedule will accept,
 * including a second-brand meeting's staff and equipment.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/rate-limit", () => ({
  rateLimitDurable: vi.fn(async () => ({ success: true })),
  rateLimitIdentifierFromRequest: vi.fn(() => "203.0.113.4")
}));
vi.mock("@/lib/booking-page/manage", () => ({
  getManagedBooking: vi.fn()
}));
vi.mock("@/lib/booking-page/service", () => ({
  listSlotsForBusiness: vi.fn()
}));
vi.mock("@/lib/booking-page/db", () => ({
  getBookingByManageToken: vi.fn()
}));

import { GET } from "@/app/api/book/manage/slots/route";
import { rateLimitDurable } from "@/lib/rate-limit";
import { getManagedBooking } from "@/lib/booking-page/manage";
import { listSlotsForBusiness } from "@/lib/booking-page/service";
import { getBookingByManageToken } from "@/lib/booking-page/db";

const TOKEN = "ncbm_" + "a".repeat(64);
const BIZ = "11111111-1111-4111-8111-111111111111";
const START = "2026-08-01T15:00:00.000Z";
const TYPE = "22222222-2222-4222-8222-222222222222";

const mockLimit = vi.mocked(rateLimitDurable);
const mockView = vi.mocked(getManagedBooking);
const mockSlots = vi.mocked(listSlotsForBusiness);
const mockBooking = vi.mocked(getBookingByManageToken);

function request(token: string | null): Request {
  const query = token === null ? "" : `?token=${token}`;
  return new Request(`http://localhost/api/book/manage/slots${query}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockLimit.mockResolvedValue({ success: true } as never);
  mockBooking.mockResolvedValue({
    id: "row-1",
    business_id: BIZ,
    start_at: START,
    meeting_type_id: TYPE
  } as never);
  mockView.mockResolvedValue({
    ok: true,
    view: { durationMinutes: 45 }
  } as never);
  mockSlots.mockResolvedValue({
    ok: true,
    timezone: "America/Phoenix",
    durationMinutes: 45,
    slots: [{ startIso: START, endIso: "2026-08-01T15:45:00.000Z" }]
  } as never);
});

describe("GET /api/book/manage/slots", () => {
  it("asks for the booking's meeting, and ignores that booking's own holds", async () => {
    const res = await GET(request(TOKEN));
    expect(res.status).toBe(200);
    expect(mockSlots).toHaveBeenCalledWith(BIZ, 45, {
      excludeStartIso: START,
      excludeDedupeId: "row-1",
      meetingTypeId: TYPE
    });

    mockBooking.mockResolvedValue({
      id: "row-2",
      business_id: BIZ,
      start_at: START,
      meeting_type_id: null
    } as never);
    await GET(request(TOKEN));
    expect(mockSlots).toHaveBeenLastCalledWith(BIZ, 45, {
      excludeStartIso: START,
      excludeDedupeId: "row-2"
    });
  });

  it("refuses a bad token, a missing booking, a rate limit, and a failed slot read", async () => {
    expect((await GET(request("nope"))).status).toBe(404);
    expect((await GET(request(null))).status).toBe(404);

    mockBooking.mockResolvedValueOnce(null);
    expect((await GET(request(TOKEN))).status).toBe(404);

    mockView.mockResolvedValueOnce({ ok: false, detail: "not_found" } as never);
    expect((await GET(request(TOKEN))).status).toBe(404);

    mockLimit.mockResolvedValueOnce({ success: false } as never);
    expect((await GET(request(TOKEN))).status).toBe(429);

    mockSlots.mockResolvedValueOnce({ ok: false, detail: "not_found" });
    expect((await GET(request(TOKEN))).status).toBe(503);
  });
});
