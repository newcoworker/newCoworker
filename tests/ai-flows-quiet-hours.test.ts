import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  DEFAULT_OFFER_GRACE_MINUTES,
  UNRESOLVED_ZONE_DEFER_MS,
  applyResumeJitter,
  calendarEventStartMs,
  calendarReminderHoldDecision,
  calendarReminderSendDecision,
  dailyWindowsOverlap,
  firstTouchWindowDecision,
  formatInTimeZone,
  inDailyWindow,
  nextTimeOfDayMs,
  offerRespondByMs,
  parseHHMM,
  smsQuietDecision,
  smsQuietDecisionMultiZone,
  timeWindowDecision,
  zonedCalendarDate,
  zonedClock
} from "../supabase/functions/_shared/ai_flows/quiet_hours";

// Phoenix never observes DST, so UTC-7 holds year-round, exact-instant
// assertions below stay stable no matter when the suite runs.
const PHX = "America/Phoenix";
/** Epoch ms for a Phoenix wall-clock time on 2026-06-09 (UTC-7). */
function phx(hour: number, minute: number, second = 0): number {
  return Date.UTC(2026, 5, 9, hour + 7, minute, second);
}

describe("parseHHMM", () => {
  it("parses 24h times to minutes since midnight", () => {
    expect(parseHHMM("00:00")).toBe(0);
    expect(parseHHMM("08:30")).toBe(510);
    expect(parseHHMM(" 22:00 ")).toBe(1320);
    expect(parseHHMM("23:59")).toBe(1439);
  });
  it("rejects malformed values", () => {
    for (const bad of ["24:00", "8:30", "12:60", "noon", "", "12:3"]) {
      expect(parseHHMM(bad)).toBeNull();
    }
  });
});

describe("zonedClock", () => {
  it("returns local wall-clock minutes + seconds for a valid zone", () => {
    expect(zonedClock(phx(21, 15, 42), PHX)).toEqual({ minutesOfDay: 21 * 60 + 15, seconds: 42 });
  });
  it("handles midnight (some Intl impls render hour 24)", () => {
    expect(zonedClock(phx(0, 0), PHX)).toEqual({ minutesOfDay: 0, seconds: 0 });
  });
  it("returns null for an invalid zone", () => {
    expect(zonedClock(Date.now(), "Not/AZone")).toBeNull();
  });
});

describe("inDailyWindow", () => {
  it("handles a same-day window [start, end)", () => {
    expect(inDailyWindow(600, 540, 1020)).toBe(true);
    expect(inDailyWindow(539, 540, 1020)).toBe(false);
    expect(inDailyWindow(1020, 540, 1020)).toBe(false);
  });
  it("handles a window crossing midnight (21:00 → 08:30)", () => {
    expect(inDailyWindow(22 * 60, 1260, 510)).toBe(true);
    expect(inDailyWindow(2 * 60, 1260, 510)).toBe(true);
    expect(inDailyWindow(510, 1260, 510)).toBe(false);
    expect(inDailyWindow(12 * 60, 1260, 510)).toBe(false);
  });
  it("a zero-length window matches nothing", () => {
    expect(inDailyWindow(510, 510, 510)).toBe(false);
  });
});

describe("nextTimeOfDayMs", () => {
  it("finds a later time the same day, zeroing seconds", () => {
    expect(nextTimeOfDayMs(phx(6, 0, 30), PHX, 510)).toBe(phx(8, 30));
  });
  it("wraps to the next day when the target already passed", () => {
    expect(nextTimeOfDayMs(phx(23, 15), PHX, 510)).toBe(phx(8, 30) + 86_400_000);
  });
  it("returns now (second-aligned) when already exactly at the target", () => {
    expect(nextTimeOfDayMs(phx(8, 30), PHX, 510)).toBe(phx(8, 30));
  });
  it("returns the second-aligned start when already seconds into the target minute", () => {
    expect(nextTimeOfDayMs(phx(8, 30, 30), PHX, 510)).toBe(phx(8, 30));
  });
  it("returns null for an invalid zone", () => {
    expect(nextTimeOfDayMs(Date.now(), "Not/AZone", 510)).toBeNull();
  });
});

describe("nextTimeOfDayMs across DST transitions", () => {
  // US DST 2026: spring forward Mar 8 (2 AM EST becomes 3 AM EDT),
  // fall back Nov 1 (2 AM EDT becomes 1 AM EST). The resolution is exact:
  // the returned instant's wall clock in the zone IS the target, never an
  // hour early or late the way minute-delta arithmetic landed.
  const NY = "America/New_York";
  const CHI = "America/Chicago";

  it("lands on the true 9 AM EST across the November fall-back", () => {
    // 1:30 AM EDT Nov 1, first pass through the repeated hour: 05:30 UTC.
    // 9 AM EST is 14:00 UTC, not 13:00 UTC (8 AM EST, the old answer).
    expect(nextTimeOfDayMs(Date.UTC(2026, 10, 1, 5, 30), NY, 540)).toBe(
      Date.UTC(2026, 10, 1, 14, 0)
    );
    // 2:30 AM EST Nov 1, after the fallback: 07:30 UTC.
    expect(nextTimeOfDayMs(Date.UTC(2026, 10, 1, 7, 30), NY, 540)).toBe(
      Date.UTC(2026, 10, 1, 14, 0)
    );
    // 1:30 AM EST Nov 1, the second pass through the repeated hour:
    // 06:30 UTC. The resume is still the true 9 AM EST.
    expect(nextTimeOfDayMs(Date.UTC(2026, 10, 1, 6, 30), NY, 540)).toBe(
      Date.UTC(2026, 10, 1, 14, 0)
    );
  });

  it("lands on the true 9 AM CDT across the March spring-forward", () => {
    // 1:30 AM CST Mar 8, before the jump: 07:30 UTC. 9 AM CDT is
    // 14:00 UTC, not 15:00 UTC (10 AM CDT, the old answer).
    expect(nextTimeOfDayMs(Date.UTC(2026, 2, 8, 7, 30), CHI, 540)).toBe(
      Date.UTC(2026, 2, 8, 14, 0)
    );
    // 3:30 AM CDT Mar 8, after the jump: 08:30 UTC.
    expect(nextTimeOfDayMs(Date.UTC(2026, 2, 8, 8, 30), CHI, 540)).toBe(
      Date.UTC(2026, 2, 8, 14, 0)
    );
  });

  it("a target inside the skipped hour resolves to the next day's occurrence", () => {
    // 2:30 AM never occurs on Mar 8 in New York: the clock jumps from
    // 1:59:59 EST to 3:00:00 EDT. The next instant whose wall clock reads
    // 2:30 is Mar 9, 2:30 AM EDT (06:30 UTC), not 3:30 AM EDT the same day.
    expect(nextTimeOfDayMs(Date.UTC(2026, 2, 8, 5, 30), NY, 150)).toBe(
      Date.UTC(2026, 2, 9, 6, 30)
    );
    // Same from after the jump: 3:30 AM EDT Mar 8 is 07:30 UTC.
    expect(nextTimeOfDayMs(Date.UTC(2026, 2, 8, 7, 30), NY, 150)).toBe(
      Date.UTC(2026, 2, 9, 6, 30)
    );
  });

  it("a target skipped tomorrow resolves to the day after", () => {
    // Mar 7, 3:00 AM EST (08:00 UTC): today's 2:30 AM has passed, and
    // Mar 8 has no 2:30 AM at all, so the next 2:30 AM is Mar 9, 2:30 AM
    // EDT (06:30 UTC Mar 9).
    expect(nextTimeOfDayMs(Date.UTC(2026, 2, 7, 8, 0), NY, 150)).toBe(
      Date.UTC(2026, 2, 9, 6, 30)
    );
  });

  it("a target inside the repeated hour takes the second pass when the first has passed", () => {
    // 1:45 AM EDT Nov 1 (05:45 UTC): the first 1:30 AM has passed, but the
    // second pass, 1:30 AM EST (06:30 UTC), is still ahead and is the next
    // instant whose wall clock reads 1:30.
    expect(nextTimeOfDayMs(Date.UTC(2026, 10, 1, 5, 45), NY, 90)).toBe(
      Date.UTC(2026, 10, 1, 6, 30)
    );
    // 2:30 AM EST Nov 1 (07:30 UTC): both passes have passed, so the next
    // 1:30 AM is Nov 2, 1:30 AM EST (06:30 UTC Nov 2).
    expect(nextTimeOfDayMs(Date.UTC(2026, 10, 1, 7, 30), NY, 90)).toBe(
      Date.UTC(2026, 10, 2, 6, 30)
    );
  });

  it("already sitting in the target minute on the second pass returns that minute's start", () => {
    // 1:30:45 AM EST Nov 1, the second pass through the repeated hour
    // (06:30:45 UTC): "that minute" is the current occurrence, not the
    // first pass an hour earlier.
    expect(nextTimeOfDayMs(Date.UTC(2026, 10, 1, 6, 30, 45), NY, 90)).toBe(
      Date.UTC(2026, 10, 1, 6, 30)
    );
    // Same at the exact second-pass start: 06:30:00 UTC.
    expect(nextTimeOfDayMs(Date.UTC(2026, 10, 1, 6, 30), NY, 90)).toBe(
      Date.UTC(2026, 10, 1, 6, 30)
    );
  });
});

