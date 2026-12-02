/**
 * Calendar-invite start times, parsed with their zone and rendered in the
 * business timezone.
 *
 * Bug (HQ New Coworker, Nov 20 2026, 4:52 PM MST): a triage text said the
 * KYP strategy call was "Wednesday 25 Nov 2026". The invite email read
 * "Wed 25 Nov 2026 00:00 to 00:30 (GMT+8)", which is Tue Nov 24 9:00 AM
 * MST. Triage copied the invite's own wall time.
 *
 * The fix is deterministic, not a model instruction: `parseInviteStart`
 * reads the start time out of the invite (an ICS DTSTART, or the date, time
 * and zone in the body prose) and `inviteStartLocalText` renders it in the
 * business timezone for the alert. When the time cannot be parsed, the
 * alert quotes it with its zone label, never a bare day name.
 *
 * The trigger scope carries the rendered string as
 * `{{trigger.invite_start_local}}`; the HQ triage definition templates it
 * into every owner alert, and the gist instruction tells the model not to
 * copy an invite's wall-clock time (the converted time is the source of
 * truth, so the gist must not restate the wrong one).
 */

import { isValidIanaTimezone } from "../../../supabase/functions/_shared/timezone";

export type InviteStart =
  | {
      status: "parsed";
      /** The start as an absolute instant. */
      startUtc: Date;
      /** The zone the invite stated, e.g. "GMT+8" or a TZID. */
      zoneLabel: string;
    }
  | {
      status: "unparseable";
      /** The time as written, with its zone label, for quoting. */
      raw: string;
    };

export type InviteStartInput = {
  subject: string;
  bodyText: string;
  /** Raw text/calendar part, when the poller extracted one. */
  icsText?: string;
};

const MONTHS: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11
};

/**
 * US zone abbreviations to fixed UTC offsets in minutes. Read as the US
 * meaning (CST is Central, not China Standard): this helper serves a US
 * product, and an abbreviation outside this map falls through to the
 * unparseable quote rather than a guessed conversion.
 */
const ABBR_OFFSET_MINUTES: Record<string, number> = {
  utc: 0,
  gmt: 0,
  est: -300,
  edt: -240,
  cst: -360,
  cdt: -300,
  mst: -420,
  mdt: -360,
  pst: -480,
  pdt: -420,
  akst: -540,
  akdt: -480,
  hst: -600,
  hdt: -540
};

const MONTH_RE =
  "(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
const DOW_RE =
  "(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)[a-z]*,?\\s+";

/**
 * A date, a time, and a zone in parens, as a calendar invite writes them:
 * "Wed 25 Nov 2026 00:00 to 00:30 (GMT+8)". The gaps between the date, the
 * time and the zone are loose (an "at", a "to 00:30" range) so the whole
 * written time is captured for the unparseable quote too.
 */
const PROSE_RE = new RegExp(
  `((?:${DOW_RE})?(\\d{1,2})\\s+${MONTH_RE}\\s+(\\d{4})[^\\n(]{0,30}?(\\d{1,2}):(\\d{2})\\s*(AM|PM|am|pm)?[^\\n(]{0,20}?\\(([^)]+)\\))`,
  "i"
);

/** A DTSTART line, with an optional TZID parameter. */
const DTSTART_RE = /DTSTART(?:;TZID=([^:;\r\n]+))?:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?/i;

/** A VEVENT block, from its BEGIN to its END line. */
const VEVENT_RE = /BEGIN:VEVENT([\s\S]*?)END:VEVENT/gi;

/** A VTIMEZONE block, from its BEGIN to its END line. */
const VTIMEZONE_RE = /BEGIN:VTIMEZONE[\s\S]*?END:VTIMEZONE/gi;

/** The DTSTART match inside one block, as an InviteStart. */
function parseDtstartMatch(m: RegExpMatchArray): InviteStart {
  const [, tzid, y, mo, d, h, mi, s, z] = m;
  const year = Number(y);
  const month = Number(mo) - 1;
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  if (!validWallTime(year, month, day, hour, minute)) {
    return {
      status: "unparseable",
      raw: `${day} ${monthName(month)} ${year} ${h}:${mi}:${s}`
    };
  }
  if (z) {
    return {
      status: "parsed",
      startUtc: new Date(Date.UTC(year, month, day, hour, minute, Number(s))),
      zoneLabel: "UTC"
    };
  }
  if (tzid) {
    const zone = tzid.trim();
    const startUtc = zonedWallToUtc(year, month, day, hour, minute, zone);
    if (!startUtc) return { status: "unparseable", raw: `${day} ${monthName(month)} ${year} ${h}:${mi} (${zone})` };
    return { status: "parsed", startUtc, zoneLabel: zone };
  }
  // Floating DTSTART: a wall time with no zone attached. Nothing to convert
  // against, so quote the time rather than guess a clock.
  return {
    status: "unparseable",
    raw: `${day} ${monthName(month)} ${year} ${h}:${mi}`
  };
}

