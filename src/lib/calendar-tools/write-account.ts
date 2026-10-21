/**
 * Which account a booking is written to, and when the owner still needs a copy.
 *
 * Busy times are read from one Google or Microsoft account (the owner's
 * calendar). The shared calendar may live on a different
 * connected account. A booking that lands only on that other account never
 * shows on the owner's phone, and `calendar_write_extras` being empty used
 * to mean "do not copy it anywhere."
 *
 * The owner's busy-read account is added as a write target when those
 * accounts differ, unless the owner turned that copy off. The copy is not
 * a second busy check: that calendar is already read, and overlapping
 * intervals from the shared calendar and the copy are one appointment.
 *
 * Creating a shared calendar must reuse a stored shared_calendar_id.
 * A second account must not grow another calendar of the same name.
 * An inactive row, a row that needs reauth, or a row on the other
 * provider is not a token this host can write. When both providers
 * already store an id, busy checks read the same calendar new bookings
 * are written to. A stored id that cannot be written is still read
 * when it is the only one, and a new calendar is not created beside it.
 */

import { providerFromKey } from "@/lib/voice-tools/connections";
import { isDeadNangoWorkspaceTransport } from "@/lib/workspace/dead-nango";

export type CalendarAccountLink = {
  connectionId: string;
  providerConfigKey: string;
};

export function sameCalendarAccount(
  a: CalendarAccountLink | null | undefined,
  b: CalendarAccountLink | null | undefined
): boolean {
  if (!a || !b) return false;
  return a.connectionId === b.connectionId && a.providerConfigKey === b.providerConfigKey;
}

type SharedCalendarRow = {
  id: string;
  connection_id: string;
  provider_config_key: string;
  metadata: Record<string, unknown> | null;
  is_active?: boolean;
  needs_reauth?: boolean;
  transport?: string | null;
};