describe("nextTimeOfDayMs in zero and positive-offset zones across the fall-back", () => {
  // In a zone whose offset is zero or positive, the wall-clock time
  // treated as UTC is already past the fall-back, so resolving the target
  // from that instant alone returns the LATER pass. The earliest
  // occurrence is the first pass, and a target inside the repeated hour
  // must take it while it is still ahead (or while now is inside it).
  const LON = "Europe/London";
  const PAR = "Europe/Paris";
  const SYD = "Australia/Sydney";

  it("a target inside the repeated hour takes the first pass while it is still ahead (London)", () => {
    // 25 Oct 2026: 02:00 BST becomes 01:00 GMT. 01:30 occurs twice:
    // 01:30 BST = 00:30 UTC, then 01:30 GMT = 01:30 UTC.
    // 01:00 BST (00:00 UTC): the first 01:30 is still ahead.
    expect(nextTimeOfDayMs(Date.UTC(2026, 9, 25, 0, 0), LON, 90)).toBe(
      Date.UTC(2026, 9, 25, 0, 30)
    );
  });

  it("already sitting in the target minute on the first pass returns that minute's start (London)", () => {
    // 01:30:45 BST (00:30:45 UTC): "that minute" is the current
    // first-pass occurrence, not the second pass an hour later.
    expect(nextTimeOfDayMs(Date.UTC(2026, 9, 25, 0, 30, 45), LON, 90)).toBe(
      Date.UTC(2026, 9, 25, 0, 30)
    );
    // Same at the exact first-pass start: 00:30:00 UTC.
    expect(nextTimeOfDayMs(Date.UTC(2026, 9, 25, 0, 30), LON, 90)).toBe(
      Date.UTC(2026, 9, 25, 0, 30)
    );
  });

  it("between the two passes takes the second pass, and after both it wraps to the next day (London)", () => {
    // 01:45 BST (00:45 UTC): the first 01:30 has passed, but the second
    // pass, 01:30 GMT (01:30 UTC), is still ahead.
    expect(nextTimeOfDayMs(Date.UTC(2026, 9, 25, 0, 45), LON, 90)).toBe(
      Date.UTC(2026, 9, 25, 1, 30)
    );
    // 02:00 GMT (02:00 UTC): both passes have passed, so the next 01:30
    // is Oct 26, 01:30 GMT (01:30 UTC Oct 26).
    expect(nextTimeOfDayMs(Date.UTC(2026, 9, 25, 2, 0), LON, 90)).toBe(
      Date.UTC(2026, 9, 26, 1, 30)
    );
  });

  it("a 9 AM London resume still lands correctly across the fall-back", () => {
    // 01:30 BST (00:30 UTC): 09:00 occurs only once after the jump, at
    // 09:00 GMT (09:00 UTC), not 08:00 GMT.
    expect(nextTimeOfDayMs(Date.UTC(2026, 9, 25, 0, 30), LON, 540)).toBe(
      Date.UTC(2026, 9, 25, 9, 0)
    );
  });

  it("a target inside the repeated hour takes the first pass while it is still ahead (Paris)", () => {
    // 25 Oct 2026: 03:00 CEST becomes 02:00 CET. 02:30 occurs twice:
    // 02:30 CEST = 00:30 UTC, then 02:30 CET = 01:30 UTC.
    // 02:00 CEST (00:00 UTC): the first 02:30 is still ahead.
    expect(nextTimeOfDayMs(Date.UTC(2026, 9, 25, 0, 0), PAR, 150)).toBe(
      Date.UTC(2026, 9, 25, 0, 30)
    );
    // 02:30:45 CEST (00:30:45 UTC): already sitting in the first-pass
    // minute returns that minute's start.
    expect(nextTimeOfDayMs(Date.UTC(2026, 9, 25, 0, 30, 45), PAR, 150)).toBe(
      Date.UTC(2026, 9, 25, 0, 30)
    );
  });

  it("a target inside the repeated hour takes the first pass while it is still ahead (Sydney)", () => {
    // 4 Apr 2027: 03:00 AEDT becomes 02:00 AEST. 02:30 occurs twice:
    // 02:30 AEDT = 15:30 UTC Apr 3, then 02:30 AEST = 16:30 UTC Apr 3.
    // 02:00 AEDT Apr 4 (15:00 UTC Apr 3): the first 02:30 is still ahead.
    expect(nextTimeOfDayMs(Date.UTC(2027, 3, 3, 15, 0), SYD, 150)).toBe(
      Date.UTC(2027, 3, 3, 15, 30)
    );
  });

  it("already sitting in the target minute on the first pass returns that minute's start (Sydney)", () => {
    // 02:30:45 AEDT Apr 4 (15:30:45 UTC Apr 3): "that minute" is the
    // current first-pass occurrence, not the second pass an hour later.
    expect(nextTimeOfDayMs(Date.UTC(2027, 3, 3, 15, 30, 45), SYD, 150)).toBe(
      Date.UTC(2027, 3, 3, 15, 30)
    );
    // 02:45 AEDT (15:45 UTC Apr 3): between the passes, the second pass
    // 02:30 AEST (16:30 UTC Apr 3) is still ahead.
    expect(nextTimeOfDayMs(Date.UTC(2027, 3, 3, 15, 45), SYD, 150)).toBe(
      Date.UTC(2027, 3, 3, 16, 30)
    );
  });
});

describe("offerRespondByMs", () => {
  const window = { timezone: PHX, quietStart: "21:00", quietEnd: "08:30" };
  it("is now + responseMinutes outside the window (and without a window)", () => {
    expect(offerRespondByMs(phx(14, 0), 10)).toBe(phx(14, 10));
    expect(offerRespondByMs(phx(14, 0), 10, window)).toBe(phx(14, 10));
  });
  it("extends to quietEnd + default grace inside the window (late night)", () => {
    expect(offerRespondByMs(phx(23, 0), 10, window)).toBe(phx(8, 30) + 86_400_000 + DEFAULT_OFFER_GRACE_MINUTES * 60_000);
  });
  it("extends to quietEnd + grace the SAME morning (early hours)", () => {
    expect(offerRespondByMs(phx(2, 0), 10, { ...window, graceMinutes: 15 })).toBe(
      phx(8, 45)
    );
  });
  it("clamps a negative grace to zero", () => {
    expect(offerRespondByMs(phx(2, 0), 10, { ...window, graceMinutes: -5 })).toBe(phx(8, 30));
  });
  it("fails open to now + responseMinutes on bad config", () => {
    expect(offerRespondByMs(phx(23, 0), 10, { ...window, quietStart: "9pm" })).toBe(phx(23, 10));
    expect(offerRespondByMs(phx(23, 0), 10, { ...window, quietEnd: "junk" })).toBe(phx(23, 10));
    expect(offerRespondByMs(phx(23, 0), 10, { ...window, timezone: "Not/AZone" })).toBe(
      phx(23, 10)
    );
  });
});

describe("offerRespondByMs across DST transitions", () => {
  // The staff offer deadline is one of the two paths that consumed
  // nextTimeOfDayMs's early instant without a re-check: the deadline is
  // quietEnd + grace, so it must land on the exact resume, not an hour
  // early (November) or late (March).
  const NY = "America/New_York";
  const CHI = "America/Chicago";
  const window = { timezone: NY, quietStart: "21:00", quietEnd: "09:00" };

  it("extends to the true 9 AM EST + grace across the November fall-back", () => {
    // Offer at 1:30 AM EDT Nov 1 (05:30 UTC), inside the window: the
    // deadline is 9:00 AM EST (14:00 UTC) + 10 minutes of grace.
    expect(offerRespondByMs(Date.UTC(2026, 10, 1, 5, 30), 10, window)).toBe(
      Date.UTC(2026, 10, 1, 14, 10)
    );
  });

  it("extends to the true 9 AM CDT + grace across the March spring-forward", () => {
    // Offer at 1:30 AM CST Mar 8 (07:30 UTC), inside the window: the
    // deadline is 9:00 AM CDT (14:00 UTC) + 10 minutes of grace.
    const chicago = { timezone: CHI, quietStart: "21:00", quietEnd: "09:00" };
    expect(offerRespondByMs(Date.UTC(2026, 2, 8, 7, 30), 10, chicago)).toBe(
      Date.UTC(2026, 2, 8, 14, 10)
    );
  });

  it("a quietEnd inside the skipped hour resolves to the next day's occurrence", () => {
    // quietEnd 02:30 never occurs on Mar 8 in New York, so an offer at
    // 1:30 AM EST Mar 8 (06:30 UTC) waits until Mar 9, 2:30 AM EDT
    // (06:30 UTC Mar 9) + 10 minutes of grace.
    const skipped = { timezone: NY, quietStart: "21:00", quietEnd: "02:30" };
    expect(offerRespondByMs(Date.UTC(2026, 2, 8, 6, 30), 10, skipped)).toBe(
      Date.UTC(2026, 2, 9, 6, 40)
    );
  });

  it("a quietEnd inside the repeated hour takes the first pass", () => {
    // quietEnd 01:30 occurs twice on Nov 1. An offer at 0:30 AM EDT
    // (04:30 UTC) resumes at the first pass, 1:30 AM EDT (05:30 UTC)
    // + 10 minutes of grace.
    const repeated = { timezone: NY, quietStart: "21:00", quietEnd: "01:30" };
    expect(offerRespondByMs(Date.UTC(2026, 10, 1, 4, 30), 10, repeated)).toBe(
      Date.UTC(2026, 10, 1, 5, 40)
    );
  });
});

describe("smsQuietDecision", () => {
  const cfg = { timezone: PHX, noSendAfter: "22:00", resumeAt: "08:30" };
  it("allows daytime and evening-before-cutoff sends", () => {
    expect(smsQuietDecision(phx(14, 0), cfg)).toEqual({ allowed: true });
    expect(smsQuietDecision(phx(21, 30), cfg)).toEqual({ allowed: true });
  });
  it("defers a late-night send to the next morning resume time", () => {
    expect(smsQuietDecision(phx(23, 0), cfg)).toEqual({
      allowed: false,
      resumeAtMs: phx(8, 30) + 86_400_000
    });
  });
  it("defers an early-morning send to the SAME morning", () => {
    expect(smsQuietDecision(phx(3, 0), cfg)).toEqual({ allowed: false, resumeAtMs: phx(8, 30) });
  });
  it("allows exactly at the resume boundary", () => {
    expect(smsQuietDecision(phx(8, 30), cfg)).toEqual({ allowed: true });
  });
  it("honors daysOfWeek: a closed day defers to the next open day", () => {
    // 2026-06-09 is a Tuesday; the phx helper is fixed to that date.
    const day = (date: number, hour: number, minute: number): number =>
      Date.UTC(2026, 5, date, hour + 7, minute);
    const weekdays = { ...cfg, daysOfWeek: [1, 2, 3, 4, 5] };
    expect(smsQuietDecision(phx(14, 0), weekdays)).toEqual({ allowed: true });
    // Saturday June 13 at 2 PM: the next open day is Monday June 15 at 08:30.
    expect(smsQuietDecision(day(13, 14, 0), weekdays)).toEqual({
      allowed: false,
      resumeAtMs: day(15, 8, 30)
    });
    // Sunday only: Tuesday June 9 defers to Sunday June 14 at 08:30.
    expect(smsQuietDecision(phx(14, 0), { ...cfg, daysOfWeek: [0] })).toEqual({
      allowed: false,
      resumeAtMs: day(14, 8, 30)
    });
    // An empty list means no day restriction.
    expect(smsQuietDecision(day(13, 14, 0), { ...cfg, daysOfWeek: [] })).toEqual({
      allowed: true
    });
    // A list with no valid weekday at all fails open, like timeWindowDecision.
    expect(smsQuietDecision(day(13, 14, 0), { ...cfg, daysOfWeek: [7] })).toEqual({
      allowed: true
    });
    // An open day still defers for quiet hours: Tuesday 11 PM resumes Wednesday.
    expect(smsQuietDecision(phx(23, 0), weekdays)).toEqual({
      allowed: false,
      resumeAtMs: day(10, 8, 30)
    });
  });
  it("fails open on a malformed clock and closed on an unresolvable zone", () => {
    expect(smsQuietDecision(phx(23, 0), { ...cfg, noSendAfter: "late" })).toEqual({
      allowed: true
    });
    expect(smsQuietDecision(phx(23, 0), { ...cfg, resumeAt: "early" })).toEqual({ allowed: true });
    expect(smsQuietDecision(phx(23, 0), { ...cfg, timezone: "Not/AZone" })).toEqual({
      allowed: false,
      resumeAtMs: phx(23, 0) + UNRESOLVED_ZONE_DEFER_MS
    });
    expect(smsQuietDecision(phx(23, 0), { ...cfg, timezone: "" })).toEqual({
      allowed: false,
      resumeAtMs: phx(23, 0) + UNRESOLVED_ZONE_DEFER_MS
    });
  });
});

