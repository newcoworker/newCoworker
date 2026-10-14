import { describe, expect, it } from "vitest";
import {
  BOOKING_HORIZON_FALLBACK_DAYS,
  CALENDAR_ACCESS_REF_MAX,
  calendarAccessRef,
  clampCalendarSearchDays,
  exclusionsFromLegacyIncludes,
  normalizeBookingHorizonDays,
  resolveSearchWindowDays,
  normalizeCalendarAccessRefsForSave,
  parseCalendarAccessRefList
} from "@/lib/calendar-tools/calendar-access";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

describe("calendar access refs", () => {
  it("parses known kinds and drops junk, duplicates, and overflow", () => {
    const refs = parseCalendarAccessRefList([
      `workspace:${A}`,
      `WORKSPACE:${A.toUpperCase()}`,
      `cal:${B}`,
      "nope",
      "workspace:not-a-uuid",
      `gmail:${A}`,
      12,
      `calendly:${C}`
    ]);
    expect(refs).toEqual([
      calendarAccessRef("workspace", A),
      calendarAccessRef("cal", B),
      calendarAccessRef("calendly", C)
    ]);
  });

  it("caps a long read list", () => {
    const raw = Array.from({ length: CALENDAR_ACCESS_REF_MAX + 5 }, (_, i) => {
      const hex = i.toString(16).padStart(12, "0");
      return `workspace:aaaaaaaa-aaaa-4aaa-8aaa-${hex}`;
    });
    expect(parseCalendarAccessRefList(raw)).toHaveLength(CALENDAR_ACCESS_REF_MAX);
    expect(parseCalendarAccessRefList("nope")).toEqual([]);
  });

  it("rejects a save the owner could not have selected", () => {
    const allowed = new Set([calendarAccessRef("workspace", A)]);
    expect(normalizeCalendarAccessRefsForSave([calendarAccessRef("workspace", A)], allowed)).toEqual({
      ok: true,
      refs: [calendarAccessRef("workspace", A)]
    });
    expect(normalizeCalendarAccessRefsForSave([calendarAccessRef("workspace", B)], allowed)).toEqual({
      ok: false,
      detail: "invalid_connection"
    });
    expect(normalizeCalendarAccessRefsForSave("nope", allowed)).toEqual({
      ok: false,
      detail: "invalid_connection"
    });
    expect(normalizeCalendarAccessRefsForSave(["nope", 12], allowed)).toEqual({
      ok: false,
      detail: "invalid_connection"
    });
    expect(
      normalizeCalendarAccessRefsForSave(
        Array.from({ length: CALENDAR_ACCESS_REF_MAX + 1 }, () => calendarAccessRef("workspace", A)),
        allowed
      )
    ).toEqual({ ok: false, detail: "too_many" });
  });

  it("collapses duplicate refs on save", () => {
    const ref = calendarAccessRef("caldav", C);
    const allowed = new Set([ref]);
    expect(normalizeCalendarAccessRefsForSave([ref, ref.toUpperCase()], allowed)).toEqual({
      ok: true,
      refs: [ref]
    });
  });
});

describe("legacy busy includes become read exclusions", () => {
  const booking = calendarAccessRef("workspace", A);
  const extra = calendarAccessRef("workspace", B);
  const other = calendarAccessRef("workspace", C);
  const capable = [booking, extra, other];

  it("leaves exclusions empty when the owner never picked a subset", () => {
    expect(exclusionsFromLegacyIncludes([], capable, booking)).toEqual([]);
  });

  it("excludes calendars the owner left unchecked, and keeps the booking calendar", () => {
    expect(exclusionsFromLegacyIncludes([extra], capable, booking)).toEqual([other]);
  });

  it("does not exclude the booking calendar when it was never stored in the include list", () => {
    expect(exclusionsFromLegacyIncludes([extra], capable, null)).toEqual([booking, other]);
  });

  it("stops once thirty calendars are already excluded", () => {
    const keep = calendarAccessRef("workspace", A);
    const capable = [keep];
    for (let i = 0; i < CALENDAR_ACCESS_REF_MAX + 2; i += 1) {
      const hex = i.toString(16).padStart(12, "0");
      capable.push(`workspace:bbbbbbbb-bbbb-4bbb-8bbb-${hex}`);
    }
    expect(exclusionsFromLegacyIncludes([keep], capable, keep)).toHaveLength(CALENDAR_ACCESS_REF_MAX);
  });
});

describe("search window", () => {
  it("bounds a raw day count at 60 and defaults an omitted count to 14", () => {
    expect(clampCalendarSearchDays(undefined)).toBe(BOOKING_HORIZON_FALLBACK_DAYS);
    expect(clampCalendarSearchDays(Number.NaN)).toBe(BOOKING_HORIZON_FALLBACK_DAYS);
    expect(clampCalendarSearchDays(0)).toBe(1);
    expect(clampCalendarSearchDays(14.9)).toBe(14);
    expect(clampCalendarSearchDays(90)).toBe(60);
  });

  it("follows Book up to, and will not look past that window", () => {
    expect(normalizeBookingHorizonDays(undefined)).toBe(BOOKING_HORIZON_FALLBACK_DAYS);
    expect(normalizeBookingHorizonDays(null)).toBe(BOOKING_HORIZON_FALLBACK_DAYS);
    expect(normalizeBookingHorizonDays("14")).toBe(BOOKING_HORIZON_FALLBACK_DAYS);
    expect(normalizeBookingHorizonDays(0)).toBe(BOOKING_HORIZON_FALLBACK_DAYS);
    expect(normalizeBookingHorizonDays(1.5)).toBe(BOOKING_HORIZON_FALLBACK_DAYS);
    expect(normalizeBookingHorizonDays(7)).toBe(7);
    expect(normalizeBookingHorizonDays(60)).toBe(60);
    expect(normalizeBookingHorizonDays(90)).toBe(60);
    expect(resolveSearchWindowDays(undefined, 30)).toBe(30);
    expect(resolveSearchWindowDays(45, 30)).toBe(30);
    expect(resolveSearchWindowDays(10, 30)).toBe(10);
    expect(resolveSearchWindowDays(0, 7)).toBe(1);
    expect(resolveSearchWindowDays(Number.NaN, 60)).toBe(60);
    expect(resolveSearchWindowDays(undefined, 0)).toBe(BOOKING_HORIZON_FALLBACK_DAYS);
  });
});
