/**
 * Shared free-text birthday parser for every surface that accepts a
 * birthday from a person or a file: contacts CSV import, the
 * create_contact tool, booking-page intake answers, and the
 * customer_set_birthday tool. One parser so the accepted formats and the
 * placeholder-year rule can never drift between surfaces.
 *
 * Accepted shapes (case-insensitive, surrounding whitespace ignored):
 *   - YYYY-MM-DD and YYYY/MM/DD
 *   - M/D/YYYY and M-D-YYYY (US month-first; when the first number cannot
 *     be a month and the second can, it reads day-first, so 13/04/2000 is
 *     April 13 while the ambiguous 03/04/2000 is March 4)
 *   - Month D YYYY / Mon D YYYY (comma and ordinal suffix optional, so
 *     "March 5th, 1990" works)
 *   - Month/day with NO year: M/D, M-D, MM-DD, "March 5". These store
 *     BIRTHDAY_PLACEHOLDER_YEAR, a leap year far enough back that the
 *     implied age is implausible, so contactAge (ai_flows/birthday.ts)
 *     omits the age while the month/day still drive the trigger. Feb 29
 *     with no year stays Feb 29 for the same reason.
 *
 * Real calendar dates only (Feb 30 is invalid, Feb 29 needs a leap
 * year), and a dated birthday in the future is refused as its own
 * reason so callers can word it differently from a malformed value.
 */

/** Leap year whose implied age is always implausible (see header). */
export const BIRTHDAY_PLACEHOLDER_YEAR = 1600;

export type BirthdayParseResult =
  | { ok: true; /** Stored form, YYYY-MM-DD. */ iso: string; hasYear: boolean }
  | { ok: false; reason: "blank" | "invalid" | "future" };

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12
};

function daysInMonth(year: number, month: number): number {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

function finish(
  year: number,
  month: number,
  day: number,
  hasYear: boolean,
  now: Date
): BirthdayParseResult {
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return { ok: false, reason: "invalid" };
  }
  if (hasYear) {
    const today =
      now.getUTCFullYear() * 10000 + (now.getUTCMonth() + 1) * 100 + now.getUTCDate();
    if (year * 10000 + month * 100 + day > today) return { ok: false, reason: "future" };
  }
  const iso =
    `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-` +
    String(day).padStart(2, "0");
  return { ok: true, iso, hasYear };
}

/** Month/day pair, US month-first unless only day-first can be a month. */
function monthDay(first: number, second: number): { month: number; day: number } {
  if (first > 12 && second <= 12) return { month: second, day: first };
  return { month: first, day: second };
}

export function parseBirthdayInput(
  raw: string | null | undefined,
  now: Date = new Date()
): BirthdayParseResult {
  const text = (raw ?? "").trim().replace(/\s+/g, " ");
  if (!text) return { ok: false, reason: "blank" };

  // YYYY-MM-DD / YYYY/MM/DD
  let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(text);
  if (m) return finish(Number(m[1]), Number(m[2]), Number(m[3]), true, now);

  // M/D/YYYY / M-D-YYYY (day-first only when month-first is impossible)
  m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(text);
  if (m) {
    const { month, day } = monthDay(Number(m[1]), Number(m[2]));
    return finish(Number(m[3]), month, day, true, now);
  }

  // M/D / M-D / MM-DD with no year
  m = /^(\d{1,2})[-/](\d{1,2})$/.exec(text);
  if (m) {
    const { month, day } = monthDay(Number(m[1]), Number(m[2]));
    return finish(BIRTHDAY_PLACEHOLDER_YEAR, month, day, false, now);
  }

  // Month D[,] YYYY and Month D (ordinal suffix and abbrev period optional)
  m = /^([A-Za-z]+)\.? (\d{1,2})(?:st|nd|rd|th)?(?:,? (\d{4}))?$/i.exec(text);
  if (m) {
    const month = MONTHS[m[1].toLowerCase()];
    if (!month) return { ok: false, reason: "invalid" };
    const hasYear = m[3] !== undefined;
    return finish(
      hasYear ? Number(m[3]) : BIRTHDAY_PLACEHOLDER_YEAR,
      month,
      Number(m[2]),
      hasYear,
      now
    );
  }

  return { ok: false, reason: "invalid" };
}