describe("smsQuietDecisionMultiZone", () => {
  // A split ET/CT area code (812) with a 20:00-08:00 window. November: EST
  // is UTC-5, CST is UTC-6, so an instant is written in UTC and read in
  // each candidate zone below.
  const zones = ["America/New_York", "America/Chicago"];
  const cfg = { timezones: zones, noSendAfter: "20:00", resumeAt: "08:00" };
  /** Epoch ms for a UTC wall-clock time on 2026-11-17. */
  const utc = (hour: number, minute: number): number => Date.UTC(2026, 10, 17, hour, minute);
  /** Epoch ms for a UTC wall-clock time on 2026-11-18. */
  const utcNext = (hour: number, minute: number): number => Date.UTC(2026, 10, 18, hour, minute);

  it("defers at 8:30 PM ET, when the Eastern candidate is inside quiet hours", () => {
    // 8:30 PM ET is 01:30 UTC next day; ET is inside 20:00-08:00, CT (7:30 PM) is not.
    // ET resumes at 08:00 ET, when CT is 07:00 and still quiet, so the
    // all-zones resume is 08:00 CT, 09:00 ET.
    expect(smsQuietDecisionMultiZone(utcNext(1, 30), cfg)).toEqual({
      allowed: false,
      resumeAtMs: utcNext(14, 0),
      resumeTimeZone: "America/Chicago"
    });
  });

  it("defers at 7:30 AM CT, when the Central candidate is inside quiet hours", () => {
    // 7:30 AM CT is 13:30 UTC; CT is inside 20:00-08:00, ET (8:30 AM) is not.
    // CT resumes at 08:00 CT, 09:00 ET, when ET is already open.
    expect(smsQuietDecisionMultiZone(utc(13, 30), cfg)).toEqual({
      allowed: false,
      resumeAtMs: utc(14, 0),
      resumeTimeZone: "America/Chicago"
    });
  });

  it("sends at midday, when no candidate zone is inside quiet hours", () => {
    expect(smsQuietDecisionMultiZone(utc(17, 0), cfg)).toEqual({ allowed: true });
  });

  it("defers when both candidates are inside quiet hours", () => {
    // 2:00 AM ET is 1:00 AM CT: both inside, both resume 08:00 local, so
    // the all-zones resume is the later one, 08:00 CT (09:00 ET).
    expect(smsQuietDecisionMultiZone(utc(7, 0), cfg)).toEqual({
      allowed: false,
      resumeAtMs: utc(14, 0),
      resumeTimeZone: "America/Chicago"
    });
  });

  it("honors daysOfWeek across candidates: a closed Saturday defers to Monday", () => {
    // Saturday Nov 21 at noon ET / 11 AM CT: both zones are on a closed
    // day, so the all-zones resume is the later open-day resume, Monday
    // 08:00 CT (14:00 UTC); ET resumes 08:00 ET (13:00 UTC) first.
    const weekdays = { ...cfg, daysOfWeek: [1, 2, 3, 4, 5] };
    expect(smsQuietDecisionMultiZone(utc(17, 0) + 4 * 86_400_000, weekdays)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 23, 14, 0),
      resumeTimeZone: "America/Chicago"
    });
    // A weekday at midday still sends.
    expect(smsQuietDecisionMultiZone(utc(17, 0), weekdays)).toEqual({ allowed: true });
  });

  it("routes daysOfWeek through smsQuietDecision when candidates are present", () => {
    // Same closed Saturday, reached through the smsQuietDecision
    // delegation instead of the multi-zone function directly.
    expect(
      smsQuietDecision(utc(17, 0) + 4 * 86_400_000, {
        timezone: "",
        noSendAfter: "20:00",
        resumeAt: "08:00",
        daysOfWeek: [1, 2, 3, 4, 5],
        candidateTimezones: zones
      })
    ).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 23, 14, 0),
      resumeTimeZone: "America/Chicago"
    });
  });

  it("stops after eight hops when the zones never open together", () => {
    // London (UTC+0) and Wake (UTC+12) are twelve hours apart, so the
    // 20:00-08:00 window never opens in both at once: each hop lands on
    // one zone's 08:00 resume while the other zone is at 20:00, inside
    // quiet hours. Eight hops advance four days, to Nov 20 20:00 UTC,
    // and the scan stops there instead of hopping forever.
    const twelveApart = {
      timezones: ["Europe/London", "Pacific/Wake"],
      noSendAfter: "20:00",
      resumeAt: "08:00"
    };
    expect(smsQuietDecisionMultiZone(utc(0, 0), twelveApart)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 20, 20, 0),
      resumeTimeZone: "Pacific/Wake"
    });
  });

  it("fails open on a malformed clock and closed on an unreadable zone", () => {
    expect(smsQuietDecisionMultiZone(utc(7, 0), { ...cfg, noSendAfter: "late" })).toEqual({
      allowed: true
    });
    expect(
      smsQuietDecisionMultiZone(utc(7, 0), {
        ...cfg,
        timezones: ["America/Chicago", "Not/AZone"]
      })
    ).toEqual({ allowed: false, resumeAtMs: utc(7, 0) + UNRESOLVED_ZONE_DEFER_MS });
    expect(smsQuietDecisionMultiZone(utc(7, 0), { ...cfg, timezones: [] })).toEqual({
      allowed: false,
      resumeAtMs: utc(7, 0) + UNRESOLVED_ZONE_DEFER_MS
    });
  });

  it("routes through smsQuietDecision when candidateTimezones are present", () => {
    expect(
      smsQuietDecision(utcNext(1, 30), {
        timezone: "",
        noSendAfter: "20:00",
        resumeAt: "08:00",
        candidateTimezones: zones
      })
    ).toEqual({
      allowed: false,
      resumeAtMs: utcNext(14, 0),
      resumeTimeZone: "America/Chicago"
    });
    expect(
      smsQuietDecision(utc(17, 0), {
        timezone: "",
        noSendAfter: "20:00",
        resumeAt: "08:00",
        candidateTimezones: zones
      })
    ).toEqual({ allowed: true });
  });

  it("drops a non-string candidate instead of treating it as a zone", () => {
    // A candidate that is not a string (untyped runtime data) is dropped
    // by the typeof guard, so the single remaining zone decides alone:
    // 8:30 PM ET defers to 08:00 ET, not to the one-hour fail-closed
    // deferral a multi-zone call with an unreadable zone would give.
    expect(
      smsQuietDecision(utcNext(1, 30), {
        timezone: "America/New_York",
        noSendAfter: "20:00",
        resumeAt: "08:00",
        candidateTimezones: ["America/New_York", 42 as unknown as string]
      })
    ).toEqual({
      allowed: false,
      resumeAtMs: utcNext(13, 0)
    });
  });
});

describe("smsQuietDecision across DST transitions", () => {
  // US DST 2026: spring forward Mar 8 (2 AM CST becomes 3 AM CDT), fall
  // back Nov 1 (2 AM EDT becomes 1 AM EST). nextTimeOfDayMs resolves the
  // wall-clock time exactly in the target zone, so a resume computed across
  // the jump lands on the true 9 AM, never an hour early or late.
  const cfg = { noSendAfter: "21:00", resumeAt: "09:00" };

  it("defers across the March spring-forward jump, resuming at the true 9 AM CDT", () => {
    // 1:30 AM CST Mar 8, before the jump: 07:30 UTC. The 2 AM hour is
    // skipped, but the resume is the true 9 AM CDT (14:00 UTC).
    expect(
      smsQuietDecision(Date.UTC(2026, 2, 8, 7, 30), { timezone: "America/Chicago", ...cfg })
    ).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 2, 8, 14, 0) });
    // 3:30 AM CDT Mar 8, after the jump: 08:30 UTC. The resume is the
    // true 9 AM CDT (14:00 UTC).
    expect(
      smsQuietDecision(Date.UTC(2026, 2, 8, 8, 30), { timezone: "America/Chicago", ...cfg })
    ).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 2, 8, 14, 0) });
  });

  it("defers across the November fall-back jump, resuming at the true 9 AM EST", () => {
    // 2:30 AM EST Nov 1, after the fallback: 07:30 UTC. The resume is
    // the true 9 AM EST (14:00 UTC).
    expect(
      smsQuietDecision(Date.UTC(2026, 10, 1, 7, 30), { timezone: "America/New_York", ...cfg })
    ).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 10, 1, 14, 0) });
    // 1:30 AM EDT Nov 1, the first pass through the repeated hour:
    // 05:30 UTC. The resume is the true 9 AM EST (14:00 UTC), not the
    // 8 AM EST the minute-delta guess used to land on.
    expect(
      smsQuietDecision(Date.UTC(2026, 10, 1, 5, 30), { timezone: "America/New_York", ...cfg })
    ).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 10, 1, 14, 0) });
    // 8 AM EST Nov 1: 13:00 UTC. Still inside quiet hours, so the resume
    // is the true 9 AM EST (14:00 UTC).
    expect(
      smsQuietDecision(Date.UTC(2026, 10, 1, 13, 0), { timezone: "America/New_York", ...cfg })
    ).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 10, 1, 14, 0) });
    // 1:30 AM EST Nov 1, the second pass through the repeated hour:
    // 06:30 UTC. The fallback already happened, so the resume is the
    // true 9 AM EST (14:00 UTC).
    expect(
      smsQuietDecision(Date.UTC(2026, 10, 1, 6, 30), { timezone: "America/New_York", ...cfg })
    ).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 10, 1, 14, 0) });
  });
});

