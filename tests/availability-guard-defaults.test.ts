import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/calendar-tools/handlers", () => ({
  findCalendarSlots: vi.fn()
}));
vi.mock("@/lib/booking-page/service", () => ({
  listSlotsForBusiness: vi.fn()
}));
vi.mock("@/lib/db/businesses", () => ({
  getBusinessTimezone: vi.fn()
}));

import { findCalendarSlots } from "@/lib/calendar-tools/handlers";
import { listSlotsForBusiness } from "@/lib/booking-page/service";
import { getBusinessTimezone } from "@/lib/db/businesses";
import { guardOutgoingTimeConfirmation } from "@/lib/calendar-tools/availability-guard";

const ASK = "Perhaps 5pm PST?";
const CONFIRM = "That time works for James.";
const NOW = new Date("2026-10-26T15:29:00.000Z");
const OPEN = "2026-10-27T00:00:00.000Z";

describe("availability guard default dependencies", () => {
  beforeEach(() => {
    vi.mocked(findCalendarSlots).mockReset();
    vi.mocked(listSlotsForBusiness).mockReset();
    vi.mocked(getBusinessTimezone).mockReset();
  });

  it("uses the platform calendar lookup and the stored business timezone", async () => {
    vi.mocked(getBusinessTimezone).mockResolvedValue("America/New_York");
    vi.mocked(findCalendarSlots).mockResolvedValue({
      ok: true,
      data: { provider: "google", slots: [{ startIso: OPEN, endIso: OPEN }] }
    });
    const result = await guardOutgoingTimeConfirmation({
      businessId: "11111111-1111-4111-8111-111111111111",
      reply: CONFIRM,
      customerText: ASK,
      now: NOW
    });
    expect(getBusinessTimezone).toHaveBeenCalled();
    expect(findCalendarSlots).toHaveBeenCalled();
    expect(result.rewritten).toBe(false);
  });

  it("uses the native booking page when the default lookup says nothing is connected", async () => {
    vi.mocked(getBusinessTimezone).mockResolvedValue("America/Los_Angeles");
    vi.mocked(findCalendarSlots).mockResolvedValue({ ok: false, detail: "calendar_not_connected" });
    vi.mocked(listSlotsForBusiness).mockResolvedValue({
      ok: true,
      timezone: "America/Los_Angeles",
      durationMinutes: 30,
      slots: [{ startIso: "2026-10-27T13:00:00.000Z", endIso: "2026-10-27T13:30:00.000Z" }]
    });
    const result = await guardOutgoingTimeConfirmation({
      businessId: "11111111-1111-4111-8111-111111111111",
      reply: CONFIRM,
      customerText: ASK,
      now: NOW
    });
    expect(listSlotsForBusiness).toHaveBeenCalled();
    expect(result.rewritten).toBe(true);
    expect(result.reply.toLowerCase()).not.toContain("that time works");
  });
});
