/**
 * Owner booking from the contact page. The body cannot name a different
 * person: the attendee is the saved contact row.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ getAuthUser: vi.fn(), requireOwner: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: vi.fn(() => ({ success: true })) }));
vi.mock("@/lib/customer-memory/db", () => ({ getCustomerMemory: vi.fn() }));
vi.mock("@/lib/db/contact-language", () => ({ getContactLanguage: vi.fn() }));
vi.mock("@/lib/booking-page/service", () => ({
  listLiveBookingMeetingTypes: vi.fn(),
  listDashboardBookingSlots: vi.fn(),
  submitDashboardContactBooking: vi.fn()
}));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { GET, POST } from "@/app/api/dashboard/customers/[customerE164]/book/route";
import { getAuthUser, requireOwner } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { getCustomerMemory } from "@/lib/customer-memory/db";
import { getContactLanguage } from "@/lib/db/contact-language";
import {
  listDashboardBookingSlots,
  listLiveBookingMeetingTypes,
  submitDashboardContactBooking
} from "@/lib/booking-page/service";

const BIZ = "11111111-1111-4111-8111-111111111111";
const TYPE = "22222222-2222-4222-8222-222222222222";
const PHONE = "+14805550100";
const ALIAS = "+14805550999";
const START = "2026-08-01T15:00:00.000Z";

const mockUser = vi.mocked(getAuthUser);
const mockOwner = vi.mocked(requireOwner);
const mockLimit = vi.mocked(rateLimit);
const mockMemory = vi.mocked(getCustomerMemory);
const mockLanguage = vi.mocked(getContactLanguage);
const mockTypes = vi.mocked(listLiveBookingMeetingTypes);
const mockSlots = vi.mocked(listDashboardBookingSlots);
const mockSubmit = vi.mocked(submitDashboardContactBooking);

function contact(over: Record<string, unknown> = {}) {
  return {
    customer_e164: PHONE,
    display_name: "Liz Developer",
    email: "liz@example.com",
    ...over
  } as never;
}

function url(e164: string, extra = ""): string {
  return `http://localhost/api/dashboard/customers/${encodeURIComponent(e164)}/book?businessId=${BIZ}${extra}`;
}

function post(e164: string, body: unknown) {
  return POST(new Request(url(e164), { method: "POST", body: JSON.stringify(body) }), {
    params: Promise.resolve({ customerE164: encodeURIComponent(e164) })
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUser.mockResolvedValue({ userId: "u-1", email: "owner@example.com", isAdmin: false } as never);
  mockOwner.mockResolvedValue({ userId: "u-1" } as never);
  mockLimit.mockReturnValue({ success: true } as never);
  mockMemory.mockResolvedValue(contact());
  mockLanguage.mockResolvedValue({ preferred_language: "es", language_source: "detected" });
  mockTypes.mockResolvedValue({
    ok: true,
    meetingTypes: [{ id: TYPE, name: "Discovery", durationMinutes: 30, description: null }]
  });
  mockSlots.mockResolvedValue({
    ok: true,
    timezone: "America/Phoenix",
    durationMinutes: 30,
    slots: [{ startIso: START, endIso: "2026-08-01T15:30:00.000Z" }]
  });
  mockSubmit.mockResolvedValue({
    ok: true,
    startIso: START,
    endIso: "2026-08-01T15:30:00.000Z",
    startLocal: "Saturday, August 1, 2026 at 8:00 AM MST",
    videoJoinUrl: null,
    manageLink: null
  });
});

describe("POST /api/dashboard/customers/:e164/book", () => {
  it("requires an owner and the contact on that business", async () => {
    mockUser.mockResolvedValueOnce(null);
    const anon = await post(PHONE, { meetingTypeId: TYPE, startIso: START });
    expect(anon.status).toBe(401);
    expect(mockSubmit).not.toHaveBeenCalled();

    mockOwner.mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { status: 403 }));
    const staff = await post(PHONE, { meetingTypeId: TYPE, startIso: START });
    expect(staff.status).toBe(403);
    expect(mockOwner).toHaveBeenCalledWith(BIZ);
    expect(mockSubmit).not.toHaveBeenCalled();

    mockMemory.mockResolvedValueOnce(null);
    const missing = await post(PHONE, { meetingTypeId: TYPE, startIso: START });
    expect(missing.status).toBe(404);
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it("books the saved contact, not anything in the body", async () => {
    const res = await post(ALIAS, {
      meetingTypeId: TYPE,
      startIso: START,
      note: "Gate code",
      phone: "+19995550199",
      name: "Someone Else",
      email: "other@example.com"
    });
    expect(res.status).toBe(200);
    expect(mockMemory).toHaveBeenCalledWith(BIZ, ALIAS);
    expect(mockSubmit).toHaveBeenCalledWith({
      businessId: BIZ,
      customerE164: PHONE,
      name: "Liz Developer",
      email: "liz@example.com",
      meetingTypeId: TYPE,
      startIso: START,
      note: "Gate code",
      allowAdditional: false,
      locale: "es"
    });
    expect(mockLanguage).toHaveBeenCalledWith(BIZ, PHONE);
  });

  it("still books when the contact has no saved language, or the lookup fails", async () => {
    mockLanguage.mockResolvedValueOnce({ preferred_language: null, language_source: null });
    const noLanguage = await post(PHONE, { meetingTypeId: TYPE, startIso: START });
    expect(noLanguage.status).toBe(200);
    expect(mockSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ locale: null }));

    mockLanguage.mockRejectedValueOnce(new Error("language down"));
    const down = await post(PHONE, { meetingTypeId: TYPE, startIso: START });
    expect(down.status).toBe(200);
    expect(mockSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ locale: null }));
  });

  it("returns the existing appointment so the owner can confirm a second one", async () => {
    mockSubmit.mockResolvedValueOnce({
      ok: false,
      detail: "already_booked",
      existingStartIso: "2026-08-02T15:00:00.000Z",
      existingStartLocal: "Sunday, August 2, 2026 at 8:00 AM MST"
    });
    const warned = await post(PHONE, { meetingTypeId: TYPE, startIso: START });
    expect(warned.status).toBe(409);
    expect(await warned.json()).toMatchObject({
      ok: false,
      error: {
        detail: "already_booked",
        existingStartLocal: "Sunday, August 2, 2026 at 8:00 AM MST"
      }
    });

    const confirmed = await post(PHONE, {
      meetingTypeId: TYPE,
      startIso: START,
      allowAdditional: true
    });
    expect(confirmed.status).toBe(200);
    expect(mockSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ allowAdditional: true }));
  });

  it("refuses when the saved contact is missing an email", async () => {
    mockSubmit.mockResolvedValueOnce({
      ok: false,
      detail: "contact_incomplete",
      missing: "email"
    });
    const res = await post(PHONE, { meetingTypeId: TYPE, startIso: START });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { detail: "contact_incomplete", missing: "email" }
    });
  });

  it("rate limits writes", async () => {
    mockLimit.mockReturnValueOnce({ success: false } as never);
    const res = await post(PHONE, { meetingTypeId: TYPE, startIso: START });
    expect(res.status).toBe(429);
    expect(mockSubmit).not.toHaveBeenCalled();
  });
});

describe("GET /api/dashboard/customers/:e164/book", () => {
  it("lists that business's live meetings, then slots for one of them", async () => {
    const types = await GET(new Request(url(PHONE)), {
      params: Promise.resolve({ customerE164: PHONE })
    });
    expect(types.status).toBe(200);
    expect(await types.json()).toMatchObject({
      data: { meetingTypes: [{ id: TYPE, name: "Discovery" }] }
    });
    expect(mockTypes).toHaveBeenCalledWith(BIZ);

    const slots = await GET(new Request(url(PHONE, `&meetingTypeId=${TYPE}`)), {
      params: Promise.resolve({ customerE164: PHONE })
    });
    expect(slots.status).toBe(200);
    expect(await slots.json()).toMatchObject({
      data: { timezone: "America/Phoenix", durationMinutes: 30 }
    });
    expect(mockSlots).toHaveBeenCalledWith(BIZ, TYPE);
    expect(mockSubmit).not.toHaveBeenCalled();
  });
});