describe("after-hours email note prints the exact scheduled text time", () => {
  // The second path that consumed nextTimeOfDayMs's early instant without
  // a re-check: the worker's after-hours email note renders the deferred
  // text's scheduled time from the quiet-hours decision's resumeAtMs via
  // formatInTimeZone. With the exact resolution the printed time is the
  // true resume, not an hour early (November) or late (March).
  const cfg = { noSendAfter: "21:00", resumeAt: "09:00" };

  it("prints the true 9 AM EST resume across the November fall-back", () => {
    const decision = smsQuietDecision(Date.UTC(2026, 10, 1, 5, 30), {
      timezone: "America/New_York",
      ...cfg
    });
    expect(decision).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 10, 1, 14, 0) });
    if (!decision.allowed) {
      expect(formatInTimeZone(decision.resumeAtMs, "America/New_York")).toBe("9:00 AM on Nov 1");
    }
  });

  it("prints the true 9 AM CDT resume across the March spring-forward", () => {
    const decision = smsQuietDecision(Date.UTC(2026, 2, 8, 7, 30), {
      timezone: "America/Chicago",
      ...cfg
    });
    expect(decision).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 2, 8, 14, 0) });
    if (!decision.allowed) {
      expect(formatInTimeZone(decision.resumeAtMs, "America/Chicago")).toBe("9:00 AM on Mar 8");
    }
  });

  it("the worker's after-hours note renders the decision's resume instant", () => {
    const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
    const noteAt = worker.indexOf("text scheduled for");
    expect(noteAt).toBeGreaterThan(-1);
    const note = worker.slice(noteAt, noteAt + 400);
    expect(note).toContain("decision.resumeAtMs");
    expect(note).toContain("formatInTimeZone");
    expect(note).toContain("decision.resumeTimeZone");
  });
});

describe("formatInTimeZone", () => {
  it("renders a human deadline in the owner's zone", () => {
    expect(formatInTimeZone(phx(8, 40), PHX)).toBe("8:40 AM on Jun 9");
  });
  it("falls back to the UTC ISO string on an invalid zone", () => {
    expect(formatInTimeZone(phx(8, 40), "Not/AZone")).toBe(new Date(phx(8, 40)).toISOString());
  });
});

describe("applyResumeJitter", () => {
  const base = phx(8, 30);

  it("adds 0..max additive jitter, never early, never past max", () => {
    expect(applyResumeJitter(base, 300_000, () => 0)).toBe(base);
    expect(applyResumeJitter(base, 300_000, () => 0.5)).toBe(base + 150_000);
    // rand() === 1 is exclusive in Math.random but clamp anyway: the result
    // must stay within the additive window.
    expect(applyResumeJitter(base, 300_000, () => 1)).toBe(base + 300_000);
  });

  it("clamps a misbehaving rand outside [0,1]", () => {
    expect(applyResumeJitter(base, 300_000, () => -3)).toBe(base);
    expect(applyResumeJitter(base, 300_000, () => 7)).toBe(base + 300_000);
  });

  it("returns the instant unchanged for non-positive or invalid max", () => {
    expect(applyResumeJitter(base, 0)).toBe(base);
    expect(applyResumeJitter(base, -1)).toBe(base);
    expect(applyResumeJitter(base, Number.NaN)).toBe(base);
  });

  // The whole point: two runs deferring to the same window edge no longer
  // resume on the identical millisecond (given distinct rand draws).
  it("de-phase-locks two runs deferred to the same instant", () => {
    const a = applyResumeJitter(base, 300_000, () => 0.11);
    const b = applyResumeJitter(base, 300_000, () => 0.87);
    expect(a).not.toBe(b);
    expect(a).toBeGreaterThanOrEqual(base);
    expect(b).toBeLessThanOrEqual(base + 300_000);
  });
});

/** 9:00 AM US Eastern on a date. October 2026 is EDT (UTC-4). */
function et(day: number, hour: number, minute = 0): number {
  return Date.UTC(2026, 9, day, hour + 4, minute);
}

const ET = "America/New_York";
const TODAY_BODY = "Just a heads up that your call is coming up today at 8:00 AM.";
const RECAP_BODY = "Hope today's call went well.";

describe("zonedCalendarDate", () => {
  it("returns the local calendar date", () => {
    expect(zonedCalendarDate(phx(8, 40), PHX)).toBe("2026-06-09");
  });
  it("returns null for an invalid zone", () => {
    expect(zonedCalendarDate(phx(8, 40), "Not/AZone")).toBeNull();
  });
});

describe("calendarEventStartMs", () => {
  it("reads a parseable starts_at and ignores everything else", () => {
    expect(calendarEventStartMs({ starts_at: "2026-10-17T12:00:00.000Z" })).toBe(
      Date.parse("2026-10-17T12:00:00.000Z")
    );
    expect(calendarEventStartMs(null)).toBeNull();
    expect(calendarEventStartMs({})).toBeNull();
    expect(calendarEventStartMs({ starts_at: 12 })).toBeNull();
    expect(calendarEventStartMs({ starts_at: "not-a-date" })).toBeNull();
    expect(calendarEventStartMs({ starts_at: "" })).toBeNull();
  });
});

describe("calendarReminderHoldDecision", () => {
  const event8am = et(17, 8);
  const event10am = et(17, 10);
  const nineAm = et(17, 9);
  const nightBefore = et(16, 19);

  it("leaves a hold alone when the run is not tied to an event start", () => {
    expect(
      calendarReminderHoldDecision({
        nowMs: nightBefore,
        heldSendMs: nineAm,
        eventStartMs: null,
        timeZone: ET
      })
    ).toEqual({ action: "hold" });
    expect(
      calendarReminderHoldDecision({
        nowMs: nightBefore,
        heldSendMs: nineAm,
        eventStartMs: Number.NaN,
        timeZone: ET
      })
    ).toEqual({ action: "hold" });
  });

  it("sends immediately when the held clock time is at or after the event and the event has not started", () => {
    expect(
      calendarReminderHoldDecision({
        nowMs: nightBefore,
        heldSendMs: nineAm,
        eventStartMs: event8am,
        timeZone: ET
      })
    ).toEqual({ action: "send_now" });
    expect(
      calendarReminderHoldDecision({
        nowMs: et(17, 7),
        heldSendMs: nineAm,
        eventStartMs: event8am,
        timeZone: ET,
        body: TODAY_BODY
      })
    ).toEqual({ action: "send_now" });
  });

  it("keeps a hold that still lands before the event, including a today line on the event's day", () => {
    expect(
      calendarReminderHoldDecision({
        nowMs: nightBefore,
        heldSendMs: nineAm,
        eventStartMs: event10am,
        timeZone: ET,
        body: TODAY_BODY
      })
    ).toEqual({ action: "hold" });
    expect(
      calendarReminderHoldDecision({
        nowMs: nightBefore,
        heldSendMs: nineAm,
        eventStartMs: event10am,
        timeZone: ET
      })
    ).toEqual({ action: "hold" });
  });

  it("skips a today message whose held send day is not the event's day", () => {
    expect(
      calendarReminderHoldDecision({
        nowMs: nightBefore,
        heldSendMs: nineAm,
        eventStartMs: et(18, 15),
        timeZone: ET,
        body: TODAY_BODY
      })
    ).toEqual({ action: "skip", reason: "today_on_another_day" });
  });

  it("skips sending a today line tonight when waiting would miss an early event", () => {
    expect(
      calendarReminderHoldDecision({
        nowMs: nightBefore,
        heldSendMs: nineAm,
        eventStartMs: event8am,
        timeZone: ET,
        body: TODAY_BODY
      })
    ).toEqual({ action: "skip", reason: "today_on_another_day" });
  });

  it("does not rewrite a follow-up hold after the event, except a today line on the wrong day", () => {
    const after = et(17, 23);
    expect(
      calendarReminderHoldDecision({
        nowMs: after,
        heldSendMs: et(18, 9),
        eventStartMs: et(17, 14),
        timeZone: ET
      })
    ).toEqual({ action: "hold" });
    expect(
      calendarReminderHoldDecision({
        nowMs: after,
        heldSendMs: et(17, 23, 30),
        eventStartMs: et(17, 14),
        timeZone: ET,
        body: RECAP_BODY
      })
    ).toEqual({ action: "hold" });
    expect(
      calendarReminderHoldDecision({
        nowMs: after,
        heldSendMs: et(18, 9),
        eventStartMs: et(17, 14),
        timeZone: ET,
        body: RECAP_BODY
      })
    ).toEqual({ action: "hold" });
    expect(
      calendarReminderHoldDecision({
        nowMs: after,
        heldSendMs: et(18, 9),
        eventStartMs: et(17, 14),
        timeZone: ET,
        body: TODAY_BODY
      })
    ).toEqual({ action: "skip", reason: "today_on_another_day" });
  });

  it("defers a today line when the zone cannot be dated: a missing zone cannot prove the day", () => {
    // JeRS: the hold path treated a failed day comparison as a different
    // day, so a today reminder was dropped instead of deferred when the
    // zone was empty. The send path already refuses to skip when the zone
    // is missing; the hold path now does the same.
    for (const zone of ["", "Not/AZone"]) {
      // Held send still lands before the event: hold, not skip.
      expect(
        calendarReminderHoldDecision({
          nowMs: nightBefore,
          heldSendMs: nineAm,
          eventStartMs: event10am,
          timeZone: zone,
          body: TODAY_BODY
        })
      ).toEqual({ action: "hold" });
      // Held send is at or after the event: send now, not skip.
      expect(
        calendarReminderHoldDecision({
          nowMs: nightBefore,
          heldSendMs: nineAm,
          eventStartMs: event8am,
          timeZone: zone,
          body: TODAY_BODY
        })
      ).toEqual({ action: "send_now" });
      // Event already started: keep the ordinary hold, not skip.
      expect(
        calendarReminderHoldDecision({
          nowMs: et(17, 23),
          heldSendMs: et(18, 9),
          eventStartMs: et(17, 14),
          timeZone: zone,
          body: TODAY_BODY
        })
      ).toEqual({ action: "hold" });
    }
  });
});

