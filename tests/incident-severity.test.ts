import { describe, expect, it } from "vitest";
import {
  INCIDENT_STREAK_WINDOW_MS,
  INCIDENT_UNCLEARED_ESCALATION_MS,
  nextIncidentStreak,
  openWarningShouldEscalate,
  severityForStreak
} from "../supabase/functions/_shared/incident_severity";

const NOW = Date.parse("2026-11-12T16:00:00.000Z");

describe("incident severity", () => {
  it("warns for the first two incidents and errors from the third", () => {
    expect(severityForStreak(0)).toBe("warn");
    expect(severityForStreak(1)).toBe("warn");
    expect(severityForStreak(2)).toBe("warn");
    expect(severityForStreak(3)).toBe("error");
    expect(severityForStreak(4)).toBe("error");
  });

  it("continues a streak inside 24 hours and resets after it", () => {
    const inside = new Date(NOW - INCIDENT_STREAK_WINDOW_MS).toISOString();
    const outside = new Date(NOW - INCIDENT_STREAK_WINDOW_MS - 1).toISOString();
    expect(
      nextIncidentStreak({ nowMs: NOW, previousOpenedAt: null, previousStreak: 2 })
    ).toBe(1);
    expect(
      nextIncidentStreak({ nowMs: NOW, previousOpenedAt: "", previousStreak: 2 })
    ).toBe(1);
    expect(
      nextIncidentStreak({ nowMs: NOW, previousOpenedAt: "nope", previousStreak: 2 })
    ).toBe(1);
    expect(
      nextIncidentStreak({ nowMs: NOW, previousOpenedAt: outside, previousStreak: 5 })
    ).toBe(1);
    expect(
      nextIncidentStreak({ nowMs: NOW, previousOpenedAt: inside, previousStreak: null })
    ).toBe(2);
    expect(
      nextIncidentStreak({ nowMs: NOW, previousOpenedAt: inside, previousStreak: Number.NaN })
    ).toBe(2);
    expect(
      nextIncidentStreak({
        nowMs: NOW,
        previousOpenedAt: inside,
        previousStreak: Number.POSITIVE_INFINITY
      })
    ).toBe(2);
    expect(
      nextIncidentStreak({ nowMs: NOW, previousOpenedAt: inside, previousStreak: 0 })
    ).toBe(2);
    expect(
      nextIncidentStreak({ nowMs: NOW, previousOpenedAt: inside, previousStreak: 2 })
    ).toBe(3);
  });

  it("escalates only an open warning that has lasted 2 hours", () => {
    const atTwoHours = new Date(NOW - INCIDENT_UNCLEARED_ESCALATION_MS).toISOString();
    const younger = new Date(NOW - INCIDENT_UNCLEARED_ESCALATION_MS + 1).toISOString();
    expect(openWarningShouldEscalate({ nowMs: NOW, level: "error", openedAt: atTwoHours })).toBe(
      false
    );
    expect(openWarningShouldEscalate({ nowMs: NOW, level: null, openedAt: atTwoHours })).toBe(
      false
    );
    expect(openWarningShouldEscalate({ nowMs: NOW, level: "info", openedAt: atTwoHours })).toBe(
      false
    );
    expect(openWarningShouldEscalate({ nowMs: NOW, level: "warn", openedAt: null })).toBe(false);
    expect(openWarningShouldEscalate({ nowMs: NOW, level: "warn", openedAt: "" })).toBe(false);
    expect(openWarningShouldEscalate({ nowMs: NOW, level: "warn", openedAt: "nope" })).toBe(false);
    expect(openWarningShouldEscalate({ nowMs: NOW, level: "warn", openedAt: younger })).toBe(false);
    expect(openWarningShouldEscalate({ nowMs: NOW, level: "warn", openedAt: atTwoHours })).toBe(
      true
    );
  });
});
