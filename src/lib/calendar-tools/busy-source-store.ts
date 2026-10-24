/**
 * Which connected accounts the coworker reads, and which extra accounts
 * also receive a copy of a new booking.
 *
 * Reads default to every calendar-capable account. Exclusions live on
 * `booking_pages.calendar_read_exclusions`. A page that still has the old
 * opt-in `busy_source_refs` list is folded into exclusions on first read.
 * An empty legacy list means the owner never chose a subset, so the new
 * default (read all) applies.
 *
 * Slot finding still treats the booking account as the base read. Every
 * other Google, Microsoft, or CalDAV account is merged in unless excluded.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { listWorkspaceOAuthConnections } from "@/lib/db/workspace-oauth-connections";
import { isDeadNangoWorkspaceTransport } from "@/lib/workspace/dead-nango";
import { getPublicCaldavConnection } from "@/lib/db/caldav-connections";
import { connectionEmail } from "@/lib/email/mailbox-options";
import {
  CALDAV_DIRECT_KEY,
  resolveCalendarConnection
} from "@/lib/voice-tools/connections";
import {
  busySourceLabel,
  busySourceRef,
  parseBusySourceRefList,
  workspaceConnectionCanSupplyBusy,
  type BusySourceAccount,
  type BusySourceProvider
} from "@/lib/calendar-tools/busy-sources";
import {
  exclusionsFromLegacyIncludes,
  parseCalendarAccessRefList
} from "@/lib/calendar-tools/calendar-access";

type BookingLink = {
  provider: string;
  connectionId: string;
  providerConfigKey: string;
};

export type SelectedBusyConnection = {
  ref: string;
  provider: BusySourceProvider;
  connectionId: string;
  providerConfigKey: string;
};

type CapableAccount = BusySourceAccount & {
  connectionId: string;
  providerConfigKey: string;
};

type AccessRow = {
  busy_source_refs?: unknown;
  calendar_read_exclusions?: unknown;
  calendar_write_extras?: unknown;
  calendar_access_migrated?: boolean;
  calendar_write_account_ref?: unknown;
  calendar_owner_write_suppressed?: unknown;
};

function cleanWriteAccountRef(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function readAccessRow(businessId: string): Promise<AccessRow | null> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("booking_pages")
    .select(
      "busy_source_refs, calendar_read_exclusions, calendar_write_extras, calendar_access_migrated, calendar_write_account_ref, calendar_owner_write_suppressed"
    )
    .eq("business_id", businessId)
    .eq("is_primary", true)
    .maybeSingle();
  if (error) throw new Error(`readCalendarAccess: ${error.message}`);
  return (data as AccessRow | null) ?? null;
}

export type CalendarAccessPolicy = {
  readExclusions: string[];
  writeExtras: string[];
  /** Pre-migration include list. Unresolved entries still mean "incomplete". */
  legacyIncludes: string[];
  /** Explicit account that receives the booking. Null keeps the default. */
  writeAccountRef?: string | null;
  /** Owner turned off the copy onto the busy-read account. */
  ownerWriteSuppressed?: boolean;
};

/**
 * The read/write policy for this business.
 *
 * A page that has not been migrated yet folds `busy_source_refs` into
 * exclusions and stamps `calendar_access_migrated`. No booking page means
 * the default: read every calendar, write only to the precedence winner.
 */
export async function ensureCalendarAccess(businessId: string): Promise<CalendarAccessPolicy> {
  const row = await readAccessRow(businessId);
  if (!row) {
    return {
      readExclusions: [],
      writeExtras: [],
      legacyIncludes: [],
      writeAccountRef: null,
      ownerWriteSuppressed: false
    };
  }
  const legacy = parseBusySourceRefList(row.busy_source_refs);
  const writeAccountRef = cleanWriteAccountRef(row.calendar_write_account_ref);
  const ownerWriteSuppressed = row.calendar_owner_write_suppressed === true;
  if (row.calendar_access_migrated === true) {
    return {
      readExclusions: parseCalendarAccessRefList(row.calendar_read_exclusions),
      writeExtras: parseCalendarAccessRefList(row.calendar_write_extras),
      legacyIncludes: legacy,
      writeAccountRef,
      ownerWriteSuppressed
    };
  }
  const booking = await resolveCalendarConnection(businessId);
  const { accounts } = await loadCapableAccounts(businessId, booking, new Set());
  const bookingRef = accounts.find((account) => account.alwaysIncluded)?.ref ?? null;
  const exclusions = exclusionsFromLegacyIncludes(
    legacy,
    accounts.map((account) => account.ref),
    bookingRef
  );
  await writeCalendarAccess(businessId, {
    readExclusions: exclusions,
    writeExtras: [],
    migrated: true,
    clearLegacy: false
  });
  return {
    readExclusions: exclusions,
    writeExtras: [],
    legacyIncludes: legacy,
    writeAccountRef,
    ownerWriteSuppressed
  };
}

