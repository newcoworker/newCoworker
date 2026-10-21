/**
 * Move or delete the copies recorded on calendar_booking_dedupe.written_calendars.
 *
 * A booking can land on one calendar and also be copied onto the owner's
 * busy-read calendar and any extra calendars they checked. Reschedule and
 * cancel already change the primary event. These copies are separate events,
 * and a copy left at the old time is what the owner sees on their phone.
 *
 * The booking record (role "booking") is the primary event. The caller has
 * already moved or deleted it, so this module does not write it again. A
 * second patch of that event can email the guest a second time.
 *
 * A copy that is already gone (HTTP 404 or 410) counts as success. Any other
 * error is logged and tried again, three times with a short pause, the same
 * budget the booking confirm write uses when it records the primary event.
 * Nothing here fails the reschedule or cancel that already succeeded.
 *
 * Afterwards the ledger list matches what still exists. A moved copy stays.
 * A deleted copy, or one that was already gone, comes off the list. A copy
 * that could not be deleted is parked on its ledger row, off the live slot,
 * so a later sync of the same event can try again.
 */
import { workspaceProxyStatusForBusiness } from "@/lib/workspace/proxy";
import {
  cancelCaldavAppointment,
  rescheduleCaldavAppointment
} from "@/lib/calendar-tools/caldav";
import { wallClockInZone } from "@/lib/calendar-tools/wall-clock";
import {
  mergeWrittenCalendars,
  type WrittenCalendarRecord
} from "@/lib/calendar-tools/write-account";
import { deleteBookingClaim } from "@/lib/calendar-tools/booking-dedupe";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";

const COPY_ATTEMPTS = 3;
const COPY_RETRY_MS = 250;
const GONE_STATUS = new Set([404, 410]);
/** Far enough in the past that a parked row cannot block a live slot. */
const PARKED_START = "1970-01-01T00:00:00.000Z";

export type WrittenCalendarChange =
  | { kind: "reschedule"; startIso: string; endIso: string }
  | { kind: "cancel" };

export type ProviderCalendarChange =
  | { kind: "cancel" }
  | { kind: "keep" }
  | { kind: "move"; startIso: string; endIso: string | null };

type Sleep = (ms: number) => Promise<void>;
type CopyOutcome = "ok" | "gone" | "failed";
type StoredCalendar = Partial<WrittenCalendarRecord> | null | undefined;

type LedgerRow = { id: string; written_calendars: unknown };

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isCopy(record: WrittenCalendarRecord): boolean {
  return record.role === "owner" || record.role === "extra" || record.role === "mirror";
}

/** Copies still listed after a cancel. Those are the ones that failed to delete. */
export function unresolvedCopies(
  records: readonly WrittenCalendarRecord[]
): WrittenCalendarRecord[] {
  return records.filter(isCopy);
}

/** Keep a record when the copy still exists, or when it was never a copy. */
function keepRecord(
  record: WrittenCalendarRecord,
  outcome: CopyOutcome,
  change: WrittenCalendarChange
): boolean {
  if (!isCopy(record)) return true;
  if (outcome === "failed") return true;
  return change.kind === "reschedule" && outcome === "ok";
}

function logCopy(message: string, record: WrittenCalendarRecord, extra: Record<string, unknown>): void {
  logger.warn(message, {
    provider: record.provider,
    calendarId: record.calendarId,
    eventId: record.eventId,
    role: record.role,
    ...extra
  });
}