function parseDtstart(ics: string): InviteStart | null {
  if (!ics) return null;
  const unfolded = ics.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "");
  // A DTSTART belongs to the event it starts. A leading BEGIN:VTIMEZONE
  // block carries its own DTSTART anchor (16010101T000000), which matched
  // first over the whole text and rendered "Invite: 1 Jan 1601 00:00".
  // So scope the match to the VEVENT blocks, in order: the first block
  // with a DTSTART wins, a RECURRENCE-ID-only block is skipped for the
  // next one, and a VEVENT with no DTSTART at all yields no ICS result
  // so the prose fallback still runs.
  const vevents = [...unfolded.matchAll(VEVENT_RE)];
  for (const vevent of vevents) {
    const m = vevent[1].match(DTSTART_RE);
    if (m) return parseDtstartMatch(m);
  }
  if (vevents.length > 0) return null;
  // No VEVENT at all: a bare DTSTART inlined in the body still counts,
  // but a VTIMEZONE anchor must not.
  const m = unfolded.replace(VTIMEZONE_RE, "").match(DTSTART_RE);
  if (!m) return null;
  return parseDtstartMatch(m);
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

function validWallTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number
): boolean {
  return (
    month >= 0 &&
    month <= 11 &&
    day >= 1 &&
    day <= daysInMonth(year, month) &&
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59
  );
}

function to24Hour(hour: number, ampm: string | undefined): number {
  if (!ampm) return hour;
  const pm = ampm.toLowerCase() === "pm";
  if (hour === 12) return pm ? 12 : 0;
  return pm ? hour + 12 : hour;
}

/** UTC offset in minutes of a GMT/UTC offset label or a US abbreviation. */
function fixedOffsetMinutes(label: string): number | null {
  const t = label.trim();
  const gmt = t.match(/^(GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/i);
  if (gmt) {
    const hours = Number(gmt[3]);
    const mins = Number(gmt[4] ?? 0);
    if (hours > 14 || mins > 59) return null;
    return (gmt[2] === "-" ? -1 : 1) * (hours * 60 + mins);
  }
  const abbr = ABBR_OFFSET_MINUTES[t.toLowerCase()];
  return abbr !== undefined ? abbr : null;
}

/** UTC offset in minutes of an IANA zone at a UTC instant. */
function timeZoneOffsetMinutes(zone: string, utcDate: Date): number | null {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23"
    });
    const parts = fmt.formatToParts(utcDate);
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      Number(parts.find((p) => p.type === type)?.value);
    const asUtc = Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      get("hour"),
      get("minute"),
      get("second")
    );
    return Math.round((asUtc - utcDate.getTime()) / 60000);
  } catch {
    return null;
  }
}

/** A wall-clock time in a named IANA zone, as a UTC instant. */
function zonedWallToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  zone: string
): Date | null {
  const wallAsUtc = Date.UTC(year, month, day, hour, minute, 0);
  const off1 = timeZoneOffsetMinutes(zone, new Date(wallAsUtc));
  if (off1 === null) return null;
  const utc1 = wallAsUtc - off1 * 60000;
  const off2 = timeZoneOffsetMinutes(zone, new Date(utc1));
  /* c8 ignore next -- off1 already proved Intl accepts this zone at a nearby instant, so off2 cannot fail */
  if (off2 === null) return null;
  return new Date(wallAsUtc - off2 * 60000);
}

function monthName(month: number): string {
  return (
    ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][month] ??
    ""
  );
}