describe("calendarReminderSendDecision", () => {
  it("sends when there is no event to compare", () => {
    expect(
      calendarReminderSendDecision({
        nowMs: et(16, 10),
        eventStartMs: null,
        timeZone: ET,
        body: TODAY_BODY
      })
    ).toEqual({ send: true });
    expect(
      calendarReminderSendDecision({
        nowMs: et(16, 10),
        eventStartMs: Number.NaN,
        timeZone: ET,
        body: TODAY_BODY
      })
    ).toEqual({ send: true });
  });

  it("never sends a today message on a different day than the event", () => {
    expect(
      calendarReminderSendDecision({
        nowMs: et(16, 14),
        eventStartMs: et(17, 10),
        timeZone: ET,
        body: TODAY_BODY
      })
    ).toEqual({ send: false, reason: "today_on_another_day" });
  });

  it("still sends a confirmation or a thank-you that says today on another day", () => {
    expect(
      calendarReminderSendDecision({
        nowMs: et(16, 14),
        eventStartMs: et(23, 10),
        timeZone: ET,
        body: "Thanks for booking today. Call us today if you need to change it."
      })
    ).toEqual({ send: true });
    expect(
      calendarReminderSendDecision({
        nowMs: et(18, 9),
        eventStartMs: et(17, 14),
        timeZone: ET,
        body: "Thanks for coming in today."
      })
    ).toEqual({ send: true });
    expect(
      calendarReminderSendDecision({
        nowMs: et(18, 9),
        eventStartMs: et(17, 14),
        timeZone: ET,
        body: RECAP_BODY
      })
    ).toEqual({ send: true });
  });

  it("sends a today reminder on the event's day, before the event", () => {
    expect(
      calendarReminderSendDecision({
        nowMs: et(17, 7),
        eventStartMs: et(17, 8),
        timeZone: ET,
        body: TODAY_BODY
      })
    ).toEqual({ send: true });
  });

  it("skips an upcoming reminder that would go out at or after the event start", () => {
    expect(
      calendarReminderSendDecision({
        nowMs: et(17, 9),
        eventStartMs: et(17, 8),
        timeZone: ET,
        body: TODAY_BODY
      })
    ).toEqual({ send: false, reason: "reminder_after_event" });
    expect(
      calendarReminderSendDecision({
        nowMs: et(17, 9),
        eventStartMs: et(17, 8),
        timeZone: ET,
        body: "Reminder: your appointment is today at 8:00 AM."
      })
    ).toEqual({ send: false, reason: "reminder_after_event" });
  });

  it("still sends a post-event reminder that does not call the appointment today", () => {
    expect(
      calendarReminderSendDecision({
        nowMs: et(17, 18),
        eventStartMs: et(17, 14),
        timeZone: ET,
        body: "Just a reminder to grab another time."
      })
    ).toEqual({ send: true });
    expect(
      calendarReminderSendDecision({
        nowMs: et(17, 18),
        eventStartMs: et(17, 14),
        timeZone: ET,
        body: "Don't forget to rebook when you can."
      })
    ).toEqual({ send: true });
  });

  it("dates today in the given zone, and does not invent UTC when the zone is missing", () => {
    const sevenPm = et(17, 19);
    const tenPm = et(17, 22);
    expect(
      calendarReminderSendDecision({
        nowMs: sevenPm,
        eventStartMs: tenPm,
        timeZone: ET,
        body: TODAY_BODY
      })
    ).toEqual({ send: true });
    expect(
      calendarReminderSendDecision({
        nowMs: sevenPm,
        eventStartMs: tenPm,
        timeZone: "UTC",
        body: TODAY_BODY
      })
    ).toEqual({ send: false, reason: "today_on_another_day" });
    expect(
      calendarReminderSendDecision({
        nowMs: sevenPm,
        eventStartMs: tenPm,
        timeZone: null,
        body: TODAY_BODY
      })
    ).toEqual({ send: true });
    expect(
      calendarReminderSendDecision({
        nowMs: sevenPm,
        eventStartMs: tenPm,
        timeZone: "  ",
        body: TODAY_BODY
      })
    ).toEqual({ send: true });
  });

  it("still sends a post-event heads-up that is not pitching the call as upcoming", () => {
    expect(
      calendarReminderSendDecision({
        nowMs: et(17, 18),
        eventStartMs: et(17, 14),
        timeZone: ET,
        body: "Heads up: Tim no-showed."
      })
    ).toEqual({ send: true });
  });

  it("still sends a same-day recap after the event", () => {
    expect(
      calendarReminderSendDecision({
        nowMs: et(17, 18),
        eventStartMs: et(17, 14),
        timeZone: ET,
        body: RECAP_BODY
      })
    ).toEqual({ send: true });
    expect(
      calendarReminderSendDecision({
        nowMs: et(17, 7),
        eventStartMs: et(17, 10),
        timeZone: ET,
        body: "See you soon."
      })
    ).toEqual({ send: true });
  });

  it("fails closed when a today line cannot be dated", () => {
    expect(
      calendarReminderSendDecision({
        nowMs: et(17, 7),
        eventStartMs: et(17, 8),
        timeZone: "Not/AZone",
        body: TODAY_BODY
      })
    ).toEqual({ send: false, reason: "today_on_another_day" });
  });
});