async function mutateWorkspace(
  businessId: string,
  record: WrittenCalendarRecord,
  change: WrittenCalendarChange,
  sleep: Sleep
): Promise<CopyOutcome> {
  const link = {
    connectionId: record.connectionId as string,
    providerConfigKey: record.providerConfigKey as string
  };
  const event = encodeURIComponent(record.eventId);
  const endpoint =
    record.provider === "google"
      ? `/calendar/v3/calendars/${encodeURIComponent(record.calendarId)}/events/${event}`
      : record.calendarId === "primary"
        ? `/v1.0/me/events/${event}`
        : `/v1.0/me/calendars/${encodeURIComponent(record.calendarId)}/events/${event}`;
  const request =
    change.kind === "cancel"
      ? {
          endpoint,
          method: "DELETE" as const,
          ...(record.provider === "google" ? { params: { sendUpdates: "none" } } : {})
        }
      : record.provider === "google"
        ? {
            endpoint,
            method: "PATCH" as const,
            params: { sendUpdates: "none" },
            data: {
              start: { dateTime: new Date(change.startIso).toISOString(), timeZone: "UTC" },
              end: { dateTime: new Date(change.endIso).toISOString(), timeZone: "UTC" }
            }
          }
        : {
            endpoint,
            method: "PATCH" as const,
            data: {
              start: { dateTime: wallClockInZone(new Date(change.startIso), "UTC"), timeZone: "UTC" },
              end: { dateTime: wallClockInZone(new Date(change.endIso), "UTC"), timeZone: "UTC" }
            }
          };

  for (let attempt = 1; attempt <= COPY_ATTEMPTS; attempt += 1) {
    try {
      const res = await workspaceProxyStatusForBusiness(businessId, link, request);
      if (res && res.status >= 200 && res.status < 300) return "ok";
      if (res && GONE_STATUS.has(res.status)) return "gone";
      logCopy("written calendar copy: attempt failed", record, {
        businessId,
        attempt,
        status: res ? res.status : null
      });
    } catch (err) {
      logCopy("written calendar copy: attempt threw", record, {
        businessId,
        attempt,
        error: errorText(err)
      });
    }
    if (attempt < COPY_ATTEMPTS) await sleep(COPY_RETRY_MS);
  }
  logCopy("written calendar copy: gave up", record, { businessId });
  return "failed";
}

async function mutateCaldav(
  businessId: string,
  record: WrittenCalendarRecord,
  change: WrittenCalendarChange,
  sleep: Sleep
): Promise<CopyOutcome> {
  for (let attempt = 1; attempt <= COPY_ATTEMPTS; attempt += 1) {
    try {
      if (change.kind === "cancel") {
        const result = await cancelCaldavAppointment(businessId, record.eventId);
        if (result.ok) return "ok";
        logCopy("written calendar copy: attempt failed", record, {
          businessId,
          attempt,
          detail: result.detail ?? null
        });
      } else {
        const result = await rescheduleCaldavAppointment(
          businessId,
          record.eventId,
          change.startIso,
          change.endIso
        );
        if (result.ok) return "ok";
        if (result.detail === "booking_not_found") return "gone";
        logCopy("written calendar copy: attempt failed", record, {
          businessId,
          attempt,
          detail: result.detail ?? null
        });
      }
    } catch (err) {
      logCopy("written calendar copy: attempt threw", record, {
        businessId,
        attempt,
        error: errorText(err)
      });
    }
    if (attempt < COPY_ATTEMPTS) await sleep(COPY_RETRY_MS);
  }
  logCopy("written calendar copy: gave up", record, { businessId });
  return "failed";
}

async function mutateOne(
  businessId: string,
  record: WrittenCalendarRecord,
  change: WrittenCalendarChange,
  sleep: Sleep
): Promise<CopyOutcome> {
  if (record.provider === "caldav") return mutateCaldav(businessId, record, change, sleep);
  if (record.provider !== "google" && record.provider !== "microsoft") {
    logCopy("written calendar copy: provider has no copy api", record, { businessId });
    return "failed";
  }
  if (!record.connectionId || !record.providerConfigKey) {
    logCopy("written calendar copy: no connection", record, { businessId });
    return "failed";
  }
  return mutateWorkspace(businessId, record, change, sleep);
}

async function applyRecords(
  businessId: string,
  raw: readonly unknown[],
  change: WrittenCalendarChange,
  sleep: Sleep
): Promise<WrittenCalendarRecord[]> {
  const stored = mergeWrittenCalendars(raw as readonly StoredCalendar[]);
  const outcomes = await Promise.all(
    stored.map((record) =>
      isCopy(record) ? mutateOne(businessId, record, change, sleep) : Promise.resolve("ok" as const)
    )
  );
  const next: WrittenCalendarRecord[] = [];
  stored.forEach((record, index) => {
    if (keepRecord(record, outcomes[index], change)) next.push(record);
  });
  return next;
}

