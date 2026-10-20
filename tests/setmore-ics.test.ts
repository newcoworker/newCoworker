import { afterEach, describe, expect, it, vi } from "vitest";
import { parseIcs } from "@/lib/setmore/ics";

afterEach(() => {
  vi.restoreAllMocks();
});

function wall(zone: string, stamp: string) {
  return parseIcs(`BEGIN:VEVENT\nDTSTART;TZID=${zone}:${stamp}\nEND:VEVENT`);
}

describe("wall clock conversion", () => {
  it("converts a winter and a summer wall time", () => {
    expect(wall("America/New_York", "20260115T120000").events[0].startsAt).toBe(
      "2026-01-15T17:00:00.000Z"
    );
    expect(wall("America/New_York", "20260715T120000").events[0].startsAt).toBe(
      "2026-07-15T16:00:00.000Z"
    );
  });

  it("skips an unusable zone", () => {
    expect(wall("Not/AZone", "20260115T120000").events).toEqual([]);
  });

  it("skips the event when the formatter cannot name the parts", () => {
    const Real = Intl.DateTimeFormat;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      locales: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions
    ) {
      if (options && "hourCycle" in options) {
        return {
          formatToParts: () => [] as Intl.DateTimeFormatPart[]
        } as unknown as Intl.DateTimeFormat;
      }
      return new Real(locales, options);
    } as unknown as typeof Intl.DateTimeFormat);
    expect(wall("UTC", "20260115T120000").events).toEqual([]);
  });

  it("skips the event when the offset pass throws", () => {
    const Real = Intl.DateTimeFormat;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      locales: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions
    ) {
      if (options && "hourCycle" in options) throw new Error("offset failed");
      return new Real(locales, options);
    } as unknown as typeof Intl.DateTimeFormat);
    expect(wall("UTC", "20260115T120000").events).toEqual([]);
  });

  it("skips the event when the second offset pass throws", () => {
    const Real = Intl.DateTimeFormat;
    let hourCalls = 0;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      locales: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions
    ) {
      if (options && "hourCycle" in options) {
        hourCalls += 1;
        if (hourCalls > 1) throw new Error("second offset failed");
      }
      return new Real(locales, options);
    } as unknown as typeof Intl.DateTimeFormat);
    expect(wall("UTC", "20260115T120000").events).toEqual([]);
  });
});

