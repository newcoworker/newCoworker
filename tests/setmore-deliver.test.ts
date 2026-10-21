import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn(async () => ({})) }));
vi.mock("@/lib/ai-flows/webhook-events", () => ({ processWebhookFlowEvent: vi.fn() }));
vi.mock("@/lib/ai-flows/booking-goal-fire", () => ({ fireBookingGoalsForIdentities: vi.fn() }));
vi.mock("@/lib/ai-flows/calendar-poll", () => ({ fireCalendarTriggersForPushedEvent: vi.fn() }));
vi.mock("@/lib/setmore/db", () => ({
  cancelSetmoreBusyBlock: vi.fn(),
  deleteSetmoreBusyBlock: vi.fn(),
  ensureSetmoreSettings: vi.fn(),
  touchSetmoreWebhook: vi.fn(),
  upsertSetmoreBusyBlock: vi.fn()
}));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));
vi.mock("@/lib/calendar-tools/written-calendar-sync", () => ({
  syncWrittenCalendarsForEvent: vi.fn(async () => [])
}));

import { processWebhookFlowEvent } from "@/lib/ai-flows/webhook-events";
import { fireBookingGoalsForIdentities } from "@/lib/ai-flows/booking-goal-fire";
import { fireCalendarTriggersForPushedEvent } from "@/lib/ai-flows/calendar-poll";
import {
  cancelSetmoreBusyBlock,
  deleteSetmoreBusyBlock,
  ensureSetmoreSettings,
  touchSetmoreWebhook,
  upsertSetmoreBusyBlock
} from "@/lib/setmore/db";
import { syncWrittenCalendarsForEvent } from "@/lib/calendar-tools/written-calendar-sync";
import {
  consumeSetmoreWebhookRate,
  deliverSetmoreWebhook,
  runSetmoreWebhookTest
} from "@/lib/setmore/deliver";
import type { ParsedSetmoreWebhook } from "@/lib/setmore/webhook-parse";

const BIZ = "22222222-2222-4222-8222-222222222222";

function event(over: Partial<ParsedSetmoreWebhook> = {}): ParsedSetmoreWebhook {
  return {
    action: "created",
    externalId: "apt-1",
    startsAt: "2026-06-01T15:00:00.000Z",
    endsAt: "2026-06-01T15:30:00.000Z",
    title: "Visit",
    customerName: "Ada",
    customerEmail: "ada@example.com",
    customerPhone: "+15551212",
    serviceName: "Scar",
    staffName: "Sam",
    ...over
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(processWebhookFlowEvent).mockResolvedValue({ enqueued: 2 } as never);
  vi.mocked(fireBookingGoalsForIdentities).mockResolvedValue({ goalsFired: 1 } as never);
  vi.mocked(fireCalendarTriggersForPushedEvent).mockResolvedValue(3);
  vi.mocked(cancelSetmoreBusyBlock).mockResolvedValue(true);
});

