/**
 * Tests for the outreach pacing gates (src/gates.mjs).
 *
 * These mirror the central sweep's behavior in src/lib/outreach/compliance.ts,
 * src/lib/outreach/sweep.ts, and src/lib/outreach/followup.ts. Any divergence
 * between this port and the central code is a bug in one of them: the VPS
 * worker must make the same send/no-send decisions as the central sweep, or
 * a migrated tenant's pacing changes silently.
 *
 * Run: node --test src/gates.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  FOLLOWUP_BATCH,
  dailyAllowance,
  draftBudget,
  followupAllowance,
  followupDueWindows,
  isWithinSendWindow,
  localWeekdayAndHour,
  outboundGate,
  utcDayStartIso,
  weekdayIndex
} from "./gates.mjs";

// 2026-10-28 is a Wednesday. Noon UTC = 05:00 America/Phoenix (MST, UTC-7).
const WED_NOON_UTC = new Date("2026-10-28T12:00:00Z");
const SAT_NOON_UTC = new Date("2026-10-31T12:00:00Z");
const SUN_NOON_UTC = new Date("2026-11-01T12:00:00Z");

test("weekdayIndex maps names Sunday-zero, unknown names to Sunday", () => {
  assert.equal(weekdayIndex("Sun"), 0);
  assert.equal(weekdayIndex("Wed"), 3);
  assert.equal(weekdayIndex("Sat"), 6);
  assert.equal(weekdayIndex("???"), 0);
});

test("localWeekdayAndHour resolves the business timezone", () => {
  // Noon UTC Wednesday = 05:00 Wednesday in Phoenix.
  assert.deepEqual(localWeekdayAndHour(WED_NOON_UTC, "America/Phoenix"), {
    weekday: 3,
    hour: 5
  });
  // Noon UTC Wednesday = 08:00 Wednesday in New York (EDT, UTC-4).
  assert.deepEqual(localWeekdayAndHour(WED_NOON_UTC, "America/New_York"), {
    weekday: 3,
    hour: 8
  });
});

test("localWeekdayAndHour falls back to UTC on an invalid zone", () => {
  assert.deepEqual(localWeekdayAndHour(WED_NOON_UTC, "Not/AZone"), {
    weekday: 3,
    hour: 12
  });
  assert.deepEqual(localWeekdayAndHour(WED_NOON_UTC, null), {
    weekday: 3,
    hour: 12
  });
});

test("isWithinSendWindow: weekdays inside the window send", () => {
  // 08:00 New York on a Wednesday, window 09:00-17:00? No: 08:00 < 09:00.
  assert.equal(isWithinSendWindow(WED_NOON_UTC, "America/New_York", 9, 17), false);
  // 12:00 UTC Wednesday = 12:00 UTC, window 09:00-17:00.
  assert.equal(isWithinSendWindow(WED_NOON_UTC, "UTC", 9, 17), true);
});

test("isWithinSendWindow: start hour inclusive, end hour exclusive", () => {
  const nineUtc = new Date("2026-10-28T09:00:00Z");
  const seventeenUtc = new Date("2026-10-28T17:00:00Z");
  assert.equal(isWithinSendWindow(nineUtc, "UTC", 9, 17), true);
  assert.equal(isWithinSendWindow(seventeenUtc, "UTC", 9, 17), false);
});

test("isWithinSendWindow: weekends never send, even inside the hours", () => {
  assert.equal(isWithinSendWindow(SAT_NOON_UTC, "UTC", 9, 17), false);
  assert.equal(isWithinSendWindow(SUN_NOON_UTC, "UTC", 9, 17), false);
});

test("utcDayStartIso is the start of the current UTC day", () => {
  assert.equal(utcDayStartIso(WED_NOON_UTC), "2026-10-28T00:00:00.000Z");
  assert.equal(utcDayStartIso(new Date("2026-10-28T23:59:59Z")), "2026-10-28T00:00:00.000Z");
});

test("dailyAllowance shares one cap between first pitches and follow-ups", () => {
  assert.equal(dailyAllowance(12, 0, 0), 12);
  assert.equal(dailyAllowance(12, 7, 3), 2);
  assert.equal(dailyAllowance(12, 12, 0), 0);
  assert.equal(dailyAllowance(12, 10, 5), -3);
});

test("followupAllowance is capped by both the remaining allowance and the batch", () => {
  assert.equal(followupAllowance(12, 0), FOLLOWUP_BATCH);
  assert.equal(followupAllowance(12, 10), 2);
  assert.equal(followupAllowance(3, 3), 0);
  assert.equal(followupAllowance(3, 5), -2);
});

test("draftBudget is twice the cap with a floor of 4", () => {
  assert.equal(draftBudget(12), 24);
  assert.equal(draftBudget(1), 4);
  assert.equal(draftBudget(2), 4);
  assert.equal(draftBudget(3), 6);
});

test("followupDueWindows: day-3, day-10, and stale boundaries", () => {
  const windows = followupDueWindows(WED_NOON_UTC);
  assert.equal(windows.day3Iso, "2026-10-25T12:00:00.000Z");
  assert.equal(windows.day10Iso, "2026-10-18T12:00:00.000Z");
  assert.equal(windows.staleIso, "2026-10-07T12:00:00.000Z");
});

test("outboundGate applies mode, window, then cap in order", () => {
  const base = {
    mode: "auto",
    now: WED_NOON_UTC,
    timeZone: "UTC",
    sendWindowStartHour: 9,
    sendWindowEndHour: 17,
    dailyCap: 12,
    sentToday: 0,
    nudgedToday: 0
  };
  assert.deepEqual(outboundGate(base), { ok: true, allowance: 12 });
  assert.deepEqual(outboundGate({ ...base, mode: "manual" }), {
    ok: false,
    reason: "manual_mode"
  });
  assert.deepEqual(outboundGate({ ...base, now: SAT_NOON_UTC }), {
    ok: false,
    reason: "outside_send_window"
  });
  assert.deepEqual(outboundGate({ ...base, sentToday: 12 }), {
    ok: false,
    reason: "daily_cap_reached",
    allowance: 0
  });
  // A nudge counts against the same cap as a first pitch.
  assert.deepEqual(outboundGate({ ...base, sentToday: 6, nudgedToday: 6 }), {
    ok: false,
    reason: "daily_cap_reached",
    allowance: 0
  });
  assert.deepEqual(outboundGate({ ...base, sentToday: 6, nudgedToday: 3 }), {
    ok: true,
    allowance: 3
  });
});
