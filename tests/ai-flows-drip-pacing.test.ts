import { describe, expect, it } from "vitest";
import {
  DRIP_ANCHOR_SLACK_MS,
  DRIP_SLOT_AT_KEY,
  FOLLOW_UP_HOLD_UNTIL_KEY,
  contextAfterFollowUpHold,
  contextKeepingDripFields,
  dripContextFields,
  dripFloorMs,
  dripIntervalMs,
  estimateDripQueue,
  isDripRepaceEligible,
  nextDripSlotMs,
  planDripEnrollment,
  readDripAnchor,
  summarizeDripAnchor,
  type DripWindow
} from "../supabase/functions/_shared/ai_flows/drip_pacing";
import { timeWindowDecision, zonedClock } from "../supabase/functions/_shared/ai_flows/quiet_hours";

// Phoenix never observes DST, so these instants stay exact.
const PHX = "America/Phoenix";
const WINDOW = { timezone: PHX, start: "09:00", end: "17:00" };
/** 2026-06-09 is a Tuesday. Phoenix is UTC-7 year round. */
function phx(day: number, hour: number, minute = 0): number {
  return Date.UTC(2026, 5, day, hour + 7, minute, 0);
}

const NOON = phx(9, 12);
const INTERVAL = 60_000;

describe("dripIntervalMs", () => {
  it("accepts a minute count of at least 1", () => {
    expect(dripIntervalMs(1)).toBe(60_000);
    expect(dripIntervalMs(5)).toBe(300_000);
  });
  it("rejects missing, non-numeric, non-finite, and sub-minute values", () => {
    expect(dripIntervalMs(undefined)).toBeNull();
    expect(dripIntervalMs("5")).toBeNull();
    expect(dripIntervalMs(Number.NaN)).toBeNull();
    expect(dripIntervalMs(0)).toBeNull();
    expect(dripIntervalMs(0.5)).toBeNull();
  });
});

describe("dripFloorMs", () => {
  it("is now when the flow has no window", () => {
    expect(dripFloorMs(NOON, null)).toBe(NOON);
    expect(dripFloorMs(NOON)).toBe(NOON);
  });
  it("is now inside the window and the next open outside it", () => {
    expect(dripFloorMs(NOON, WINDOW)).toBe(NOON);
    // Tuesday 18:00 Phoenix is after 17:00, so the floor is Wednesday 09:00.
    expect(dripFloorMs(phx(9, 18), WINDOW)).toBe(phx(10, 9));
  });
  it("defers an hour when the window zone cannot be read", () => {
    expect(dripFloorMs(NOON, { timezone: "Not/AZone", start: "09:00", end: "17:00" })).toBe(
      NOON + 60 * 60 * 1000
    );
  });
  it("is now when the window zone is the recipient sentinel: it resolves at run time", () => {
    // JeRg: dripFloorMs passed the raw flow window into timeWindowDecision,
    // which fails closed on the unreadable "recipient" zone and pushed the
    // first-send floor an hour out even when the contact clock is open. The
    // worker resolves that sentinel before the same check, so the floor is
    // now and the run-time check enforces the window.
    expect(dripFloorMs(NOON, { timezone: "recipient", start: "09:00", end: "17:00" })).toBe(
      NOON
    );
    expect(dripFloorMs(NOON, { timezone: "", start: "09:00", end: "17:00" })).toBe(NOON);
  });
});