describe("deliverSetmoreWebhook", () => {
  it("refuses a create without times before writing", async () => {
    const result = await deliverSetmoreWebhook(BIZ, event({ startsAt: null }));
    expect(result).toEqual({ ok: false, detail: "missing_times" });
    expect(upsertSetmoreBusyBlock).not.toHaveBeenCalled();

    const missingEnd = await deliverSetmoreWebhook(BIZ, event({ endsAt: null }));
    expect(missingEnd).toEqual({ ok: false, detail: "missing_times" });
  });

  it("stores a create and fires flows, goals, and calendar triggers", async () => {
    const result = await deliverSetmoreWebhook(BIZ, event());
    expect(result).toMatchObject({ ok: true, stored: true, flowsEnqueued: 2, goalsFired: 1, triggerRuns: 3 });
    expect(upsertSetmoreBusyBlock).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ status: "active", source: "zapier" })
    );
    expect(touchSetmoreWebhook).toHaveBeenCalledWith(BIZ);
    const trigger = vi.mocked(fireCalendarTriggersForPushedEvent).mock.calls[0][2];
    expect(trigger.cancelled).toBe(false);
    expect(trigger.createdIso).toBeTruthy();
    expect(trigger.title).toBe("Visit");
    expect(trigger.attendees).toEqual(["ada@example.com"]);
    expect(syncWrittenCalendarsForEvent).not.toHaveBeenCalled();
  });

  it("cancels by id when no times are sent, and skips side effects on a test", async () => {
    const result = await deliverSetmoreWebhook(
      BIZ,
      event({ action: "cancelled", startsAt: null, endsAt: null }),
      { effects: false }
    );
    expect(result).toMatchObject({ ok: true, stored: true, flowsEnqueued: 0, goalsFired: 0, triggerRuns: 0 });
    expect(cancelSetmoreBusyBlock).toHaveBeenCalled();
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
    expect(syncWrittenCalendarsForEvent).not.toHaveBeenCalled();

    vi.mocked(cancelSetmoreBusyBlock).mockResolvedValue(false);
    const missing = await deliverSetmoreWebhook(
      BIZ,
      event({ action: "cancelled", startsAt: null, endsAt: null }),
      { effects: false }
    );
    expect(missing).toMatchObject({ stored: false });
  });

  it("stores a timed cancellation and does not re-fire a goal", async () => {
    const result = await deliverSetmoreWebhook(BIZ, event({ action: "cancelled", title: null, serviceName: null }));
    expect(result).toMatchObject({ ok: true, goalsFired: 0, triggerRuns: 3 });
    expect(syncWrittenCalendarsForEvent).toHaveBeenCalledWith(BIZ, "apt-1", { kind: "cancel" });
    expect(upsertSetmoreBusyBlock).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ status: "cancelled" })
    );
    const trigger = vi.mocked(fireCalendarTriggersForPushedEvent).mock.calls[0][2];
    expect(trigger.cancelled).toBe(true);
    expect(trigger.title).toBe("Setmore appointment");
    expect(trigger.updatedIso).toBeTruthy();
  });

  it("cancels by id when only one time arrives, and still notifies flows", async () => {
    const oneTime = await deliverSetmoreWebhook(
      BIZ,
      event({ action: "cancelled", endsAt: null })
    );
    expect(oneTime).toMatchObject({ ok: true, stored: true, triggerRuns: 3 });
    expect(cancelSetmoreBusyBlock).toHaveBeenCalled();
    expect(upsertSetmoreBusyBlock).not.toHaveBeenCalled();
    expect(syncWrittenCalendarsForEvent).toHaveBeenCalledWith(BIZ, "apt-1", { kind: "cancel" });

    const bare = await deliverSetmoreWebhook(
      BIZ,
      event({
        action: "cancelled",
        startsAt: null,
        endsAt: null,
        title: null,
        serviceName: "Cut",
        customerName: null,
        customerEmail: null,
        customerPhone: null
      })
    );
    expect(bare).toMatchObject({ ok: true, stored: true, goalsFired: 0 });
    expect(processWebhookFlowEvent).toHaveBeenLastCalledWith(
      BIZ,
      expect.objectContaining({
        eventId: "setmore:apt-1:cancelled:",
        data: expect.objectContaining({ start: null, end: null, service: "Cut" })
      })
    );
    const trigger = vi.mocked(fireCalendarTriggersForPushedEvent).mock.calls.at(-1)?.[2];
    expect(trigger?.title).toBe("Cut");
    expect(trigger?.attendees).toEqual([]);
    expect(trigger?.description).toBe("");
    expect(trigger?.startIso).toBeUndefined();
    expect(trigger?.endIso).toBeUndefined();
  });

  it("updates a reschedule without a calendar trigger or a second booking goal", async () => {
    const result = await deliverSetmoreWebhook(
      BIZ,
      event({
        action: "rescheduled",
        title: null,
        serviceName: "Cut",
        customerEmail: null,
        customerName: null,
        customerPhone: null
      })
    );
    expect(result).toMatchObject({ goalsFired: 0, triggerRuns: 0, flowsEnqueued: 2 });
    expect(fireCalendarTriggersForPushedEvent).not.toHaveBeenCalled();
    expect(fireBookingGoalsForIdentities).not.toHaveBeenCalled();
    expect(syncWrittenCalendarsForEvent).toHaveBeenCalledWith(BIZ, "apt-1", {
      kind: "reschedule",
      startIso: "2026-06-01T15:00:00.000Z",
      endIso: "2026-06-01T15:30:00.000Z"
    });
  });

  it("keeps the block when a side effect throws", async () => {
    vi.mocked(processWebhookFlowEvent).mockRejectedValueOnce(new Error("flow"));
    vi.mocked(fireBookingGoalsForIdentities).mockRejectedValueOnce("goal");
    vi.mocked(fireCalendarTriggersForPushedEvent).mockRejectedValueOnce(new Error("trig"));
    const result = await deliverSetmoreWebhook(BIZ, event());
    expect(result).toMatchObject({ ok: true, stored: true, flowsEnqueued: 0, goalsFired: 0, triggerRuns: 0 });

    vi.mocked(processWebhookFlowEvent).mockRejectedValueOnce("flow");
    vi.mocked(fireBookingGoalsForIdentities).mockRejectedValueOnce(new Error("goal"));
    vi.mocked(fireCalendarTriggersForPushedEvent).mockRejectedValueOnce("trig");
    const again = await deliverSetmoreWebhook(BIZ, event({ customerPhone: null }));
    expect(again.ok).toBe(true);
  });
});

describe("runSetmoreWebhookTest", () => {
  it("writes a sample cancellation and deletes it without side effects", async () => {
    const result = await runSetmoreWebhookTest(BIZ);
    expect(result.ok).toBe(true);
    expect(result.externalId.startsWith("dashboard-test-")).toBe(true);
    expect(ensureSetmoreSettings).toHaveBeenCalledWith(BIZ);
    expect(deleteSetmoreBusyBlock).toHaveBeenCalledWith(BIZ, "zapier", result.externalId);
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
    expect(syncWrittenCalendarsForEvent).not.toHaveBeenCalled();
  });
});

describe("consumeSetmoreWebhookRate", () => {
  it("allows the budget and then refuses", () => {
    const id = "rate-" + Date.now();
    for (let i = 0; i < 120; i += 1) {
      expect(consumeSetmoreWebhookRate(id).allowed).toBe(true);
    }
    expect(consumeSetmoreWebhookRate(id).allowed).toBe(false);
  });
});