describe("calendar reminder wiring", () => {
  it("the worker consults the hold and send decisions", () => {
    const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
    expect(worker).toContain("calendarReminderHoldDecision");
    expect(worker).toContain("calendarReminderSendDecision");
    expect(worker).toContain("function skipStaleCalendarReminder");
    const calls = worker.match(/skipStaleCalendarReminder\(/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(4);
  });
});

describe("contact timezone refresh wiring", () => {
  it("the worker refreshes the contact zone when a phone key first appears mid-claim", () => {
    const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
    // The claim-start load remembers which phone key it read for, and the
    // step loop re-reads the contact row when a different phone key shows
    // up (an intake or webhook run extracting the lead phone), before the
    // next quiet-hours or time-window decision.
    expect(worker).toContain("contactZonePhoneKey");
    expect(worker).toContain("contactPhoneKey()");
    const refresh = worker.indexOf("executeRun contact timezone refresh");
    expect(refresh).toBeGreaterThan(-1);
    // The refresh sits in the step loop, after the per-iteration cancel
    // check, so it runs before the step's own quiet-hours decision.
    const cancelCheck = worker.indexOf("executeRun cancel check");
    expect(cancelCheck).toBeGreaterThan(-1);
    expect(cancelCheck).toBeLessThan(refresh);
  });
});

describe("firstTouchWindowDecision", () => {
  // Nov 25, 2026 is after DST ends (Nov 1), so Toronto and New York are
  // both EST (UTC-5). Local (h, m) on Nov 25 = UTC (h + 5, m); Date.UTC
  // normalizes an hour past 24 onto the next day. Phoenix never observes
  // DST (UTC-7), so a Phoenix (h, m) on Nov 25 = UTC (h + 7, m): two
  // hours behind Eastern.
  const TOR = "America/Toronto";
  const ET = "America/New_York";
  const PHX = "America/Phoenix";
  function torNov25(hour: number, minute: number): number {
    return Date.UTC(2026, 10, 25, hour + 5, minute, 0);
  }
  function etNov25(hour: number, minute: number): number {
    return Date.UTC(2026, 10, 25, hour + 5, minute, 0);
  }
  function phxNov25(hour: number, minute: number): number {
    return Date.UTC(2026, 10, 25, hour + 7, minute, 0);
  }

  it("Kyle replay: Toronto 1:22 AM defers to 9:00 AM Toronto", () => {
    const d = firstTouchWindowDecision(torNov25(1, 22), TOR);
    expect(d).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 10, 25, 14, 0) });
  });

  it("Joanne replay: Eastern 10:34 PM defers to 9:00 AM Eastern next day", () => {
    const d = firstTouchWindowDecision(etNov25(22, 34), ET);
    expect(d).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 10, 26, 14, 0) });
  });

  it("a 2 PM local lead sends now", () => {
    expect(firstTouchWindowDecision(torNov25(14, 0), TOR)).toEqual({ allowed: true });
    expect(firstTouchWindowDecision(etNov25(14, 0), ET)).toEqual({ allowed: true });
  });

  it("boundaries: 9:00 AM is inside, 8:00 PM is outside, 8:59 AM defers to 9:00", () => {
    expect(firstTouchWindowDecision(torNov25(9, 0), TOR)).toEqual({ allowed: true });
    expect(firstTouchWindowDecision(torNov25(20, 0), TOR)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 26, 14, 0)
    });
    expect(firstTouchWindowDecision(torNov25(8, 59), TOR)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 25, 14, 0)
    });
  });

  it("a stricter step window wins: the default does not apply inside 9-8", () => {
    // A step window fully inside 9-8 (10:00-16:00) governs on its own, so
    // the default returns allowed even at 1:22 AM; the step's own gate
    // still defers per its window.
    const d = firstTouchWindowDecision(torNov25(1, 22), TOR, { start: "10:00", end: "16:00" });
    expect(d).toEqual({ allowed: true });
  });

  it("a looser step window is narrowed for the first touch only", () => {
    // Joanne's flow quietHours (08:30-22:00) would allow 9 PM and 10:34 PM;
    // the 9-8 default narrows it, deferring both to 9:00 AM.
    const loose = { start: "08:30", end: "22:00" };
    expect(firstTouchWindowDecision(etNov25(21, 0), ET, loose)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 26, 14, 0)
    });
    expect(firstTouchWindowDecision(etNov25(22, 34), ET, loose)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 26, 14, 0)
    });
    // Inside 9-8 the looser window does not bind either.
    expect(firstTouchWindowDecision(etNov25(14, 0), ET, loose)).toEqual({ allowed: true });
  });

  it("fails closed on an unresolvable zone, matching the contact gates", () => {
    // Main's #2393 test pinned fail-open here, but this PR fails closed on
    // an unresolvable zone (the #2261 rule the contact clock carries): a
    // first text must not go out at an unknown local time. The default 9-8
    // decision delegates to timeWindowDecision, which defers one hour with
    // unresolvedZone set, the same way smsQuietDecision does.
    expect(firstTouchWindowDecision(torNov25(1, 22), "Not/AZone")).toEqual({
      allowed: false,
      resumeAtMs: torNov25(1, 22) + UNRESOLVED_ZONE_DEFER_MS,
      unresolvedZone: true
    });
  });

  it("a malformed step window falls back to the default, it does not disable it", () => {
    const d = firstTouchWindowDecision(torNov25(1, 22), TOR, { start: "25:00", end: "20:00" });
    expect(d).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 10, 25, 14, 0) });
  });

  it("a malformed end falls back to the default", () => {
    const d = firstTouchWindowDecision(torNov25(1, 22), TOR, { start: "10:00", end: "25:00" });
    expect(d).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 10, 25, 14, 0) });
  });

  it("an overnight step window with no 9-8 overlap governs on its own", () => {
    // 8 PM-9 AM touches 9-8 at both boundaries but never overlaps it, so
    // the tenant's window governs: 1:22 AM is inside it and sends, 2 PM
    // resumes at its 8 PM open instead of 9 AM.
    const overnight = { start: "20:00", end: "09:00" };
    expect(firstTouchWindowDecision(torNov25(1, 22), TOR, overnight)).toEqual({ allowed: true });
    expect(firstTouchWindowDecision(torNov25(14, 0), TOR, overnight)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 26, 1, 0)
    });
  });

  it("a step window ending after 8 PM is narrowed for the first touch only", () => {
    // 10:00-22:00 starts inside 9-8 but ends after it, so the default
    // narrows it to the intersection. The resume is the later open
    // (10 AM), not 9 AM: at 9 AM the step window is still closed, so a
    // 9 AM resume would be pushed straight back to 10 AM by the step's
    // own gate.
    const d = firstTouchWindowDecision(torNov25(1, 22), TOR, { start: "10:00", end: "22:00" });
    expect(d).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 10, 25, 15, 0) });
  });

  it("a disjoint step window governs: 8:30-10 PM sends at 9 PM, parks to 8:30 PM at 2 PM", () => {
    const evening = { start: "20:30", end: "22:00" };
    // Inside the tenant's window the first touch sends, even though the
    // 9-8 default is closed.
    expect(firstTouchWindowDecision(torNov25(21, 0), TOR, evening)).toEqual({ allowed: true });
    // Outside it the run resumes at the step window's open, not 9 AM.
    expect(firstTouchWindowDecision(torNov25(14, 0), TOR, evening)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 26, 1, 30)
    });
    // At the window's close the next open is tomorrow evening.
    expect(firstTouchWindowDecision(torNov25(22, 0), TOR, evening)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 27, 1, 30)
    });
  });

  it("an overnight disjoint step window governs: 10 PM-6 AM sends at 11 PM and 5 AM", () => {
    const overnight = { start: "22:00", end: "06:00" };
    expect(firstTouchWindowDecision(torNov25(23, 0), TOR, overnight)).toEqual({ allowed: true });
    // 5 AM next day is still inside the overnight window.
    expect(firstTouchWindowDecision(Date.UTC(2026, 10, 26, 10, 0), TOR, overnight)).toEqual({
      allowed: true
    });
    // Outside it the run resumes at the window's 10 PM open, not 9 AM.
    expect(firstTouchWindowDecision(torNov25(14, 0), TOR, overnight)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 26, 3, 0)
    });
    expect(firstTouchWindowDecision(torNov25(7, 0), TOR, overnight)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 26, 3, 0)
    });
  });

  it("a resume the step window would push back falls through to the step window", () => {
    // 6-10 PM overlaps 9-8, so the default narrows it, but the default's
    // 9 AM resume falls outside the step window: the run resumes at the
    // step window's open (6 PM next day), not 9 AM.
    expect(firstTouchWindowDecision(torNov25(21, 0), TOR, { start: "18:00", end: "22:00" })).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 26, 23, 0)
    });
  });

  it("a zero-length step window falls back to the default", () => {
    const d = firstTouchWindowDecision(torNov25(1, 22), TOR, { start: "10:00", end: "10:00" });
    expect(d).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 10, 25, 14, 0) });
  });

  it("a step window in a different zone than the lead is read in its own zone: 8:30-10 PM Phoenix, lead Eastern, 10:30 PM Eastern sends", () => {
    // 10:30 PM Eastern is 8:30 PM Phoenix, inside the tenant's window, so
    // the step window governs on its own. Read in the lead zone the same
    // HH:MM would be outside it (10:30 PM is past 10 PM) and park the run
    // to tomorrow 8:30 PM Eastern, then the step's own gate would push it
    // back to 8:30 PM Phoenix: the ping-pong this fix ends.
    const d = firstTouchWindowDecision(
      etNov25(22, 30),
      ET,
      { start: "20:30", end: "22:00" },
      PHX
    );
    expect(d).toEqual({ allowed: true });
  });

  it("a step window in a different zone resumes at its own open, not the lead zone's reading", () => {
    // 2 PM Eastern is noon Phoenix, outside 8:30-10 PM Phoenix. The run
    // resumes at the step window's open (8:30 PM Phoenix = 10:30 PM
    // Eastern), not at 8:30 PM Eastern as a lead-zone reading would say.
    const d = firstTouchWindowDecision(
      etNov25(14, 0),
      ET,
      { start: "20:30", end: "22:00" },
      PHX
    );
    expect(d).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 10, 26, 3, 30) });
  });

  it("a looser step window in a different zone resumes at its own open after the default", () => {
    // 9 PM Eastern is 7 PM Phoenix, inside the tenant's 8:30 AM-10 PM
    // window but outside the lead's 9-8, so the default narrows it. The
    // default's 9 AM Eastern resume falls outside the step window (7 AM
    // Phoenix), so the run resumes at the step window's open (8:30 AM
    // Phoenix = 10:30 AM Eastern), not 9 AM Eastern.
    const d = firstTouchWindowDecision(
      etNov25(21, 0),
      ET,
      { start: "08:30", end: "22:00" },
      PHX
    );
    expect(d).toEqual({ allowed: false, resumeAtMs: Date.UTC(2026, 10, 26, 15, 30) });
  });

  it("a step window fully inside 9-8 by instant still governs on its own", () => {
    // 10 AM-4 PM Phoenix is noon-6 PM Eastern, fully inside the lead's
    // 9-8, so the default returns allowed even at 1:22 AM Eastern; the
    // step's own gate still defers per its window.
    const d = firstTouchWindowDecision(
      etNov25(1, 22),
      ET,
      { start: "10:00", end: "16:00" },
      PHX
    );
    expect(d).toEqual({ allowed: true });
  });

  it("an unresolvable step window zone fails open", () => {
    // A zone the step window cannot be read in lets the send proceed; the
    // step's own gate still applies, and it fails open the same way.
    const d = firstTouchWindowDecision(
      etNov25(21, 0),
      ET,
      { start: "20:30", end: "22:00" },
      "Not/AZone"
    );
    expect(d).toEqual({ allowed: true });
  });

  it("an unresolvable lead zone fails open even with a readable step window zone", () => {
    // The step window reads fine in Phoenix, but the 9-8 default cannot
    // be read in the lead zone, so the decision lets the send proceed;
    // the step's own gate still applies.
    const d = firstTouchWindowDecision(
      etNov25(21, 0),
      "Not/AZone",
      { start: "20:30", end: "22:00" },
      PHX
    );
    expect(d).toEqual({ allowed: true });
  });

  // Nov 23, 2026 is a Monday and Nov 28 a Saturday (Nov 25 is a
  // Wednesday), so the weekday/weekend list below applies on those days.
  function torNov23(hour: number, minute: number): number {
    return Date.UTC(2026, 10, 23, hour + 5, minute, 0);
  }
  function torNov24(hour: number, minute: number): number {
    return Date.UTC(2026, 10, 24, hour + 5, minute, 0);
  }
  function torNov28(hour: number, minute: number): number {
    return Date.UTC(2026, 10, 28, hour + 5, minute, 0);
  }

  it("a windows list governs the first touch when the legacy pair differs", () => {
    // Legacy 8-9 AM, list weekdays 5-8 PM. Monday 5:30 PM is inside the
    // list (and inside 9-8), so the first touch proceeds. Reading only
    // the legacy pair would park it to Tuesday 8 AM, where the step's own
    // gate parks it back to Tuesday 5 PM, and the first touch parks it to
    // Wednesday 8 AM: the gates defer past each other forever.
    const list = {
      start: "08:00",
      end: "09:00",
      windows: [{ start: "17:00", end: "20:00", daysOfWeek: [1, 2, 3, 4, 5] }]
    };
    expect(firstTouchWindowDecision(torNov23(17, 30), TOR, list)).toEqual({ allowed: true });
  });

  it("a windows list disjoint from 9-8 governs on its own", () => {
    // Legacy 5-8 PM sits inside 9-8, but the list is weekdays 9-10 PM.
    // Monday 2 PM is outside the list: resume at the list's 9 PM open,
    // not "allowed" as the legacy pair alone would say. Monday 9:30 PM
    // is inside the list: the first touch proceeds.
    const evenings = {
      start: "17:00",
      end: "20:00",
      windows: [{ start: "21:00", end: "22:00", daysOfWeek: [1, 2, 3, 4, 5] }]
    };
    expect(firstTouchWindowDecision(torNov23(14, 0), TOR, evenings)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 24, 2, 0)
    });
    expect(firstTouchWindowDecision(torNov23(21, 30), TOR, evenings)).toEqual({ allowed: true });
  });

  it("a mixed windows list is narrowed against the list, not the legacy pair", () => {
    // Legacy 6-10 PM, list weekdays 8-9 AM and 5-6 PM. Monday 8:30 AM:
    // the 9-8 default defers to 9 AM, and 9 AM falls outside the list, so
    // the run resumes at the list's next open (5 PM), not at the legacy
    // pair's 6 PM open (outside the list, where the step gate would park
    // it to Tuesday 8 AM and loop).
    const mixed = {
      start: "18:00",
      end: "21:00",
      windows: [
        { start: "08:00", end: "09:00", daysOfWeek: [1, 2, 3, 4, 5] },
        { start: "17:00", end: "18:00", daysOfWeek: [1, 2, 3, 4, 5] }
      ]
    };
    expect(firstTouchWindowDecision(torNov23(8, 30), TOR, mixed)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 23, 22, 0)
    });
  });

  it("an empty or malformed windows list fails open to the 9-8 default", () => {
    // No valid entry: no step window, so only the 9-8 default governs.
    // Reading only the legacy pair would return allowed at 1:22 AM.
    const empty = { start: "17:00", end: "20:00", windows: [] };
    expect(firstTouchWindowDecision(torNov23(1, 22), TOR, empty)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 23, 14, 0)
    });
    const malformed = {
      start: "17:00",
      end: "20:00",
      windows: [{ start: "25:00", end: "26:00" }]
    };
    expect(firstTouchWindowDecision(torNov23(1, 22), TOR, malformed)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 23, 14, 0)
    });
  });

  it("the canonical list: weekdays 5-8 PM, weekends 10 AM-6 PM", () => {
    // Both list entries sit inside 9-8, so the first touch stands aside
    // and the step's own gate enforces the list: Saturday 11 AM (inside
    // the weekend list) and Saturday 7 PM (outside it) both proceed past
    // the first-touch gate.
    const canonical = {
      start: "17:00",
      end: "20:00",
      windows: [
        { start: "17:00", end: "20:00", daysOfWeek: [1, 2, 3, 4, 5] },
        { start: "10:00", end: "18:00", daysOfWeek: [0, 6] }
      ]
    };
    expect(firstTouchWindowDecision(torNov28(11, 0), TOR, canonical)).toEqual({ allowed: true });
    expect(firstTouchWindowDecision(torNov28(19, 0), TOR, canonical)).toEqual({ allowed: true });
  });

  it("a single listed day overnight window past 9 AM meets 9-8 in its morning tail", () => {
    // Single entry Monday 11 PM-10 AM. The morning tail sits on Monday
    // itself (timeWindowDecision opens 00:00-10:00 on the listed day),
    // so the 9-10 AM tail meets 9-8: Monday 8 AM is inside the step
    // window but outside 9-8, so the first touch defers to 9 AM, when
    // both are open; Monday 9:30 AM is inside both, so it sends; and
    // Monday 11:30 PM defers to next Monday 9 AM, the next instant
    // inside both gates.
    const overnight = {
      start: "23:00",
      end: "10:00",
      windows: [{ start: "23:00", end: "10:00", daysOfWeek: [1] }]
    };
    expect(firstTouchWindowDecision(torNov23(8, 0), TOR, overnight)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 23, 14, 0)
    });
    expect(firstTouchWindowDecision(torNov23(9, 30), TOR, overnight)).toEqual({ allowed: true });
    expect(firstTouchWindowDecision(torNov23(23, 30), TOR, overnight)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 30, 14, 0)
    });
  });

  it("a mixed list whose next open after 9 AM sits outside 9-8 resumes inside both gates", () => {
    // Weekday evenings are Monday 5-8 PM; every other day the list opens
    // at 8 PM, outside 9-8. Tuesday 9 PM: the step is open (Tuesday
    // 8-10 PM) but 9-8 is closed, so the run defers. The resume must be
    // the next instant inside both gates (Monday 5 PM), not the step's
    // next open (Wednesday 8 PM, where 9-8 would defer it again).
    const mixed = {
      start: "17:00",
      end: "20:00",
      windows: [
        { start: "17:00", end: "20:00", daysOfWeek: [1] },
        { start: "20:00", end: "22:00", daysOfWeek: [0, 2, 3, 4, 5, 6] }
      ]
    };
    expect(firstTouchWindowDecision(torNov24(21, 0), TOR, mixed)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 30, 22, 0)
    });
  });

  it("an overnight entry whose evening piece overlaps 9-8 resumes at its next open inside 9-8", () => {
    // Monday 7 PM-1 AM: the evening piece (7-8 PM) overlaps 9-8 on
    // Monday itself, so the entry genuinely overlaps. Monday 9 PM: the
    // step is open but 9-8 is closed, so the run defers to the next
    // Monday 7 PM, the next instant inside both gates.
    const evening = {
      start: "19:00",
      end: "01:00",
      windows: [{ start: "19:00", end: "01:00", daysOfWeek: [1] }]
    };
    expect(firstTouchWindowDecision(torNov23(21, 0), TOR, evening)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 11, 1, 0, 0)
    });
  });

  it("an overnight entry with no day restriction meets 9-8 in its tail", () => {
    // Monday 11 PM-10 AM every day: the 9-10 AM tail counts because the
    // entry covers every day, so the run defers to 9 AM, when both the
    // step and 9-8 are open.
    const everyDay = {
      start: "23:00",
      end: "10:00",
      windows: [{ start: "23:00", end: "10:00" }]
    };
    expect(firstTouchWindowDecision(torNov23(23, 30), TOR, everyDay)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 24, 14, 0)
    });
  });

  it("an overnight entry on consecutive days meets 9-8 in its tail", () => {
    // Monday and Tuesday 11 PM-10 AM: the tail lands on Tuesday, a
    // listed day, so the entry genuinely overlaps and the run defers to
    // Tuesday 9 AM, when both the step and 9-8 are open.
    const consecutive = {
      start: "23:00",
      end: "10:00",
      windows: [{ start: "23:00", end: "10:00", daysOfWeek: [1, 2] }]
    };
    expect(firstTouchWindowDecision(torNov23(23, 30), TOR, consecutive)).toEqual({
      allowed: false,
      resumeAtMs: Date.UTC(2026, 10, 24, 14, 0)
    });
  });

  it("an overnight entry ending before 9 AM never meets 9-8", () => {
    // Monday 10 PM-2 AM: neither the evening piece (10 PM-midnight)
    // nor the tail (midnight-2 AM) reaches 9-8, so the entry governs on
    // its own and Monday 11:30 PM sends.
    const night = {
      start: "22:00",
      end: "02:00",
      windows: [{ start: "22:00", end: "02:00", daysOfWeek: [1] }]
    };
    expect(firstTouchWindowDecision(torNov23(23, 30), TOR, night)).toEqual({ allowed: true });
  });

  it("an unresolvable step window zone fails open with a windows list", () => {
    // A zone the list cannot be read in lets the send proceed; the step's
    // own gate still applies, and it fails open the same way.
    const d = firstTouchWindowDecision(
      etNov25(21, 0),
      ET,
      {
        start: "17:00",
        end: "20:00",
        windows: [{ start: "17:00", end: "20:00", daysOfWeek: [1, 2, 3, 4, 5] }]
      },
      "Not/AZone"
    );
    expect(d).toEqual({ allowed: true });
  });
});