describe("nextDripSlotMs", () => {
  it("starts at the floor when nothing is queued", () => {
    expect(
      nextDripSlotMs({ nowMs: NOON, intervalMs: INTERVAL, anchorMs: null, queuedCount: 0 })
    ).toBe(NOON);
  });

  it("steps one interval past a fresh anchor and never schedules backwards", () => {
    const anchor = NOON + 10 * INTERVAL;
    expect(
      nextDripSlotMs({ nowMs: NOON, intervalMs: INTERVAL, anchorMs: anchor, queuedCount: 10 })
    ).toBe(anchor + INTERVAL);
    expect(
      nextDripSlotMs({
        nowMs: NOON,
        intervalMs: INTERVAL,
        anchorMs: NOON - 60 * INTERVAL,
        queuedCount: 1
      })
    ).toBe(NOON);
  });

  it("a step-2 hold three days out is not an anchor: 100 enrollments start now, one minute apart", () => {
    // The held run is current_step 2, so the anchor read never returns it.
    // This is the BA Fitness incident: 99 tag enrollments were chained
    // behind that hold instead of starting during the open window.
    let anchor: number | null = null;
    let count = 0;
    const slots: number[] = [];
    for (let i = 0; i < 100; i++) {
      const slot = nextDripSlotMs({
        nowMs: NOON,
        intervalMs: INTERVAL,
        anchorMs: anchor,
        queuedCount: count,
        window: WINDOW
      });
      slots.push(slot);
      anchor = slot;
      count += 1;
    }
    expect(slots[0]).toBe(NOON);
    expect(slots[0]).toBeLessThanOrEqual(NOON);
    for (let i = 1; i < slots.length; i++) {
      expect(slots[i] - slots[i - 1]).toBe(INTERVAL);
    }
    expect(slots[99] - slots[0]).toBe(99 * INTERVAL);
  });

  it("drops a stale anchor that is further out than count x interval plus slack", () => {
    const threeDays = NOON + 3 * 24 * 60 * 60_000;
    const slot = nextDripSlotMs({
      nowMs: NOON,
      intervalMs: INTERVAL,
      anchorMs: threeDays,
      queuedCount: 1,
      window: WINDOW
    });
    expect(slot).toBe(NOON);
    expect(threeDays).toBeGreaterThan(NOON + 1 * INTERVAL + DRIP_ANCHOR_SLACK_MS);
  });

  it("keeps an anchor that still fits the cap, including a queue waiting on the next open", () => {
    const fresh = NOON + 30 * INTERVAL;
    expect(
      nextDripSlotMs({
        nowMs: NOON,
        intervalMs: INTERVAL,
        anchorMs: fresh,
        queuedCount: 30
      })
    ).toBe(fresh + INTERVAL);

    // Enrolled after close. Existing slots sit at tomorrow 09:00 + n minutes.
    // The cap is measured from that next open, not from now, so the queue
    // is not thrown away overnight.
    const evening = phx(9, 18);
    const open = phx(10, 9);
    const overnightAnchor = open + 20 * INTERVAL;
    expect(
      nextDripSlotMs({
        nowMs: evening,
        intervalMs: INTERVAL,
        anchorMs: overnightAnchor,
        queuedCount: 21,
        window: WINDOW
      })
    ).toBe(overnightAnchor + INTERVAL);
  });

  it("ignores a non-positive interval and a non-finite count", () => {
    expect(
      nextDripSlotMs({ nowMs: NOON, intervalMs: 0, anchorMs: NOON + 10_000, queuedCount: 1 })
    ).toBe(NOON);
    expect(
      nextDripSlotMs({
        nowMs: NOON,
        intervalMs: Number.NaN,
        anchorMs: NOON + 10_000,
        queuedCount: 1
      })
    ).toBe(NOON);
    // A non-finite count counts as zero, so an anchor one interval out
    // no longer fits a zero-slack cap and the batch starts at the floor.
    expect(
      nextDripSlotMs({
        nowMs: NOON,
        intervalMs: INTERVAL,
        anchorMs: NOON + INTERVAL,
        queuedCount: Number.NaN,
        slackMs: 0
      })
    ).toBe(NOON);
    expect(
      nextDripSlotMs({
        nowMs: NOON,
        intervalMs: INTERVAL,
        anchorMs: Number.NaN,
        queuedCount: 1
      })
    ).toBe(NOON);
  });

  it("honors a caller slack of zero", () => {
    const anchor = NOON + INTERVAL + 1;
    expect(
      nextDripSlotMs({
        nowMs: NOON,
        intervalMs: INTERVAL,
        anchorMs: anchor,
        queuedCount: 1,
        slackMs: 0
      })
    ).toBe(NOON);
  });
});