async function writeCalendarAccess(
  businessId: string,
  args: {
    readExclusions: string[];
    writeExtras: string[];
    migrated: boolean;
    clearLegacy: boolean;
    writeAccountRef?: string | null;
    ownerWriteSuppressed?: boolean;
  }
): Promise<{ ok: true } | { ok: false; detail: "no_booking_page" }> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("booking_pages")
    .update({
      calendar_read_exclusions: args.readExclusions,
      calendar_write_extras: args.writeExtras,
      calendar_access_migrated: args.migrated,
      ...(args.clearLegacy ? { busy_source_refs: [] } : {}),
      // Omit these unless the caller set them, so a migration of the old
      // include list does not wipe an explicit write account or the copy flag.
      ...(args.writeAccountRef !== undefined
        ? { calendar_write_account_ref: args.writeAccountRef }
        : {}),
      ...(args.ownerWriteSuppressed !== undefined
        ? { calendar_owner_write_suppressed: args.ownerWriteSuppressed }
        : {}),
      updated_at: new Date().toISOString()
    })
    .eq("business_id", businessId)
    .eq("is_primary", true)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`saveCalendarAccess: ${error.message}`);
  if (!data) return { ok: false, detail: "no_booking_page" };
  return { ok: true };
}

export async function saveCalendarAccess(
  businessId: string,
  args: {
    readExclusions: string[];
    writeExtras: string[];
    writeAccountRef?: string | null;
    ownerWriteSuppressed?: boolean;
  }
): Promise<{ ok: true } | { ok: false; detail: "no_booking_page" }> {
  return writeCalendarAccess(businessId, { ...args, migrated: true, clearLegacy: true });
}

function isBookingRow(
  booking: BookingLink | null,
  provider: BusySourceProvider,
  connectionId: string,
  providerConfigKey: string
): boolean {
  if (!booking) return false;
  if (provider === "caldav") {
    return booking.provider === "caldav" && booking.connectionId === connectionId;
  }
  return (
    booking.connectionId === connectionId && booking.providerConfigKey === providerConfigKey
  );
}

async function loadCapableAccounts(
  businessId: string,
  booking: BookingLink | null,
  selected: ReadonlySet<string>
): Promise<{ accounts: CapableAccount[]; suppressedRefs: Set<string> }> {
  const [rows, caldav] = await Promise.all([
    listWorkspaceOAuthConnections(businessId),
    getPublicCaldavConnection(businessId)
  ]);
  const accounts: CapableAccount[] = [];
  // Inactive calendar accounts stay out of the picker, and a stored ref to
  // one is not "missing". The owner turned that account off.
  const suppressedRefs = new Set<string>();
  for (const row of rows) {
    // A stray nango row is not a calendar we can read, active or not. Leaving
    // it out of suppressedRefs makes a stored ref stale, so availability does
    // not pretend that calendar was checked.
    if (isDeadNangoWorkspaceTransport(row.transport)) continue;
    const shape = {
      provider_config_key: row.provider_config_key,
      oauth_scope: row.oauth_scope,
      is_active: true as const
    };
    if (row.is_active === false) {
      if (workspaceConnectionCanSupplyBusy(shape)) {
        suppressedRefs.add(busySourceRef("workspace", row.id));
      }
      continue;
    }
    if (!workspaceConnectionCanSupplyBusy({ ...shape, is_active: row.is_active })) {
      continue;
    }
    const key = row.provider_config_key.trim().toLowerCase();
    const provider: BusySourceProvider =
      key === "gmail" || key.startsWith("google") ? "google" : "microsoft";
    const ref = busySourceRef("workspace", row.id);
    const email = connectionEmail(row.metadata ?? {});
    const alwaysIncluded = isBookingRow(booking, provider, row.connection_id, row.provider_config_key);
    accounts.push({
      ref,
      provider,
      label: busySourceLabel(provider, email),
      email,
      alwaysIncluded,
      selected: alwaysIncluded || selected.has(ref),
      needsReauth: row.needs_reauth === true,
      connectionId: row.connection_id,
      providerConfigKey: row.provider_config_key
    });
  }
  if (caldav) {
    const ref = busySourceRef("caldav", caldav.id);
    if (caldav.is_active === false) {
      suppressedRefs.add(ref);
    } else {
      const email = caldav.username?.trim() ? caldav.username.trim() : null;
      const name = caldav.calendar_name?.trim() ? caldav.calendar_name.trim() : email;
      const alwaysIncluded = isBookingRow(booking, "caldav", caldav.id, CALDAV_DIRECT_KEY);
      accounts.push({
        ref,
        provider: "caldav",
        label: busySourceLabel("caldav", name),
        email,
        alwaysIncluded,
        selected: alwaysIncluded || selected.has(ref),
        needsReauth: caldav.needs_reauth === true,
        connectionId: caldav.id,
        providerConfigKey: CALDAV_DIRECT_KEY
      });
    }
  }
  return { accounts, suppressedRefs };
}

