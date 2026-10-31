/**
 * The stuck-queue and calendar-burst filters are real predicates. A mocked
 * builder cannot prove them. This seeds the rows the sweep must see and the
 * ones it must ignore, then calls the same RPCs the sweep calls.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createFlow, seedBusiness, serviceDb } from "./harness";

const DEF = {
  version: 1,
  trigger: { channel: "tag_changed", conditions: [] },
  steps: [{ id: "s1", type: "notify_owner", message: "hi" }]
};

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

describe("ai flow queue health predicates", () => {
  it("returns only the oldest claimable queued run past the threshold", async () => {
    const biz = await seedBusiness(db, "Queue health stuck");
    const other = await seedBusiness(db, "Queue health fresh");
    const flowId = await createFlow(db, biz, DEF);
    const otherFlow = await createFlow(db, other, DEF);
    const now = "2026-10-31T16:00:00.000Z";
    const old = "2026-10-31T15:00:00.000Z";
    const older = "2026-10-31T14:00:00.000Z";
    const soon = "2026-10-31T15:50:00.000Z";
    const future = "2026-10-31T18:00:00.000Z";
    const { error: insErr } = await db.from("ai_flow_runs").insert([
      {
        flow_id: flowId,
        business_id: biz,
        status: "queued",
        current_step: 0,
        context: {},
        earliest_claim_at: old,
        created_at: old
      },
      {
        flow_id: flowId,
        business_id: biz,
        status: "queued",
        current_step: 0,
        context: {},
        earliest_claim_at: older,
        created_at: older
      },
      {
        flow_id: flowId,
        business_id: biz,
        status: "queued",
        current_step: 0,
        context: {},
        earliest_claim_at: future,
        created_at: older
      },
      {
        flow_id: flowId,
        business_id: biz,
        status: "done",
        current_step: 0,
        context: {},
        earliest_claim_at: older,
        created_at: older
      },
      {
        flow_id: flowId,
        business_id: biz,
        status: "queued",
        current_step: 0,
        context: {},
        earliest_claim_at: null,
        created_at: soon
      },
      {
        flow_id: otherFlow,
        business_id: other,
        status: "queued",
        current_step: 0,
        context: {},
        earliest_claim_at: soon,
        created_at: soon
      }
    ]);
    if (insErr) throw new Error(insErr.message);

    const { data, error } = await db.rpc("ai_flow_stuck_queues", {
      p_now: now,
      p_older_than: "15 minutes"
    });
    if (error) throw new Error(error.message);
    const rows = (data as Array<{ business_id: string; claim_at: string }>).filter(
      (row) => row.business_id === biz || row.business_id === other
    );
    expect(rows.map((row) => row.business_id)).toEqual([biz]);
    expect(Date.parse(rows[0].claim_at)).toBe(Date.parse(older));
  });

  it("counts warn-level calendar holds in the window and ignores the rest", async () => {
    const biz = await seedBusiness(db, "Queue health calendar");
    const quiet = await seedBusiness(db, "Queue health calendar quiet");
    const now = "2026-10-31T16:00:00.000Z";
    const inside = "2026-10-31T15:30:00.000Z";
    const outside = "2026-10-31T14:00:00.000Z";
    const holds = Array.from({ length: 10 }, () => ({
      business_id: biz,
      source: "aiflow",
      level: "warn",
      event: "ai_flow_booking_precheck_calendar_hold",
      message: "held",
      created_at: inside
    }));
    const { error: insErr } = await db.from("system_logs").insert([
      ...holds,
      {
        business_id: biz,
        source: "aiflow",
        level: "info",
        event: "ai_flow_booking_precheck_calendar_hold",
        message: "read",
        created_at: inside
      },
      {
        business_id: biz,
        source: "aiflow",
        level: "warn",
        event: "ai_flow_booking_precheck_calendar_hold",
        message: "old",
        created_at: outside
      },
      {
        business_id: quiet,
        source: "aiflow",
        level: "warn",
        event: "ai_flow_booking_precheck_calendar_hold",
        message: "one",
        created_at: inside
      }
    ]);
    if (insErr) throw new Error(insErr.message);

    const { data, error } = await db.rpc("ai_flow_calendar_precheck_bursts", {
      p_since: "2026-10-31T15:00:00.000Z",
      p_now: now,
      p_threshold: 10
    });
    if (error) throw new Error(error.message);
    const rows = (data as Array<{ business_id: string; failure_count: number }>).filter(
      (row) => row.business_id === biz || row.business_id === quiet
    );
    expect(rows).toEqual([{ business_id: biz, failure_count: 10 }]);
  });

  it("keeps the latest incident event per business and kind", async () => {
    const biz = await seedBusiness(db, "Queue health incident");
    const { error: insErr } = await db.from("system_logs").insert([
      {
        business_id: biz,
        source: "aiflow",
        level: "error",
        event: "aiflow_queue_stuck",
        message: "stuck",
        created_at: "2026-10-30T12:00:00.000Z"
      },
      {
        business_id: biz,
        source: "aiflow",
        level: "info",
        event: "aiflow_queue_stuck_clear",
        message: "clear",
        created_at: "2026-10-30T13:00:00.000Z"
      },
      {
        business_id: biz,
        source: "aiflow",
        level: "error",
        event: "aiflow_calendar_precheck_burst",
        message: "burst",
        created_at: "2026-10-30T12:30:00.000Z"
      }
    ]);
    if (insErr) throw new Error(insErr.message);

    const { data, error } = await db.rpc("ai_flow_health_incident_state", {
      p_since: "2026-10-01T00:00:00.000Z"
    });
    if (error) throw new Error(error.message);
    const rows = (data as Array<{ business_id: string; kind: string; event: string }>)
      .filter((row) => row.business_id === biz)
      .sort((a, b) => a.kind.localeCompare(b.kind));
    expect(rows).toEqual([
      { business_id: biz, kind: "calendar", event: "aiflow_calendar_precheck_burst" },
      { business_id: biz, kind: "queue", event: "aiflow_queue_stuck_clear" }
    ]);
  });
});
