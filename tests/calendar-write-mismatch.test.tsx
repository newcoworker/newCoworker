/**
 * Admin card for a busy-read account that is not the write account.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/lib/calendar-tools/booking-write-target", () => ({
  describeBookingWrite: vi.fn()
}));

import { describeBookingWrite } from "@/lib/calendar-tools/booking-write-target";
import { CalendarWriteMismatch } from "@/components/admin/CalendarWriteMismatch";

const BIZ = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("CalendarWriteMismatch", () => {
  it("stays quiet when the accounts match", async () => {
    vi.mocked(describeBookingWrite).mockResolvedValue({ mismatch: false } as never);
    expect(await CalendarWriteMismatch({ businessId: BIZ })).toBeNull();
  });

  it("names both accounts and the owner copy", async () => {
    vi.mocked(describeBookingWrite).mockResolvedValue({
      mismatch: true,
      busyReadEmail: "owner@example.com",
      writeCalendarName: "shared",
      writeAccountEmail: "booking-team@example.com",
      ownerCopy: true
    } as never);
    const html = renderToStaticMarkup(await CalendarWriteMismatch({ businessId: BIZ }));
    expect(html).toContain("owner@example.com");
    expect(html).toContain("shared");
    expect(html).toContain("booking-team@example.com");
    expect(html).toContain("not a second busy check");
  });

  it("says the copy is off, and uses plain labels when emails are missing", async () => {
    vi.mocked(describeBookingWrite).mockResolvedValue({
      mismatch: true,
      busyReadEmail: null,
      writeCalendarName: null,
      writeAccountEmail: null,
      ownerCopy: false
    } as never);
    const html = renderToStaticMarkup(await CalendarWriteMismatch({ businessId: BIZ }));
    expect(html).toContain("the busy-read account");
    expect(html).toContain("the primary calendar");
    expect(html).toContain("The owner copy is turned off.");
  });

  it("hides the card when the lookup throws", async () => {
    vi.mocked(describeBookingWrite).mockRejectedValue(new Error("db down"));
    expect(await CalendarWriteMismatch({ businessId: BIZ })).toBeNull();
  });
});
