/**
 * Wall-clock helpers shared by calendar writes and busy reads.
 *
 * Kept out of handlers.ts so a busy-source read can convert an all-day
 * Google date without importing the handlers module (that import cycles).
 */

/**
 * "YYYY-MM-DDTHH:mm:ss" wall-clock time of an instant in a timezone, the
 * format Microsoft Graph's dateTimeTimeZone expects (naive local time plus
 * a separate timeZone field). The caller guarantees a valid IANA zone via
 * resolveToolTimezone.
 */
export function wallClockInZone(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).formatToParts(instant);
  /* c8 ignore next -- the "00" arm is unreachable: Intl always emits every requested part */
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
}

/**
 * UTC instant of local midnight opening `isoDate` (YYYY-MM-DD) in `timeZone`.
 *
 * Google reports all-day events as bare dates, so blocking one means picking
 * the instants "that day" spans. Offset correction converges in two passes
 * wherever local midnight exists; in a zone whose DST jump skips midnight
 * itself the result settles within the hour beside it, and either edge sits
 * deep in the night where no bookable slot lives. A malformed date yields an
 * Invalid Date for the caller to drop. The caller guarantees a valid IANA
 * zone via resolveToolTimezone, the same contract wallClockInZone carries.
 */
export function zonedMidnightUtc(isoDate: string, timeZone: string): Date {
  const utcGuess = Date.parse(`${isoDate}T00:00:00Z`);
  if (!Number.isFinite(utcGuess)) return new Date(Number.NaN);
  let ms = utcGuess;
  for (let pass = 0; pass < 2; pass += 1) {
    const wallMs = Date.parse(`${wallClockInZone(new Date(ms), timeZone)}Z`);
    if (wallMs === utcGuess) break;
    ms -= wallMs - utcGuess;
  }
  return new Date(ms);
}
