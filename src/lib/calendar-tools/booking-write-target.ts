/**
 * Where a booking is written, and whether the owner still needs a copy.
 *
 * The pure decisions live in write-account.ts. This module loads the
 * booking page, the connected accounts, and the stored shared calendar.
 */

import { getBusiness } from "@/lib/db/businesses";
import { logger } from "@/lib/logger";
import {
  ensureCalendarAccess,
  listCapableCalendarAccounts,
  type SelectedBusyConnection
} from "@/lib/calendar-tools/busy-source-store";
import { getSharedCalendar, SHARED_CALENDAR_NAME } from "@/lib/calendar-tools/shared-calendar";
import {
  canonicalFromChoice,
  pickBusyReadAccount,
  planOwnerVisibility,
  resolveWriteAccount,
  sameCalendarAccount,
  type CalendarAccountLink,
  type CanonicalWriteChoice
} from "@/lib/calendar-tools/write-account";

export type BookingWritePlan = {
  canonical: CanonicalWriteChoice | null;
  inviteEmail: string | null;
  /** True when the chosen account must not grow a new shared calendar. */
  skipSharedCreate: boolean;
};

export type BookingWriteChoice = {
  ref: string;
  email: string | null;
  provider: string;
  label: string;
};

export type BookingWriteDescription = BookingWritePlan & {
  writeCalendarId: string | null;
  writeCalendarName: string | null;
  writeAccountEmail: string | null;
  /** Account that receives the booking, after the default rules. */
  writeAccountRef: string | null;
  /** Explicit choice stored on the booking page. Null keeps the default. */
  chosenWriteAccountRef: string | null;
  busyReadEmail: string | null;
  busyReadRef: string | null;
  mismatch: boolean;
  ownerCopy: boolean;
  ownerCopyRef: string | null;
  ownerWriteSuppressed: boolean;
  writeAccountChoices: BookingWriteChoice[];
};

export async function describeBookingWrite(businessId: string): Promise<BookingWriteDescription> {
  const [capable, policy, shared, business] = await Promise.all([
    listCapableCalendarAccounts(businessId),
    ensureCalendarAccess(businessId),
    getSharedCalendar(businessId),
    getBusiness(businessId)
  ]);
  const ownerEmail = business?.owner_email?.trim() ? business.owner_email.trim() : null;
  const accounts = capable.accounts.map((account) => ({
    ref: account.ref,
    connectionId: account.connectionId,
    providerConfigKey: account.providerConfigKey,
    provider: account.provider,
    email: account.email,
    needsReauth: account.needsReauth,
    label: account.label
  }));
  const booking: CalendarAccountLink | null = capable.booking
    ? {
        connectionId: capable.booking.connectionId,
        providerConfigKey: capable.booking.providerConfigKey
      }
    : null;
  const stored = shared
    ? {
        connectionId: shared.conn.connectionId,
        providerConfigKey: shared.conn.providerConfigKey,
        calendarId: shared.calendarId
      }
    : null;
  const bookingProvider = capable.booking?.provider ?? null;
  const matchesBookingProvider = (provider: string) =>
    bookingProvider === null || provider === bookingProvider;
  const rawChosen = policy.writeAccountRef ?? null;
  const chosenAccount = rawChosen ? accounts.find((account) => account.ref === rawChosen) : null;
  // A choice the booking connection cannot write (the other provider) is
  // ignored. Treating it as canonical would skip the stored shared calendar
  // and then discard the choice, so the booking would miss that calendar.
  const chosenRef =
    chosenAccount && !chosenAccount.needsReauth && matchesBookingProvider(chosenAccount.provider)
      ? rawChosen
      : null;
  const write = resolveWriteAccount(accounts, chosenRef, stored, booking);
  const busy = pickBusyReadAccount(accounts, ownerEmail, booking);
  const visibility = planOwnerVisibility({
    write,
    busy,
    suppressed: policy.ownerWriteSuppressed === true,
    ownerEmail
  });
  const canonical = canonicalFromChoice({ chosenRef, accounts, stored });
  const skipSharedCreate = canonical !== null && !canonical.usesStoredCalendar;
  const sharedAccount = stored
    ? accounts.find((account) => sameCalendarAccount(account, stored)) ?? null
    : null;
  const writeAccount = write ?? sharedAccount;
  let writeCalendarId: string | null = null;
  let writeCalendarName: string | null = null;
  if (canonical?.usesStoredCalendar) {
    writeCalendarId = canonical.calendarId;
    writeCalendarName = SHARED_CALENDAR_NAME;
  } else if (!canonical && shared) {
    writeCalendarId = shared.calendarId;
    writeCalendarName = SHARED_CALENDAR_NAME;
  }
  return {
    canonical,
    inviteEmail: visibility.inviteEmail,
    skipSharedCreate,
    writeCalendarId,
    writeCalendarName,
    writeAccountEmail: writeAccount?.email ?? null,
    writeAccountRef: writeAccount?.ref ?? null,
    chosenWriteAccountRef: chosenRef,
    busyReadEmail: busy?.email ?? null,
    busyReadRef: busy?.ref ?? null,
    mismatch: visibility.mismatch,
    ownerCopy: visibility.copyRef !== null,
    ownerCopyRef: visibility.copyRef,
    ownerWriteSuppressed: policy.ownerWriteSuppressed === true,
    writeAccountChoices: accounts
      .filter((account) => !account.needsReauth && matchesBookingProvider(account.provider))
      .map((account) => ({
        ref: account.ref,
        email: account.email,
        provider: account.provider,
        label: account.label
      }))
  };
}

export async function loadBookingWritePlan(businessId: string): Promise<BookingWritePlan> {
  const described = await describeBookingWrite(businessId);
  return {
    canonical: described.canonical,
    inviteEmail: described.inviteEmail,
    skipSharedCreate: described.skipSharedCreate
  };
}

/**
 * The busy-read account to copy a booking onto, when that account is not
 * the one that already received the event. Null when the copy is off,
 * unnecessary, or the account cannot be written.
 */
export async function ownerCopyConnection(
  businessId: string
): Promise<SelectedBusyConnection | null> {
  try {
    const described = await describeBookingWrite(businessId);
    if (!described.ownerCopyRef) return null;
    const capable = await listCapableCalendarAccounts(businessId);
    const account = capable.accounts.find((row) => row.ref === described.ownerCopyRef);
    if (!account || account.needsReauth) return null;
    return {
      ref: account.ref,
      provider: account.provider,
      connectionId: account.connectionId,
      providerConfigKey: account.providerConfigKey
    };
  } catch (err) {
    logger.warn("booking write target: owner copy lookup failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}
