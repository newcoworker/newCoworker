/**
 * Extra Google calendars that block availability: id rules, the freeBusy
 * id list, and how a per-calendar freeBusy error is classified.
 */
import { describe, expect, it } from "vitest";
import {
  BUSY_CALENDAR_LIST_MAX,
  freeBusyCalendarWarnings,
  googleFreeBusyCalendarIds,
  normalizeBusyCalendarIdsForSave,
  parseBusyCalendarIdList
} from "@/lib/calendar-tools/busy-calendars";

const PERSONAL = "personal@example.com";
const SHARED = "team@group.calendar.google.com";

describe("parseBusyCalendarIdList", () => {
  it("drops non-strings, blanks, primary, and characters that are not a calendar id", () => {
    expect(
      parseBusyCalendarIdList([
        42,
        null,
        "",
        "   ",
        "primary",
        "PRIMARY",
        "not an id",
        "has/slash",
        PERSONAL,
        `  ${PERSONAL}  `
      ])
    ).toEqual([PERSONAL]);
  });

  it("returns nothing for a non-array", () => {
    expect(parseBusyCalendarIdList("brian@x.com")).toEqual([]);
    expect(parseBusyCalendarIdList(null)).toEqual([]);
  });

  it("collapses duplicates ignoring case and keeps the first spelling", () => {
    expect(parseBusyCalendarIdList([PERSONAL, PERSONAL.toUpperCase(), SHARED])).toEqual([
      PERSONAL,
      SHARED
    ]);
  });

  it("accepts a holiday calendar id and caps the list", () => {
    const holiday = "en.usa#holiday@group.v.calendar.google.com";
    expect(parseBusyCalendarIdList([holiday])).toEqual([holiday]);
    const ids = Array.from({ length: BUSY_CALENDAR_LIST_MAX + 1 }, (_, i) => `c${i}@x.com`);
    const parsed = parseBusyCalendarIdList(ids);
    expect(parsed).toHaveLength(BUSY_CALENDAR_LIST_MAX);
    expect(parsed).not.toContain(`c${BUSY_CALENDAR_LIST_MAX}@x.com`);
    expect(parsed[BUSY_CALENDAR_LIST_MAX - 1]).toBe(`c${BUSY_CALENDAR_LIST_MAX - 1}@x.com`);
  });

  it("rejects an id longer than 256 characters", () => {
    expect(parseBusyCalendarIdList(["a".repeat(256)])).toEqual(["a".repeat(256)]);
    expect(parseBusyCalendarIdList(["a".repeat(257)])).toEqual([]);
  });
});

describe("normalizeBusyCalendarIdsForSave", () => {
  it("rejects a non-array, an invalid id, and a list over the cap", () => {
    expect(normalizeBusyCalendarIdsForSave("nope")).toEqual({
      ok: false,
      detail: "invalid_calendar_id"
    });
    expect(normalizeBusyCalendarIdsForSave(["primary"])).toEqual({
      ok: false,
      detail: "invalid_calendar_id"
    });
    expect(normalizeBusyCalendarIdsForSave(["bad id"])).toEqual({
      ok: false,
      detail: "invalid_calendar_id"
    });
    const tooMany = Array.from({ length: BUSY_CALENDAR_LIST_MAX + 1 }, (_, i) => `c${i}@x.com`);
    expect(normalizeBusyCalendarIdsForSave(tooMany)).toEqual({ ok: false, detail: "too_many" });
  });

  it("trims, collapses case-insensitive duplicates, and keeps order", () => {
    expect(normalizeBusyCalendarIdsForSave([`  ${PERSONAL}  `, PERSONAL.toUpperCase(), SHARED])).toEqual({
      ok: true,
      ids: [PERSONAL, SHARED]
    });
  });

  it("accepts an empty list, which clears extras", () => {
    expect(normalizeBusyCalendarIdsForSave([])).toEqual({ ok: true, ids: [] });
  });
});

describe("googleFreeBusyCalendarIds", () => {
  it("always starts with primary, then the shared write calendar, then extras", () => {
    expect(
      googleFreeBusyCalendarIds({
        sharedCalendarId: SHARED,
        extraCalendarIds: [PERSONAL],
        accountEmail: "owner@example.com"
      })
    ).toEqual(["primary", SHARED, PERSONAL]);
  });

  it("omits a null, blank, or primary shared id", () => {
    expect(
      googleFreeBusyCalendarIds({
        sharedCalendarId: null,
        extraCalendarIds: [],
        accountEmail: null
      })
    ).toEqual(["primary"]);
    expect(
      googleFreeBusyCalendarIds({
        sharedCalendarId: "   ",
        extraCalendarIds: ["  "],
        accountEmail: ""
      })
    ).toEqual(["primary"]);
    expect(
      googleFreeBusyCalendarIds({
        sharedCalendarId: "Primary",
        extraCalendarIds: [],
        accountEmail: "   "
      })
    ).toEqual(["primary"]);
  });

  it("does not query the connected account email or the shared id twice", () => {
    expect(
      googleFreeBusyCalendarIds({
        sharedCalendarId: SHARED,
        extraCalendarIds: [SHARED.toUpperCase(), "Owner@example.com", PERSONAL],
        accountEmail: "owner@example.com"
      })
    ).toEqual(["primary", SHARED, PERSONAL]);
  });
});

describe("freeBusyCalendarWarnings", () => {
  it("is quiet when every calendar answered with a busy list and no errors", () => {
    expect(
      freeBusyCalendarWarnings(
        {
          primary: { busy: [] },
          [PERSONAL]: { busy: [{ start: "2026-10-09T21:30:00.000Z", end: "2026-10-10T02:30:00.000Z" }] }
        },
        ["primary", PERSONAL]
      )
    ).toEqual([]);
  });

  it("classifies notFound as not shared, other errors and missing entries as unreadable", () => {
    expect(
      freeBusyCalendarWarnings(
        {
          [PERSONAL.toUpperCase()]: { errors: [{ reason: "notFound" }], busy: [] },
          "other@x.com": { errors: [{ reason: "internalError" }] },
          "blank@x.com": { errors: [{}] }
        },
        [PERSONAL, "other@x.com", "blank@x.com", "missing@x.com"]
      )
    ).toEqual([
      { id: PERSONAL, reason: "not_shared" },
      { id: "other@x.com", reason: "unreadable" },
      { id: "blank@x.com", reason: "unreadable" },
      { id: "missing@x.com", reason: "unreadable" }
    ]);
  });

  it("treats a missing calendars map as unreadable for each id", () => {
    expect(freeBusyCalendarWarnings(undefined, [PERSONAL])).toEqual([
      { id: PERSONAL, reason: "unreadable" }
    ]);
  });

  it("treats notFound anywhere in the error list as not shared", () => {
    expect(
      freeBusyCalendarWarnings(
        { [PERSONAL]: { errors: [{ reason: "backendError" }, { reason: "notFound" }] } },
        [PERSONAL]
      )
    ).toEqual([{ id: PERSONAL, reason: "not_shared" }]);
  });
});
