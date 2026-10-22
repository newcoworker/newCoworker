/**
 * calendar_booking_dedupe attendance columns against the integration database.
 *
 * A mocked query builder will happily update a column that does not exist,
 * and it will happily accept an `.or()` filter the real planner rejects.
 * This seeds a confirmed booking, marks it from Zoom, then proves an owner
 * override sticks and the contact tag lands.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { seedBusiness, seedContact, serviceDb, SUPABASE_URL } from "./harness";
import { useLocalStackEnv } from "./guarded-fetch";
import {
  commitZoomAttendance,
  findAttendanceTarget,
  setBookingAttendanceManual
} from "@/lib/bookings/attendance";
import { listRecentBookingsPage } from "@/lib/booking-page/db";

let db: SupabaseClient;

beforeAll(() => {
  useLocalStackEnv(SUPABASE_URL);
  db = serviceDb();
});

describe("booking attendance columns", () => {
  it("marks a Zoom no-show, then keeps a manual override", async () => {
    const businessId = await seedBusiness(db, "Attendance columns");
    const phone = "+14805550123";
    await seedContact(db, businessId, phone);

    const startAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { data: inserted, error: insertError } = await db
      .from("calendar_booking_dedupe")
      .insert({
        business_id: businessId,
        attendee_key: `phone:${phone}`,
        start_at: startAt,
        event_id: "evt-attendance-1",
        zoom_meeting_id: "99887766"
      })
      .select("id")
      .single();
    if (insertError) throw new Error(insertError.message);
    const bookingId = (inserted as { id: string }).id;

    const target = await findAttendanceTarget(
      businessId,
      "99887766",
      "zoom-uuid-1",
      startAt,
      db
    );
    expect(target.kind).toBe("ready");
    if (target.kind !== "ready") return;

    expect(
      await commitZoomAttendance(businessId, target.row, "no_show", "zoom-uuid-1", db)
    ).toBe("applied");

    const { data: afterZoom, error: readError } = await db
      .from("calendar_booking_dedupe")
      .select("attendance_status, attendance_source, attendance_zoom_uuid")
      .eq("id", bookingId)
      .single();
    if (readError) throw new Error(readError.message);
    expect(afterZoom).toEqual({
      attendance_status: "no_show",
      attendance_source: "zoom",
      attendance_zoom_uuid: "zoom-uuid-1"
    });

    const { data: tagged, error: tagError } = await db
      .from("contacts")
      .select("tags")
      .eq("business_id", businessId)
      .eq("customer_e164", phone)
      .single();
    if (tagError) throw new Error(tagError.message);
    expect(tagged).toEqual({ tags: ["No-show"] });

    const duplicate = await findAttendanceTarget(
      businessId,
      "99887766",
      "zoom-uuid-1",
      startAt,
      db
    );
    expect(duplicate.kind).toBe("duplicate");

    expect(await setBookingAttendanceManual(businessId, bookingId, "attended", db)).toEqual({
      ok: true
    });
    expect(
      await commitZoomAttendance(businessId, target.row, "no_show", "zoom-uuid-2", db)
    ).toBe("manual_kept");

    const { data: afterManual, error: manualError } = await db
      .from("calendar_booking_dedupe")
      .select("attendance_status, attendance_source")
      .eq("id", bookingId)
      .single();
    if (manualError) throw new Error(manualError.message);
    expect(afterManual).toEqual({
      attendance_status: "attended",
      attendance_source: "manual"
    });

    const { data: bothTags, error: bothError } = await db
      .from("contacts")
      .select("tags")
      .eq("business_id", businessId)
      .eq("customer_e164", phone)
      .single();
    if (bothError) throw new Error(bothError.message);
    expect(bothTags?.tags).toEqual(expect.arrayContaining(["No-show", "Call Done"]));

    const recent = await listRecentBookingsPage(businessId, { now: new Date(), limit: 20 }, db);
    expect(recent.rows.find((row) => row.id === bookingId)?.attendance_status).toBe("attended");
  });
});
