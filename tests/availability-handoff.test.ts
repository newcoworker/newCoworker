import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const dispatchUrgentNotification = vi.fn(async (_input?: unknown) => ({
  results: [{ status: "sent" }]
}));
vi.mock("@/lib/notifications/dispatch", () => ({
  dispatchUrgentNotification: (input: unknown) => dispatchUrgentNotification(input)
}));
const listRecentAlertsAbout = vi.fn(async () => ({ events: 0, summaries: [] as string[] }));
vi.mock("@/lib/db/notifications", () => ({
  listRecentAlertsAbout: (...args: unknown[]) => listRecentAlertsAbout(...(args as []))
}));

import { logger } from "@/lib/logger";
import {
  notifyAvailabilityHandoff,
  notifyAvailabilityQuestionHandoff
} from "@/lib/calendar-tools/availability-handoff";

const BIZ = "056034a7-e84c-444d-8d15-747eeb1fa899";

beforeEach(() => {
  dispatchUrgentNotification.mockReset().mockResolvedValue({ results: [{ status: "sent" }] });
  listRecentAlertsAbout.mockReset().mockResolvedValue({ events: 0, summaries: [] });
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
    dispatchUrgentNotification.mockRejectedValueOnce(new Error("sms down") as never);
    await notifyAvailabilityHandoff(BIZ, "lookup_failed", live);
    expect(logger.warn).toHaveBeenCalled();
    dispatchUrgentNotification.mockRejectedValueOnce("sms down" as never);
    await notifyAvailabilityHandoff(BIZ, "lookup_threw", live);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it("availability question alert names the lead and window once", async () => {
    const live = { NODE_ENV: "production" } as NodeJS.ProcessEnv;
    const sent = await notifyAvailabilityQuestionHandoff(
      {
        businessId: BIZ,
        reason: "availability_question_no_open_slots",
        leadLabel: "Example Lead",
        customerPhone: "+16025550123",
        windowLabel: "before Christmas",
        inboundPreview: "Anything available before Christmas?",
        alertSinceIso: new Date().toISOString()
      },
      live
    );
    expect(sent).toBe(true);
    expect(dispatchUrgentNotification).toHaveBeenCalledTimes(1);
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        contactE164: "+16025550123",
        summary: expect.stringContaining("Example Lead (+16025550123) asked about before Christmas")
      })
    );
  });

  it("dedupes only its own availability-question alert, not unrelated alerts", async () => {
    const live = { NODE_ENV: "production" } as NodeJS.ProcessEnv;
    const input = {
      businessId: BIZ,
      reason: "availability_question_no_open_slots",
      leadLabel: "Example Lead",
      customerPhone: "+16025550123",
      windowLabel: "before Christmas",
      inboundPreview: "Anything available before Christmas?",
      alertSinceIso: new Date().toISOString()
    };
    // An unrelated recent alert about the same phone (a model
    // notify_team sms_team_notify, or an urgent alert from another
    // source) is filtered out by the source scope, so the handoff
    // still sends.
    listRecentAlertsAbout.mockResolvedValueOnce({ events: 0, summaries: [] });
    const sent = await notifyAvailabilityQuestionHandoff(input, live);
    expect(sent).toBe(true);
    expect(listRecentAlertsAbout).toHaveBeenCalledTimes(1);
    expect(listRecentAlertsAbout).toHaveBeenCalledWith(
      BIZ,
      "urgent_alert",
      "+16025550123",
      expect.any(Number),
      undefined,
      "availability_question"
    );
    expect(dispatchUrgentNotification).toHaveBeenCalledTimes(1);
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ source: "availability_question" })
      })
    );

    // A retry after this handoff's own alert already sent dedupes.
    listRecentAlertsAbout.mockResolvedValueOnce({ events: 1, summaries: ["already sent"] });
    const retry = await notifyAvailabilityQuestionHandoff(input, live);
    expect(retry).toBe(false);
    expect(dispatchUrgentNotification).toHaveBeenCalledTimes(1);
  });
});

describe("availability question handoff edge cases", () => {
  const live = { NODE_ENV: "production" } as NodeJS.ProcessEnv;
  const input = {
    businessId: BIZ,
    reason: "availability_question_no_open_slots",
    leadLabel: null,
    customerPhone: null,
    windowLabel: "tomorrow",
    inboundPreview: "Anything tomorrow?",
    alertSinceIso: null
  };

  it("stays quiet under vitest", async () => {
    await expect(
      notifyAvailabilityQuestionHandoff(input, { NODE_ENV: "test", VITEST: "true" } as NodeJS.ProcessEnv)
    ).resolves.toBe(false);
    expect(dispatchUrgentNotification).not.toHaveBeenCalled();
  });

  it("sends without a phone or label and survives dispatch failure", async () => {
    await expect(notifyAvailabilityQuestionHandoff(input, live)).resolves.toBe(true);
    expect(dispatchUrgentNotification).toHaveBeenCalledWith(
      expect.objectContaining({ summary: expect.stringContaining("A lead asked about tomorrow") })
    );
    dispatchUrgentNotification.mockRejectedValueOnce(new Error("down") as never);
    await expect(notifyAvailabilityQuestionHandoff(input, live)).resolves.toBe(false);
    dispatchUrgentNotification.mockRejectedValueOnce("down" as never);
    await expect(notifyAvailabilityQuestionHandoff(input, live)).resolves.toBe(false);
  });

  it("dedupe read failure sends anyway; urgent duplicate suppresses", async () => {
    const withPhone = { ...input, customerPhone: "+16025550123", alertSinceIso: "not-a-date" };
    listRecentAlertsAbout.mockRejectedValueOnce(new Error("down") as never);
    await expect(notifyAvailabilityQuestionHandoff(withPhone, live)).resolves.toBe(true);

    listRecentAlertsAbout.mockResolvedValueOnce({ events: 1, summaries: ["sent"] });
    await expect(notifyAvailabilityQuestionHandoff(withPhone, live)).resolves.toBe(false);
  });
});

describe("availability question handoff branch coverage", () => {
  it("missing alert floor and non-Error dedupe failure", async () => {
    const live = { NODE_ENV: "production" } as NodeJS.ProcessEnv;
    listRecentAlertsAbout.mockRejectedValueOnce("down" as never);
    await expect(
      notifyAvailabilityQuestionHandoff(
        {
          businessId: BIZ,
          reason: "availability_question_no_open_slots",
          customerPhone: "+16025550123",
          leadLabel: "+16025550123",
          windowLabel: "tomorrow",
          inboundPreview: "Anything tomorrow?"
        },
        live
      )
    ).resolves.toBe(true);
  });
});
