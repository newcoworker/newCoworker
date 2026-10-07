/**
 * Which connected accounts block booking open times.
 *
 * The selection is a property of the business's booking page, not of one
 * Google grant: the booking account can be Google, Microsoft, or CalDAV,
 * and the accounts being checked can be any of those. Disconnecting the
 * booking account must not throw away the other checks, so the refs live
 * on `booking_pages.busy_source_refs` rather than on one connection row.
 * These refs are other tokens. The booking account is read separately.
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

async function readStoredBusySourceRefs(businessId: string): Promise<string[]> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("booking_pages")
    .select("busy_source_refs")
    .eq("business_id", businessId)
    .maybeSingle();
  if (error) throw new Error(`readStoredBusySourceRefs: ${error.message}`);
  const row = data as { busy_source_refs?: unknown } | null;
  return parseBusySourceRefList(row?.busy_source_refs);
}

export async function saveBusySourceRefs(
  businessId: string,
  refs: string[]
): Promise<{ ok: true } | { ok: false; detail: "no_booking_page" }> {
  const db = await createSupabaseServiceClient();
  const { data, error } = await db
    .from("booking_pages")
    .update({ busy_source_refs: refs, updated_at: new Date().toISOString() })
    .eq("business_id", businessId)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`saveBusySourceRefs: ${error.message}`);
  if (!data) return { ok: false, detail: "no_booking_page" };
  return { ok: true };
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
  const selected = new Set(await readStoredBusySourceRefs(businessId));
  const { accounts } = await loadCapableAccounts(businessId, booking, selected);
  return {
    booking,
    accounts: accounts.map((account) => ({
      ref: account.ref,
      provider: account.provider,
      label: account.label,
      email: account.email,
      alwaysIncluded: account.alwaysIncluded,
      selected: account.selected,
      needsReauth: account.needsReauth
    }))
  };
}

/**
 * Selected extras to read with their own tokens.
 *
 * A stored ref that no longer matches a calendar-capable account is
 * `stale`: the owner asked that calendar to block, and pretending it is
 * absent would offer times it might still occupy. An inactive row is not
 * stale. The owner turned that account off.
 */
export async function listSelectedBusyConnections(
  businessId: string,
  booking: BookingLink
): Promise<{ connections: SelectedBusyConnection[]; stale: boolean }> {
  const selected = await readStoredBusySourceRefs(businessId);
  if (selected.length === 0) return { connections: [], stale: false };
  const { accounts, suppressedRefs } = await loadCapableAccounts(
    businessId,
    booking,
    new Set(selected)
  );
  const byRef = new Map(accounts.map((account) => [account.ref, account]));
  const connections: SelectedBusyConnection[] = [];
  let stale = false;
  for (const ref of selected) {
    if (suppressedRefs.has(ref)) continue;
    const account = byRef.get(ref);
    if (!account) {
      stale = true;
      continue;
    }
    if (account.alwaysIncluded) continue;
    connections.push({
      ref: account.ref,
      provider: account.provider,
      connectionId: account.connectionId,
      providerConfigKey: account.providerConfigKey
    });
  }
  return { connections, stale };
}