describe("planDripEnrollment", () => {
  const base = {
    nowMs: NOON,
    intervalMinutes: 1 as unknown,
    anchorMs: null as number | null,
    queuedCount: 0,
    window: WINDOW
  };

  it("a follow-up start date is not an anchor, and the next enrollment still starts now", () => {
    const hold = new Date(NOON + 3 * 24 * 60 * 60_000).toISOString();
    const held = planDripEnrollment({ ...base, notBeforeIso: hold });
    expect(held.earliestClaimAt).toBe(hold);
    expect(held.dripSlotAt).toBeNull();
    expect(held.followUpHoldUntil).toBe(hold);
    const next = planDripEnrollment(base);
    expect(next.dripSlotAt).toBe(new Date(NOON).toISOString());
    expect(Date.parse(next.earliestClaimAt!)).toBe(NOON);
  });

  it("lets the drip slot win when it is already later than the start date", () => {
    const sooner = new Date(NOON + 30_000).toISOString();
    const anchor = NOON + 10 * INTERVAL;
    const plan = planDripEnrollment({
      ...base,
      anchorMs: anchor,
      queuedCount: 10,
      notBeforeIso: sooner
    });
    expect(plan.dripSlotAt).toBe(new Date(anchor + INTERVAL).toISOString());
    expect(plan.followUpHoldUntil).toBeNull();
    expect(plan.earliestClaimAt).toBe(plan.dripSlotAt);
  });

  it("ignores a start date that does not parse", () => {
    const plan = planDripEnrollment({ ...base, notBeforeIso: "not-a-date" });
    expect(plan.dripSlotAt).toBe(new Date(NOON).toISOString());
    expect(plan.followUpHoldUntil).toBeNull();
  });

  it("holds without a marker when the flow has no drip", () => {
    const when = "2026-10-16T15:00:00.000Z";
    const plan = planDripEnrollment({
      ...base,
      intervalMinutes: undefined,
      notBeforeIso: when
    });
    expect(plan).toEqual({
      earliestClaimAt: when,
      dripSlotAt: null,
      followUpHoldUntil: when
    });
    expect(
      planDripEnrollment({ ...base, intervalMinutes: undefined, notBeforeIso: "nope" })
    ).toEqual({ earliestClaimAt: null, dripSlotAt: null, followUpHoldUntil: null });
  });

  it("an explicit caller slot wins, and is a marker only when the flow drips", () => {
    const at = "2026-07-11T09:00:00.000Z";
    expect(planDripEnrollment({ ...base, explicitClaimIso: at }).dripSlotAt).toBe(at);
    expect(
      planDripEnrollment({ ...base, intervalMinutes: undefined, explicitClaimIso: at })
    ).toEqual({ earliestClaimAt: at, dripSlotAt: null, followUpHoldUntil: null });
    expect(
      planDripEnrollment({ ...base, explicitClaimIso: "nope" }).dripSlotAt
    ).toBe(new Date(NOON).toISOString());
  });

  it("an enrollment outside the window lands at the next open, not after a held run", () => {
    const evening = phx(9, 18);
    const plan = planDripEnrollment({
      ...base,
      nowMs: evening,
      // The held run's claim is days out. It is not passed as the anchor.
      anchorMs: null,
      queuedCount: 0
    });
    expect(Date.parse(plan.dripSlotAt!)).toBe(phx(10, 9));
  });
});

describe("drip context helpers", () => {
  it("writes only the keys the plan set", () => {
    expect(
      dripContextFields({
        earliestClaimAt: "2026-06-09T19:00:00.000Z",
        dripSlotAt: "2026-06-09T19:00:00.000Z",
        followUpHoldUntil: null
      })
    ).toEqual({ [DRIP_SLOT_AT_KEY]: "2026-06-09T19:00:00.000Z" });
    expect(
      dripContextFields({
        earliestClaimAt: "2026-06-12T19:00:00.000Z",
        dripSlotAt: null,
        followUpHoldUntil: "2026-06-12T19:00:00.000Z"
      })
    ).toEqual({ [FOLLOW_UP_HOLD_UNTIL_KEY]: "2026-06-12T19:00:00.000Z" });
    expect(
      dripContextFields({ earliestClaimAt: null, dripSlotAt: null, followUpHoldUntil: null })
    ).toEqual({});
  });

  it("clears the marker and keeps the trigger when a hold lands", () => {
    const next = contextAfterFollowUpHold(
      { trigger: { tag: "Needs Follow Up" }, drip_slot_at: "2026-06-09T19:00:00.000Z" },
      "2026-06-12T19:00:00.000Z"
    );
    expect(next.trigger).toEqual({ tag: "Needs Follow Up" });
    expect(next).not.toHaveProperty(DRIP_SLOT_AT_KEY);
    expect(next[FOLLOW_UP_HOLD_UNTIL_KEY]).toBe("2026-06-12T19:00:00.000Z");
    expect(contextAfterFollowUpHold(null, "2026-06-12T19:00:00.000Z")[FOLLOW_UP_HOLD_UNTIL_KEY]).toBe(
      "2026-06-12T19:00:00.000Z"
    );
  });

  it("keeps the drip marker when a later writer replaces context", () => {
    const rebuilt = { vars: { step: 1 }, trigger: { channel: "sms" } };
    const slot = "2026-10-28T18:00:00.000Z";
    const hold = "2026-10-29T18:00:00.000Z";
    const kept = contextKeepingDripFields(rebuilt, {
      trigger: { channel: "sms", from: "+16025550100" },
      drip_slot_at: slot,
      follow_up_hold_until: hold
    });
    expect(kept).toEqual({
      vars: { step: 1 },
      trigger: { channel: "sms" },
      drip_slot_at: slot,
      follow_up_hold_until: hold
    });
    expect(kept).not.toBe(rebuilt);
    expect(contextKeepingDripFields(rebuilt, null)).toBe(rebuilt);
    expect(contextKeepingDripFields(rebuilt, undefined)).toBe(rebuilt);
    expect(contextKeepingDripFields(rebuilt, {})).toBe(rebuilt);
    expect(contextKeepingDripFields(rebuilt, { drip_slot_at: "" })).toBe(rebuilt);
    expect(contextKeepingDripFields(rebuilt, { drip_slot_at: 5, follow_up_hold_until: false })).toBe(
      rebuilt
    );
    const slotOnly = contextKeepingDripFields(rebuilt, { drip_slot_at: slot });
    expect(slotOnly.drip_slot_at).toBe(slot);
    expect(slotOnly).not.toHaveProperty(FOLLOW_UP_HOLD_UNTIL_KEY);
  });
});

