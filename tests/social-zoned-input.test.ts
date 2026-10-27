/**
 * Datetime-local values for the Marketing reschedule picker.
 *
 * The control shows wall-clock digits in the business timezone. The browser
 * zone is not part of the conversion: a Phoenix business stays at 8:00 even
 * when the operator's laptop is on UTC.
 */
import { describe, expect, it } from "vitest";
import {
  formatZonedDateTime,
  instantToZonedDatetimeLocal,
  zonedDatetimeLocalToIso
} from "@/lib/social/zoned-input";

const PHOENIX = "America/Phoenix";
const NEW_YORK = "America/New_York";
const KOLKATA = "Asia/Kolkata";

describe("instantToZonedDatetimeLocal", () => {
  it("renders the instant as business-zone digits a datetime-local input can hold", () => {
    expect(instantToZonedDatetimeLocal("2026-11-15T15:00:00.000Z", PHOENIX)).toBe(
      "2026-11-15T08:00"
    );
    expect(instantToZonedDatetimeLocal("2026-11-15T15:00:00.000Z", "UTC")).toBe(
      "2026-11-15T15:00"
    );
    expect(instantToZonedDatetimeLocal("2026-11-15T00:00:00.000Z", "UTC")).toBe(
      "2026-11-15T00:00"
    );
    expect(instantToZonedDatetimeLocal("2026-11-15T15:00:00.000Z", KOLKATA)).toBe(
      "2026-11-15T20:30"
    );
  });

  it("falls back to UTC for an unusable zone and to empty for an unparseable instant", () => {
    expect(instantToZonedDatetimeLocal("2026-11-15T15:00:00.000Z", "Not/AZone")).toBe(
      "2026-11-15T15:00"
    );
    expect(instantToZonedDatetimeLocal("not-a-time", PHOENIX)).toBe("");
  });
});

describe("zonedDatetimeLocalToIso", () => {
  it("turns business-zone digits back into the same instant, including a half-hour offset", () => {
    expect(zonedDatetimeLocalToIso("2026-11-15T08:00", PHOENIX)).toBe(
      "2026-11-15T15:00:00.000Z"
    );
    expect(zonedDatetimeLocalToIso("2026-11-15T15:00", "UTC")).toBe(
      "2026-11-15T15:00:00.000Z"
    );
    expect(zonedDatetimeLocalToIso("2026-11-15T15:00:45", "UTC")).toBe(
      "2026-11-15T15:00:45.000Z"
    );
    expect(zonedDatetimeLocalToIso("2026-11-15T20:30", KOLKATA)).toBe(
      "2026-11-15T15:00:00.000Z"
    );
    expect(zonedDatetimeLocalToIso("2026-11-15T15:00", "Not/AZone")).toBe(
      "2026-11-15T15:00:00.000Z"
    );
  });

  it("keeps a repeated fall-back hour on that same wall clock", () => {
    const iso = zonedDatetimeLocalToIso("2026-11-01T01:30", NEW_YORK);
    expect(iso).not.toBeNull();
    expect(instantToZonedDatetimeLocal(iso as string, NEW_YORK)).toBe("2026-11-01T01:30");
  });

  it("rejects strings that are not a civil time, including a spring-forward gap", () => {
    expect(zonedDatetimeLocalToIso("", "UTC")).toBeNull();
    expect(zonedDatetimeLocalToIso("2026-11-15", "UTC")).toBeNull();
    expect(zonedDatetimeLocalToIso("2026-00-15T08:00", "UTC")).toBeNull();
    expect(zonedDatetimeLocalToIso("2026-13-15T08:00", "UTC")).toBeNull();
    expect(zonedDatetimeLocalToIso("2026-11-00T08:00", "UTC")).toBeNull();
    expect(zonedDatetimeLocalToIso("2026-11-32T08:00", "UTC")).toBeNull();
    expect(zonedDatetimeLocalToIso("2026-11-15T24:00", "UTC")).toBeNull();
    expect(zonedDatetimeLocalToIso("2026-11-15T08:60", "UTC")).toBeNull();
    expect(zonedDatetimeLocalToIso("2026-11-15T08:00:60", "UTC")).toBeNull();
    expect(zonedDatetimeLocalToIso("2026-02-31T08:00", "UTC")).toBeNull();
    expect(zonedDatetimeLocalToIso("2026-03-08T02:30", NEW_YORK)).toBeNull();
  });
});

describe("formatZonedDateTime", () => {
  it("prints the business zone for the row label and strips narrow spaces", () => {
    const phoenix = formatZonedDateTime("2026-11-15T15:00:00.000Z", PHOENIX, "en");
    expect(phoenix).toContain("Nov");
    expect(phoenix).toContain("15");
    expect(phoenix).toContain("2026");
    expect(phoenix).toContain("8:00");
    expect(phoenix).toMatch(/MST|GMT-7/);
    expect(phoenix).not.toMatch(/\u202f|\u00a0/);

    const utc = formatZonedDateTime("2026-11-15T15:00:00.000Z", "Not/AZone", "en");
    expect(utc).toContain("3:00");
    expect(formatZonedDateTime("2026-11-15T15:00:00.000Z", PHOENIX, "es")).not.toBe(phoenix);
    expect(formatZonedDateTime("not-a-time", PHOENIX, "en")).toBe("not-a-time");
  });
});
