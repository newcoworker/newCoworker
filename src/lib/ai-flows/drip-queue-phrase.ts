/**
 * Owner-facing clock labels for a drip queue estimate.
 *
 * The sentence templates live in messages/en.json and messages/es.json
 * (`dashboard.dripQueue`). This module only builds the time fragments those
 * templates fill: the day word, the clock, and the flow timezone's short
 * label (America/Toronto in the summer is "ET").
 */
import type { AppLocale } from "@/i18n/routing";

export type DripQueueView = {
  flowId: string;
  flowName: string;
  queuedCount: number;
  /** ISO-8601 UTC. */
  firstSendAt: string;
  /** ISO-8601 UTC. */
  lastSendAt: string;
  /** IANA zone the clocks are rendered in. The flow window's zone when it has one. */
  timeZone: string;
  /** When this estimate was computed, ISO-8601. "today" is relative to this instant. */
  estimatedAt: string;
};

export type DripDayWords = {
  today: string;
  tomorrow: string;
};

export type DripQueuePhrase =
  | { kind: "one"; count: number; when: string }
  | { kind: "many"; count: number; first: string; last: string };

function localeTag(locale: AppLocale): string {
  return locale === "es" ? "es-US" : "en-US";
}

function partValue(parts: Intl.DateTimeFormatPart[], type: string): string {
  const part = parts.find((p) => p.type === type);
  /* c8 ignore next -- Intl always emits year, month, and day for a valid zone */
  return part ? part.value : "";
}

/** "YYYY-MM-DD" in the zone, or "" when the zone is not a real IANA name. */
function zonedYmd(ms: number, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(new Date(ms));
    return `${partValue(parts, "year")}-${partValue(parts, "month")}-${partValue(parts, "day")}`;
  } catch {
    return "";
  }
}

function addCalendarDays(ymd: string, days: number): string {
  const [year, month, day] = ymd.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  const y = String(utc.getUTCFullYear());
  const m = String(utc.getUTCMonth() + 1).padStart(2, "0");
  const d = String(utc.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Clock plus the zone's short generic label. A bad zone falls back to UTC digits. */
function clockInZone(ms: number, timeZone: string, locale: AppLocale): string {
  try {
    return new Intl.DateTimeFormat(localeTag(locale), {
      timeZone,
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "shortGeneric"
    })
      .format(new Date(ms))
      .replace(/[\u202f\u00a0]/g, " ");
  } catch {
    return `${new Date(ms).toISOString().slice(11, 16)} UTC`;
  }
}

function civilDateLabel(ms: number, timeZone: string, locale: AppLocale): string {
  return new Intl.DateTimeFormat(localeTag(locale), {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric"
  })
    .format(new Date(ms))
    .replace(/[\u202f\u00a0]/g, " ");
}

/**
 * "today 11:00 AM ET", or just the clock when `includeDay` is false (the
 * last send on the same local day as the first). A zone Intl cannot use
 * is rendered as a UTC clock with no day word.
 */
function describeInstant(
  ms: number,
  nowMs: number,
  timeZone: string,
  locale: AppLocale,
  words: DripDayWords,
  includeDay: boolean
): string {
  const zoneOk = zonedYmd(ms, timeZone) !== "";
  const shown = clockInZone(ms, timeZone, locale);
  if (!includeDay || !zoneOk) return shown;
  const ymd = zonedYmd(ms, timeZone);
  const today = zonedYmd(nowMs, timeZone);
  if (ymd === today) return `${words.today} ${shown}`;
  if (ymd === addCalendarDays(today, 1)) return `${words.tomorrow} ${shown}`;
  return `${civilDateLabel(ms, timeZone, locale)} ${shown}`;
}

function labelIso(
  iso: string,
  nowMs: number,
  timeZone: string,
  locale: AppLocale,
  words: DripDayWords,
  includeDay: boolean
): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return describeInstant(ms, nowMs, timeZone, locale, words, includeDay);
}

/**
 * The filled time fragments for one queue. One person is a single "sends
 * {when}". A longer queue names the first send (with the day) and the last
 * (the day again only when it is a different local day).
 */
export function dripQueuePhrase(
  view: DripQueueView,
  locale: AppLocale,
  nowMs: number,
  words: DripDayWords
): DripQueuePhrase {
  if (view.queuedCount < 2) {
    return {
      kind: "one",
      count: view.queuedCount,
      when: labelIso(view.firstSendAt, nowMs, view.timeZone, locale, words, true)
    };
  }
  const firstMs = Date.parse(view.firstSendAt);
  const lastMs = Date.parse(view.lastSendAt);
  const firstYmd = Number.isFinite(firstMs) ? zonedYmd(firstMs, view.timeZone) : "";
  const lastYmd = Number.isFinite(lastMs) ? zonedYmd(lastMs, view.timeZone) : "";
  const sameDay = firstYmd !== "" && firstYmd === lastYmd;
  return {
    kind: "many",
    count: view.queuedCount,
    first: labelIso(view.firstSendAt, nowMs, view.timeZone, locale, words, true),
    last: labelIso(view.lastSendAt, nowMs, view.timeZone, locale, words, !sameDay)
  };
}
