import { describe, expect, it } from "vitest";
import {
  timeWindowDecision,
  timeWindowDecisionMultiZone,
  zonedWeekday
} from "../supabase/functions/_shared/ai_flows/quiet_hours";

// Phoenix never observes DST, so UTC-7 holds year-round, exact-instant
// assertions stay stable no matter when the suite runs.
const PHX = "America/Phoenix";
// 2026-06-09 is a Tuesday (weekday 2).
/** Epoch ms for a Phoenix wall-clock time on 2026-06-09 (UTC-7). */
function phx(hour: number, minute: number): number {
  return Date.UTC(2026, 5, 9, hour + 7, minute, 0);
}

const BUSINESS_HOURS = { timezone: PHX, start: "09:00", end: "17:00" };

describe("zonedWeekday", () => {
  it("resolves the local weekday", () => {
    expect(zonedWeekday(phx(12, 0), PHX)).toBe(2); // Tuesday
    // 20:00 Phoenix Tuesday is 03:00 UTC Wednesday, local day wins.
    expect(zonedWeekday(phx(20, 0), PHX)).toBe(2);
  });

  it("returns null for an invalid zone", () => {
    expect(zonedWeekday(phx(12, 0), "Not/AZone")).toBeNull();
  });
});

describe("timeWindowDecision", () => {
  it("allows inside the window", () => {
    expect(timeWindowDecision(phx(12, 0), BUSINESS_HOURS)).toEqual({ allowed: true });
    expect(timeWindowDecision(phx(9, 0), BUSINESS_HOURS)).toEqual({ allowed: true });
  });

  it("defers before opening to today's start", () => {
    const d = timeWindowDecision(phx(7, 30), BUSINESS_HOURS);
    expect(d).toEqual({ allowed: false, resumeAtMs: phx(9, 0) });
  });

  it("defers after closing to tomorrow's start", () => {
    const d = timeWindowDecision(phx(18, 0), BUSINESS_HOURS);
    expect(d).toEqual({ allowed: false, resumeAtMs: phx(9, 0) + 24 * 60 * 60_000 });
  });

  it("boundary: end minute is outside, start minute is inside", () => {
    expect(timeWindowDecision(phx(17, 0), BUSINESS_HOURS).allowed).toBe(false);
    expect(timeWindowDecision(phx(8, 59), BUSINESS_HOURS).allowed).toBe(false);
  });

  it("skips to the next allowed weekday", () => {
    // Mon-Fri window, checked on Friday 2026-06-12 at 18:00 (after close):
    // Saturday+Sunday are closed, so the resume is Monday 09:00.
    const friday1800 = phx(18, 0) + 3 * 24 * 60 * 60_000;
    const monday0900 = phx(9, 0) + 6 * 24 * 60 * 60_000;
    const d = timeWindowDecision(friday1800, {
      ...BUSINESS_HOURS,
      daysOfWeek: [1, 2, 3, 4, 5]
    });
    expect(d).toEqual({ allowed: false, resumeAtMs: monday0900 });
  });

  it("blocks an in-hours instant on a disallowed day", () => {
    // Tuesday noon, but the window only opens Mondays.
    const d = timeWindowDecision(phx(12, 0), { ...BUSINESS_HOURS, daysOfWeek: [1] });
    expect(d.allowed).toBe(false);
    if (!d.allowed) {
      expect(zonedWeekday(d.resumeAtMs, PHX)).toBe(1);
    }
  });

  it("supports a cross-midnight window", () => {
    const overnight = { timezone: PHX, start: "21:00", end: "08:30" };
    expect(timeWindowDecision(phx(23, 0), overnight)).toEqual({ allowed: true });
    expect(timeWindowDecision(phx(3, 0), overnight)).toEqual({ allowed: true });
    expect(timeWindowDecision(phx(12, 0), overnight)).toEqual({
      allowed: false,
      resumeAtMs: phx(21, 0)
    });
  });

  it("fails closed on an unresolvable zone and open on a window it cannot read", () => {
    expect(timeWindowDecision(phx(3, 0), { timezone: "Not/AZone", start: "09:00", end: "17:00" }))
      .toEqual({
        allowed: false,
        resumeAtMs: phx(3, 0) + 60 * 60 * 1000,
        unresolvedZone: true
      });
    // An empty zone is unresolvable the same way.
    expect(timeWindowDecision(phx(3, 0), { timezone: "", start: "09:00", end: "17:00" })).toEqual({
      allowed: false,
      resumeAtMs: phx(3, 0) + 60 * 60 * 1000,
      unresolvedZone: true
    });
    // A genuine close in a readable zone carries no unresolved flag: the
    // clock really is outside the window.
    expect(timeWindowDecision(phx(18, 0), BUSINESS_HOURS)).toEqual({
      allowed: false,
      resumeAtMs: phx(9, 0) + 24 * 60 * 60_000
    });
    expect(timeWindowDecision(phx(3, 0), { timezone: PHX, start: "nope", end: "17:00" })).toEqual({
      allowed: true
    });
    // Zero-length window matches nothing → treated as "no window".
    expect(timeWindowDecision(phx(3, 0), { timezone: PHX, start: "09:00", end: "09:00" })).toEqual(
      { allowed: true }
    );
    // daysOfWeek present but all entries invalid → treated as "no window".
    expect(
      timeWindowDecision(phx(3, 0), { ...BUSINESS_HOURS, daysOfWeek: [99] as unknown as number[] })
    ).toEqual({ allowed: true });
  });
});

