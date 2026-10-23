import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/cron-auth", () => ({
  assertCronAuth: vi.fn()
}));
vi.mock("@/lib/cron/sweep-run", () => ({
  withSweepRun: (_sweep: string, handler: (req: Request) => Promise<Response>) => handler
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));
vi.mock("@/lib/bookings/attendance-backstop", () => ({
  runAttendanceBackstop: vi.fn()
}));

import { POST } from "@/app/api/internal/booking-attendance-backstop/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { logger } from "@/lib/logger";
import { runAttendanceBackstop } from "@/lib/bookings/attendance-backstop";

const request = () =>
  new Request("https://example.com/api/internal/booking-attendance-backstop", { method: "POST" });

const summary = {
  checked: 2,
  applied: 1,
  attended: 1,
  noShow: 0,
  skipped: 1,
  scopeMissing: 0,
  unavailable: 0,
  repaired: 0,
  errors: []
};

describe("POST /api/internal/booking-attendance-backstop", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(assertCronAuth).mockReturnValue(true);
    vi.mocked(runAttendanceBackstop).mockResolvedValue(summary);
  });

  it("rejects a request without the cron bearer", async () => {
    vi.mocked(assertCronAuth).mockReturnValue(false);
    const res = await POST(request());
    expect(res.status).toBe(403);
    expect(runAttendanceBackstop).not.toHaveBeenCalled();
  });

  it("returns the sweep summary", async () => {
    const res = await POST(request());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.sweep).toBe("booking-attendance-backstop");
    expect(body.data.checked).toBe(2);
    expect(body.data.applied).toBe(1);
    expect(body.data.errors).toEqual([]);
    expect(typeof body.data.durationMs).toBe("number");
  });

  it("returns 500 when the sweep throws an Error or a string", async () => {
    vi.mocked(runAttendanceBackstop).mockRejectedValueOnce(new Error("down"));
    const failed = await POST(request());
    expect(failed.status).toBe(500);
    expect(logger.error).toHaveBeenCalledWith(
      "booking-attendance-backstop: failed",
      expect.objectContaining({ error: "down" })
    );

    vi.mocked(runAttendanceBackstop).mockRejectedValueOnce("down");
    const text = await POST(request());
    expect(text.status).toBe(500);
    expect(logger.error).toHaveBeenCalledWith(
      "booking-attendance-backstop: failed",
      expect.objectContaining({ error: "down" })
    );
  });
});