function parseProse(text: string): InviteStart | null {
  const m = text.match(PROSE_RE);
  if (!m) return null;
  const [, raw, dayS, monthS, yearS, hourS, minS, ampm, zoneLabel] = m;
  const year = Number(yearS);
  const month = MONTHS[monthS.toLowerCase()];
  const day = Number(dayS);
  const hour = to24Hour(Number(hourS), ampm);
  const minute = Number(minS);
  if (month === undefined || !validWallTime(year, month, day, hour, minute)) {
    return { status: "unparseable", raw: raw.trim() };
  }
  const offset = fixedOffsetMinutes(zoneLabel);
  if (offset !== null) {
    return {
      status: "parsed",
      startUtc: new Date(Date.UTC(year, month, day, hour, minute) - offset * 60000),
      zoneLabel: zoneLabel.trim()
    };
  }
  const zone = zoneLabel.trim();
  if (isValidIanaTimezone(zone)) {
    const startUtc = zonedWallToUtc(year, month, day, hour, minute, zone);
    /* c8 ignore next -- isValidIanaTimezone already accepted this zone, so zonedWallToUtc cannot fail here */
    if (!startUtc) return { status: "unparseable", raw: raw.trim() };
    return { status: "parsed", startUtc, zoneLabel: zone };
  }
  return { status: "unparseable", raw: raw.trim() };
}

const INVITE_SUBJECT_RE = /^\s*(re:\s*|fwd?:\s*)*(invitation|updated invitation)\s*:/i;

/**
 * The invite start, or null when the mail is not a calendar invite or
 * update. A DTSTART wins over body prose: it is the machine-readable time.
 * An invite whose time will not parse still returns `unparseable` (with the
 * raw time and its zone label) rather than null, so the alert quotes it
 * instead of falling back to a bare day name.
 */
export function parseInviteStart(input: InviteStartInput): InviteStart | null {
  const { subject, bodyText, icsText } = input;
  const isInviteSubject = INVITE_SUBJECT_RE.test(subject);
  const hasIcs =
    /BEGIN:VCALENDAR/i.test(icsText ?? "") ||
    /BEGIN:VCALENDAR/i.test(bodyText) ||
    /DTSTART/i.test(icsText ?? "") ||
    /DTSTART/i.test(bodyText);

  const fromIcs = parseDtstart(icsText ?? "") ?? parseDtstart(bodyText);
  if (fromIcs) return fromIcs;

  // The prose fallback only runs for mail that looks like an invite: an
  // invite subject, or an ICS part. A newsletter that merely mentions a
  // date and time in its body is not an invite.
  if (isInviteSubject || hasIcs) {
    const fromProse = parseProse(bodyText);
    if (fromProse) return fromProse;
  }

  // It looks like an invite but names no parseable time, or it is not an
  // invite at all: nothing to render.
  return null;
}

/**
 * Render a parsed invite start in the business timezone, e.g.
 * "Tue Nov 24, 9:00 AM MST". An unparseable one comes back quoted with its
 * zone label. Returns null when a parsed start has no usable zone to render
 * in.
 */
export function formatInviteStartLocal(
  start: InviteStart,
  businessTimezone: string
): string | null {
  if (start.status === "unparseable") return `"${start.raw}"`;
  if (!isValidIanaTimezone(businessTimezone)) return null;
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: businessTimezone,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short"
    }).formatToParts(start.startUtc);
    /* c8 ignore next -- formatToParts always yields every requested part type in en-US, so the "" fallback never runs */
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((p) => p.type === type)?.value ?? "";
    return (
      `${get("weekday")} ${get("month")} ${get("day")}, ` +
      `${get("hour")}:${get("minute")} ${get("dayPeriod")} ${get("timeZoneName")}`
    );
  } catch {
    /* c8 ignore next -- isValidIanaTimezone gates the zone with the same Intl check, so formatToParts cannot throw here */
    return null;
  }
}

/**
 * The alert-ready invite fragment, e.g. "Invite: Tue Nov 24, 9:00 AM MST",
 * or null when the mail is not an invite (or a parsed start has no business
 * timezone to render in). Self-contained with its "Invite:" label so a
 * template can append it after the gist and collapseEmpty drops the whole
 * fragment, label included, when it is empty.
 */
export function inviteStartLocalText(
  input: InviteStartInput,
  businessTimezone: string | null | undefined
): string | null {
  const parsed = parseInviteStart(input);
  if (!parsed) return null;
  const rendered = formatInviteStartLocal(parsed, businessTimezone ?? "");
  return rendered ? `Invite: ${rendered}` : null;
}
