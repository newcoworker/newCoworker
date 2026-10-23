/**
 * The attendance backstop's filters against the real calendar_booking_dedupe
 * columns. A mocked builder will accept a filter on a column that does not
 * exist. This seeds due and not-due rows and proves only a meeting Zoom
 * actually held is tagged.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { seedBusiness, seedContact, serviceDb, SUPABASE_URL } from "./harness";
import { useLocalStackEnv } from "./guarded-fetch";
import { runAttendanceBackstop } from "@/lib/bookings/attendance-backstop";
import type { PastMeetingReport } from "@/lib/zoom/attendance-report";
import type { PastParticipantsResult } from "@/lib/zoom/participants";

let db: SupabaseClient;

beforeAll(() => {
  useLocalStackEnv(SUPABASE_URL);
  db = serviceDb();
});

const HOST = {
  id: "host",
  userId: "host",
  email: null,
  name: "Host",
  durationSeconds: 600,
  status: "in_meeting"
};

describe("booking attendance backstop query", () => {
  it("tags a meeting that happened and leaves a meeting that never started", async () => {
    const businessId = await seedBusiness(db, "Attendance backstop");
    const now = Date.now();
    const phones = {
      guest: "+14805550131",
      host: "+14805550132",
      never: "+14805550133",
      future: "+14805550134",
      recent: "+14805550135",
      old: "+14805550136",
      noZoom: "+14805550137",
      noEvent: "+14805550138",
      repair: "+14805550139",
      checked: "+14805550140"
    };
    for (const phone of Object.values(phones)) {
      await seedContact(db, businessId, phone);
    }

    const guestStart = new Date(now - 2 * 60 * 60 * 1000).toISOString();
    const hostStart = new Date(now - 3 * 60 * 60 * 1000).toISOString();
    const neverStart = new Date(now - 4 * 60 * 60 * 1000).toISOString();
    const rows = [
      { phone: phones.guest, start: guestStart, zoom: "910001", event: "evt-guest", duration: 30 },
      { phone: phones.host, start: hostStart, zoom: "910002", event: "evt-host", duration: 30 },
      { phone: phones.never, start: neverStart, zoom: "910003", event: "evt-never", duration: 30 },
      {
        phone: phones.future,
        start: new Date(now + 2 * 60 * 60 * 1000).toISOString(),
        zoom: "910004",
        event: "evt-future",
        duration: 30
      },
      {
        phone: phones.recent,
        start: new Date(now - 10 * 60 * 1000).toISOString(),
        zoom: "910005",
        event: "evt-recent",
        duration: 30
      },
      {
        phone: phones.old,
        start: new Date(now - 50 * 60 * 60 * 1000).toISOString(),
        zoom: "910006",
        event: "evt-old",
        duration: 30
      },
      {
        phone: phones.noZoom,
        start: new Date(now - 2 * 60 * 60 * 1000).toISOString(),
        zoom: null,
        event: "evt-no-zoom",
        duration: 30
      },
      {
        phone: phones.noEvent,
        start: new Date(now - 5 * 60 * 60 * 1000).toISOString(),
        zoom: "910008",
        event: null,
        duration: 30,
        checkedAt: null as string | null
      },
      {
        phone: phones.checked,
        start: new Date(now - 6 * 60 * 60 * 1000).toISOString(),
        zoom: "910010",
        event: "evt-checked",
        duration: 30,
        checkedAt: new Date(now).toISOString()
      }
    ];
    for (const row of rows) {
      const { error } = await db.from("calendar_booking_dedupe").insert({
        business_id: businessId,
        attendee_key: `phone:${row.phone}`,
        start_at: row.start,
        event_id: row.event,
        zoom_meeting_id: row.zoom,
        duration_minutes: row.duration,
        ...(row.checkedAt ? { attendance_checked_at: row.checkedAt } : {})
      });
      if (error) throw new Error(error.message);
    }

    const { error: repairError } = await db.from("calendar_booking_dedupe").insert({
      business_id: businessId,
      attendee_key: `phone:${phones.repair}`,
      start_at: new Date(now - 5 * 60 * 60 * 1000).toISOString(),
      event_id: "evt-repair",
      zoom_meeting_id: "910009",
      duration_minutes: 30,
      attendance_status: "no_show",
      attendance_source: "zoom",
      attendance_zoom_uuid: "repair-uuid",
      attendance_updated_at: new Date(now).toISOString()
    });
    if (repairError) throw new Error(repairError.message);

    const fetchReport = async (
      _businessId: string,
      meetingId: string
    ): Promise<PastMeetingReport> => {
      if (meetingId === "910001") {
        return { ok: true, uuid: "guest-uuid", hostId: "host", startTime: guestStart };
      }
      if (meetingId === "910002") {
        return { ok: true, uuid: "host-uuid", hostId: "host", startTime: hostStart };
      }
      if (meetingId === "910003") return { ok: false, error: "never_started" };
      throw new Error(`unexpected past-meeting read ${meetingId}`);
    };
    const fetchParticipants = async (
      _businessId: string,
      meetingUuid: string
    ): Promise<PastParticipantsResult> => {
      if (meetingUuid === "guest-uuid") {
        return {
          ok: true,
          participants: [
            HOST,
            {
              id: "guest",
              userId: "guest",
              email: "guest@example.com",
              name: "Guest",
              durationSeconds: 200,
              status: "in_meeting"
            }
          ]
        };
      }
      if (meetingUuid === "host-uuid") return { ok: true, participants: [HOST] };
      throw new Error(`unexpected participant read ${meetingUuid}`);
    };

    const first = await runAttendanceBackstop({
      client: db,
      now,
      fetchReport,
      fetchParticipants
    });
    expect(first.errors).toEqual([]);
    expect(first.attended).toBe(1);
    expect(first.noShow).toBe(1);
    expect(first.repaired).toBe(1);

    async function tags(phone: string): Promise<string[]> {
      const { data, error } = await db
        .from("contacts")
        .select("tags")
        .eq("business_id", businessId)
        .eq("customer_e164", phone)
        .single();
      if (error) throw new Error(error.message);
      return (data as { tags: string[] | null }).tags ?? [];
    }
    async function status(zoomId: string): Promise<{
      attendance_status: string | null;
      attendance_checked_at: string | null;
    }> {
      const { data, error } = await db
        .from("calendar_booking_dedupe")
        .select("attendance_status, attendance_checked_at")
        .eq("business_id", businessId)
        .eq("zoom_meeting_id", zoomId)
        .single();
      if (error) throw new Error(error.message);
      return data as { attendance_status: string | null; attendance_checked_at: string | null };
    }

    expect(await tags(phones.guest)).toEqual(["Call Done"]);
    expect((await status("910001")).attendance_status).toBe("attended");
    expect(await tags(phones.host)).toEqual(["No-show"]);
    expect((await status("910002")).attendance_status).toBe("no_show");
    expect(await tags(phones.never)).toEqual([]);
    const never = await status("910003");
    expect(never.attendance_status).toBeNull();
    // The column comes back with a numeric offset. Compare the instant.
    expect(Date.parse(never.attendance_checked_at ?? "")).toBe(now);
    expect(await tags(phones.repair)).toEqual(["No-show"]);
    expect((await status("910004")).attendance_status).toBeNull();
    expect((await status("910005")).attendance_status).toBeNull();
    expect((await status("910006")).attendance_status).toBeNull();
    expect((await status("910008")).attendance_status).toBeNull();
    expect(Date.parse((await status("910010")).attendance_checked_at ?? "")).toBe(now);
    expect((await status("910010")).attendance_status).toBeNull();

    const { data: noZoom, error: noZoomError } = await db
      .from("calendar_booking_dedupe")
      .select("attendance_status")
      .eq("business_id", businessId)
      .eq("attendee_key", `phone:${phones.noZoom}`)
      .single();
    if (noZoomError) throw new Error(noZoomError.message);
    expect(noZoom).toEqual({ attendance_status: null });

    const second = await runAttendanceBackstop({
      client: db,
      now,
      fetchReport,
      fetchParticipants
    });
    expect(second.errors).toEqual([]);
    expect(second.applied).toBe(0);
    expect(await tags(phones.guest)).toEqual(["Call Done"]);
    expect(await tags(phones.host)).toEqual(["No-show"]);
    expect(await tags(phones.repair)).toEqual(["No-show"]);
    expect(await tags(phones.never)).toEqual([]);
  });
});