/**
 * A CallWindow `windows` list: weekdays 17:00-20:00, weekends 10:00-18:00.
 * When the list is present it IS the allowed set and the single start/end
 * are ignored, so the legacy pair here is deliberately different
 * (08:30-20:00) from either listed window: if the implementation read the
 * legacy fields instead of the list, these cases would give different
 * answers.
 */
describe("timeWindowDecision with a window list", () => {
  // 2026-06-09 is a Tuesday (weekday 2); dayOffset counts days after it.
  /** Epoch ms for a Phoenix wall-clock time on 2026-06-09 + dayOffset days (UTC-7). */
  const phxDay = (dayOffset: number, hour: number, minute: number): number =>
    Date.UTC(2026, 5, 9 + dayOffset, hour + 7, minute, 0);
  const WEEKDAY_WEEKEND = {
    timezone: PHX,
    start: "08:30",
    end: "20:00",
    windows: [
      { start: "17:00", end: "20:00", daysOfWeek: [1, 2, 3, 4, 5] },
      { start: "10:00", end: "18:00", daysOfWeek: [0, 6] }
    ]
  };
  // Friday = +3, Saturday = +4, Sunday = +5, Monday = +6, Tuesday = +0.

  it("Friday 20:30 defers, resume Saturday 10:00", () => {
    expect(timeWindowDecision(phxDay(3, 20, 30), WEEKDAY_WEEKEND)).toEqual({
      allowed: false,
      resumeAtMs: phxDay(4, 10, 0)
    });
  });

  it("Saturday 18:30 defers, resume Sunday 10:00", () => {
    expect(timeWindowDecision(phxDay(4, 18, 30), WEEKDAY_WEEKEND)).toEqual({
      allowed: false,
      resumeAtMs: phxDay(5, 10, 0)
    });
  });

  it("Sunday 18:30 defers, resume Monday 17:00", () => {
    expect(timeWindowDecision(phxDay(5, 18, 30), WEEKDAY_WEEKEND)).toEqual({
      allowed: false,
      resumeAtMs: phxDay(6, 17, 0)
    });
  });

  it("Monday 09:00 defers, resume Monday 17:00", () => {
    expect(timeWindowDecision(phxDay(6, 9, 0), WEEKDAY_WEEKEND)).toEqual({
      allowed: false,
      resumeAtMs: phxDay(6, 17, 0)
    });
  });

  it("Tuesday 17:30 is allowed now", () => {
    expect(timeWindowDecision(phxDay(0, 17, 30), WEEKDAY_WEEKEND)).toEqual({ allowed: true });
  });

  it("a legacy single window behaves exactly as before (no list)", () => {
    const legacy = { timezone: PHX, start: "08:30", end: "20:00" };
    // Before opening, resume at today's start.
    expect(timeWindowDecision(phxDay(0, 7, 0), legacy)).toEqual({
      allowed: false,
      resumeAtMs: phxDay(0, 8, 30)
    });
    // Inside the window, allowed.
    expect(timeWindowDecision(phxDay(0, 12, 0), legacy)).toEqual({ allowed: true });
    // After closing, resume at tomorrow's start.
    expect(timeWindowDecision(phxDay(0, 21, 0), legacy)).toEqual({
      allowed: false,
      resumeAtMs: phxDay(1, 8, 30)
    });
    // daysOfWeek still gates: a Monday-only window on a Tuesday defers to Monday.
    const mondayOnly = { ...legacy, daysOfWeek: [1] };
    const d = timeWindowDecision(phxDay(0, 12, 0), mondayOnly);
    expect(d.allowed).toBe(false);
    if (!d.allowed) {
      expect(d.resumeAtMs).toBe(phxDay(6, 8, 30));
      expect(zonedWeekday(d.resumeAtMs, PHX)).toBe(1);
    }
  });

  it("an empty or malformed list fails open like a malformed single window", () => {
    // Empty list: no window to enforce.
    expect(
      timeWindowDecision(phxDay(3, 20, 30), { ...WEEKDAY_WEEKEND, windows: [] })
    ).toEqual({ allowed: true });
    // Every entry malformed (bad clock, zero-length, no valid day): no window.
    expect(
      timeWindowDecision(phxDay(3, 20, 30), {
        ...WEEKDAY_WEEKEND,
        windows: [
          { start: "25:00", end: "20:00", daysOfWeek: [1] },
          { start: "17:00", end: "17:00", daysOfWeek: [1] },
          { start: "17:00", end: "20:00", daysOfWeek: [99] }
        ]
      })
    ).toEqual({ allowed: true });
    // A non-array windows value is malformed the same way.
    expect(
      timeWindowDecision(phxDay(3, 20, 30), {
        ...WEEKDAY_WEEKEND,
        windows: "weekdays" as unknown as never[]
      })
    ).toEqual({ allowed: true });
    // A list entry that is not an object, and one with a non-array day
    // list, are skipped; with nothing readable left the list fails open.
    expect(
      timeWindowDecision(phxDay(3, 20, 30), {
        ...WEEKDAY_WEEKEND,
        windows: [
          null,
          { start: "17:00", end: "20:00", daysOfWeek: "Mon-Fri" }
        ] as unknown as never[]
      })
    ).toEqual({ allowed: true });
    // An entry with a non-string clock is malformed too (either side).
    expect(
      timeWindowDecision(phxDay(3, 20, 30), {
        ...WEEKDAY_WEEKEND,
        windows: [{ start: 1700, end: "20:00", daysOfWeek: [1] }] as unknown as never[]
      })
    ).toEqual({ allowed: true });
    expect(
      timeWindowDecision(phxDay(3, 20, 30), {
        ...WEEKDAY_WEEKEND,
        windows: [{ start: "17:00", end: 2000, daysOfWeek: [1] }] as unknown as never[]
      })
    ).toEqual({ allowed: true });
  });

  it("a malformed entry is skipped while a valid entry still governs", () => {
    // The bad entry (bad clock) is ignored; the weekday entry still defers
    // Friday 20:30 to Saturday 10:00.
    const mixed = {
      ...WEEKDAY_WEEKEND,
      windows: [
        { start: "25:00", end: "20:00", daysOfWeek: [1] },
        ...WEEKDAY_WEEKEND.windows
      ]
    };
    expect(timeWindowDecision(phxDay(3, 20, 30), mixed)).toEqual({
      allowed: false,
      resumeAtMs: phxDay(4, 10, 0)
    });
  });

  it("an entry with no day list is open every day", () => {
    const everyDay = {
      timezone: PHX,
      start: "08:30",
      end: "20:00",
      windows: [{ start: "17:00", end: "20:00" }]
    };
    expect(timeWindowDecision(phxDay(0, 18, 0), everyDay)).toEqual({ allowed: true });
    // Friday 21:00 is past the 17:00-20:00 close, so resume is Saturday 17:00.
    expect(timeWindowDecision(phxDay(3, 21, 0), everyDay)).toEqual({
      allowed: false,
      resumeAtMs: phxDay(4, 17, 0)
    });
  });

  it("fails closed on an unresolvable zone even with a list", () => {
    const now = phxDay(0, 12, 0);
    expect(timeWindowDecision(now, { ...WEEKDAY_WEEKEND, timezone: "Not/AZone" })).toEqual({
      allowed: false,
      resumeAtMs: now + 60 * 60 * 1000,
      unresolvedZone: true
    });
  });
});

