/**
 * Real time-until-call phrasing for calendar reminders.
 *
 * A pre-call reminder used to say "in a couple of hours" no matter when the
 * poll actually fired. This computes the phrase at render time from
 * trigger.starts_at, so a late send says how long is actually left
 * ("in about 80 minutes, at 10:30 AM") instead of a fixed interval.
 *
 * The clock uses the invitee's zone when the calendar wrote one into the
 * event text, then the event's own zone, then the business zone. UTC is
 * skipped: a technical UTC stamp must not be printed as if it were local.
 */

const UTC_ZONES = new Set([
  "utc",
  "etc/utc",
  "etc/gmt",
  "etc/gmt+0",
  "etc/gmt-0",
  "gmt"
]);

const COUPLE_OF_HOURS = /\bin a couple of hours\b/i;

type ReminderClock = {
  /** Full phrase, for example "in about 80 minutes, at 10:30 AM". */
  phrase: string;
  /** Clock alone, for example "10:30 AM". Null when no usable zone exists. */
  clock: string | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function usableZone(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const zone = raw.trim();
  if (!zone || UTC_ZONES.has(zone.toLowerCase())) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone }).format(0);
    return zone;
  } catch {
    return null;
  }
}

/** Calendly writes `invitee timezone: Europe/London` into the event text. */
function inviteeZone(windowText: unknown): string | null {
  if (typeof windowText !== "string") return null;
  const match = windowText.match(/^invitee timezone:\s*(\S+)/im);
  return match ? usableZone(match[1]) : null;
}

function formatClock(ms: number, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hour: "numeric",
    minute: "2-digit",
    hour12: true
  }).formatToParts(new Date(ms));
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts
      .filter((p) => p.type === type)
      .map((p) => p.value)
      .join("");
  return `${value("hour")}:${value("minute")} ${value("dayPeriod").toUpperCase()}`;
}

function relativePhrase(minutes: number): string | null {
  if (minutes < -15) return null;
  if (minutes <= 0) return "now";
  if (minutes <= 1) return "in about a minute";
  if (minutes < 8) return `in ${minutes} minutes`;
  if (minutes < 90) {
    const rounded = Math.round(minutes / 5) * 5;
    if (rounded === 60) return "in about 1 hour";
    return `in about ${rounded} minutes`;
  }
  const hours = Math.round(minutes / 60);
  if (Math.abs(minutes - hours * 60) <= 10) return `in about ${hours} hours`;
  return `in about ${minutes} minutes`;
}

function callWhenFromScope(
  scope: { trigger?: unknown; businessTimezone?: unknown },
  nowMs: number
): ReminderClock | null {
  const trigger = asRecord(scope.trigger);
  const rawStart = trigger?.starts_at;
  if (typeof rawStart !== "string" || !rawStart.trim()) return null;
  const startMs = Date.parse(rawStart);
  if (!Number.isFinite(startMs)) return null;
  const minutes = Math.round((startMs - nowMs) / 60000);
  const relative = relativePhrase(minutes);
  if (!relative) return null;
  const zone =
    inviteeZone(trigger?.windowText) ??
    usableZone(trigger?.event_timezone) ??
    usableZone(scope.businessTimezone);
  const clock = zone ? formatClock(startMs, zone) : null;
  const phrase = clock ? `${relative}, at ${clock}` : relative;
  return { phrase, clock };
}

function withReminderClock(
  scope: Record<string, unknown>,
  nowMs = Date.now()
): { scope: Record<string, unknown>; phrase: string | null } {
  const clock = callWhenFromScope(scope, nowMs);
  if (!clock) return { scope, phrase: null };
  // A phrase only exists when trigger was an object with starts_at.
  const trigger = asRecord(scope.trigger) as Record<string, unknown>;
  return {
    phrase: clock.phrase,
    scope: {
      ...scope,
      trigger: {
        ...trigger,
        call_when: clock.phrase,
        ...(clock.clock ? { starts_at_local: clock.clock } : {})
      }
    }
  };
}

function templateMentionsReminderClock(template: string): boolean {
  return (
    template.includes("call_when") ||
    template.includes("starts_at_local") ||
    COUPLE_OF_HOURS.test(template)
  );
}

/**
 * Scope copy for one template render. Null when the template does not
 * mention the clock, or when no real phrase can be computed (no start,
 * or the event is already more than 15 minutes past). Callers then render
 * the original scope unchanged.
 */
export function reminderScopeForTemplate(
  template: string,
  scope: Record<string, unknown>,
  nowMs = Date.now()
): { scope: Record<string, unknown>; phrase: string } | null {
  if (!templateMentionsReminderClock(template)) return null;
  const clocked = withReminderClock(scope, nowMs);
  if (!clocked.phrase) return null;
  return { scope: clocked.scope, phrase: clocked.phrase };
}

/** Swap a fixed "in a couple of hours" for the real phrase. No phrase: unchanged. */
export function applyCoupleOfHours(text: string, phrase: string | null): string {
  if (!phrase) return text;
  return text.replace(/\bin a couple of hours\b/gi, phrase);
}
