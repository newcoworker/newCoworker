/**
 * Booking-account Google freeBusy ids, and how a per-calendar freeBusy
 * error is classified.
 */
import { describe, expect, it } from "vitest";
import {
  freeBusyCalendarWarnings,
  googleFreeBusyCalendarIds
} from "@/lib/calendar-tools/busy-calendars";

const SHARED = "team@group.calendar.google.com";

describe("googleFreeBusyCalendarIds", () => {
  it("always starts with primary, then the shared write calendar", () => {
    expect(googleFreeBusyCalendarIds({ sharedCalendarId: SHARED })).toEqual(["primary", SHARED]);
    expect(
      googleFreeBusyCalendarIds({ sharedCalendarId: `  ${SHARED}  ` })
    ).toEqual(["primary", SHARED]);
  });

  it("omits a null, blank, or primary shared id", () => {
    expect(googleFreeBusyCalendarIds({ sharedCalendarId: null })).toEqual(["primary"]);
    expect(googleFreeBusyCalendarIds({ sharedCalendarId: "   " })).toEqual(["primary"]);
    expect(googleFreeBusyCalendarIds({ sharedCalendarId: "Primary" })).toEqual(["primary"]);
  });
});

describe("freeBusyCalendarWarnings", () => {
  it("is quiet when every calendar answered with a busy list and no errors", () => {
    expect(
      freeBusyCalendarWarnings(
        {
          primary: { busy: [] },
          [SHARED]: { busy: [{ start: "2026-10-09T21:30:00.000Z", end: "2026-10-10T02:30:00.000Z" }] }
        },
        ["primary", SHARED]
      )
    ).toEqual([]);
  });

  it("classifies notFound as not shared, other errors and missing entries as unreadable", () => {
    expect(
      freeBusyCalendarWarnings(
        {
          [SHARED.toUpperCase()]: { errors: [{ reason: "notFound" }], busy: [] },
          "other@x.com": { errors: [{ reason: "internalError" }] },
          "blank@x.com": { errors: [{}] }
        },
        [SHARED, "other@x.com", "blank@x.com", "missing@x.com"]
      )
    ).toEqual([
      { id: SHARED, reason: "not_shared" },
      { id: "other@x.com", reason: "unreadable" },
      { id: "blank@x.com", reason: "unreadable" },
      { id: "missing@x.com", reason: "unreadable" }
    ]);
  });

  it("treats a missing calendars map as unreadable for each id", () => {
    expect(freeBusyCalendarWarnings(undefined, [SHARED])).toEqual([
      { id: SHARED, reason: "unreadable" }
    ]);
  });

  it("treats notFound anywhere in the error list as not shared", () => {
    expect(
      freeBusyCalendarWarnings(
        { [SHARED]: { errors: [{ reason: "backendError" }, { reason: "notFound" }] } },
        [SHARED]
      )
    ).toEqual([{ id: SHARED, reason: "not_shared" }]);
  });
});