describe("dailyWindowsOverlap", () => {
  it("overlapping daytime windows overlap", () => {
    expect(dailyWindowsOverlap(540, 1200, 510, 1320)).toBe(true);
    expect(dailyWindowsOverlap(540, 1200, 600, 700)).toBe(true);
  });

  it("disjoint daytime windows do not overlap", () => {
    expect(dailyWindowsOverlap(540, 1200, 1230, 1320)).toBe(false);
    expect(dailyWindowsOverlap(1230, 1320, 540, 1200)).toBe(false);
  });

  it("windows that only touch at a boundary do not overlap", () => {
    expect(dailyWindowsOverlap(1200, 540, 540, 1200)).toBe(false);
    expect(dailyWindowsOverlap(540, 1200, 1200, 1320)).toBe(false);
  });

  it("overnight windows overlap where their spans meet", () => {
    expect(dailyWindowsOverlap(1320, 360, 0, 600)).toBe(true);
    expect(dailyWindowsOverlap(540, 1200, 1140, 600)).toBe(true);
    expect(dailyWindowsOverlap(1200, 360, 540, 1200)).toBe(false);
  });

  it("a zero-length window overlaps nothing", () => {
    expect(dailyWindowsOverlap(600, 600, 540, 1200)).toBe(false);
    expect(dailyWindowsOverlap(540, 1200, 600, 600)).toBe(false);
  });
});

