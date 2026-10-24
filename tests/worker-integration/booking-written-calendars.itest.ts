/**
 * booking_pages write-account columns and calendar_booking_dedupe.written_calendars
 * against the integration database.
 *
 * A mocked query builder will happily update a column that does not exist.
 * This seeds a booking page, saves the write account through the store, then
 * confirms a dedupe row with the calendars the event was written to.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/workspace/proxy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workspace/proxy")>();
  return {
    ...actual,
    workspaceProxyStatusForBusiness: vi.fn()
  };
});

import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { seedBusiness, serviceDb, SUPABASE_URL } from "./harness";
import { useLocalStackEnv } from "./guarded-fetch";
import { saveCalendarAccess } from "@/lib/calendar-tools/busy-source-store";
import { confirmBookingDedupe } from "@/lib/calendar-tools/booking-dedupe";
import {
  parkFailedCopyRows,
  syncWrittenCalendarsForEvent
} from "@/lib/calendar-tools/written-calendar-sync";
import { workspaceProxyStatusForBusiness } from "@/lib/workspace/proxy";

let db: SupabaseClient;

beforeAll(() => {
  useLocalStackEnv(SUPABASE_URL);
  db = serviceDb();
});

describe("booking write account columns", () => {
  it("stores the chosen write account and the calendars a booking was written to", async () => {
    const businessId = await seedBusiness(db, "Written calendars");
    const token = `ncb_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`.slice(0, 68);
    const { error: pageError } = await db.from("booking_pages").insert({
      business_id: businessId,
      token,
      enabled: true,
      is_primary: true,
      allowed_durations: [30],
      min_notice_minutes: 120,
      max_advance_days: 30
    });
    if (pageError) throw new Error(`seedPage: ${pageError.message}`);

    const ref = "workspace:11111111-1111-4111-8111-111111111111";
    const saved = await saveCalendarAccess(businessId, {
      readExclusions: [],
      writeExtras: [],
      writeAccountRef: ref,
      ownerWriteSuppressed: true
    });
    expect(saved).toEqual({ ok: true });

    const { data: page, error: readError } = await db
      .from("booking_pages")
      .select("calendar_write_account_ref, calendar_owner_write_suppressed")
      .eq("business_id", businessId)
      .single();
    if (readError) throw new Error(readError.message);
    expect(page).toEqual({
      calendar_write_account_ref: ref,
      calendar_owner_write_suppressed: true
    });

    const { data: claim, error: claimError } = await db
      .from("calendar_booking_dedupe")
      .insert({
        business_id: businessId,
        attendee_key: "lead@example.com",
        start_at: "2026-11-01T15:00:00.000Z"
      })
      .select("id")
      .single();
    if (claimError) throw new Error(claimError.message);

    await confirmBookingDedupe(claim.id, "evt-1", {
      writtenCalendars: [
        {
          role: "booking",
          provider: "google",
          calendarId: "8362f0db@group.calendar.google.com",
          eventId: "evt-1",
          accountRef: null,
          accountEmail: "booking-team@example.com",
          connectionId: "team",
          providerConfigKey: "google-calendar"
        },
        { role: "extra", provider: " ", calendarId: "primary", eventId: "nope" }
      ]
    });

    const { data: row, error: rowError } = await db
      .from("calendar_booking_dedupe")
      .select("event_id, shared_calendar_event_id, written_calendars")
      .eq("id", claim.id)
      .single();
    if (rowError) throw new Error(rowError.message);
    expect(row.event_id).toBe("evt-1");
    expect(row.shared_calendar_event_id).toBeNull();
    expect(row.written_calendars).toEqual([
      {
        role: "booking",
        provider: "google",
        calendarId: "8362f0db@group.calendar.google.com",
        eventId: "evt-1",
        accountRef: null,
        accountEmail: "booking-team@example.com",
        connectionId: "team",
        providerConfigKey: "google-calendar"
      }
    ]);
  });

  it("moves an owner copy onto the new time and drops it when the copy is already gone", async () => {
    const businessId = await seedBusiness(db, "Written calendar sync");
    const { data: claim, error: claimError } = await db
      .from("calendar_booking_dedupe")
      .insert({
        business_id: businessId,
        attendee_key: "lead@example.com",
        start_at: "2026-11-02T15:00:00.000Z"
      })
      .select("id")
      .single();
    if (claimError) throw new Error(claimError.message);

    const booking = {
      role: "booking" as const,
      provider: "google",
      calendarId: "8362f0db@group.calendar.google.com",
      eventId: "primary-evt",
      accountRef: null,
      accountEmail: "booking-team@example.com",
      connectionId: "team",
      providerConfigKey: "google-calendar"
    };
    const owner = {
      role: "owner" as const,
      provider: "google",
      calendarId: "primary",
      eventId: "owner-copy",
      accountRef: null,
      accountEmail: "owner@example.com",
      connectionId: "conn-owner",
      providerConfigKey: "google-calendar"
    };
    await confirmBookingDedupe(claim.id, "primary-evt", { writtenCalendars: [booking, owner] });

    vi.mocked(workspaceProxyStatusForBusiness).mockImplementation(async (_business, _link, config) => {
      if (config.method === "DELETE") return { status: 404, data: null };
      return { status: 200, data: {} };
    });

    const moved = await syncWrittenCalendarsForEvent(
      businessId,
      "primary-evt",
      { kind: "reschedule", startIso: "2026-11-03T15:00:00.000Z", endIso: "2026-11-03T15:30:00.000Z" },
      async () => {}
    );
    expect(moved).toEqual([booking, owner]);
    const patch = vi.mocked(workspaceProxyStatusForBusiness).mock.calls.find(
      (call) => (call[2] as { method?: string }).method === "PATCH"
    );
    expect(patch?.[1]).toEqual({ connectionId: "conn-owner", providerConfigKey: "google-calendar" });
    expect(patch?.[2]).toMatchObject({
      endpoint: "/calendar/v3/calendars/primary/events/owner-copy",
      method: "PATCH",
      params: { sendUpdates: "none" }
    });
    expect(
      vi.mocked(workspaceProxyStatusForBusiness).mock.calls.some((call) =>
        String((call[2] as { endpoint?: string }).endpoint).includes("primary-evt")
      )
    ).toBe(false);

    const { data: afterMove, error: moveError } = await db
      .from("calendar_booking_dedupe")
      .select("written_calendars")
      .eq("id", claim.id)
      .single();
    if (moveError) throw new Error(moveError.message);
    expect(afterMove.written_calendars).toEqual([booking, owner]);

    const cancelled = await syncWrittenCalendarsForEvent(
      businessId,
      "primary-evt",
      { kind: "cancel" },
      async () => {}
    );
    expect(cancelled).toEqual([booking]);
    const { data: afterCancel, error: cancelError } = await db
      .from("calendar_booking_dedupe")
      .select("written_calendars")
      .eq("id", claim.id)
      .single();
    if (cancelError) throw new Error(cancelError.message);
    expect(afterCancel.written_calendars).toEqual([booking]);
  });

  it("parks a copy that fails to delete, then retries that copy on the next cancel", async () => {
    const businessId = await seedBusiness(db, "Written calendar park");
    const { data: claim, error: claimError } = await db
      .from("calendar_booking_dedupe")
      .insert({
        business_id: businessId,
        attendee_key: "lead@example.com",
        start_at: "2026-11-04T15:00:00.000Z",
        manage_token: "ncbm_park"
      })
      .select("id")
      .single();
    if (claimError) throw new Error(claimError.message);

    const booking = {
      role: "booking" as const,
      provider: "google",
      calendarId: "primary",
      eventId: "primary-evt",
      accountRef: null,
      accountEmail: null,
      connectionId: "team",
      providerConfigKey: "google-calendar"
    };
    const owner = {
      role: "owner" as const,
      provider: "google",
      calendarId: "primary",
      eventId: "owner-copy",
      accountRef: null,
      accountEmail: "owner@example.com",
      connectionId: "conn-owner",
      providerConfigKey: "google-calendar"
    };
    await confirmBookingDedupe(claim.id, "primary-evt", { writtenCalendars: [booking, owner] });

    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValue({ status: 500, data: null });
    const failed = await syncWrittenCalendarsForEvent(
      businessId,
      "primary-evt",
      { kind: "cancel" },
      async () => {}
    );
    expect(failed).toEqual([booking, owner]);
    if (!failed) throw new Error("copy sync unread");

    await parkFailedCopyRows(businessId, "primary-evt", failed, async () => {});
    const { data: parked, error: parkError } = await db
      .from("calendar_booking_dedupe")
      .select("event_id, attendee_key, start_at, manage_token, written_calendars")
      .eq("id", claim.id)
      .single();
    if (parkError) throw new Error(parkError.message);
    expect(parked.event_id).toBe("primary-evt");
    expect(parked.attendee_key).toBe(`copy-retry:${claim.id}`);
    expect(Date.parse(parked.start_at)).toBe(Date.parse("1970-01-01T00:00:00.000Z"));
    expect(parked.manage_token).toBeNull();
    expect(parked.written_calendars).toEqual([owner]);

    vi.mocked(workspaceProxyStatusForBusiness).mockResolvedValue({ status: 404, data: null });
    const retried = await syncWrittenCalendarsForEvent(
      businessId,
      "primary-evt",
      { kind: "cancel" },
      async () => {}
    );
    expect(retried).toEqual([]);
    const { data: cleared, error: clearError } = await db
      .from("calendar_booking_dedupe")
      .select("written_calendars")
      .eq("id", claim.id)
      .single();
    if (clearError) throw new Error(clearError.message);
    expect(cleared.written_calendars).toEqual([]);
  });
});
