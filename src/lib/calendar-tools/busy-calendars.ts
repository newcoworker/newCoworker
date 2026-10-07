/**
 * Google calendars that block booking availability on the booking account.
 *
 * The connected account's primary calendar and the shared write calendar
 * are always checked, with that account's token. Other calendars block
 * only when their Integrations account is checked (`busy_source_refs`),
 * and those are read with their own tokens. New bookings still go to the
 * shared write calendar.
 *
 * Google freeBusy returns only opaque (Busy) spans. An event marked Free
 * is missing from that array on purpose, and nothing here puts it back.
 * A real out-of-office event is read separately by the caller.
 */

export type BusyCalendarWarningReason = "not_shared" | "unreadable";

export type BusyCalendarWarning = {
  id: string;
  reason: BusyCalendarWarningReason;
};

export type FreeBusyCalendarEntry = {
  busy?: Array<{ start: string; end: string }>;
  errors?: Array<{ reason?: string }>;
};

/**
 * Calendar ids for one Google freeBusy call, in query order.
 *
 * `primary` is the connected account. The shared write calendar follows
 * so bookings already on it keep blocking. A blank id, or the `primary`
 * alias, is the same calendar and is not queried twice.
 */
export function googleFreeBusyCalendarIds(args: { sharedCalendarId: string | null }): string[] {
  const ids = ["primary"];
  if (typeof args.sharedCalendarId !== "string") return ids;
  const id = args.sharedCalendarId.trim();
  if (id.length === 0) return ids;
  if (id.toLowerCase() === "primary") return ids;
  ids.push(id);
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
 * that calendar at all. Any other error, or a missing entry, is
 * `unreadable`.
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