describe("timeWindowDecisionMultiZone", () => {
  // A split ET/CT area code (701) with 09:00-17:00 business hours. November:
  // EST is UTC-5, CST is UTC-6, so an instant is written in UTC and read in
  // each candidate zone below.
  const zones = ["America/New_York", "America/Chicago"];
  const cfg = { timezones: zones, start: "09:00", end: "17:00" };
  /** Epoch ms for a UTC wall-clock time on 2026-11-17. */
  const utc = (hour: number, minute: number): number => Date.UTC(2026, 10, 17, hour, minute);
  /** Epoch ms for a UTC wall-clock time on 2026-11-18. */
  const utcNext = (hour: number, minute: number): number => Date.UTC(2026, 10, 18, hour, minute);

  it("allows at midday, when every candidate zone is inside the window", () => {
    expect(timeWindowDecisionMultiZone(utc(17, 0), cfg)).toEqual({ allowed: true });
  });

  it("defers before opening, resuming at the latest candidate's open", () => {
    // 08:30 ET is 07:30 CT: both outside 09:00-17:00. ET resumes 09:00 ET
    // (14:00 UTC), when CT is 08:00 and still outside, so the all-zones
    // resume is 09:00 CT (15:00 UTC).
    expect(timeWindowDecisionMultiZone(utc(13, 30), cfg)).toEqual({
      allowed: false,
      resumeAtMs: utc(15, 0),
      resumeTimeZone: "America/Chicago"
    });
  });

  it("defers after closing in one zone, even when the other is still open", () => {
    // 17:30 ET is 16:30 CT: ET is outside, CT is inside. ET resumes at
    // 09:00 ET tomorrow (14:00 UTC), when CT is 08:00 and still outside,
    // so the all-zones resume is 09:00 CT tomorrow (15:00 UTC).
    expect(timeWindowDecisionMultiZone(utc(22, 30), cfg)).toEqual({
      allowed: false,
      resumeAtMs: utcNext(15, 0),
      resumeTimeZone: "America/Chicago"
    });
  });

  it("defers when both candidates are outside, to the latest resume", () => {
    // 08:00 ET is 07:00 CT: both outside. Same latest resume as the
    // before-opening case.
    expect(timeWindowDecisionMultiZone(utc(13, 0), cfg)).toEqual({
      allowed: false,
      resumeAtMs: utc(15, 0),
      resumeTimeZone: "America/Chicago"
    });
  });

  it("honors a window list, resuming at the latest candidate's open", () => {
    // The same split ET/CT area code, with a weekday 17:00-20:00 /
    // weekend 10:00-18:00 list (legacy pair deliberately different). Tuesday
    // 2026-11-17 22:00 UTC is 17:00 ET (inside the weekday window) and
    // 16:00 CT (before it opens), so the call defers to 17:00 CT
    // (23:00 UTC), when ET is 18:00 and still inside.
    const list = {
      timezones: zones,
      start: "08:30",
      end: "20:00",
      windows: [
        { start: "17:00", end: "20:00", daysOfWeek: [1, 2, 3, 4, 5] },
        { start: "10:00", end: "18:00", daysOfWeek: [0, 6] }
      ]
    };
    expect(timeWindowDecisionMultiZone(utc(22, 0), list)).toEqual({
      allowed: false,
      resumeAtMs: utc(23, 0),
      resumeTimeZone: "America/Chicago"
    });
    // Both zones inside the weekday window: allowed.
    expect(timeWindowDecisionMultiZone(utc(23, 30), list)).toEqual({ allowed: true });
  });

  it("skips to the next allowed weekday in every candidate zone", () => {
    // Saturday 2026-11-21 at 12:00 UTC, Mon-Fri window: both zones are on
    // a closed day, so each defers to Monday 09:00 local and the latest
    // wins, 09:00 CT Monday (15:00 UTC).
    const saturday = Date.UTC(2026, 10, 21, 12, 0);
    expect(
      timeWindowDecisionMultiZone(saturday, { ...cfg, daysOfWeek: [1, 2, 3, 4, 5] })
    ).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 23, 15, 0),
      resumeTimeZone: "America/Chicago"
    });
  });

  it("stops after eight hops when the zones never open together", () => {
    // London (UTC+0) and Wake (UTC+12) are twelve hours apart, so the
    // 09:00-17:00 window never opens in both at once: each hop lands on
    // one zone's 09:00 resume while the other zone is at 21:00, outside
    // the window. Eight hops advance to Nov 20 21:00 UTC, and the scan
    // stops there instead of hopping forever.
    const twelveApart = {
      timezones: ["Europe/London", "Pacific/Wake"],
      start: "09:00",
      end: "17:00"
    };
    expect(timeWindowDecisionMultiZone(utc(0, 0), twelveApart)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 20, 21, 0),
      resumeTimeZone: "Pacific/Wake"
    });
  });

  it("fails open on a malformed clock and closed on an unreadable zone", () => {
    expect(timeWindowDecisionMultiZone(utc(7, 0), { ...cfg, start: "late" })).toEqual({
      allowed: true
    });
    expect(
      timeWindowDecisionMultiZone(utc(7, 0), {
        ...cfg,
        timezones: ["America/Chicago", "Not/AZone"]
      })
    ).toEqual({
      allowed: false,
      resumeAtMs: utc(7, 0) + 60 * 60 * 1000,
      unresolvedZone: true
    });
    expect(timeWindowDecisionMultiZone(utc(7, 0), { ...cfg, timezones: [] })).toEqual({
      allowed: false,
      resumeAtMs: utc(7, 0) + 60 * 60 * 1000,
      unresolvedZone: true
    });
  });
});