export function sharedCalendarIdFromMetadata(
  metadata: Record<string, unknown> | null | undefined
): string | null {
  if (!metadata) return null;
  const id = metadata.shared_calendar_id;
  if (typeof id !== "string") return null;
  const trimmed = id.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export type PickedSharedCalendar = SharedCalendarRow & { calendarId: string };

function canWriteSharedRow(row: PickedSharedCalendar): boolean {
  return row.is_active !== false && row.needs_reauth !== true;
}

/**
 * A stored shared calendar busy checks must still see.
 *
 * Prefer a calendar this host can write, so open times are read from
 * the same calendar new bookings land on. The preferred host's own id
 * wins when that row can be written. Otherwise the first same-provider
 * row that can be written. A preferred id that cannot be written is
 * kept when nothing else on that provider can be written. Then any
 * row that can be written, then any remaining stored id. A dead broker
 * row is not a calendar we can read.
 */
export function pickReadableSharedCalendar(
  rows: readonly SharedCalendarRow[],
  preferred: CalendarAccountLink | null
): PickedSharedCalendar | null {
  const stored: PickedSharedCalendar[] = [];
  for (const row of rows) {
    if (isDeadNangoWorkspaceTransport(row.transport)) continue;
    const calendarId = sharedCalendarIdFromMetadata(row.metadata);
    if (!calendarId) continue;
    stored.push({ ...row, calendarId });
  }
  if (stored.length === 0) return null;
  const wantedProvider = preferred ? providerFromKey(preferred.providerConfigKey) : null;
  if (preferred) {
    const onPreferred = stored.find((row) => sameCalendarAccount(rowToLink(row), preferred));
    if (onPreferred && canWriteSharedRow(onPreferred)) return onPreferred;
  }
  if (wantedProvider) {
    const sameProvider = stored.find(
      (row) => providerFromKey(row.provider_config_key) === wantedProvider && canWriteSharedRow(row)
    );
    if (sameProvider) return sameProvider;
  }
  if (preferred) {
    const onPreferred = stored.find((row) => sameCalendarAccount(rowToLink(row), preferred));
    if (onPreferred) return onPreferred;
  }
  const writable = stored.find((row) => canWriteSharedRow(row));
  return writable ?? stored[0];
}

/**
 * The stored shared calendar, if a connection can still be written.
 *
 * Prefer the connection the resolver would write on when THAT row already
 * stores an id. Otherwise reuse the first other row of the same provider
 * that is still active and does not need reauth. A dead broker row, a
 * disabled row, a row that needs reauth, or a row on the other provider
 * is not a calendar this token can write.
 */
export function pickStoredSharedCalendar(
  rows: readonly SharedCalendarRow[],
  preferred: CalendarAccountLink | null
): PickedSharedCalendar | null {
  const wantedProvider = preferred ? providerFromKey(preferred.providerConfigKey) : null;
  const usable: PickedSharedCalendar[] = [];
  for (const row of rows) {
    if (isDeadNangoWorkspaceTransport(row.transport)) continue;
    if (row.is_active === false || row.needs_reauth === true) continue;
    if (wantedProvider && providerFromKey(row.provider_config_key) !== wantedProvider) continue;
    const calendarId = sharedCalendarIdFromMetadata(row.metadata);
    if (!calendarId) continue;
    usable.push({ ...row, calendarId });
  }
  if (usable.length === 0) return null;
  if (preferred) {
    const onPreferred = usable.find((row) => sameCalendarAccount(rowToLink(row), preferred));
    if (onPreferred) return onPreferred;
  }
  return usable[0];
}

function rowToLink(row: SharedCalendarRow): CalendarAccountLink {
  return { connectionId: row.connection_id, providerConfigKey: row.provider_config_key };
}

type BusyReadCandidate = CalendarAccountLink & {
  ref: string;
  email: string | null;
  needsReauth: boolean;
};

/**
 * The account whose calendar the owner actually looks at.
 *
 * A connected account whose address is the business owner's email wins.
 * Otherwise the account the booking resolver reads for busy time.
 */
export function pickBusyReadAccount<T extends BusyReadCandidate>(
  accounts: readonly T[],
  ownerEmail: string | null,
  booking: CalendarAccountLink | null
): T | null {
  const owner = (ownerEmail ?? "").trim().toLowerCase();
  if (owner.length > 0) {
    const match = accounts.find(
      (account) => (account.email ?? "").trim().toLowerCase() === owner
    );
    if (match) return match;
  }
  if (!booking) return null;
  return accounts.find((account) => sameCalendarAccount(account, booking)) ?? null;
}

type WriteAccountCandidate = CalendarAccountLink & { ref: string };

/**
 * The account that receives the canonical booking event.
 *
 * An explicit choice wins. Otherwise the connection that already stores
 * the shared calendar. Otherwise the booking connection.
 */
export function resolveWriteAccount<T extends WriteAccountCandidate>(
  accounts: readonly T[],
  chosenRef: string | null,
  stored: CalendarAccountLink | null,
  booking: CalendarAccountLink | null
): T | null {
  if (chosenRef) {
    const chosen = accounts.find((account) => account.ref === chosenRef);
    if (chosen) return chosen;
  }
  if (stored) {
    const host = accounts.find((account) => sameCalendarAccount(account, stored));
    if (host) return host;
  }
  if (!booking) return null;
  return accounts.find((account) => sameCalendarAccount(account, booking)) ?? null;
}

type OwnerVisibilityPlan = {
  mismatch: boolean;
  /** Workspace or CalDAV ref to copy the event onto. Null when we cannot write. */
  copyRef: string | null;
  /** Owner address to add as an attendee when a copy cannot be written. */
  inviteEmail: string | null;
};

/**
 * Default visibility when the write account is not the busy-read account.
 *
 * A copy is the default. The owner can turn it off. A needs-reauth account
 * cannot take the copy, so the owner's email is invited onto the event
 * instead. Inviting AND copying would put two events on that phone.
 */
export function planOwnerVisibility(args: {
  write: CalendarAccountLink | null;
  busy: BusyReadCandidate | null;
  suppressed: boolean;
  ownerEmail: string | null;
}): OwnerVisibilityPlan {
  if (!args.write || !args.busy) {
    return { mismatch: false, copyRef: null, inviteEmail: null };
  }
  const mismatch = !sameCalendarAccount(args.write, args.busy);
  if (!mismatch || args.suppressed) {
    return { mismatch, copyRef: null, inviteEmail: null };
  }
  if (!args.busy.needsReauth) {
    return { mismatch: true, copyRef: args.busy.ref, inviteEmail: null };
  }
  const email = (args.ownerEmail ?? args.busy.email ?? "").trim();
  return {
    mismatch: true,
    copyRef: null,
    inviteEmail: email.length > 0 ? email : null
  };
}

/**
 * Write targets besides the canonical calendar.
 *
 * The canonical account is omitted: the booking event is already there.
 * The owner copy is included once, even if it was also checked by hand.
 * Nothing here is added to the busy-read list. That calendar is already
 * queried, and a second read of the same appointment would double-book
 * the slot check.
 */
export function effectiveWriteTargets(args: {
  explicitRefs: readonly string[];
  copyRef: string | null;
  canonicalRef: string | null;
}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (ref: string | null) => {
    if (!ref || ref === args.canonicalRef || seen.has(ref)) return;
    seen.add(ref);
    out.push(ref);
  };
  for (const ref of args.explicitRefs) push(ref);
  push(args.copyRef);
  return out;
}

export type CanonicalWriteChoice = {
  connectionId: string;
  providerConfigKey: string;
  provider: "google" | "microsoft" | "caldav";
  calendarId: string;
  accountRef: string;
  accountEmail: string | null;
  /** True when the event goes to the stored shared calendar, not a new one. */
  usesStoredCalendar: boolean;
};

export function canonicalFromChoice(args: {
  chosenRef: string | null;
  accounts: readonly (WriteAccountCandidate & {
    provider: "google" | "microsoft" | "caldav";
    email: string | null;
    needsReauth: boolean;
  })[];
  stored: (CalendarAccountLink & { calendarId: string }) | null;
}): CanonicalWriteChoice | null {
  if (!args.chosenRef) return null;
  const account = args.accounts.find((row) => row.ref === args.chosenRef);
  if (!account || account.needsReauth) return null;
  const storedHere =
    args.stored !== null && sameCalendarAccount(account, args.stored);
  return {
    connectionId: account.connectionId,
    providerConfigKey: account.providerConfigKey,
    provider: account.provider,
    calendarId: storedHere ? args.stored!.calendarId : "primary",
    accountRef: account.ref,
    accountEmail: account.email,
    usesStoredCalendar: storedHere
  };
}

export type WrittenCalendarRecord = {
  role: "booking" | "owner" | "extra" | "mirror";
  provider: string;
  calendarId: string;
  eventId: string;
  accountRef: string | null;
  accountEmail: string | null;
  connectionId: string | null;
  providerConfigKey: string | null;
};

/**
 * The connection that already received the booking event.
 *
 * A later copy onto that same connection would insert the event twice.
 * The first booking record wins. Anything else in the list is ignored.
 */
export function alreadyWrittenLink(
  records: readonly unknown[]
): { connectionId: string; providerConfigKey: string } | null {
  for (const raw of records) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Partial<WrittenCalendarRecord>;
    if (record.role !== "booking") continue;
    if (typeof record.connectionId !== "string" || typeof record.providerConfigKey !== "string") {
      continue;
    }
    const connectionId = record.connectionId.trim();
    const providerConfigKey = record.providerConfigKey.trim();
    if (!connectionId || !providerConfigKey) continue;
    return { connectionId, providerConfigKey };
  }
  return null;
}

