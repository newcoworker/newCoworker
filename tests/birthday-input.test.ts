import { describe, expect, it } from "vitest";

import {
  BIRTHDAY_PLACEHOLDER_YEAR,
  parseBirthdayInput
} from "../supabase/functions/_shared/birthday_input";
import { contactAge } from "../supabase/functions/_shared/ai_flows/birthday";

const NOW = new Date("2026-12-22T12:00:00Z");

describe("parseBirthdayInput", () => {
  it.each([
    ["1990-03-05", "1990-03-05"],
    ["1990/03/05", "1990-03-05"],
    ["1990-3-5", "1990-03-05"],
    ["3/5/1990", "1990-03-05"],
    ["03-05-1990", "1990-03-05"],
    ["March 5 1990", "1990-03-05"],
    ["March 5, 1990", "1990-03-05"],
    ["Mar 5 1990", "1990-03-05"],
    ["Mar. 5th, 1990", "1990-03-05"],
    ["SEPTEMBER 30 1985", "1985-09-30"],
    ["Sept 30 1985", "1985-09-30"],
    ["  1992-02-29  ", "1992-02-29"]
  ])("parses %s as %s with a year", (raw, iso) => {
    expect(parseBirthdayInput(raw, NOW)).toEqual({ ok: true, iso, hasYear: true });
  });

  it("reads an ambiguous numeric date as US month/day", () => {
    expect(parseBirthdayInput("03/04/2000", NOW)).toEqual({
      ok: true,
      iso: "2000-03-04",
      hasYear: true
    });
  });

  it("reads day-first when the first number cannot be a month", () => {
    expect(parseBirthdayInput("13/04/2000", NOW)).toEqual({
      ok: true,
      iso: "2000-04-13",
      hasYear: true
    });
    expect(parseBirthdayInput("13-04", NOW)).toEqual({
      ok: true,
      iso: `${BIRTHDAY_PLACEHOLDER_YEAR}-04-13`,
      hasYear: false
    });
  });

  it.each([
    ["3/5", "03-05"],
    ["03/05", "03-05"],
    ["3-5", "03-05"],
    ["03-05", "03-05"],
    ["March 5", "03-05"],
    ["Mar 5", "03-05"],
    ["February 29", "02-29"]
  ])("stores a placeholder year for yearless %s", (raw, monthDay) => {
    const parsed = parseBirthdayInput(raw, NOW);
    expect(parsed).toEqual({
      ok: true,
      iso: `${BIRTHDAY_PLACEHOLDER_YEAR}-${monthDay}`,
      hasYear: false
    });
    // The placeholder must never produce a plausible age.
    if (parsed.ok) expect(contactAge(parsed.iso, 2026)).toBeNull();
  });

  it.each([
    "02/30/1990",
    "1990-02-30",
    "2019-02-29",
    "13/13/2000",
    "00/10/2000",
    "10/00/2000",
    "Smarch 5 1990",
    "March 32 1990",
    "0000-03-05",
    "next Tuesday",
    "1990",
    "03/05/90"
  ])("rejects %s as invalid", (raw) => {
    expect(parseBirthdayInput(raw, NOW)).toEqual({ ok: false, reason: "invalid" });
  });

  it("rejects a future dated birthday, accepts today", () => {
    expect(parseBirthdayInput("2026-12-23", NOW)).toEqual({ ok: false, reason: "future" });
    expect(parseBirthdayInput("12/25/2027", NOW)).toEqual({ ok: false, reason: "future" });
    expect(parseBirthdayInput("2026-12-22", NOW)).toEqual({
      ok: true,
      iso: "2026-12-22",
      hasYear: true
    });
  });

  it.each([null, undefined, "", "   "])("reports %s as blank", (raw) => {
    expect(parseBirthdayInput(raw, NOW)).toEqual({ ok: false, reason: "blank" });
  });

  it("defaults now to the current date", () => {
    expect(parseBirthdayInput("1990-03-05")).toEqual({
      ok: true,
      iso: "1990-03-05",
      hasYear: true
    });
  });
});