describe("isDripRepaceEligible", () => {
  const slot = "2026-06-09T19:00:00.000Z";
  const row = {
    status: "queued",
    current_step: 0,
    earliest_claim_at: slot,
    context: { drip_slot_at: slot }
  };

  it("keeps a queued step-0 marker whose claim is the slot", () => {
    expect(isDripRepaceEligible(row)).toBe(true);
    expect(isDripRepaceEligible({ ...row, earliest_claim_at: null })).toBe(true);
    expect(isDripRepaceEligible({ ...row, context: null, earliest_claim_at: slot })).toBe(true);
  });

  it("skips later steps, terminal statuses, and follow-up holds", () => {
    expect(isDripRepaceEligible({ ...row, current_step: 2 })).toBe(false);
    for (const status of ["canceled", "failed", "done", "running"]) {
      expect(isDripRepaceEligible({ ...row, status })).toBe(false);
    }
    expect(
      isDripRepaceEligible({
        ...row,
        context: { follow_up_hold_until: "2026-06-12T19:00:00.000Z" },
        earliest_claim_at: "2026-06-12T19:00:00.000Z"
      })
    ).toBe(false);
    // A claim pushed past the marker is still a first send. Re-pace stamps
    // a new slot. Only follow_up_hold_until opts the row out.
    const pushed = new Date(Date.parse(slot) + 60_000).toISOString();
    expect(isDripRepaceEligible({ ...row, earliest_claim_at: pushed })).toBe(true);
  });

  it("includes a legacy queued step-0 run that has no marker", () => {
    expect(
      isDripRepaceEligible({
        status: "queued",
        current_step: 0,
        earliest_claim_at: slot,
        context: null
      })
    ).toBe(true);
    expect(
      isDripRepaceEligible({
        status: "queued",
        current_step: 0,
        earliest_claim_at: null,
        context: {}
      })
    ).toBe(true);
    expect(
      isDripRepaceEligible({
        status: "queued",
        current_step: 0,
        earliest_claim_at: null,
        context: { follow_up_hold_until: "nope" }
      })
    ).toBe(true);
  });
});

describe("summarizeDripAnchor", () => {
  it("anchors on markers and on legacy claim times, and ignores holds", () => {
    const soon = new Date(NOON + INTERVAL).toISOString();
    const later = new Date(NOON + 5 * INTERVAL).toISOString();
    const far = new Date(NOON + 3 * 24 * 60 * 60_000).toISOString();
    const anchor = summarizeDripAnchor([
      { context: { drip_slot_at: soon }, earliest_claim_at: soon },
      // Marker wins over a later claim, so a quiet-hours push is not the anchor.
      { context: { drip_slot_at: later }, earliest_claim_at: far },
      // Legacy: no marker, the claim time is the slot.
      { context: { trigger: { tag: "Engaged" } }, earliest_claim_at: later },
      // Unparseable marker falls through to the claim time.
      { context: { drip_slot_at: "nope" }, earliest_claim_at: soon },
      // Unparseable claim with no marker does not anchor.
      { context: { drip_slot_at: "nope" }, earliest_claim_at: "not-a-date" },
      { context: { drip_slot_at: 4 } },
      { context: null },
      {},
      // Follow-up hold is not an anchor, even with a far claim.
      {
        context: { follow_up_hold_until: far, drip_slot_at: far },
        earliest_claim_at: far
      }
    ]);
    expect(anchor.queuedCount).toBe(4);
    expect(anchor.anchorMs).toBe(Date.parse(later));
    expect(anchor.firstSlotMs).toBe(Date.parse(soon));
    expect(summarizeDripAnchor([])).toEqual({
      anchorMs: null,
      firstSlotMs: null,
      queuedCount: 0
    });
  });
});

