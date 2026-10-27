/**
 * Wall-clock conversion for the Marketing schedule field and reschedule picker.
 *
 * `datetime-local` holds zone-less digits. Reading them with `new Date(value)`
 * would treat them as the browser's zone, so an admin in view-as on UTC would
 * move a Phoenix post by seven hours. These helpers pin the digits to the
 * business IANA zone instead. An unusable zone falls back to UTC, the same
 * fallback the calendar tools use when a business has no timezone saved.
 */

import { wallClockInZone } from "@/lib/calendar-tools/wall-clock";

function zoneOrUtc(timeZone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return "UTC";
  }
}

/** ISO instant to `YYYY-MM-DDTHH:mm` in `timeZone`. Empty when `iso` is not a time. */
export function instantToZonedDatetimeLocal(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return wallClockInZone(date, zoneOrUtc(timeZone)).slice(0, 16);
}

/**
 * `YYYY-MM-DDTHH:mm` (optional seconds) in `timeZone` to a UTC ISO instant.
 * Null when the string is not a real civil time in that zone, including a
 * DST spring-forward gap, so the picker can ask for another time instead of
 * silently landing an hour away.
 */
export function zonedDatetimeLocalToIso(value: string, timeZone: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return null;
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const secondText = match[6] ?? "00";
  const second = Number(secondText);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  const zone = zoneOrUtc(timeZone);
  const target = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${secondText}`;
  const targetMs = Date.parse(`${target}Z`);
  let ms = targetMs;
  for (let pass = 0; pass < 2; pass += 1) {
    const seenMs = Date.parse(`${wallClockInZone(new Date(ms), zone)}Z`);
    if (seenMs === targetMs) break;
    ms -= seenMs - targetMs;
  }
  if (wallClockInZone(new Date(ms), zone) !== target) return null;
  return new Date(ms).toISOString();
}

/** Row label for an instant, in the business zone. Unparseable values pass through. */
export function formatZonedDateTime(iso: string, timeZone: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, {
    timeZone: zoneOrUtc(timeZone),
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short"
  })
    .format(date)
    .replace(/[\u202f\u00a0]/g, " ");
}
