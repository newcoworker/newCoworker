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
