/**
 * Connected accounts that block booking open times.
 *
 * The booking account's main calendar, and the shared write calendar, are
 * always checked with the booking connection's token. Owners additionally
 * check other accounts already connected under Integrations. Each checked
 * account is read with THAT account's token, against its main calendar.
 * There is no second OAuth and no calendarList scope: "primary" / the
 * mailbox default is the calendar the existing grants can already read.
 *
 * Stored refs live on `booking_pages.busy_source_refs` as
 * `workspace:<uuid>` or `caldav:<uuid>`. Pasted calendar ids
 * (`metadata.busy_calendar_ids`) stay a separate power-user list of
 * calendars the booking account can already see.
 */

export const BUSY_SOURCE_REF_MAX = 10;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Workspace keys that are calendar connections when the granted scope is
 * unknown (Nango rows store a null scope). Mail-only keys are not.
 */
const CALENDAR_KEYS_WHEN_SCOPE_UNKNOWN = new Set([
  "google",
  "google-calendar",
  "outlook",
  "outlook-calendar"
]);

const MAIL_ONLY_KEYS = new Set(["gmail", "google-mail"]);

export type BusySourceProvider = "google" | "microsoft" | "caldav";

export type BusySourceAccount = {
  ref: string;
  provider: BusySourceProvider;
  label: string;
  email: string | null;
  /** The booking connection. Always read. Not stored as a selected ref. */
  alwaysIncluded: boolean;
  selected: boolean;
  needsReauth: boolean;
};

export type BusySourceRef =
  | { kind: "workspace"; id: string }
  | { kind: "caldav"; id: string };

export function busySourceRef(kind: BusySourceRef["kind"], id: string): string {
  return `${kind}:${id}`;
}

export function parseBusySourceRef(raw: unknown): BusySourceRef | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const split = trimmed.indexOf(":");
  if (split <= 0) return null;
  const kind = trimmed.slice(0, split).toLowerCase();
  const id = trimmed.slice(split + 1).trim().toLowerCase();
  if (kind !== "workspace" && kind !== "caldav") return null;
  if (!UUID_PATTERN.test(id)) return null;
  return { kind, id };
}

/**
 * Read path. Invalid entries are dropped. Duplicates collapse. The list is
 * capped so one page load cannot fan out an unbounded number of token reads.
 */
export function parseBusySourceRefList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const item of raw) {
    const parsed = parseBusySourceRef(item);
    if (!parsed) continue;
    const ref = busySourceRef(parsed.kind, parsed.id);
    if (seen.has(ref)) continue;
    seen.add(ref);
    refs.push(ref);
    if (refs.length >= BUSY_SOURCE_REF_MAX) break;
  }
  return refs;
}

export type BusySourceSave =
  | { ok: true; refs: string[] }
  | { ok: false; detail: "invalid_connection" | "too_many" };

/**
 * Write path. A ref the owner cannot select is an error: dropping it
 * would keep offering times that account blocks, or would look saved
 * when it was not.
 *
 * `selectable` is every calendar-capable account except the booking
 * account (that one is always read and is not stored).
 */
export function normalizeBusySourceRefsForSave(
  raw: unknown,
  selectable: ReadonlySet<string>
): BusySourceSave {
  if (!Array.isArray(raw)) return { ok: false, detail: "invalid_connection" };
  if (raw.length > BUSY_SOURCE_REF_MAX) return { ok: false, detail: "too_many" };
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const item of raw) {
    const parsed = parseBusySourceRef(item);
    if (!parsed) return { ok: false, detail: "invalid_connection" };
    const ref = busySourceRef(parsed.kind, parsed.id);
    if (!selectable.has(ref)) return { ok: false, detail: "invalid_connection" };
    if (seen.has(ref)) continue;
    seen.add(ref);
    refs.push(ref);
  }
  return { ok: true, refs };
}

/**
 * Whether a workspace row can supply calendar busy.
 *
 * A granted scope is proof. Null scope is unknown, which stays eligible
 * only for keys that are calendar connections by product (the all-in-one
 * Google/Microsoft grants and the dedicated calendar keys). A mail-only
 * key with a null scope is not a calendar. An inactive row cannot.
 * `needs_reauth` is still listed: the owner has to see it, and a selected
 * dead grant marks availability incomplete instead of quietly vanishing.
 */
export function workspaceConnectionCanSupplyBusy(row: {
  provider_config_key: string;
  oauth_scope: string | null;
  is_active: boolean;
}): boolean {
  if (row.is_active === false) return false;
  const key = row.provider_config_key.trim().toLowerCase();
  const provider = workspaceCalendarProvider(key);
  if (!provider) return false;
  const scope = row.oauth_scope;
  if (typeof scope === "string" && scope.length > 0) {
    return scopeGrantsCalendar(provider, scope);
  }
  if (MAIL_ONLY_KEYS.has(key)) return false;
  return CALENDAR_KEYS_WHEN_SCOPE_UNKNOWN.has(key);
}

function workspaceCalendarProvider(key: string): "google" | "microsoft" | null {
  if (key === "gmail" || key.startsWith("google")) return "google";
  if (key.startsWith("outlook")) return "microsoft";
  return null;
}

function scopeGrantsCalendar(provider: "google" | "microsoft", scope: string): boolean {
  if (provider === "google") {
    // calendar.events covers the events read. calendar.events.freebusy is
    // the freeBusy call. calendar.app.created alone cannot read primary.
    return scope.includes("calendar.events") || scope.includes("calendar.freebusy");
  }
  // Calendars.Read is a prefix of ReadWrite and Read.Shared.
  return scope.includes("Calendars.Read");
}

export function busySourceProviderLabel(provider: BusySourceProvider): string {
  if (provider === "google") return "Google";
  if (provider === "microsoft") return "Microsoft 365";
  return "CalDAV";
}

export function busySourceLabel(provider: BusySourceProvider, email: string | null): string {
  const name = busySourceProviderLabel(provider);
  const trimmed = email?.trim() ?? "";
  return trimmed.length > 0 ? `${name}: ${trimmed}` : name;
}