export async function listBusySourceAccounts(businessId: string): Promise<{
  booking: BookingLink | null;
  accounts: BusySourceAccount[];
}> {
  const booking = await resolveCalendarConnection(businessId);
  const policy = await ensureCalendarAccess(businessId);
  const excluded = new Set(policy.readExclusions);
  const { accounts } = await loadCapableAccounts(businessId, booking, new Set());
  return {
    booking,
    accounts: accounts.map((account) => ({
      ref: account.ref,
      provider: account.provider,
      label: account.label,
      email: account.email,
      alwaysIncluded: account.alwaysIncluded,
      // Read unless the owner excluded it. The booking calendar stays on.
      selected: account.alwaysIncluded || !excluded.has(account.ref),
      needsReauth: account.needsReauth
    }))
  };
}

/**
 * Extra calendars whose busy time is merged into slot finding.
 *
 * Default: every calendar-capable account except the booking connection
 * (that one is already the base read). The owner's exclusion list removes
 * one. A needs-reauth account is left out: its read would fail and mark
 * the whole availability answer incomplete. A legacy include that points
 * at a calendar we can no longer see is `stale`: availability stays
 * incomplete instead of pretending that calendar was checked. An inactive
 * row is not stale.
 */
export async function listSelectedBusyConnections(
  businessId: string,
  booking: BookingLink
): Promise<{ connections: SelectedBusyConnection[]; stale: boolean }> {
  const policy = await ensureCalendarAccess(businessId);
  const { accounts, suppressedRefs } = await loadCapableAccounts(
    businessId,
    booking,
    new Set()
  );
  const excluded = new Set(policy.readExclusions);
  const connections: SelectedBusyConnection[] = [];
  for (const account of accounts) {
    if (account.alwaysIncluded || excluded.has(account.ref) || account.needsReauth) continue;
    connections.push({
      ref: account.ref,
      provider: account.provider,
      connectionId: account.connectionId,
      providerConfigKey: account.providerConfigKey
    });
  }
  const known = new Set<string>([
    ...accounts.map((account) => account.ref),
    ...suppressedRefs
  ]);
  const stale = policy.legacyIncludes.some((ref) => !known.has(ref));
  return { connections, stale };
}

export type EventReadConnection = SelectedBusyConnection & {
  label: string;
  needsReauth: boolean;
};

/**
 * Every workspace or CalDAV calendar the coworker may search, including
 * the booking account. Exclusions are omitted. A needs-reauth row is
 * still returned so the caller can say the search was incomplete.
 */
export async function listEventReadConnections(
  businessId: string
): Promise<{ booking: BookingLink | null; connections: EventReadConnection[]; policy: CalendarAccessPolicy }> {
  const booking = await resolveCalendarConnection(businessId);
  const policy = await ensureCalendarAccess(businessId);
  const excluded = new Set(policy.readExclusions);
  const { accounts } = await loadCapableAccounts(businessId, booking, new Set());
  const connections: EventReadConnection[] = [];
  for (const account of accounts) {
    // The booking account stays readable even if a stored exclusion names
    // it. Its own availability API is the base read.
    if (excluded.has(account.ref) && !account.alwaysIncluded) continue;
    connections.push({
      ref: account.ref,
      provider: account.provider,
      connectionId: account.connectionId,
      providerConfigKey: account.providerConfigKey,
      label: account.label,
      needsReauth: account.needsReauth
    });
  }
  return { booking, connections, policy };
}

/**
 * Extra Google, Microsoft, or CalDAV calendars that also receive a copy
 * of a new booking. The booking account is not included: it already got
 * the event. A needs-reauth row is skipped (the copy would fail).
 */
export async function listWriteExtraConnections(
  businessId: string
): Promise<SelectedBusyConnection[]> {
  const booking = await resolveCalendarConnection(businessId);
  const policy = await ensureCalendarAccess(businessId);
  if (policy.writeExtras.length === 0) return [];
  const wanted = new Set(policy.writeExtras);
  const { accounts } = await loadCapableAccounts(businessId, booking, new Set());
  const extras: SelectedBusyConnection[] = [];
  for (const account of accounts) {
    if (!wanted.has(account.ref) || account.alwaysIncluded || account.needsReauth) continue;
    extras.push({
      ref: account.ref,
      provider: account.provider,
      connectionId: account.connectionId,
      providerConfigKey: account.providerConfigKey
    });
  }
  return extras;
}

/** Every Google, Microsoft, or CalDAV account that can take a booking copy. */
export async function listCapableCalendarAccounts(businessId: string): Promise<{
  booking: BookingLink | null;
  accounts: CapableAccount[];
}> {
  const booking = await resolveCalendarConnection(businessId);
  const { accounts } = await loadCapableAccounts(businessId, booking, new Set());
  return { booking, accounts };
}