describe("parseIcs", () => {
  it("reads zulu, floating, all-day, duration, and folded lines", () => {
    const text = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:one",
      "DTSTART:20260601T150000Z",
      "DTEND:20260601T153000Z",
      "SUMMARY:Scar\\n care",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:two",
      "DTSTART;TZID=America/New_York:20260115T120000",
      "DURATION:PT45M",
      "SUMMARY:Folded ",
      " long",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:day",
      "DTSTART;VALUE=DATE:20260602",
      "DTEND;VALUE=DATE:20260603",
      "SUMMARY:All day",
      "END:VEVENT",
      "END:VCALENDAR"
    ].join("\r\n");
    const parsed = parseIcs(text.replace("SUMMARY:Folded \r\n long", "SUMMARY:Folded \r\n long"), "UTC");
    expect(parsed.readable).toBe(true);
    expect(parsed.events.map((event) => event.uid)).toEqual(["one", "two", "day"]);
    expect(parsed.events[0]).toMatchObject({
      startsAt: "2026-06-01T15:00:00.000Z",
      endsAt: "2026-06-01T15:30:00.000Z",
      cancelled: false
    });
    expect(parsed.events[1].startsAt).toBe("2026-01-15T17:00:00.000Z");
    expect(parsed.events[1].endsAt).toBe("2026-01-15T17:45:00.000Z");
    expect(parsed.events[2].title).toBe("All day");
  });

  it("unfolds a folded summary and defaults a missing end", () => {
    const text = "BEGIN:VEVENT\r\nUID:a\r\nDTSTART:20260601T150000Z\r\nSUMMARY:Hello \r\n world\r\nEND:VEVENT";
    const parsed = parseIcs(text);
    expect(parsed.events[0].title).toBe("Hello world");
    expect(parsed.events[0].endsAt).toBe("2026-06-01T15:30:00.000Z");
  });

  it("uses 24 hours when an all-day event has no end", () => {
    const parsed = parseIcs("BEGIN:VEVENT\nDTSTART;VALUE=DATE:20260602\nUID:d\nEND:VEVENT");
    expect(parsed.events[0].endsAt).toBe(
      new Date(new Date(parsed.events[0].startsAt).getTime() + 24 * 60 * 60 * 1000).toISOString()
    );
  });

  it("falls back to a Date parse, hashes a missing uid, and marks cancelled", () => {
    const parsed = parseIcs(
      "BEGIN:VEVENT\nDTSTART:2026-06-01T15:00:00Z\nSTATUS:CANCELLED\nEND:VEVENT",
      "Not/AZone"
    );
    expect(parsed.events[0].cancelled).toBe(true);
    expect(parsed.events[0].uid.startsWith("setmore-")).toBe(true);
    expect(parsed.events[0].title).toBeNull();
  });

  it("skips an end that is not after the start, and a block with no start", () => {
    const parsed = parseIcs(
      [
        "BEGIN:VEVENT",
        "UID:bad",
        "DTSTART:20260601T150000Z",
        "DTEND:20260601T150000Z",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "SUMMARY:no start",
        "END:VEVENT"
      ].join("\n")
    );
    expect(parsed.events).toEqual([]);
    expect(parsed.sawBlocks).toBe(true);
    expect(parsed.readable).toBe(false);
  });

  it("treats an empty calendar as readable", () => {
    expect(parseIcs("BEGIN:VCALENDAR\nEND:VCALENDAR")).toEqual({
      events: [],
      sawBlocks: false,
      readable: true
    });
  });

  it("ignores a bad duration and a bad all-day value", () => {
    const duration = parseIcs(
      "BEGIN:VEVENT\nUID:x\nDTSTART;BARE;TZID=UTC:20260601T150000Z\nDURATION:P\nEND:VEVENT"
    );
    expect(duration.events[0].endsAt).toBe("2026-06-01T15:30:00.000Z");
    const badDay = parseIcs("BEGIN:VEVENT\nUID:y\nDTSTART;VALUE=DATE:2026\nEND:VEVENT");
    expect(badDay.readable).toBe(false);
  });

  it("clips a very long uid and title", () => {
    const parsed = parseIcs(
      `BEGIN:VEVENT\nUID:${"u".repeat(400)}\nDTSTART:20260601T150000Z\nSUMMARY:${"s".repeat(250)}\nEND:VEVENT`
    );
    expect(parsed.events[0].uid).toHaveLength(300);
    expect(parsed.events[0].title).toHaveLength(200);
  });

  it("covers bare dates, bad values, and a zero duration", () => {
    const text = [
      "BEGIN:VEVENT",
      ";:blank-name",
      "NOTE no colon",
      "DTSTART;VALUE=DATE;=x:20260604",
      "DURATION:NOPE",
      "SUMMARY:Dated",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "DTSTART:20260605",
      "SUMMARY:Bare day",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "DTSTART:not-a-date",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "DTSTART:20260601T150000",
      "DTEND:not-a-date",
      "SUMMARY:   ",
      "UID:   ",
      "DURATION:PT0S",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "DTSTART;TZID=Not/AZone:20260115T120000",
      "SUMMARY:Bad zone",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "DTSTART:20260601T160000Z",
      "SUMMARY:Has title \n\tkept",
      "END:VEVENT"
    ].join("\n");
    const parsed = parseIcs(text, "America/Phoenix");
    expect(parsed.readable).toBe(true);
    expect(parsed.events.map((event) => event.title)).toEqual([
      "Dated",
      "Bare day",
      null,
      "Has title kept"
    ]);
    expect(parsed.events[2].uid.startsWith("setmore-")).toBe(true);
    expect(parsed.events[2].uid).toContain("event");
    expect(parsed.events[3].uid.startsWith("setmore-")).toBe(true);
    const floatingMs = Date.parse(parsed.events[2].endsAt) - Date.parse(parsed.events[2].startsAt);
    expect(floatingMs).toBe(30 * 60 * 1000);
  });

  it("does not place an all-day event when the zone offset cannot be read", () => {
    const Real = Intl.DateTimeFormat;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      locales: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions
    ) {
      if (options && "hourCycle" in options) {
        return { formatToParts: () => [] as Intl.DateTimeFormatPart[] } as unknown as Intl.DateTimeFormat;
      }
      return new Real(locales, options);
    } as unknown as typeof Intl.DateTimeFormat);
    const parsed = parseIcs("BEGIN:VEVENT\nDTSTART;VALUE=DATE:20260602\nEND:VEVENT", "UTC");
    expect(parsed.readable).toBe(false);
    expect(parsed.events).toEqual([]);
  });

  it("accepts a day-long duration", () => {
    const parsed = parseIcs(
      "BEGIN:VEVENT\nUID:span\nDTSTART:20260601T150000Z\nDURATION:P1DT2H3M4S\nEND:VEVENT"
    );
    const ms = Date.parse(parsed.events[0].endsAt) - Date.parse(parsed.events[0].startsAt);
    expect(ms).toBe((((1 * 24 + 2) * 60 + 3) * 60 + 4) * 1000);
  });
});
