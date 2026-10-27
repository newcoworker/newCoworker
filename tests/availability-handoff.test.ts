import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const dispatchUrgentNotification = vi.fn(async (_input?: unknown) => undefined);
vi.mock("@/lib/notifications/dispatch", () => ({
  dispatchUrgentNotification: (input: unknown) => dispatchUrgentNotification(input)
}));

import { logger } from "@/lib/logger";
import { notifyAvailabilityHandoff } from "@/lib/calendar-tools/availability-handoff";

const BIZ = "056034a7-e84c-444d-8d15-747eeb1fa899";

beforeEach(() => {
  dispatchUrgentNotification.mockReset().mockResolvedValue(undefined);
  vi.mocked(logger.warn).mockReset();
});

describe("availability handoff alert", () => {
  it("stays quiet under vitest and sends on a real process", async () => {
    const quiet = { NODE_ENV: "test", VITEST: "true" } as NodeJS.ProcessEnv;
    const one = { NODE_ENV: "test", VITEST: "1" } as NodeJS.ProcessEnv;
    const live = { NODE_ENV: "production" } as NodeJS.ProcessEnv;
    await notifyAvailabilityHandoff(BIZ, "calendar_lookup_failed", quiet);
    await notifyAvailabilityHandoff(BIZ, "calendar_lookup_failed", one);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
    await notifyAvailabilityHandoff(BIZ, "owner_offered", live);
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        kind: "urgent_alert",
        payload: { source: "availability_confirmation", reason: "owner_offered" }
      })
    );
  });

  it("logs and continues when the alert dispatch throws", async () => {
    const live = { NODE_ENV: "production" } as NodeJS.ProcessEnv;
    dispatchUrgentNotification.mockRejectedValueOnce(new Error("sms down"));
    await notifyAvailabilityHandoff(BIZ, "lookup_failed", live);
    expect(logger.warn).toHaveBeenCalled();
    dispatchUrgentNotification.mockRejectedValueOnce("sms down");
    await notifyAvailabilityHandoff(BIZ, "lookup_threw", live);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});