describe("disjoint step window: the two-hop sequence terminates in a send", () => {
  const TOR = "America/Toronto";
  function torNov23(hour: number, minute: number): number {
    return Date.UTC(2026, 10, 23, hour + 5, minute, 0);
  }
  function torNov24(hour: number, minute: number): number {
    return Date.UTC(2026, 10, 24, hour + 5, minute, 0);
  }
  function torNov25(hour: number, minute: number): number {
    return Date.UTC(2026, 10, 25, hour + 5, minute, 0);
  }

  type Hop = { gate: "step" | "first-touch"; resumeAtMs: number };

  /**
   * Simulate the worker's two-gate sequence for one send_sms step: the
   * step's own quiet-hours gate first, then the first-touch gate. Each hop
   * advances `now` to the deferring gate's resume; the run sends when both
   * gates allow. Bounded so a looping pair of windows fails the test
   * (sentAtMs null) instead of hanging it.
   */
  function simulateSmsFirstTouch(
    startMs: number,
    quietHours: { noSendAfter: string; resumeAt: string },
    maxHops = 6
  ): { hops: Hop[]; sentAtMs: number | null } {
    const stepWindow = { start: quietHours.resumeAt, end: quietHours.noSendAfter };
    let now = startMs;
    const hops: Hop[] = [];
    for (let i = 0; i < maxHops; i++) {
      const step = smsQuietDecision(now, {
        timezone: TOR,
        noSendAfter: quietHours.noSendAfter,
        resumeAt: quietHours.resumeAt
      });
      if (!step.allowed) {
        hops.push({ gate: "step", resumeAtMs: step.resumeAtMs });
        now = step.resumeAtMs;
        continue;
      }
      const first = firstTouchWindowDecision(now, TOR, stepWindow);
      if (!first.allowed) {
        hops.push({ gate: "first-touch", resumeAtMs: first.resumeAtMs });
        now = first.resumeAtMs;
        continue;
      }
      return { hops, sentAtMs: now };
    }
    return { hops, sentAtMs: null };
  }

  /**
   * Same sequence for a place_ai_call step with a callWindow, which may
   * carry a `windows` list: the step's own gate enforces the list and the
   * first-touch gate must read the same effective set.
   */
  function simulateCallFirstTouch(
    startMs: number,
    callWindow: {
      start: string;
      end: string;
      windows?: { start: string; end: string; daysOfWeek?: number[] }[];
    },
    maxHops = 6
  ): { hops: Hop[]; sentAtMs: number | null } {
    let now = startMs;
    const hops: Hop[] = [];
    for (let i = 0; i < maxHops; i++) {
      const step = timeWindowDecision(now, { timezone: TOR, ...callWindow });
      if (!step.allowed) {
        hops.push({ gate: "step", resumeAtMs: step.resumeAtMs });
        now = step.resumeAtMs;
        continue;
      }
      const first = firstTouchWindowDecision(now, TOR, callWindow);
      if (!first.allowed) {
        hops.push({ gate: "first-touch", resumeAtMs: first.resumeAtMs });
        now = first.resumeAtMs;
        continue;
      }
      return { hops, sentAtMs: now };
    }
    return { hops, sentAtMs: null };
  }

  it("evening window 8:30-10 PM: 2 PM parks to 8:30 PM, then sends", () => {
    const { hops, sentAtMs } = simulateSmsFirstTouch(torNov25(14, 0), {
      noSendAfter: "22:00",
      resumeAt: "20:30"
    });
    expect(hops).toEqual([{ gate: "step", resumeAtMs: Date.UTC(2026, 10, 26, 1, 30) }]);
    expect(sentAtMs).toBe(Date.UTC(2026, 10, 26, 1, 30));
  });

  it("overnight window 10 PM-6 AM: 2 PM parks to 10 PM, then sends", () => {
    const { hops, sentAtMs } = simulateSmsFirstTouch(torNov25(14, 0), {
      noSendAfter: "06:00",
      resumeAt: "22:00"
    });
    expect(hops).toEqual([{ gate: "step", resumeAtMs: Date.UTC(2026, 10, 26, 3, 0) }]);
    expect(sentAtMs).toBe(Date.UTC(2026, 10, 26, 3, 0));
  });

  it("overlapping call window 6-10 PM at 9 PM: one first-touch hop to 6 PM next day, then sends", () => {
    const { hops, sentAtMs } = simulateCallFirstTouch(torNov25(21, 0), {
      start: "18:00",
      end: "22:00"
    });
    // The first-touch resume is the step window's open, not 9 AM: a 9 AM
    // resume would be pushed straight back to 6 PM by the step's own gate.
    expect(hops).toEqual([{ gate: "first-touch", resumeAtMs: Date.UTC(2026, 10, 26, 23, 0) }]);
    expect(sentAtMs).toBe(Date.UTC(2026, 10, 26, 23, 0));
  });

  it("windows list with a morning legacy pair: 5:30 PM Wednesday sends instead of looping", () => {
    // Legacy 8-9 AM, list weekdays 5-8 PM. Reading only the legacy pair,
    // the first touch parks the run to Thursday 8 AM, where the step's
    // own gate parks it back to Thursday 5 PM, and the first touch parks
    // it to Friday 8 AM: the gates defer past each other forever (the
    // simulation exhausts its hops without sending). Reading the list,
    // the first touch stands aside at 5:30 PM Wednesday and the call goes
    // out with no hop at all.
    const { hops, sentAtMs } = simulateCallFirstTouch(torNov25(17, 30), {
      start: "08:00",
      end: "09:00",
      windows: [{ start: "17:00", end: "20:00", daysOfWeek: [1, 2, 3, 4, 5] }]
    });
    expect(hops).toEqual([]);
    expect(sentAtMs).toBe(Date.UTC(2026, 10, 25, 22, 30));
  });

  it("overnight entry with a covered 9-8 overlap in its tail: Monday 11:30 PM defers to Monday 9 AM", () => {
    // Single entry Monday 11 PM-10 AM. The morning tail sits on Monday
    // itself, so the 9-10 AM tail meets 9-8: the call does not go out
    // at 11:30 PM Monday. It defers once, to next Monday 9 AM, when
    // both the step and 9-8 are open, and sends there.
    const { hops, sentAtMs } = simulateCallFirstTouch(torNov23(23, 30), {
      start: "23:00",
      end: "10:00",
      windows: [{ start: "23:00", end: "10:00", daysOfWeek: [1] }]
    });
    expect(hops).toEqual([{ gate: "first-touch", resumeAtMs: Date.UTC(2026, 10, 30, 14, 0) }]);
    expect(sentAtMs).toBe(Date.UTC(2026, 10, 30, 14, 0));
  });

  it("mixed list with 8 PM opens: one first-touch hop to Monday 5 PM, then sends", () => {
    // Weekday evenings are Monday 5-8 PM; every other day the list opens
    // at 8 PM, outside 9-8. Tuesday 9 PM: the step is open (Tuesday
    // 8-10 PM) but 9-8 is closed, so the run defers once, to the next
    // instant inside both gates (Monday 5 PM), and sends there. Before
    // the fix the resume was the step's next open (Wednesday 8 PM,
    // outside 9-8), so the run hopped day by day without sending.
    const { hops, sentAtMs } = simulateCallFirstTouch(torNov24(21, 0), {
      start: "17:00",
      end: "20:00",
      windows: [
        { start: "17:00", end: "20:00", daysOfWeek: [1] },
        { start: "20:00", end: "22:00", daysOfWeek: [0, 2, 3, 4, 5, 6] }
      ]
    });
    expect(hops).toEqual([{ gate: "first-touch", resumeAtMs: Date.UTC(2026, 10, 30, 22, 0) }]);
    expect(sentAtMs).toBe(Date.UTC(2026, 10, 30, 22, 0));
  });

  it("overlapping window 8:30 AM-10 PM at 9 PM: one first-touch hop to 9 AM, then sends", () => {
    const { hops, sentAtMs } = simulateSmsFirstTouch(torNov25(21, 0), {
      noSendAfter: "22:00",
      resumeAt: "08:30"
    });
    expect(hops).toEqual([{ gate: "first-touch", resumeAtMs: Date.UTC(2026, 10, 26, 14, 0) }]);
    expect(sentAtMs).toBe(Date.UTC(2026, 10, 26, 14, 0));
  });
});

describe("step zone different from the lead zone: the two-hop sequence terminates in a send", () => {
  // Nov 25, 2026: Eastern is EST (UTC-5), Phoenix never observes DST
  // (UTC-7), so a Phoenix wall time is two hours behind Eastern. The step
  // window is authored in the business zone (Phoenix) while the lead is in
  // Eastern: the step's own gate reads the window in Phoenix, the 9-8
  // default reads in Eastern, and the first-touch decision must compare by
  // instant, not by wall-clock coincidence.
  const ET = "America/New_York";
  const PHX = "America/Phoenix";
  function etNov25(hour: number, minute: number): number {
    return Date.UTC(2026, 10, 25, hour + 5, minute, 0);
  }

  type Hop = { gate: "step" | "first-touch"; resumeAtMs: number };

  /**
   * Same two-gate sequence as the same-zone simulation above, but the
   * step's own quiet-hours gate reads the window in the step zone
   * (Phoenix) while the 9-8 default reads in the lead zone (Eastern).
   * The first-touch decision takes the step window's resolved zone, so a
   * resume lands when both windows are open.
   */
  function simulateSmsFirstTouchCrossZone(
    startMs: number,
    quietHours: { noSendAfter: string; resumeAt: string },
    maxHops = 6
  ): { hops: Hop[]; sentAtMs: number | null } {
    const stepWindow = { start: quietHours.resumeAt, end: quietHours.noSendAfter };
    let now = startMs;
    const hops: Hop[] = [];
    for (let i = 0; i < maxHops; i++) {
      const step = smsQuietDecision(now, {
        timezone: PHX,
        noSendAfter: quietHours.noSendAfter,
        resumeAt: quietHours.resumeAt
      });
      if (!step.allowed) {
        hops.push({ gate: "step", resumeAtMs: step.resumeAtMs });
        now = step.resumeAtMs;
        continue;
      }
      const first = firstTouchWindowDecision(now, ET, stepWindow, PHX);
      if (!first.allowed) {
        hops.push({ gate: "first-touch", resumeAtMs: first.resumeAtMs });
        now = first.resumeAtMs;
        continue;
      }
      return { hops, sentAtMs: now };
    }
    return { hops, sentAtMs: null };
  }

  /**
   * Same sequence for a place_ai_call step with a callWindow: the step's
   * own window check and the first-touch step window both read in the
   * step zone (resolveCallWindowZone), the 9-8 default in the lead zone.
   */
  function simulateCallFirstTouchCrossZone(
    startMs: number,
    callWindow: { start: string; end: string },
    maxHops = 6
  ): { hops: Hop[]; sentAtMs: number | null } {
    let now = startMs;
    const hops: Hop[] = [];
    for (let i = 0; i < maxHops; i++) {
      const step = timeWindowDecision(now, { timezone: PHX, ...callWindow });
      if (!step.allowed) {
        hops.push({ gate: "step", resumeAtMs: step.resumeAtMs });
        now = step.resumeAtMs;
        continue;
      }
      const first = firstTouchWindowDecision(now, ET, callWindow, PHX);
      if (!first.allowed) {
        hops.push({ gate: "first-touch", resumeAtMs: first.resumeAtMs });
        now = first.resumeAtMs;
        continue;
      }
      return { hops, sentAtMs: now };
    }
    return { hops, sentAtMs: null };
  }

  it("sms evening window 8:30-10 PM Phoenix, lead Eastern: 9 PM Eastern parks to 8:30 PM Phoenix, then sends", () => {
    // 9 PM Eastern is 7 PM Phoenix, outside the tenant's window, so the
    // step gate parks to 8:30 PM Phoenix (10:30 PM Eastern). There the
    // step window governs on its own and the send lands: one hop.
    const { hops, sentAtMs } = simulateSmsFirstTouchCrossZone(etNov25(21, 0), {
      noSendAfter: "22:00",
      resumeAt: "20:30"
    });
    expect(hops).toEqual([{ gate: "step", resumeAtMs: Date.UTC(2026, 10, 26, 3, 30) }]);
    expect(sentAtMs).toBe(Date.UTC(2026, 10, 26, 3, 30));
    expect(hops.length).toBeLessThanOrEqual(2);
  });

  it("call evening window 8:30-10 PM Phoenix, lead Eastern: 9 PM Eastern parks to 8:30 PM Phoenix, then sends", () => {
    const { hops, sentAtMs } = simulateCallFirstTouchCrossZone(etNov25(21, 0), {
      start: "20:30",
      end: "22:00"
    });
    expect(hops).toEqual([{ gate: "step", resumeAtMs: Date.UTC(2026, 10, 26, 3, 30) }]);
    expect(sentAtMs).toBe(Date.UTC(2026, 10, 26, 3, 30));
    expect(hops.length).toBeLessThanOrEqual(2);
  });

  it("sms looser window 8:30 AM-10 PM Phoenix, lead Eastern: one first-touch hop to 8:30 AM Phoenix, then sends", () => {
    // 9 PM Eastern is 7 PM Phoenix, inside the tenant's window but
    // outside the lead's 9-8, so the first-touch gate defers. Its resume
    // is the step window's own open (8:30 AM Phoenix = 10:30 AM Eastern),
    // not the default's 9 AM Eastern, which the step's own gate would
    // push straight back.
    const { hops, sentAtMs } = simulateSmsFirstTouchCrossZone(etNov25(21, 0), {
      noSendAfter: "22:00",
      resumeAt: "08:30"
    });
    expect(hops).toEqual([{ gate: "first-touch", resumeAtMs: Date.UTC(2026, 10, 26, 15, 30) }]);
    expect(sentAtMs).toBe(Date.UTC(2026, 10, 26, 15, 30));
    expect(hops.length).toBeLessThanOrEqual(2);
  });

  it("call looser window 8:30 AM-10 PM Phoenix, lead Eastern: one first-touch hop to 8:30 AM Phoenix, then sends", () => {
    const { hops, sentAtMs } = simulateCallFirstTouchCrossZone(etNov25(21, 0), {
      start: "08:30",
      end: "22:00"
    });
    expect(hops).toEqual([{ gate: "first-touch", resumeAtMs: Date.UTC(2026, 10, 26, 15, 30) }]);
    expect(sentAtMs).toBe(Date.UTC(2026, 10, 26, 15, 30));
    expect(hops.length).toBeLessThanOrEqual(2);
  });
});
