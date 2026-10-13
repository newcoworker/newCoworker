/**
 * Which calendars the coworker reads, and which extra calendars also
 * receive a copy of a new booking.
 *
 * Reads default to every connected calendar. The owner excludes one by
 * storing its ref. Writes default to the precedence winner only
 * (`resolveCalendarConnection`). `calendar_write_extras` adds calendars.
 *
 * Refs are `workspace:<uuid>`, `caldav:<uuid>`, or a scheduling-platform
 * ref (`vagaro|acuity|cal|calendly:<uuid>`). The legacy
 * `booking_pages.busy_source_refs` column is an include-list of extra
 * workspace/caldav calendars. {@link exclusionsFromLegacyIncludes} folds
 * that into this exclude-list once.
 */

export const CALENDAR_ACCESS_REF_MAX = 30;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const REF_KINDS = ["workspace", "caldav", "vagaro", "acuity", "cal", "calendly"] as const;

export type CalendarAccessKind = (typeof REF_KINDS)[number];

const KIND_SET = new Set<string>(REF_KINDS);

export function calendarAccessRef(kind: CalendarAccessKind, id: string): string {
  return `${kind}:${id.toLowerCase()}`;
}

function parseCalendarAccessRef(
  raw: unknown
): { kind: CalendarAccessKind; id: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const split = trimmed.indexOf(":");
  if (split <= 0) return null;
  const kind = trimmed.slice(0, split).toLowerCase();
  const id = trimmed.slice(split + 1).trim().toLowerCase();
  if (!KIND_SET.has(kind)) return null;
  if (!UUID_PATTERN.test(id)) return null;
  return { kind: kind as CalendarAccessKind, id };
}

/** Read path. Invalid entries drop. Duplicates collapse. Capped. */
export function parseCalendarAccessRefList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const item of raw) {
    const parsed = parseCalendarAccessRef(item);
    if (!parsed) continue;
    const ref = calendarAccessRef(parsed.kind, parsed.id);
    if (seen.has(ref)) continue;
    seen.add(ref);
    refs.push(ref);
    if (refs.length >= CALENDAR_ACCESS_REF_MAX) break;
  }
  return refs;
}

export type CalendarAccessSave =
  | { ok: true; refs: string[] }
  | { ok: false; detail: "invalid_connection" | "too_many" };

/**
 * Write path. A ref the owner cannot select is an error, so a checkbox
 * the UI offered cannot look saved when it was dropped.
 */
export function normalizeCalendarAccessRefsForSave(
  raw: unknown,
  allowed: ReadonlySet<string>
): CalendarAccessSave {
  if (!Array.isArray(raw)) return { ok: false, detail: "invalid_connection" };
  if (raw.length > CALENDAR_ACCESS_REF_MAX) return { ok: false, detail: "too_many" };
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const item of raw) {
    const parsed = parseCalendarAccessRef(item);
    if (!parsed) return { ok: false, detail: "invalid_connection" };
    const ref = calendarAccessRef(parsed.kind, parsed.id);
    if (!allowed.has(ref)) return { ok: false, detail: "invalid_connection" };
    if (seen.has(ref)) continue;
    seen.add(ref);
    refs.push(ref);
  }
  return { ok: true, refs };
}

/**
 * Fold the legacy opt-in busy list into read exclusions.
 *
 * An empty include list means the owner never chose a subset. The new
 * default reads every calendar, so the exclusion list stays empty.
 *
 * A non-empty include list is a deliberate subset (plus the booking
 * calendar, which the old UI always read and did not store). Every other
 * capable ref becomes an exclusion, so that choice survives.
 */
export function exclusionsFromLegacyIncludes(
  legacyIncludes: readonly string[],
  capableRefs: readonly string[],
  bookingRef: string | null
): string[] {
  if (legacyIncludes.length === 0) return [];
  const keep = new Set(legacyIncludes);
  if (bookingRef) keep.add(bookingRef);
  const exclusions: string[] = [];
  const seen = new Set<string>();
  for (const ref of capableRefs) {
    if (keep.has(ref) || seen.has(ref)) continue;
    seen.add(ref);
    exclusions.push(ref);
    if (exclusions.length >= CALENDAR_ACCESS_REF_MAX) break;
  }
  return exclusions;
}

/**
 * Bookings "Book up to" (`booking_pages.max_advance_days`). The outreach
 * guard and `calendar_search_events` look this far ahead. 14 is only the
 * stand-in when the business has no booking page. 60 is the longest
 * choice that control offers.
 */
export const BOOKING_HORIZON_FALLBACK_DAYS = 14;
const BOOKING_HORIZON_MAX_DAYS = 60;

/** A stored Book up to value, or 14 when the page did not set one. */
export function normalizeBookingHorizonDays(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    return BOOKING_HORIZON_FALLBACK_DAYS;
  }
  if (raw > BOOKING_HORIZON_MAX_DAYS) return BOOKING_HORIZON_MAX_DAYS;
  return raw;
}

/**
 * The window a search actually uses. An omitted `days` follows `horizon`.
 * An explicit `days` cannot see past that horizon.
 */
export function resolveSearchWindowDays(days: number | undefined, horizon: number): number {
  const cap = normalizeBookingHorizonDays(horizon);
  if (typeof days !== "number" || !Number.isFinite(days)) return cap;
  const rounded = Math.floor(days);
  if (rounded < 1) return 1;
  if (rounded > cap) return cap;
  return rounded;
}

/**
 * Bound for a caller that already chose the window. Omitted days stay at
 * the 14-day stand-in. Nothing looks further than 60.
 */
export function clampCalendarSearchDays(days: number | undefined): number {
  if (typeof days !== "number" || !Number.isFinite(days)) return BOOKING_HORIZON_FALLBACK_DAYS;
  const rounded = Math.floor(days);
  if (rounded < 1) return 1;
  if (rounded > BOOKING_HORIZON_MAX_DAYS) return BOOKING_HORIZON_MAX_DAYS;
  return rounded;
}
