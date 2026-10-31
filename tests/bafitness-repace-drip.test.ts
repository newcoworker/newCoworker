import { describe, expect, it, vi } from "vitest";
import {
  planQueuedDripRepace,
  runQueuedDripRepace,
  type QueuedDripRun
} from "../scripts/oneshot/bafitness-repace-drip";

const WINDOW = {
  timezone: "America/Toronto",
  start: "11:00",
  end: "19:00",
  daysOfWeek: [1, 2, 3, 4, 5, 6]
};

const NOW = Date.parse("2026-10-31T01:16:00.000Z");
const OPEN = Date.parse("2026-10-31T15:00:00.000Z");

function run(over: Partial<QueuedDripRun> & { id: string }): QueuedDripRun {
  return {
    status: "queued",
    current_step: 0,
    earliest_claim_at: "2026-10-31T18:04:09.220Z",
    context: {},
    created_at: "2026-10-28T12:00:00.000Z",
    ...over
  };
}

function batch(count: number): QueuedDripRun[] {
  return Array.from({ length: count }, (_, i) =>
    run({
      id: `r${String(i).padStart(3, "0")}`,
      created_at: new Date(Date.parse("2026-10-28T12:00:00.000Z") + i * 1000).toISOString(),
      earliest_claim_at: new Date(Date.parse("2026-10-31T18:04:09.220Z") + i * 60_000).toISOString()
    })
  );
}

describe("planQueuedDripRepace", () => {
  it("starts an unmarked batch at the next window open, one minute apart", () => {
    const plan = planQueuedDripRepace({
      nowMs: NOW,
      intervalMinutes: 1,
      window: WINDOW,
      runs: batch(99)
    });
    expect(plan.action).toBe("repace");
    expect(plan.eligible).toBe(99);
    expect(plan.unmarked).toBe(99);
    expect(plan.firstSlotMs).toBe(OPEN);
    expect(plan.lastSlotMs).toBe(OPEN + 98 * 60_000);
  });

  it("leaves a follow-up hold and a later step out of the rewrite", () => {
    const plan = planQueuedDripRepace({
      nowMs: NOW,
      intervalMinutes: 1,
      window: WINDOW,
      runs: [
        ...batch(2),
        run({
          id: "held",
          earliest_claim_at: "2026-11-05T00:00:00.000Z",
          context: { follow_up_hold_until: "2026-11-05T00:00:00.000Z" }
        }),
        run({ id: "step2", current_step: 2, earliest_claim_at: "2026-10-31T18:03:09.220Z" })
      ]
    });
    expect(plan.eligible).toBe(2);
    expect(plan.skipped).toBe(2);
    expect(plan.lastSlotMs).toBe(OPEN + 60_000);
  });

  it("does nothing once every step-0 slot is marked and inside the cap", () => {
    const runs = batch(99).map((row, i) => ({
      ...row,
      earliest_claim_at: new Date(OPEN + i * 60_000).toISOString(),
      context: { drip_slot_at: new Date(OPEN + i * 60_000).toISOString() }
    }));
    const plan = planQueuedDripRepace({
      nowMs: NOW,
      intervalMinutes: 1,
      window: WINDOW,
      runs
    });
    expect(plan.action).toBe("noop");
    expect(plan.unmarked).toBe(0);
    expect(plan.stale).toBe(0);
    expect(plan.firstSlotMs).toBeNull();
  });

  it("rebuilds when a marker sits past the queue cap", () => {
    const plan = planQueuedDripRepace({
      nowMs: NOW,
      intervalMinutes: 1,
      window: WINDOW,
      runs: [
        run({
          id: "far",
          context: { drip_slot_at: "2026-11-02T18:00:00.000Z" },
          earliest_claim_at: "2026-11-02T18:00:00.000Z"
        })
      ]
    });
    expect(plan.action).toBe("repace");
    expect(plan.stale).toBe(1);
    expect(plan.unmarked).toBe(0);
  });

  it("treats an unreadable marker as unmarked", () => {
    const plan = planQueuedDripRepace({
      nowMs: NOW,
      intervalMinutes: 1,
      window: WINDOW,
      runs: [run({ id: "bad", context: { drip_slot_at: "nope" } })]
    });
    expect(plan.unmarked).toBe(1);
    expect(plan.action).toBe("repace");
  });

  it("refuses a flow with no drip interval and ignores an empty queue", () => {
    expect(
      planQueuedDripRepace({ nowMs: NOW, intervalMinutes: null, window: WINDOW, runs: batch(1) }).action
    ).toBe("refuse");
    expect(
      planQueuedDripRepace({ nowMs: NOW, intervalMinutes: 1, window: WINDOW, runs: [] }).action
    ).toBe("noop");
  });
});

describe("runQueuedDripRepace", () => {
  const flow = {
    id: "flow-1",
    business_id: "biz-1",
    name: "Weightloss Champion Text Follow-up",
    definition: { drip: { intervalMinutes: 1 }, timeWindow: WINDOW }
  };

  it("dry-run does not call re-pace", async () => {
    const repace = vi.fn();
    const logs: string[] = [];
    const result = await runQueuedDripRepace({
      apply: false,
      businessId: "biz-1",
      flowId: "flow-1",
      nowMs: NOW,
      loadFlow: async () => flow,
      loadRuns: async () => batch(99),
      repace,
      log: (line) => logs.push(line)
    });
    expect(repace).not.toHaveBeenCalled();
    expect(result.action).toBe("repace");
    expect(result.updated).toBe(0);
    expect(logs.join("\n")).toContain("2026-10-31T15:00:00.000Z");
    expect(logs.join("\n")).toContain("2026-10-31T16:38:00.000Z");
  });

  it("apply calls re-pace once, and a second apply does not move the slots", async () => {
    const runs = batch(99);
    const repace = vi.fn(async () => {
      runs.forEach((row, i) => {
        const iso = new Date(OPEN + i * 60_000).toISOString();
        row.earliest_claim_at = iso;
        row.context = { drip_slot_at: iso };
      });
      return { updated: 99, skipped: 0 };
    });
    const record = vi.fn(async () => undefined);
    const first = await runQueuedDripRepace({
      apply: true,
      businessId: "biz-1",
      flowId: "flow-1",
      nowMs: NOW,
      loadFlow: async () => flow,
      loadRuns: async () => runs,
      repace,
      record,
      log: () => undefined
    });
    expect(repace).toHaveBeenCalledTimes(1);
    expect(repace).toHaveBeenCalledWith({ businessId: "biz-1", flowId: "flow-1" });
    expect(first.updated).toBe(99);
    expect(first.firstSlot).toBe("2026-10-31T15:00:00.000Z");
    expect(first.lastSlot).toBe("2026-10-31T16:38:00.000Z");
    expect(record).toHaveBeenCalledTimes(1);

    const second = await runQueuedDripRepace({
      apply: true,
      businessId: "biz-1",
      flowId: "flow-1",
      nowMs: NOW,
      loadFlow: async () => flow,
      loadRuns: async () => runs,
      repace,
      record,
      log: () => undefined
    });
    expect(repace).toHaveBeenCalledTimes(1);
    expect(second.action).toBe("noop");
    expect(second.updated).toBe(0);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("refuses a flow that belongs to another business", async () => {
    const repace = vi.fn();
    const result = await runQueuedDripRepace({
      apply: true,
      businessId: "biz-other",
      flowId: "flow-1",
      nowMs: NOW,
      loadFlow: async () => flow,
      loadRuns: async () => batch(1),
      repace,
      log: () => undefined
    });
    expect(result.action).toBe("refuse");
    expect(repace).not.toHaveBeenCalled();
  });
});