describe("readDripAnchor", () => {
  function rpcDb(result: { data?: unknown; error?: { message?: string } | null }) {
    const calls: unknown[] = [];
    return {
      calls,
      db: {
        rpc: async (fn: string, args: unknown) => {
          calls.push([fn, args]);
          return result;
        }
      }
    };
  }

  it("reads the aggregate, not a page of runs", async () => {
    const at = new Date(NOON + INTERVAL).toISOString();
    const first = new Date(NOON).toISOString();
    const { db, calls } = rpcDb({
      data: [{ anchor: at, first_slot: first, queued_count: 4 }],
      error: null
    });
    expect(await readDripAnchor(db, "flow-1", "biz-1")).toEqual({
      anchorMs: Date.parse(at),
      firstSlotMs: Date.parse(first),
      queuedCount: 4
    });
    expect(calls).toEqual([
      ["ai_flow_drip_anchor", { p_flow_id: "flow-1", p_business_id: "biz-1" }]
    ]);
  });

  it("accepts a single row, a string count, and an empty answer", async () => {
    const at = new Date(NOON).toISOString();
    const single = rpcDb({ data: { anchor: at, queued_count: "2" }, error: null });
    expect(await readDripAnchor(single.db, "flow-1", "biz-1")).toEqual({
      anchorMs: Date.parse(at),
      firstSlotMs: null,
      queuedCount: 2
    });
    const empty = rpcDb({ data: [], error: null });
    expect(await readDripAnchor(empty.db, "flow-1", "biz-1")).toEqual({
      anchorMs: null,
      firstSlotMs: null,
      queuedCount: 0
    });
    const none = rpcDb({ data: null, error: null });
    expect(await readDripAnchor(none.db, "flow-1", "biz-1")).toEqual({
      anchorMs: null,
      firstSlotMs: null,
      queuedCount: 0
    });
    const bad = rpcDb({ data: [{ anchor: "nope", first_slot: "nope", queued_count: "nope" }], error: null });
    expect(await readDripAnchor(bad.db, "flow-1", "biz-1")).toEqual({
      anchorMs: null,
      firstSlotMs: null,
      queuedCount: 0
    });
  });

  it("throws on a read error so the caller can enqueue immediately", async () => {
    const broken = rpcDb({ data: null, error: { message: "drip read down" } });
    await expect(readDripAnchor(broken.db, "flow-1", "biz-1")).rejects.toThrow("drip read down");
  });
});

/** America/Toronto is EDT (UTC-4) on these October and November 2026 dates. */
const TORONTO = "America/Toronto";
const WEEKDAY_WINDOW = {
  timezone: TORONTO,
  start: "11:00",
  end: "19:00",
  daysOfWeek: [1, 2, 3, 4, 5, 6]
};
/** Saturday 2026-10-31 11:00 ET. */
const SAT_11 = Date.parse("2026-10-31T15:00:00.000Z");
/** Saturday 2026-10-31 10:00 ET, before the window opens. */
const SAT_10 = Date.parse("2026-10-31T14:00:00.000Z");
/** Saturday 2026-10-31 18:30 ET. */
const SAT_1830 = Date.parse("2026-10-31T22:30:00.000Z");