const WRITTEN_ROLES = new Set(["booking", "owner", "extra", "mirror"]);
const WRITTEN_CALENDAR_CAP = 20;

export function writtenCalendarRecord(
  raw: Partial<WrittenCalendarRecord> | null | undefined
): WrittenCalendarRecord | null {
  if (!raw) return null;
  const role = raw.role;
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  const calendarId = typeof raw.calendarId === "string" ? raw.calendarId.trim() : "";
  const eventId = typeof raw.eventId === "string" ? raw.eventId.trim() : "";
  if (!role || !WRITTEN_ROLES.has(role) || !provider || !calendarId || !eventId) return null;
  return {
    role,
    provider,
    calendarId,
    eventId,
    accountRef: typeof raw.accountRef === "string" && raw.accountRef.trim() ? raw.accountRef.trim() : null,
    accountEmail:
      typeof raw.accountEmail === "string" && raw.accountEmail.trim()
        ? raw.accountEmail.trim()
        : null,
    connectionId:
      typeof raw.connectionId === "string" && raw.connectionId.trim()
        ? raw.connectionId.trim()
        : null,
    providerConfigKey:
      typeof raw.providerConfigKey === "string" && raw.providerConfigKey.trim()
        ? raw.providerConfigKey.trim()
        : null
  };
}

/** Drop blanks and duplicates. Cap the list so one booking cannot store an unbounded blob. */
export function mergeWrittenCalendars(
  records: readonly (Partial<WrittenCalendarRecord> | null | undefined)[]
): WrittenCalendarRecord[] {
  const out: WrittenCalendarRecord[] = [];
  const seen = new Set<string>();
  for (const raw of records) {
    const record = writtenCalendarRecord(raw);
    if (!record) continue;
    const key = `${record.role}:${record.provider}:${record.calendarId}:${record.eventId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(record);
    if (out.length >= WRITTEN_CALENDAR_CAP) break;
  }
  return out;
}
