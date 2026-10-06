/**
 * Which Google calendars block booking availability.
 *
 * The connected account's primary calendar and the shared write calendar
 * are always checked. A second Google account connected as a busy source
 * (`google-busy`) contributes its own primary calendar without a paste or
 * a share. Owners can still paste extra calendar ids that the booking
 * account can already see. That list is stored on the booking connection
 * as `metadata.busy_calendar_ids`. New bookings still go to the shared
 * write calendar.
 *
 * Google freeBusy returns only opaque (Busy) spans. An event marked Free
 * is missing from that array on purpose, and nothing here puts it back.
 * A real out-of-office event is read separately by the caller.
 *
 * There is no "every calendar this account can see" mode. Listing
 * calendars needs a Google scope outside the frozen verified set. The
 * happy path is a second OAuth grant, which can read its own primary
 * calendar with the scopes we already have. Pasting an id remains for a
 * calendar the booking account can already see.
 */

export const BUSY_CALENDAR_IDS_METADATA_KEY = "busy_calendar_ids";

/** Extra calendars beyond primary and the shared write calendar. */
export const BUSY_CALENDAR_LIST_MAX = 10;

const BUSY_CALENDAR_ID_MAX_LENGTH = 256;

/**
 * Email addresses, `group.calendar.google.com` ids, and holiday calendars
 * (`en.usa#holiday@group.v.calendar.google.com`). Slashes and spaces are
 * rejected: they are not calendar ids, and a pasted sentence must not
 * become a query.
 */
const BUSY_CALENDAR_ID_PATTERN = /^[A-Za-z0-9._%+@#-]+$/;

type BusyCalendarWarningReason = "not_shared" | "unreadable";

export type BusyCalendarWarning = {
  id: string;
  reason: BusyCalendarWarningReason;
};

export type FreeBusyCalendarEntry = {
  busy?: Array<{ start: string; end: string }>;
  errors?: Array<{ reason?: string }>;
};

export type BusyCalendarIdSave =
  | { ok: true; ids: string[] }
  | { ok: false; detail: "invalid_calendar_id" | "too_many" };

/**
 * One extra calendar id, or null when it cannot be stored.
 *
 * "primary" is rejected: that alias is always queried, and storing it
 * would only duplicate the connected account.
 */
function parseBusyCalendarId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const id = raw.trim();
  if (id.length === 0 || id.length > BUSY_CALENDAR_ID_MAX_LENGTH) return null;
  if (id.toLowerCase() === "primary") return null;
  if (!BUSY_CALENDAR_ID_PATTERN.test(id)) return null;
  return id;
}

/**
 * Read path. Invalid entries are dropped so a hand-edited metadata value
 * cannot fail availability. Duplicates collapse. The list is capped so a
 * huge blob cannot fan out one events read per id on every page load.
 */
export function parseBusyCalendarIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of raw) {
    const id = parseBusyCalendarId(item);
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ids.push(id);
    if (ids.length >= BUSY_CALENDAR_LIST_MAX) break;
  }
  return ids;
}

/**
 * Write path. Unlike the read path, a bad id is an error: silently
 * dropping a calendar the owner just added would keep offering times
 * that calendar blocks.
 */
export function normalizeBusyCalendarIdsForSave(raw: unknown): BusyCalendarIdSave {
  if (!Array.isArray(raw)) return { ok: false, detail: "invalid_calendar_id" };
  if (raw.length > BUSY_CALENDAR_LIST_MAX) return { ok: false, detail: "too_many" };
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of raw) {
    const id = parseBusyCalendarId(item);
    if (!id) return { ok: false, detail: "invalid_calendar_id" };
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ids.push(id);
  }
  return { ok: true, ids };
}

/**
 * Calendar ids for one Google freeBusy call, in query order.
 *
 * `primary` is the connected account. The shared write calendar follows
 * so bookings already on it keep blocking. Extras follow. The connected
 * account's own email is the same calendar as `primary` and is not
 * queried twice.
 */
export function googleFreeBusyCalendarIds(args: {
  sharedCalendarId: string | null;
  extraCalendarIds: readonly string[];
  accountEmail: string | null;
}): string[] {
  const seen = new Set<string>(["primary"]);
  const ids = ["primary"];
  const accountKey = args.accountEmail?.trim().toLowerCase() ?? "";
  const push = (raw: string | null) => {
    if (typeof raw !== "string") return;
    const id = raw.trim();
    if (id.length === 0) return;
    const key = id.toLowerCase();
    if (key === "primary") return;
    if (accountKey.length > 0 && key === accountKey) return;
    if (seen.has(key)) return;
    seen.add(key);
    ids.push(id);
  };
  push(args.sharedCalendarId);
  for (const extra of args.extraCalendarIds) push(extra);
  return ids;
}

function freeBusyEntry(
  calendars: Record<string, FreeBusyCalendarEntry> | undefined,
  id: string
): FreeBusyCalendarEntry | undefined {
  if (!calendars) return undefined;
  if (Object.prototype.hasOwnProperty.call(calendars, id)) return calendars[id];
  const match = Object.keys(calendars).find((key) => key.toLowerCase() === id.toLowerCase());
  return match ? calendars[match] : undefined;
}

/**
 * Per-calendar freeBusy failures.
 *
 * `notFound` is what Google returns when the connected account cannot see
 * that calendar at all (it was never shared, or the id is wrong). Any
 * other error, or a missing entry, is `unreadable`.
 */
export function freeBusyCalendarWarnings(
  calendars: Record<string, FreeBusyCalendarEntry> | undefined,
  ids: readonly string[]
): BusyCalendarWarning[] {
  const warnings: BusyCalendarWarning[] = [];
  for (const id of ids) {
    const entry = freeBusyEntry(calendars, id);
    const errors = entry?.errors ?? [];
    if (entry && errors.length === 0) continue;
    const notShared = errors.some((error) => error.reason === "notFound");
    warnings.push({ id, reason: notShared ? "not_shared" : "unreadable" });
  }
  return warnings;
}