describe("estimateDripQueue", () => {
  it("returns null when drip is off or the queue is empty", () => {
    expect(
      estimateDripQueue({
        nowMs: SAT_11,
        intervalMs: 0,
        queuedCount: 100,
        earliestSlotMs: SAT_11,
        window: WEEKDAY_WINDOW
      })
    ).toBeNull();
    expect(
      estimateDripQueue({
        nowMs: SAT_11,
        intervalMs: Number.NaN,
        queuedCount: 100,
        earliestSlotMs: SAT_11
      })
    ).toBeNull();
    expect(
      estimateDripQueue({
        nowMs: SAT_11,
        intervalMs: INTERVAL,
        queuedCount: 0,
        earliestSlotMs: null
      })
    ).toBeNull();
    expect(
      estimateDripQueue({
        nowMs: SAT_11,
        intervalMs: INTERVAL,
        queuedCount: Number.NaN,
        earliestSlotMs: SAT_11
      })
    ).toBeNull();
    expect(
      estimateDripQueue({
        nowMs: SAT_11,
        intervalMs: INTERVAL,
        queuedCount: -3,
        earliestSlotMs: SAT_11
      })
    ).toBeNull();
    expect(
      estimateDripQueue({
        nowMs: SAT_11,
        intervalMs: INTERVAL,
        queuedCount: Number.POSITIVE_INFINITY,
        earliestSlotMs: SAT_11
      })
    ).toBeNull();
  });

  it("projects 100 one-minute sends from 11:00 to 12:39 inside one window", () => {
    const estimate = estimateDripQueue({
      nowMs: SAT_10,
      intervalMs: INTERVAL,
      queuedCount: 100,
      earliestSlotMs: SAT_11,
      window: WEEKDAY_WINDOW
    });
    expect(estimate).toEqual({
      queuedCount: 100,
      firstSendMs: SAT_11,
      lastSendMs: Date.parse("2026-10-31T16:39:00.000Z")
    });
  });

  it("starts at now when the earliest slot is already claimable and there is no window", () => {
    const estimate = estimateDripQueue({
      nowMs: SAT_11,
      intervalMs: INTERVAL,
      queuedCount: 3,
      earliestSlotMs: SAT_10,
      window: null
    });
    expect(estimate).toEqual({
      queuedCount: 3,
      firstSendMs: SAT_11,
      lastSendMs: SAT_11 + 2 * INTERVAL
    });
    expect(
      estimateDripQueue({
        nowMs: SAT_11,
        intervalMs: INTERVAL,
        queuedCount: 2,
        earliestSlotMs: null
      })?.lastSendMs
    ).toBe(SAT_11 + INTERVAL);
    expect(
      estimateDripQueue({
        nowMs: SAT_11,
        intervalMs: INTERVAL,
        queuedCount: 1.9,
        earliestSlotMs: Number.NaN
      })
    ).toEqual({ queuedCount: 1, firstSendMs: SAT_11, lastSendMs: SAT_11 });
  });

  it("jumps a send that would land after close to the next open morning", () => {
    // 40 sends from 18:30 Saturday: 30 fit through 18:59, then Monday 11:00
    // (Sunday is closed). The autumn clock change is between those days.
    const estimate = estimateDripQueue({
      nowMs: SAT_1830,
      intervalMs: INTERVAL,
      queuedCount: 40,
      earliestSlotMs: SAT_1830,
      window: WEEKDAY_WINDOW
    });
    expect(estimate?.firstSendMs).toBe(SAT_1830);
    expect(estimate?.lastSendMs).toBe(Date.parse("2026-11-02T16:09:00.000Z"));
  });

  it("keeps an overnight jump that does not cross the clock change", () => {
    // Friday 2026-10-30 18:59 ET is still EDT. The next send is Saturday 11:00.
    const friday = Date.parse("2026-10-30T22:59:00.000Z");
    const estimate = estimateDripQueue({
      nowMs: friday,
      intervalMs: INTERVAL,
      queuedCount: 2,
      earliestSlotMs: friday,
      window: WEEKDAY_WINDOW
    });
    expect(estimate?.firstSendMs).toBe(friday);
    expect(estimate?.lastSendMs).toBe(Date.parse("2026-10-31T15:00:00.000Z"));
  });

  it("pulls a first send that the clock change parked an hour early up to the real open", () => {
    const saturdayClose = Date.parse("2026-10-31T23:00:00.000Z");
    const estimate = estimateDripQueue({
      nowMs: saturdayClose,
      intervalMs: INTERVAL,
      queuedCount: 1,
      earliestSlotMs: saturdayClose,
      window: WEEKDAY_WINDOW
    });
    expect(estimate?.firstSendMs).toBe(Date.parse("2026-11-02T16:00:00.000Z"));
  });

  it("uses the latest assigned slot when the release speed is not the flow interval", () => {
    // 100 rows released every 30 seconds. The flow interval is one minute,
    // so a fresh walk would finish at 12:39. The assigned last slot is 12:09:30.
    const latest = SAT_11 + 99 * 30_000;
    const estimate = estimateDripQueue({
      nowMs: SAT_10,
      intervalMs: INTERVAL,
      queuedCount: 100,
      earliestSlotMs: SAT_11,
      latestSlotMs: latest,
      window: WEEKDAY_WINDOW
    });
    expect(estimate).toEqual({
      queuedCount: 100,
      firstSendMs: SAT_11,
      lastSendMs: latest
    });
    const afterClose = Date.parse("2026-10-31T23:30:00.000Z");
    const deferred = estimateDripQueue({
      nowMs: SAT_1830,
      intervalMs: INTERVAL,
      queuedCount: 40,
      earliestSlotMs: SAT_1830,
      latestSlotMs: afterClose,
      window: WEEKDAY_WINDOW
    });
    expect(deferred?.firstSendMs).toBe(SAT_1830);
    expect(deferred?.lastSendMs).toBe(Date.parse("2026-11-02T16:00:00.000Z"));
    const walked = estimateDripQueue({
      nowMs: SAT_11,
      intervalMs: INTERVAL,
      queuedCount: 3,
      earliestSlotMs: SAT_11,
      latestSlotMs: Number.NaN,
      window: null
    });
    expect(walked?.lastSendMs).toBe(SAT_11 + 2 * INTERVAL);
  });

  it("re-checks a resume the day-scan hopped an hour early across the fall-back", () => {
    // A Mon-Fri window: Friday 19:30 EDT is past close, so the snap scans
    // for the next open. The next 11:00 is Saturday (closed), then Sunday
    // (closed); the 24h hops land on Monday 10:00 EST, an hour before the
    // window opens, because the hops straddle the fall-back. The snap's
    // re-check pulls it forward to the true Monday 11:00 EST open.
    const fridayClose = Date.parse("2026-10-30T23:30:00.000Z");
    const estimate = estimateDripQueue({
      nowMs: fridayClose,
      intervalMs: INTERVAL,
      queuedCount: 1,
      earliestSlotMs: fridayClose,
      window: { timezone: TORONTO, start: "11:00", end: "19:00", daysOfWeek: [1, 2, 3, 4, 5] }
    });
    expect(estimate?.firstSendMs).toBe(Date.parse("2026-11-02T16:00:00.000Z"));
    expect(estimate?.lastSendMs).toBe(Date.parse("2026-11-02T16:00:00.000Z"));
  });

  it("waits for the next open when the earliest slot is already outside the window", () => {
    const sunday = Date.parse("2026-11-01T14:00:00.000Z");
    const estimate = estimateDripQueue({
      nowMs: sunday,
      intervalMs: INTERVAL,
      queuedCount: 2,
      earliestSlotMs: SAT_11,
      window: WEEKDAY_WINDOW
    });
    expect(estimate?.firstSendMs).toBe(Date.parse("2026-11-02T16:00:00.000Z"));
    expect(estimate?.lastSendMs).toBe(Date.parse("2026-11-02T16:01:00.000Z"));
  });

  it("matches a one-step walk across weeks, overnight windows, and clock changes", () => {
    const cases: Array<{
      nowMs: number;
      intervalMs: number;
      queuedCount: number;
      earliestSlotMs: number | null;
      window?: DripWindow | null;
    }> = [
      {
        nowMs: SAT_11,
        intervalMs: INTERVAL,
        queuedCount: 2_000,
        earliestSlotMs: SAT_11,
        window: null
      },
      {
        nowMs: SAT_10,
        intervalMs: INTERVAL,
        queuedCount: 4_000,
        earliestSlotMs: SAT_11,
        window: WEEKDAY_WINDOW
      },
      {
        nowMs: SAT_1830,
        intervalMs: 90 * INTERVAL,
        queuedCount: 40,
        earliestSlotMs: SAT_1830,
        window: WEEKDAY_WINDOW
      },
      {
        nowMs: SAT_11,
        intervalMs: 500 * INTERVAL,
        queuedCount: 12,
        earliestSlotMs: SAT_11,
        window: WEEKDAY_WINDOW
      },
      {
        nowMs: Date.parse("2026-10-31T02:00:00.000Z"),
        intervalMs: INTERVAL,
        queuedCount: 1_500,
        earliestSlotMs: Date.parse("2026-10-31T05:00:00.000Z"),
        window: {
          timezone: TORONTO,
          start: "01:00",
          end: "04:00",
          daysOfWeek: [0, 1, 2, 3, 4, 5, 6]
        }
      },
      {
        nowMs: Date.parse("2026-03-07T05:00:00.000Z"),
        intervalMs: 5 * INTERVAL,
        queuedCount: 200,
        earliestSlotMs: Date.parse("2026-03-08T05:00:00.000Z"),
        window: {
          timezone: TORONTO,
          start: "01:00",
          end: "04:00"
        }
      },
      {
        nowMs: Date.parse("2026-10-31T01:30:00.000Z"),
        intervalMs: INTERVAL,
        queuedCount: 400,
        earliestSlotMs: Date.parse("2026-10-31T02:00:00.000Z"),
        window: {
          timezone: TORONTO,
          start: "22:00",
          end: "06:00",
          daysOfWeek: [1, 2, 3, 4, 5, 6]
        }
      },
      {
        nowMs: SAT_11,
        intervalMs: INTERVAL,
        queuedCount: 30,
        earliestSlotMs: SAT_11,
        window: { timezone: "Not/AZone", start: "09:00", end: "17:00" }
      },
      {
        nowMs: SAT_11,
        intervalMs: INTERVAL,
        queuedCount: 8,
        earliestSlotMs: SAT_11,
        window: { timezone: TORONTO, start: "09:00", end: "09:00" }
      },
      {
        nowMs: SAT_11,
        intervalMs: INTERVAL,
        queuedCount: 8,
        earliestSlotMs: SAT_11,
        window: { timezone: TORONTO, start: "09:00", end: "17:00", daysOfWeek: [99] }
      },
      {
        nowMs: phx(9, 11),
        intervalMs: 15 * INTERVAL,
        queuedCount: 300,
        earliestSlotMs: phx(9, 9),
        window: { timezone: PHX, start: "09:00", end: "17:00", daysOfWeek: [1] }
      },
      {
        // Saturday 22:00 ET. Sunday is closed, so the stretch ends at midnight.
        nowMs: Date.parse("2026-11-01T02:00:00.000Z"),
        intervalMs: INTERVAL,
        queuedCount: 30,
        earliestSlotMs: Date.parse("2026-11-01T02:00:00.000Z"),
        window: {
          timezone: TORONTO,
          start: "22:00",
          end: "06:00",
          daysOfWeek: [1, 2, 3, 4, 5, 6]
        }
      },
      {
        // Exactly local midnight, which is still inside 22:00-06:00. The next
        // midnight guess is this same instant, so it is not after pos.
        nowMs: Date.parse("2026-10-31T04:00:00.000Z"),
        intervalMs: INTERVAL,
        queuedCount: 15,
        earliestSlotMs: Date.parse("2026-10-31T04:00:00.000Z"),
        window: {
          timezone: TORONTO,
          start: "22:00",
          end: "06:00",
          daysOfWeek: [0, 1, 2, 3, 4, 5, 6]
        }
      },
      {
        // 03:00 is inside an overnight window. The next midnight is after close.
        nowMs: Date.parse("2026-10-31T07:00:00.000Z"),
        intervalMs: INTERVAL,
        queuedCount: 20,
        earliestSlotMs: Date.parse("2026-10-31T07:00:00.000Z"),
        window: { timezone: TORONTO, start: "22:00", end: "06:00" }
      },
      {
        // Monday 2026-02-23, two weeks before the spring clock change.
        nowMs: Date.parse("2026-02-23T06:00:00.000Z"),
        intervalMs: INTERVAL,
        queuedCount: 2_600,
        earliestSlotMs: Date.parse("2026-02-23T06:00:00.000Z"),
        window: { timezone: TORONTO, start: "01:00", end: "04:00" }
      },
      {
        // Sunday 2026-03-01. The spring change is one week later, inside the window.
        nowMs: Date.parse("2026-03-01T06:00:00.000Z"),
        intervalMs: INTERVAL,
        queuedCount: 1_400,
        earliestSlotMs: Date.parse("2026-03-01T06:00:00.000Z"),
        window: { timezone: TORONTO, start: "01:00", end: "04:00" }
      },
      {
        nowMs: SAT_11,
        intervalMs: INTERVAL,
        queuedCount: 10,
        earliestSlotMs: SAT_11,
        window: {
          timezone: TORONTO,
          start: "11:00",
          end: "11:01",
          daysOfWeek: [1, 2, 3, 4, 5, 6]
        }
      }
    ];
    for (const args of cases) {
      expect(estimateDripQueue(args)).toEqual(walkDripQueue(args));
    }
    const started = Date.now();
    const fast = estimateDripQueue({
      nowMs: SAT_11,
      intervalMs: INTERVAL,
      queuedCount: 20_000,
      earliestSlotMs: SAT_11,
      window: WEEKDAY_WINDOW
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(fast?.queuedCount).toBe(20_000);
    expect(fast?.firstSendMs).toBe(SAT_11);
    expect(fast && fast.lastSendMs > fast.firstSendMs).toBe(true);
  });
});

/** The old per-send walk, kept as the oracle for the week jump. */
function walkDripQueue(args: {
  nowMs: number;
  intervalMs: number;
  queuedCount: number;
  earliestSlotMs: number | null;
  window?: DripWindow | null;
}): { queuedCount: number; firstSendMs: number; lastSendMs: number } | null {
  if (!Number.isFinite(args.intervalMs) || args.intervalMs <= 0) return null;
  const count = Math.floor(args.queuedCount);
  if (!Number.isFinite(count) || count < 1) return null;
  const earliest =
    args.earliestSlotMs !== null && Number.isFinite(args.earliestSlotMs) ? args.earliestSlotMs : null;
  const startFrom = earliest === null ? args.nowMs : Math.max(earliest, args.nowMs);
  const firstSendMs = walkSnap(startFrom, args.window);
  let lastSendMs = firstSendMs;
  for (let i = 1; i < count; i++) lastSendMs = walkSnap(lastSendMs + args.intervalMs, args.window);
  return { queuedCount: count, firstSendMs, lastSendMs };
}

function walkSnap(ms: number, window?: DripWindow | null): number {
  if (!window) return ms;
  if (zonedClock(0, window.timezone) === null) return ms;
  const decision = timeWindowDecision(ms, window);
  if (decision.allowed) return ms;
  const again = timeWindowDecision(decision.resumeAtMs, window);
  return again.allowed ? decision.resumeAtMs : again.resumeAtMs;
}
