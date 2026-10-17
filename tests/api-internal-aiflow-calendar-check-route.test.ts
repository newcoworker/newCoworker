import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({ assertCronAuth: vi.fn() }));
vi.mock("@/lib/ai-flows/calendar-check", () => ({
  CALENDAR_CHECK_MAX_DAYS: 60,
  calendarCheckForLead: vi.fn()
}));

import { POST } from "@/app/api/internal/aiflow-calendar-check/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { calendarCheckForLead } from "@/lib/ai-flows/calendar-check";

const BIZ = "11111111-1111-4111-8111-111111111111";

function req(body: unknown) {
  return new Request("http://localhost/api/internal/aiflow-calendar-check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

describe("api/internal/aiflow-calendar-check route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertCronAuth).mockReturnValue(true);
  });

  it("403 without the cron bearer", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(req({ businessId: BIZ }));
    expect(res.status).toBe(403);
    expect(calendarCheckForLead).not.toHaveBeenCalled();
  });

  it("400 on a malformed body", async () => {
    const res = await POST(req({ businessId: "not-a-uuid", days: 14 }));
    expect(res.status).toBe(400);
    expect(calendarCheckForLead).not.toHaveBeenCalled();
  });

  it("returns the calendar answer", async () => {
    vi.mocked(calendarCheckForLead).mockResolvedValue({
      scheduled: true,
      reason: "scheduled"
    });
    const res = await POST(
      req({ businessId: BIZ, email: "a@b.co", phone: "+15555550123", name: "Ada", days: 14 })
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data).toEqual({ scheduled: true, reason: "scheduled" });
    expect(calendarCheckForLead).toHaveBeenCalledWith(BIZ, {
      businessId: BIZ,
      email: "a@b.co",
      phone: "+15555550123",
      name: "Ada",
      days: 14
    });
  });

  it("maps a thrown search to the standard error contract", async () => {
    vi.mocked(calendarCheckForLead).mockRejectedValue(new Error("down"));
    const res = await POST(req({ businessId: BIZ, name: "Ada" }));
    expect(res.status).toBeGreaterThanOrEqual(500);
    const body = await res.json();
    expect(body.ok).toBe(false);
  });
});
