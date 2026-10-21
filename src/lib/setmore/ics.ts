/**
 * A small iCalendar reader for Setmore calendar feeds.
 *
 * Handles the shapes Setmore actually emits: folded lines, UTC instants,
 * TZID wall times, and all-day VALUE=DATE events. A feed Setmore has not
 * updated yet still parses. The lag is in the feed, not in this parser.
 */

type IcsEvent = {
  uid: string;
  startsAt: string;
  endsAt: string;
  title: string | null;
  cancelled: boolean;
};

const FOLD = /\r\n[ \t]|\n[ \t]/g;

function unfold(text: string): string {
  return text.replace(FOLD, "");
}

function isValidZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

function zoneOffsetMs(instant: Date, timeZone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    }).formatToParts(instant);
    const pick = (type: string) => Number(parts.find((part) => part.type === type)?.value);
    const hour = pick("hour") % 24;
    const asUtc = Date.UTC(pick("year"), pick("month") - 1, pick("day"), hour, pick("minute"), pick("second"));
    if (Number.isNaN(asUtc)) return null;
    return asUtc - instant.getTime();
  } catch {
    return null;
  }
}

/** Wall clock in `timeZone` to a UTC instant. Null when the zone is unusable. */
function zonedWallToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string
): Date | null {
  if (!isValidZone(timeZone)) return null;
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
  const offset = zoneOffsetMs(new Date(utcGuess), timeZone);
  if (offset === null) return null;
  const adjusted = zoneOffsetMs(new Date(utcGuess - offset), timeZone);
  if (adjusted === null) return null;
  return new Date(utcGuess - adjusted);
}

type Prop = { name: string; params: Record<string, string>; value: string };

function parseProp(line: string): Prop | null {
  const split = line.indexOf(":");
  if (split <= 0) return null;
  const left = line.slice(0, split);
  const value = line.slice(split + 1).trim();
  const [rawName, ...rawParams] = left.split(";");
  const name = rawName.trim().toUpperCase();
  if (!name) return null;
  const params: Record<string, string> = {};
  for (const param of rawParams) {
    const eq = param.indexOf("=");
    if (eq <= 0) continue;
    params[param.slice(0, eq).trim().toUpperCase()] = param.slice(eq + 1).trim();
  }
  return { name, params, value };
}

function parseDurationMs(raw: string): number | null {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(raw.trim());
  if (!match) return null;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  const ms = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
  return ms > 0 ? ms : null;
}

function parseInstant(
  prop: Prop,
  defaultZone: string
): { iso: string; allDay: boolean } | null {
  const value = prop.value.trim();
  const allDay = (prop.params.VALUE ?? "").toUpperCase() === "DATE" || /^\d{8}$/.test(value);
  if (allDay) {
    const match = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
    if (!match) return null;
    const date = zonedWallToUtc(
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
      0,
      0,
      0,
      defaultZone
    );
    return date ? { iso: date.toISOString(), allDay: true } : null;
  }
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(value);
  if (!match) {
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return null;
    return { iso: parsed.toISOString(), allDay: false };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (match[7] === "Z") {
    return {
      iso: new Date(Date.UTC(year, month - 1, day, hour, minute, second)).toISOString(),
      allDay: false
    };
  }
  const zone = prop.params.TZID || defaultZone;
  const date = zonedWallToUtc(year, month, day, hour, minute, second, zone);
  return date ? { iso: date.toISOString(), allDay: false } : null;
}

function hashUid(start: string, title: string | null): string {
  return `setmore-${start}-${title ?? "event"}`.slice(0, 300);
}

/**
 * Events we can place on a timeline. Cancelled events are included so the
 * caller can drop them. `readable` is false when the text contains VEVENT
 * blocks but none of them yielded a start, which must not wipe a good cache.
 */
export function parseIcs(
  text: string,
  defaultZone = "UTC"
): { events: IcsEvent[]; sawBlocks: boolean; readable: boolean } {
  const zone = isValidZone(defaultZone) ? defaultZone : "UTC";
  const unfolded = unfold(text);
  const chunks = unfolded.split(/BEGIN:VEVENT/i).slice(1);
  const events: IcsEvent[] = [];
  for (const chunk of chunks) {
    const body = chunk.split(/END:VEVENT/i)[0];
    const props = body
      .split(/\r?\n/)
      .map((line) => parseProp(line))
      .filter((prop): prop is Prop => prop !== null);
    const byName = (name: string) => props.find((prop) => prop.name === name);
    const startProp = byName("DTSTART");
    if (!startProp) continue;
    const start = parseInstant(startProp, zone);
    if (!start) continue;
    const endProp = byName("DTEND");
    const end = endProp ? parseInstant(endProp, zone) : null;
    let endsAt = end?.iso ?? null;
    if (!endsAt) {
      const duration = byName("DURATION");
      const durationMs = duration ? parseDurationMs(duration.value) : null;
      const fallback = start.allDay ? 24 * 60 * 60 * 1000 : durationMs ?? 30 * 60 * 1000;
      endsAt = new Date(new Date(start.iso).getTime() + fallback).toISOString();
    }
    if (new Date(endsAt).getTime() <= new Date(start.iso).getTime()) continue;
    const summary = byName("SUMMARY")?.value?.trim() || null;
    const uid = byName("UID")?.value?.trim() || hashUid(start.iso, summary);
    const status = (byName("STATUS")?.value ?? "").trim().toUpperCase();
    events.push({
      uid: uid.slice(0, 300),
      startsAt: start.iso,
      endsAt,
      title: summary ? summary.slice(0, 200) : null,
      cancelled: status === "CANCELLED"
    });
  }
  const sawBlocks = chunks.length > 0;
  return { events, sawBlocks, readable: !sawBlocks || events.length > 0 };
}
