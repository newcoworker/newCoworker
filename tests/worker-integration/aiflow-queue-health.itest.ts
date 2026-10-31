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
        queued_since: old,
        created_at: old
      },
      {
        flow_id: flowId,
        business_id: biz,
        status: "queued",
        current_step: 0,
        context: {},
        earliest_claim_at: older,
        queued_since: older,
        created_at: older
      },
      {
        flow_id: flowId,
        business_id: biz,
        status: "queued",
        current_step: 0,
        context: {},
        earliest_claim_at: future,
        queued_since: "2026-10-31T13:00:00.000Z",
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
        queued_since: soon,
        created_at: soon
      },
      {
        flow_id: flowId,
        business_id: biz,
        status: "queued",
        current_step: 0,
        context: {},
        earliest_claim_at: "2026-10-31T13:00:00.000Z",
        queued_since: "2026-10-31T13:00:00.000Z",
        claimed_at: older,
        created_at: older
      },
      {
        flow_id: otherFlow,
        business_id: other,
        status: "queued",
        current_step: 0,
        context: {},
        earliest_claim_at: soon,
        queued_since: soon,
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
    const rows = (data as Array<{
      business_id: string;
      kind: string;
      event: string;
      clear_at: string | null;
      alert_minutes: number | null;
    }>)
      .filter((row) => row.business_id === biz)
      .sort((a, b) => a.kind.localeCompare(b.kind));
    expect(rows.map((row) => ({ kind: row.kind, event: row.event }))).toEqual([
      { kind: "calendar", event: "aiflow_calendar_precheck_burst" },
      { kind: "queue", event: "aiflow_queue_stuck_clear" }
    ]);
    const queue = rows.find((row) => row.kind === "queue");
    expect(Date.parse(queue?.clear_at ?? "")).toBe(Date.parse("2026-10-30T13:00:00.000Z"));
    expect(queue?.alert_minutes).toBeNull();
    expect(rows.find((row) => row.kind === "calendar")?.clear_at).toBeNull();
  });

  it("does not age a just re-queued run from its old created_at", async () => {
    const biz = await seedBusiness(db, "Queue health requeued");
    const other = await seedBusiness(db, "Queue health really stuck");
    const flowId = await createFlow(db, biz, DEF);
    const otherFlow = await createFlow(db, other, DEF);
    const created = "2026-10-28T16:40:00.000Z";
    const now = new Date();
    const stuckSince = new Date(now.getTime() - 30 * 60_000).toISOString();
    const { data: parked, error: parkErr } = await db
      .from("ai_flow_runs")
      .insert({
        flow_id: flowId,
        business_id: biz,
        status: "awaiting_reply",
        current_step: 2,
        context: {},
        earliest_claim_at: null,
        created_at: created
      })
      .select("id")
      .single();
    if (parkErr) throw new Error(parkErr.message);
    const runId = (parked as { id: string }).id;

    // goal_jump shape: back to queued, claim time cleared, created_at untouched.
    const { error: jumpErr } = await db
      .from("ai_flow_runs")
      .update({ status: "queued", earliest_claim_at: null, claimed_at: null, current_step: 2 })
      .eq("id", runId);
    if (jumpErr) throw new Error(jumpErr.message);
    const { data: jumped, error: readErr } = await db
      .from("ai_flow_runs")
      .select("queued_since, created_at, status")
      .eq("id", runId)
      .single();
    if (readErr) throw new Error(readErr.message);
    const stamp = Date.parse((jumped as { queued_since: string }).queued_since);
    expect(Number.isFinite(stamp)).toBe(true);
    expect(Math.abs(stamp - now.getTime())).toBeLessThan(120_000);
    expect(Date.parse((jumped as { created_at: string }).created_at)).toBe(Date.parse(created));

    const { error: otherErr } = await db.from("ai_flow_runs").insert({
      flow_id: otherFlow,
      business_id: other,
      status: "queued",
      current_step: 0,
      context: {},
      earliest_claim_at: null,
      queued_since: stuckSince,
      created_at: created
    });
    if (otherErr) throw new Error(otherErr.message);

    const { data, error } = await db.rpc("ai_flow_stuck_queues", {
      p_now: now.toISOString(),
      p_older_than: "15 minutes"
    });
    if (error) throw new Error(error.message);
    const rows = (data as Array<{ business_id: string; run_id: string; claim_at: string }>).filter(
      (row) => row.business_id === biz || row.business_id === other
    );
    expect(rows.map((row) => row.business_id)).toEqual([other]);
    expect(Math.abs(Date.parse(rows[0].claim_at) - Date.parse(stuckSince))).toBeLessThan(1000);

    const { data: still, error: stillErr } = await db.rpc("ai_flow_runs_still_stuck", {
      p_run_ids: [runId, rows[0].run_id],
      p_now: now.toISOString(),
      p_older_than: "15 minutes"
    });
    if (stillErr) throw new Error(stillErr.message);
    const stillIds = (still as Array<{ run_id: string }>).map((row) => row.run_id);
    expect(stillIds).toEqual([rows[0].run_id]);

    const { error: doneErr } = await db.from("ai_flow_runs").update({ status: "done" }).eq("id", rows[0].run_id);
    if (doneErr) throw new Error(doneErr.message);
    const { data: after, error: afterErr } = await db.rpc("ai_flow_runs_still_stuck", {
      p_run_ids: [rows[0].run_id],
      p_now: now.toISOString(),
      p_older_than: "15 minutes"
    });
    if (afterErr) throw new Error(afterErr.message);
    expect(after).toEqual([]);
  });

  it("keeps a future hold out and starts the clock when that hold is released", async () => {
    const biz = await seedBusiness(db, "Queue health sleeping");
    const flowId = await createFlow(db, biz, DEF);
    const created = "2026-10-28T16:40:00.000Z";
    const future = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
    const { data: inserted, error: insErr } = await db
      .from("ai_flow_runs")
      .insert({
        flow_id: flowId,
        business_id: biz,
        status: "queued",
        current_step: 2,
        context: {},
        earliest_claim_at: future,
        queued_since: created,
        created_at: created
      })
      .select("id")
      .single();
    if (insErr) throw new Error(insErr.message);
    const runId = (inserted as { id: string }).id;
    const now = new Date().toISOString();
    const { data: held, error: heldErr } = await db.rpc("ai_flow_stuck_queues", {
      p_now: now,
      p_older_than: "15 minutes"
    });
    if (heldErr) throw new Error(heldErr.message);
    expect((held as Array<{ business_id: string }>).some((row) => row.business_id === biz)).toBe(false);

    const { error: releaseErr } = await db
      .from("ai_flow_runs")
      .update({ earliest_claim_at: null })
      .eq("id", runId);
    if (releaseErr) throw new Error(releaseErr.message);
    const { data: released, error: readErr } = await db
      .from("ai_flow_runs")
      .select("queued_since")
      .eq("id", runId)
      .single();
    if (readErr) throw new Error(readErr.message);
    const stamp = Date.parse((released as { queued_since: string }).queued_since);
    expect(Math.abs(stamp - Date.now())).toBeLessThan(120_000);
    const { data: after, error: afterErr } = await db.rpc("ai_flow_stuck_queues", {
      p_now: new Date().toISOString(),
      p_older_than: "15 minutes"
    });
    if (afterErr) throw new Error(afterErr.message);
    expect((after as Array<{ business_id: string }>).some((row) => row.business_id === biz)).toBe(false);
  });

  it("returns every stuck business, not only the globally oldest run", async () => {
    const olderBiz = await seedBusiness(db, "Queue health older biz");
    const newerBiz = await seedBusiness(db, "Queue health newer biz");
    const olderFlow = await createFlow(db, olderBiz, DEF);
    const newerFlow = await createFlow(db, newerBiz, DEF);
    const now = "2026-10-31T16:00:00.000Z";
    const older = "2026-10-31T14:00:00.000Z";
    const newer = "2026-10-31T15:20:00.000Z";
    const { error: insErr } = await db.from("ai_flow_runs").insert([
      {
        flow_id: olderFlow,
        business_id: olderBiz,
        status: "queued",
        current_step: 0,
        context: {},
        earliest_claim_at: null,
        queued_since: older,
        created_at: older
      },
      {
        flow_id: newerFlow,
        business_id: newerBiz,
        status: "queued",
        current_step: 0,
        context: {},
        earliest_claim_at: null,
        queued_since: newer,
        created_at: newer
      }
    ]);
    if (insErr) throw new Error(insErr.message);
    const { data, error } = await db.rpc("ai_flow_stuck_queues", {
      p_now: now,
      p_older_than: "15 minutes"
    });
    if (error) throw new Error(error.message);
    const rows = (data as Array<{ business_id: string; claim_at: string }>).filter(
      (row) => row.business_id === olderBiz || row.business_id === newerBiz
    );
    expect(rows.map((row) => row.business_id).sort()).toEqual([olderBiz, newerBiz].sort());
    const byBiz = new Map(rows.map((row) => [row.business_id, Date.parse(row.claim_at)]));
    expect(byBiz.get(olderBiz)).toBe(Date.parse(older));
    expect(byBiz.get(newerBiz)).toBe(Date.parse(newer));
  });

  it("keeps the queued_since clock when an already-due claim time is cleared", async () => {
    const biz = await seedBusiness(db, "Queue health already due");
    const flowId = await createFlow(db, biz, DEF);
    const due = "2026-10-31T14:00:00.000Z";
    const { data: inserted, error: insErr } = await db
      .from("ai_flow_runs")
      .insert({
        flow_id: flowId,
        business_id: biz,
        status: "queued",
        current_step: 0,
        context: { note: "before" },
        earliest_claim_at: due,
        queued_since: due,
        created_at: "2026-10-28T16:40:00.000Z"
      })
      .select("id")
      .single();
    if (insErr) throw new Error(insErr.message);
    const runId = (inserted as { id: string }).id;
    const { error: updErr } = await db
      .from("ai_flow_runs")
      .update({ earliest_claim_at: null, context: { note: "after" } })
      .eq("id", runId);
    if (updErr) throw new Error(updErr.message);
    const { data: row, error: readErr } = await db
      .from("ai_flow_runs")
      .select("queued_since")
      .eq("id", runId)
      .single();
    if (readErr) throw new Error(readErr.message);
    expect(Date.parse((row as { queued_since: string }).queued_since)).toBe(Date.parse(due));
  });

  it("reports the last alert age and the clear time while a check is pending", async () => {
    const biz = await seedBusiness(db, "Queue health cooldown state");
    const { error: insErr } = await db.from("system_logs").insert([
      {
        business_id: biz,
        source: "aiflow",
        level: "error",
        event: "aiflow_queue_stuck",
        message: "stuck",
        payload: { minutes: 20 },
        created_at: "2026-10-30T12:00:00.000Z"
      },
      {
        business_id: biz,
        source: "aiflow",
        level: "error",
        event: "aiflow_queue_stuck",
        message: "stuck again",
        payload: { minutes: "soon" },
        created_at: "2026-10-30T12:10:00.000Z"
      },
      {
        business_id: biz,
        source: "aiflow",
        level: "info",
        event: "aiflow_queue_stuck_clear",
        message: "clear",
        created_at: "2026-10-30T12:30:00.000Z"
      },
      {
        business_id: biz,
        source: "aiflow",
        level: "info",
        event: "aiflow_queue_stuck_pending",
        message: "pending",
        created_at: "2026-10-30T12:40:00.000Z"
      }
    ]);
    if (insErr) throw new Error(insErr.message);
    const { data, error } = await db.rpc("ai_flow_health_incident_state", {
      p_since: "2026-10-01T00:00:00.000Z"
    });
    if (error) throw new Error(error.message);
    const row = (data as Array<{
      business_id: string;
      kind: string;
      event: string;
      clear_at: string | null;
      alert_minutes: number | null;
    }>).find((item) => item.business_id === biz && item.kind === "queue");
    expect(row?.event).toBe("aiflow_queue_stuck_pending");
    expect(Date.parse(row?.clear_at ?? "")).toBe(Date.parse("2026-10-30T12:30:00.000Z"));
    expect(row?.alert_minutes).toBe(20);
  });
});
