/**
 * calendar_circuit_breakers against the local stack.
 *
 * Three failures inside the window open the row and write one system error.
 * A later success closes it. The probe claim lets one caller through.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { seedBusiness, serviceDb, SUPABASE_URL } from "./harness";
import { useLocalStackEnv } from "./guarded-fetch";
import { noteCalendarCircuitOutcome } from "@/lib/calendar-tools/calendar-circuit-store";

let db: SupabaseClient;

beforeAll(() => {
  useLocalStackEnv(SUPABASE_URL);
  db = serviceDb();
});

describe("calendar circuit breaker", () => {
  it("opens after repeated failures, closes on success, and claims one probe", async () => {
    const businessId = await seedBusiness(db, "Calendar circuit");
    const start = new Date();
    for (let i = 0; i < 2; i += 1) {
      await noteCalendarCircuitOutcome(
        businessId,
        false,
        "events:primary",
        new Date(start.getTime() + i * 1000)
      );
    }
    const warming = await db
      .from("calendar_circuit_breakers")
      .select("state, failure_count")
      .eq("business_id", businessId)
      .single();
    expect(warming.error).toBeNull();
    expect(warming.data).toMatchObject({ state: "closed", failure_count: 2 });

    await noteCalendarCircuitOutcome(businessId, false, "events:primary", new Date(start.getTime() + 5000));
    const opened = await db
      .from("calendar_circuit_breakers")
      .select("state, failure_count, open_until")
      .eq("business_id", businessId)
      .single();
    expect(opened.data).toMatchObject({ state: "open", failure_count: 3 });
    expect(opened.data?.open_until).toBeTruthy();

    const logged = await db
      .from("system_logs")
      .select("event, level")
      .eq("business_id", businessId)
      .eq("event", "calendar_circuit_opened");
    expect(logged.error).toBeNull();
    expect(logged.data).toHaveLength(1);
    expect(logged.data?.[0]).toMatchObject({ level: "error" });

    const early = await db.rpc("claim_calendar_circuit_probe", {
      p_business_id: businessId,
      p_probe_id: "run-early"
    });
    expect(early.error).toBeNull();
    expect(early.data).toBe(false);

    const blank = await db.rpc("claim_calendar_circuit_probe", {
      p_business_id: businessId,
      p_probe_id: ""
    });
    expect(blank.error).not.toBeNull();

    await db
      .from("calendar_circuit_breakers")
      .update({ open_until: new Date(Date.now() - 1000).toISOString(), state: "open" })
      .eq("business_id", businessId);
    const probe = await db.rpc("claim_calendar_circuit_probe", {
      p_business_id: businessId,
      p_probe_id: "run-probe"
    });
    expect(probe.error).toBeNull();
    expect(probe.data).toBe(true);
    const second = await db.rpc("claim_calendar_circuit_probe", {
      p_business_id: businessId,
      p_probe_id: "run-other"
    });
    expect(second.data).toBe(false);

    await noteCalendarCircuitOutcome(businessId, true, "events:primary", new Date(start.getTime() + 10_000));
    const closed = await db
      .from("calendar_circuit_breakers")
      .select("state, failure_count")
      .eq("business_id", businessId)
      .single();
    expect(closed.data).toMatchObject({ state: "closed", failure_count: 0 });
    const healed = await db
      .from("system_logs")
      .select("event")
      .eq("business_id", businessId)
      .eq("event", "calendar_circuit_closed");
    expect(healed.data).toHaveLength(1);
  });

  it("lets a probe claim a fresh failed snapshot that other callers must keep", async () => {
    const businessId = await seedBusiness(db, "Calendar probe refresh");
    const key = "events:google:conn:primary";
    const inserted = await db.from("calendar_event_snapshots").insert({
      business_id: businessId,
      calendar_key: key,
      payload: { events: [], overflowed: false },
      fetched_at: new Date().toISOString(),
      failed: true,
      window_start: new Date().toISOString(),
      window_end: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString()
    });
    expect(inserted.error).toBeNull();
    const args = {
      p_business_id: businessId,
      p_calendar_key: key,
      p_lease_seconds: 20,
      p_ttl_seconds: 180,
      p_needed_start: new Date().toISOString(),
      p_needed_end: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      p_check_window: true,
      p_token: "probe-no"
    };
    const held = await db.rpc("claim_calendar_event_snapshot", args);
    expect(held.error).toBeNull();
    expect(held.data).toBe(false);
    const forced = await db.rpc("claim_calendar_event_snapshot", {
      ...args,
      p_token: "probe-yes",
      p_force: true
    });
    expect(forced.error).toBeNull();
    expect(forced.data).toBe(true);
  });
});
