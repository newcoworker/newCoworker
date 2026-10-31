/**
 * calendar_event_snapshots against the local stack.
 *
 * A mocked query builder will accept a column that does not exist. This
 * claims the refresh lease, proves a second caller does not, and reads
 * the row back through the same loader the pre-send check uses.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { seedBusiness, serviceDb, SUPABASE_URL } from "./harness";
import { useLocalStackEnv } from "./guarded-fetch";
import { loadEventPageSnapshot } from "@/lib/calendar-tools/event-snapshot";

let db: SupabaseClient;

beforeAll(() => {
  useLocalStackEnv(SUPABASE_URL);
  db = serviceDb();
});

describe("calendar event snapshot claim", () => {
  it("lets one caller refresh and serves that snapshot to the next", async () => {
    const businessId = await seedBusiness(db, "Calendar snapshot");
    const key = "events:google:itest:primary";
    const now = new Date();
    const start = now.toISOString();
    const end = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString();
    const args = {
      p_business_id: businessId,
      p_calendar_key: key,
      p_lease_seconds: 20,
      p_ttl_seconds: 180,
      p_needed_start: start,
      p_needed_end: end,
      p_check_window: true,
      p_token: "itest-token"
    };

    const first = await db.rpc("claim_calendar_event_snapshot", args);
    expect(first.error).toBeNull();
    expect(first.data).toBe(true);
    const owned = await db
      .from("calendar_event_snapshots")
      .select("refresh_token")
      .eq("business_id", businessId)
      .eq("calendar_key", key)
      .single();
    expect(owned.error).toBeNull();
    expect(owned.data?.refresh_token).toBe("itest-token");
    const staleWrite = await db
      .from("calendar_event_snapshots")
      .update({ failed: true })
      .eq("business_id", businessId)
      .eq("calendar_key", key)
      .eq("refresh_token", "someone-else")
      .select("calendar_key");
    expect(staleWrite.error).toBeNull();
    expect(staleWrite.data).toEqual([]);

    const second = await db.rpc("claim_calendar_event_snapshot", args);
    expect(second.error).toBeNull();
    expect(second.data).toBe(false);

    const saved = await db
      .from("calendar_event_snapshots")
      .update({
        payload: {
          events: [
            {
              id: "ev-itest",
              title: "Intro",
              description: "",
              location: "",
              organizerEmail: null,
              attendees: ["Lead <lead@example.com>"],
              startIso: end,
              endIso: end,
              allDay: false,
              cancelled: false,
              timeZone: null,
              calendar: "primary"
            }
          ],
          overflowed: false
        },
        window_start: start,
        window_end: new Date(now.getTime() + 15 * 24 * 60 * 60 * 1000).toISOString(),
        fetched_at: now.toISOString(),
        failed: false,
        refresh_until: null
      })
      .eq("business_id", businessId)
      .eq("calendar_key", key)
      .select("calendar_key");
    expect(saved.error).toBeNull();
    expect(saved.data).toHaveLength(1);

    const third = await db.rpc("claim_calendar_event_snapshot", args);
    expect(third.error).toBeNull();
    expect(third.data).toBe(false);

    const wider = await db.rpc("claim_calendar_event_snapshot", {
      ...args,
      p_needed_end: new Date(now.getTime() + 40 * 24 * 60 * 60 * 1000).toISOString()
    });
    expect(wider.error).toBeNull();
    expect(wider.data).toBe(true);

    const outOfRange = await db.rpc("claim_calendar_event_snapshot", {
      ...args,
      p_lease_seconds: 1
    });
    expect(outOfRange.error).not.toBeNull();

    const ttl = await db.rpc("claim_calendar_event_snapshot", {
      ...args,
      p_calendar_key: "events:google:itest:other",
      p_ttl_seconds: 10
    });
    expect(ttl.error).not.toBeNull();

    const emptyKey = await db.rpc("claim_calendar_event_snapshot", {
      ...args,
      p_calendar_key: ""
    });
    expect(emptyKey.error).not.toBeNull();

    let fetches = 0;
    const page = await loadEventPageSnapshot({
      businessId,
      provider: "google",
      connectionId: "itest",
      calendarId: "primary",
      timeMin: start,
      timeMax: end,
      deps: { useSnapshot: true, now: () => now, ttlMs: 180_000 },
      fetch: async () => {
        fetches += 1;
        return { events: [], failed: false, overflowed: false };
      }
    });
    expect(fetches).toBe(0);
    expect(page.failed).toBe(false);
    expect(page.events[0]?.id).toBe("ev-itest");

    const failedKey = "events:google:itest:failed";
    const failedClaim = await db.rpc("claim_calendar_event_snapshot", {
      ...args,
      p_calendar_key: failedKey
    });
    expect(failedClaim.data).toBe(true);
    const marked = await db
      .from("calendar_event_snapshots")
      .update({
        payload: {},
        failed: true,
        fetched_at: now.toISOString(),
        refresh_until: null,
        window_start: null,
        window_end: null
      })
      .eq("business_id", businessId)
      .eq("calendar_key", failedKey);
    expect(marked.error).toBeNull();
    const held = await db.rpc("claim_calendar_event_snapshot", {
      ...args,
      p_calendar_key: failedKey
    });
    expect(held.error).toBeNull();
    expect(held.data).toBe(false);
  });
});