async function loadRows(businessId: string, eventId: string): Promise<LedgerRow[] | null> {
  try {
    const supabase = await createSupabaseServiceClient();
    const { data, error } = await supabase
      .from("calendar_booking_dedupe")
      .select("id, written_calendars")
      .eq("business_id", businessId)
      .eq("event_id", eventId);
    if (error) {
      logger.warn("written calendar copy: ledger read failed", {
        businessId,
        eventId,
        error: error.message
      });
      return null;
    }
    return (data ?? []) as LedgerRow[];
  } catch (err) {
    logger.warn("written calendar copy: ledger read threw", {
      businessId,
      eventId,
      error: errorText(err)
    });
    return null;
  }
}

async function persist(
  claimId: string,
  records: WrittenCalendarRecord[],
  sleep: Sleep
): Promise<void> {
  for (let attempt = 1; attempt <= COPY_ATTEMPTS; attempt += 1) {
    try {
      const supabase = await createSupabaseServiceClient();
      const { error } = await supabase
        .from("calendar_booking_dedupe")
        .update({ written_calendars: records })
        .eq("id", claimId);
      if (!error) return;
      logger.warn("written calendar copy: ledger update failed", {
        claimId,
        attempt,
        error: error.message
      });
    } catch (err) {
      logger.warn("written calendar copy: ledger update threw", {
        claimId,
        attempt,
        error: errorText(err)
      });
    }
    if (attempt < COPY_ATTEMPTS) await sleep(COPY_RETRY_MS);
  }
  logger.warn("written calendar copy: ledger update gave up", { claimId });
}

function copiesOnRow(raw: unknown): WrittenCalendarRecord[] {
  return unresolvedCopies(
    mergeWrittenCalendars(
      (Array.isArray(raw) ? raw : []) as readonly StoredCalendar[]
    )
  );
}

async function parkOne(
  claimId: string,
  copies: WrittenCalendarRecord[],
  sleep: Sleep
): Promise<void> {
  const patch = {
    written_calendars: copies,
    start_at: PARKED_START,
    attendee_key: `copy-retry:${claimId}`,
    manage_token: null
  };
  for (let attempt = 1; attempt <= COPY_ATTEMPTS; attempt += 1) {
    try {
      const supabase = await createSupabaseServiceClient();
      const { error } = await supabase
        .from("calendar_booking_dedupe")
        .update(patch)
        .eq("id", claimId);
      if (!error) {
        logger.warn("written calendar copy: parked copies that failed to delete", {
          claimId,
          copyEventIds: copies.map((copy) => copy.eventId)
        });
        return;
      }
      logger.warn("written calendar copy: park update failed", {
        claimId,
        attempt,
        error: error.message
      });
    } catch (err) {
      logger.warn("written calendar copy: park update threw", {
        claimId,
        attempt,
        error: errorText(err)
      });
    }
    if (attempt < COPY_ATTEMPTS) await sleep(COPY_RETRY_MS);
  }
  logger.warn("written calendar copy: could not park failed copies", {
    claimId,
    copyEventIds: copies.map((copy) => copy.eventId)
  });
}

/**
 * Keep a copy the cancel could not delete, without leaving the slot booked.
 *
 * The row stays, keyed by the same provider event id, so a later sync can
 * retry the delete. Its start moves to the past and its attendee key becomes
 * `copy-retry:<row id>`, so upcoming lookups, the slot ledger, and the
 * customer manage link no longer treat the cancelled booking as live.
 * Rows for that event with nothing left to retry are deleted.
 */
