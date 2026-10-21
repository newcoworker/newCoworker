/**
 * booking_pages write-account columns and calendar_booking_dedupe.written_calendars
 * against the integration database.
 *
 * A mocked query builder will happily update a column that does not exist.
 * This seeds a booking page, saves the write account through the store, then
 * confirms a dedupe row with the calendars the event was written to.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { seedBusiness, serviceDb, SUPABASE_URL } from "./harness";
import { useLocalStackEnv } from "./guarded-fetch";
import { saveCalendarAccess } from "@/lib/calendar-tools/busy-source-store";
import { confirmBookingDedupe } from "@/lib/calendar-tools/booking-dedupe";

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
});