export async function parkFailedCopyRows(
  businessId: string,
  eventId: string,
  records: readonly WrittenCalendarRecord[],
  sleep: Sleep = defaultSleep
): Promise<void> {
  const pending = unresolvedCopies(records);
  if (pending.length === 0) return;
  const id = eventId.trim();
  if (!id) {
    logger.warn("written calendar copy: cancel left copies with no event id", {
      businessId,
      copyEventIds: pending.map((copy) => copy.eventId)
    });
    return;
  }
  const rows = await loadRows(businessId, id);
  if (!rows || rows.length === 0) {
    logger.warn("written calendar copy: cancel left copies but no ledger row", {
      businessId,
      eventId: id,
      copyEventIds: pending.map((copy) => copy.eventId)
    });
    return;
  }
  const owned = rows.map((row) => ({ id: row.id, copies: copiesOnRow(row.written_calendars) }));
  const withCopies = owned.filter((row) => row.copies.length > 0);
  if (withCopies.length === 0) {
    await parkOne(rows[0].id, pending, sleep);
    for (const row of owned.slice(1)) await deleteBookingClaim(row.id);
    return;
  }
  for (const row of withCopies) await parkOne(row.id, row.copies, sleep);
  for (const row of owned) {
    if (row.copies.length === 0) await deleteBookingClaim(row.id);
  }
}

/**
 * Move or delete every copy listed for this provider event, and rewrite
 * written_calendars on each matching ledger row. Returns the records that
 * should be stored if the caller replaces the row.
 *
 * Null means the ledger could not be read. That is not an empty list: an
 * empty list is a successful read with nothing left to store, and callers
 * replace the row. A null must leave the existing row alone.
 */
export async function syncWrittenCalendarsForEvent(
  businessId: string,
  eventId: string,
  change: WrittenCalendarChange,
  sleep: Sleep = defaultSleep
): Promise<WrittenCalendarRecord[] | null> {
  const id = eventId.trim();
  if (!id) return [];
  const rows = await loadRows(businessId, id);
  if (!rows) return null;
  const kept: WrittenCalendarRecord[] = [];
  for (const row of rows) {
    const raw = row.written_calendars;
    const list = Array.isArray(raw) ? raw : [];
    const next = await applyRecords(businessId, list, change, sleep);
    kept.push(...next);
    if (JSON.stringify(Array.isArray(raw) ? raw : null) !== JSON.stringify(next)) {
      await persist(row.id, next, sleep);
    }
  }
  return mergeWrittenCalendars(kept);
}

/**
 * What the ledger should store after a provider webhook.
 *
 * Cancel deletes the copies. A move updates their times when the new end is
 * known. A change that does not move the appointment, or a move with no end,
 * leaves the copies where they are and returns the current list so a
 * delete-and-rerecord of the ledger row does not drop it. Null means the
 * ledger could not be read, and the caller must not replace the row.
 */
export async function writtenCalendarsAfterProviderChange(
  businessId: string,
  eventId: string,
  change: ProviderCalendarChange,
  sleep?: Sleep
): Promise<WrittenCalendarRecord[] | null> {
  const id = eventId.trim();
  if (!id) return [];
  if (change.kind === "cancel") {
    return syncWrittenCalendarsForEvent(businessId, id, { kind: "cancel" }, sleep);
  }
  if (change.kind === "move" && change.endIso) {
    return syncWrittenCalendarsForEvent(
      businessId,
      id,
      { kind: "reschedule", startIso: change.startIso, endIso: change.endIso },
      sleep
    );
  }
  if (change.kind === "move") {
    logger.warn("written calendar copy: move has no end, leaving the copies", {
      businessId,
      eventId: id
    });
  }
  const rows = await loadRows(businessId, id);
  if (!rows) return null;
  return mergeWrittenCalendars(
    rows.flatMap((row) =>
      Array.isArray(row.written_calendars) ? row.written_calendars : []
    ) as readonly StoredCalendar[]
  );
}

/**
 * Re-record a claim without dropping written_calendars.
 *
 * An empty list keeps the historical 4-argument call. A non-empty list is
 * the copies that still exist after the change.
 */
export async function recordClaimPreservingCalendars(
  recordClaim: (
    businessId: string,
    attendeeKey: string,
    startAtIso: string,
    eventId: string,
    writtenCalendars?: readonly WrittenCalendarRecord[]
  ) => Promise<void>,
  businessId: string,
  attendeeKey: string,
  startAtIso: string,
  eventId: string,
  calendars: readonly WrittenCalendarRecord[]
): Promise<void> {
  if (calendars.length > 0) {
    await recordClaim(businessId, attendeeKey, startAtIso, eventId, calendars);
    return;
  }
  await recordClaim(businessId, attendeeKey, startAtIso, eventId);
}
