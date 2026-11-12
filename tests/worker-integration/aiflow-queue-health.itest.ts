/**
 * The stuck-queue and calendar-burst filters are real predicates. A mocked
 * builder cannot prove them. This seeds the rows the sweep must see and the
 * ones it must ignore, then calls the same RPCs the sweep calls.
 */
import { Client } from "pg";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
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

// These tests leave queued runs behind on purpose (the predicate needs them).
// A later file ticks the shared worker, which claims every due run. A
// notify_owner step on a business with no SMS profile sends email and
// pollutes that file's fake Resend inbox.
afterEach(async () => {
  await db.from("ai_flow_runs").update({ status: "canceled" }).in("status", ["queued", "running"]);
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

  it("returns the latest alert streak, the original open time, and a calendar clear", async () => {
    const biz = await seedBusiness(db, "Queue health streak");
    const other = await seedBusiness(db, "Queue health streak open");
    const opened = "2026-10-30T12:00:00.000Z";
    const escalated = "2026-10-30T14:00:00.000Z";
    const cleared = "2026-10-30T15:00:00.000Z";
    const { error: insErr } = await db.from("system_logs").insert([
      {
        business_id: biz,
        source: "aiflow",
        level: "warn",
        event: "aiflow_calendar_precheck_burst",
        message: "burst",
        payload: { failure_count: 12, streak: 1, severity: "warn", opened_at: opened, escalated: false },
        created_at: opened
      },
      {
        business_id: biz,
        source: "aiflow",
        level: "error",
        event: "aiflow_calendar_precheck_burst",
        message: "still failing",
        payload: { failure_count: 12, streak: 1, severity: "error", opened_at: opened, escalated: true },
        created_at: escalated
      },
      {
        business_id: biz,
        source: "aiflow",
        level: "info",
        event: "aiflow_calendar_precheck_burst_clear",
        message: "clear",
        payload: {},
        created_at: cleared
      },
      {
        business_id: other,
        source: "aiflow",
        level: "warn",
        event: "aiflow_queue_stuck",
        message: "older",
        payload: { minutes: 20, run_id: "old-run", streak: 1, opened_at: opened, escalated: false },
        created_at: opened
      },
      {
        business_id: other,
        source: "aiflow",
        level: "error",
        event: "aiflow_queue_stuck",
        message: "latest",
        payload: { minutes: 40, run_id: "new-run", streak: 2, opened_at: "not-a-timestamp", escalated: false },
        created_at: escalated
      }
    ]);
    if (insErr) throw new Error(insErr.message);

    const { data, error } = await db.rpc("ai_flow_health_incident_state", {
      p_since: "2026-10-01T00:00:00.000Z"
    });
    if (error) throw new Error(error.message);
    const rows = data as Array<{
      business_id: string;
      kind: string;
      event: string;
      clear_at: string | null;
      alert_level: string | null;
      alert_streak: number | null;
      alert_opened_at: string | null;
      alert_escalated: boolean | null;
      alert_minutes: number | null;
      alert_run_id: string | null;
    }>;
    const calendar = rows.find((row) => row.business_id === biz && row.kind === "calendar");
    expect(calendar?.event).toBe("aiflow_calendar_precheck_burst_clear");
    expect(Date.parse(calendar?.clear_at ?? "")).toBe(Date.parse(cleared));
    expect(calendar?.alert_level).toBe("error");
    expect(calendar?.alert_streak).toBe(1);
    expect(calendar?.alert_escalated).toBe(true);
    expect(Date.parse(calendar?.alert_opened_at ?? "")).toBe(Date.parse(opened));

    const queue = rows.find((row) => row.business_id === other && row.kind === "queue");
    expect(queue?.event).toBe("aiflow_queue_stuck");
    expect(queue?.clear_at).toBeNull();
    expect(queue?.alert_level).toBe("error");
    expect(queue?.alert_streak).toBe(2);
    expect(queue?.alert_escalated).toBe(false);
    expect(queue?.alert_minutes).toBe(40);
    expect(queue?.alert_run_id).toBe("new-run");
    expect(Date.parse(queue?.alert_opened_at ?? "")).toBe(Date.parse(escalated));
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
        payload: { minutes: 20, run_id: "run-alert" },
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
        payload: {},
        created_at: "2026-10-30T12:30:00.000Z"
      },
      {
        business_id: biz,
        source: "aiflow",
        level: "info",
        event: "aiflow_queue_stuck_pending",
        message: "pending",
        payload: { run_id: "run-pending" },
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
    expect(Date.parse((row as { event_at?: string } | undefined)?.event_at ?? "")).toBe(
      Date.parse("2026-10-30T12:40:00.000Z")
    );
    expect((row as { run_id?: string } | undefined)?.run_id).toBe("run-pending");
    expect((row as { alert_run_id?: string } | undefined)?.alert_run_id).toBe("run-alert");
  });

  it("keeps an explicit null stamp from violating the queued check", async () => {
    const biz = await seedBusiness(db, "Queue health null stamp");
    const flowId = await createFlow(db, biz, DEF);
    const { data: inserted, error: insErr } = await db
      .from("ai_flow_runs")
      .insert({
        flow_id: flowId,
        business_id: biz,
        status: "queued",
        current_step: 0,
        context: {},
        queued_since: "2026-10-28T16:40:00.000Z"
      })
      .select("id")
      .single();
    if (insErr) throw new Error(insErr.message);
    const runId = (inserted as { id: string }).id;
    const { error: updErr } = await db.from("ai_flow_runs").update({ queued_since: null }).eq("id", runId);
    if (updErr) throw new Error(updErr.message);
    const { data: row, error: readErr } = await db
      .from("ai_flow_runs")
      .select("queued_since, status")
      .eq("id", runId)
      .single();
    if (readErr) throw new Error(readErr.message);
    const stamp = Date.parse((row as { queued_since: string }).queued_since);
    expect(Number.isFinite(stamp)).toBe(true);
    expect(Math.abs(stamp - Date.now())).toBeLessThan(120_000);
    expect((row as { status: string }).status).toBe("queued");
  });

  it("does not reset the clock when a past due time moves earlier", async () => {
    const biz = await seedBusiness(db, "Queue health earlier past");
    const flowId = await createFlow(db, biz, DEF);
    const nowMs = Date.now();
    const queuedSince = new Date(nowMs - 6 * 60 * 60_000).toISOString();
    const due = new Date(nowMs - 2 * 60 * 60_000).toISOString();
    const earlier = new Date(nowMs - 4 * 60 * 60_000).toISOString();
    const { data: inserted, error: insErr } = await db
      .from("ai_flow_runs")
      .insert({
        flow_id: flowId,
        business_id: biz,
        status: "queued",
        current_step: 0,
        context: {},
        earliest_claim_at: due,
        queued_since: queuedSince,
        created_at: "2026-10-28T16:40:00.000Z"
      })
      .select("id")
      .single();
    if (insErr) throw new Error(insErr.message);
    const runId = (inserted as { id: string }).id;
    const { error: updErr } = await db
      .from("ai_flow_runs")
      .update({ earliest_claim_at: earlier })
      .eq("id", runId);
    if (updErr) throw new Error(updErr.message);
    const { data: row, error: readErr } = await db
      .from("ai_flow_runs")
      .select("queued_since")
      .eq("id", runId)
      .single();
    if (readErr) throw new Error(readErr.message);
    expect(Date.parse((row as { queued_since: string }).queued_since)).toBe(Date.parse(queuedSince));
  });

  it("counts claimable returns from running and ignores a future hold", async () => {
    const biz = await seedBusiness(db, "Queue health reclaims");
    const flowId = await createFlow(db, biz, DEF);
    const { data: inserted, error: insErr } = await db
      .from("ai_flow_runs")
      .insert({
        flow_id: flowId,
        business_id: biz,
        status: "running",
        current_step: 1,
        context: {},
        claimed_at: new Date().toISOString()
      })
      .select("id")
      .single();
    if (insErr) throw new Error(insErr.message);
    const runId = (inserted as { id: string }).id;
    for (let i = 0; i < 3; i += 1) {
      const { error: queueErr } = await db
        .from("ai_flow_runs")
        .update({ status: "queued", claimed_at: null, earliest_claim_at: null })
        .eq("id", runId);
      if (queueErr) throw new Error(queueErr.message);
      if (i < 2) {
        const { error: runErr } = await db
          .from("ai_flow_runs")
          .update({ status: "running", claimed_at: new Date().toISOString() })
          .eq("id", runId);
        if (runErr) throw new Error(runErr.message);
      }
    }
    const { data: counted, error: countErr } = await db
      .from("ai_flow_runs")
      .select("queue_reclaims, queued_since, status")
      .eq("id", runId)
      .single();
    if (countErr) throw new Error(countErr.message);
    expect((counted as { queue_reclaims: number }).queue_reclaims).toBe(3);
    expect(Math.abs(Date.parse((counted as { queued_since: string }).queued_since) - Date.now())).toBeLessThan(
      120_000
    );
    const { data, error } = await db.rpc("ai_flow_stuck_queues", {
      p_now: new Date().toISOString(),
      p_older_than: "15 minutes",
      p_reclaim_after: 3
    });
    if (error) throw new Error(error.message);
    const hit = (data as Array<{ business_id: string; run_id: string; reason: string }>).find(
      (row) => row.business_id === biz
    );
    expect(hit?.run_id).toBe(runId);
    expect(hit?.reason).toBe("reclaims");

    const future = new Date(Date.now() + 60 * 60_000).toISOString();
    const { error: holdErr } = await db
      .from("ai_flow_runs")
      .update({ status: "running", claimed_at: new Date().toISOString() })
      .eq("id", runId);
    if (holdErr) throw new Error(holdErr.message);
    const { error: deferErr } = await db
      .from("ai_flow_runs")
      .update({ status: "queued", claimed_at: null, earliest_claim_at: future })
      .eq("id", runId);
    if (deferErr) throw new Error(deferErr.message);
    const { data: held, error: heldErr } = await db
      .from("ai_flow_runs")
      .select("queue_reclaims")
      .eq("id", runId)
      .single();
    if (heldErr) throw new Error(heldErr.message);
    expect((held as { queue_reclaims: number }).queue_reclaims).toBe(3);
  });

  it("refuses anon and authenticated execute on the queue health functions", async () => {
    const url = process.env.ITEST_DB_URL;
    if (!url) throw new Error("ITEST_DB_URL is not set");
    const fns = [
      "public.ai_flow_run_claimable_at(timestamptz, timestamptz)",
      "public.ai_flow_stuck_queues(timestamptz, interval, integer)",
      "public.ai_flow_runs_still_stuck(uuid[], timestamptz, interval, integer)",
      "public.ai_flow_health_incident_state(timestamptz)",
      "public.ai_flow_calendar_precheck_bursts(timestamptz, timestamptz, integer)",
      "public.stamp_ai_flow_run_queued_since()",
      "public.ai_flow_queue_health_try_lock(text, integer)",
      "public.ai_flow_queue_health_unlock(text)"
    ];
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      for (const role of ["anon", "authenticated"]) {
        for (const fn of fns) {
          const { rows } = await client.query<{ ok: boolean }>(
            "select has_function_privilege($1, $2, 'execute') as ok",
            [role, fn]
          );
          expect(rows[0]?.ok, `${role} ${fn}`).toBe(false);
        }
      }
      for (const fn of fns.filter((name) => !name.includes("stamp_ai_flow_run_queued_since"))) {
        const { rows } = await client.query<{ ok: boolean }>(
          "select has_function_privilege('service_role', $1, 'execute') as ok",
          [fn]
        );
        expect(rows[0]?.ok, fn).toBe(true);
      }
      const indexes = await client.query<{ indexname: string }>(
        "select indexname from pg_indexes where schemaname = 'public' and indexname = any($1)",
        [
          [
            "ai_flow_runs_queued_claimable_idx",
            "system_logs_queue_health_event_idx",
            "idx_system_logs_created",
            "idx_system_logs_business_created"
          ]
        ]
      );
      expect(indexes.rows.map((row) => row.indexname).sort()).toEqual(
        [
          "ai_flow_runs_queued_claimable_idx",
          "idx_system_logs_business_created",
          "idx_system_logs_created",
          "system_logs_queue_health_event_idx"
        ].sort()
      );
      const validated = await client.query<{ convalidated: boolean }>(
        "select convalidated from pg_constraint where conname = 'ai_flow_runs_queued_since_when_queued'"
      );
      expect(validated.rows[0]?.convalidated).toBe(true);
    } finally {
      await client.end();
    }
  });

  it("does not page a multi-step run that requeues once per step", async () => {
    const biz = await seedBusiness(db, "Queue health healthy steps");
    const flowId = await createFlow(db, biz, DEF);
    const { data: inserted, error: insErr } = await db
      .from("ai_flow_runs")
      .insert({
        flow_id: flowId,
        business_id: biz,
        status: "running",
        current_step: 0,
        context: {},
        claimed_at: new Date().toISOString()
      })
      .select("id")
      .single();
    if (insErr) throw new Error(insErr.message);
    const runId = (inserted as { id: string }).id;
    for (let step = 0; step < 4; step += 1) {
      const { error: queueErr } = await db
        .from("ai_flow_runs")
        .update({ status: "queued", claimed_at: null, earliest_claim_at: null, current_step: step })
        .eq("id", runId);
      if (queueErr) throw new Error(queueErr.message);
      const { error: advanceErr } = await db
        .from("ai_flow_runs")
        .update({
          status: "running",
          claimed_at: new Date().toISOString(),
          current_step: step + 1
        })
        .eq("id", runId);
      if (advanceErr) throw new Error(advanceErr.message);
    }
    const { data: row, error: readErr } = await db
      .from("ai_flow_runs")
      .select("queue_reclaims, last_reclaim_at, current_step")
      .eq("id", runId)
      .single();
    if (readErr) throw new Error(readErr.message);
    expect((row as { queue_reclaims: number; current_step: number }).queue_reclaims).toBe(0);
    expect((row as { current_step: number }).current_step).toBe(4);
    expect((row as { last_reclaim_at: string | null }).last_reclaim_at).toBeNull();
    const { data, error } = await db.rpc("ai_flow_stuck_queues", {
      p_now: new Date().toISOString(),
      p_older_than: "15 minutes",
      p_reclaim_after: 3
    });
    if (error) throw new Error(error.message);
    expect(
      (data as Array<{ business_id: string; reason: string }>).some(
        (item) => item.business_id === biz && item.reason === "reclaims"
      )
    ).toBe(false);
  });

  it("lets service_role write a queued run and does not fail authenticated on the index function", async () => {
    const url = process.env.ITEST_DB_URL;
    if (!url) throw new Error("ITEST_DB_URL is not set");
    const biz = await seedBusiness(db, "Queue health role write");
    const flowId = await createFlow(db, biz, DEF);
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      await client.query("begin");
      await client.query("set local role service_role");
      const inserted = await client.query<{ id: string }>(
        `insert into public.ai_flow_runs (flow_id, business_id, status, current_step, context)
         values ($1, $2, 'queued', 0, '{}'::jsonb)
         returning id`,
        [flowId, biz]
      );
      const runId = inserted.rows[0]?.id;
      expect(runId).toBeTruthy();
      await client.query(
        `update public.ai_flow_runs set earliest_claim_at = now() where id = $1`,
        [runId]
      );
      const stamped = await client.query<{ queued_since: string }>(
        "select queued_since from public.ai_flow_runs where id = $1",
        [runId]
      );
      expect(stamped.rows[0]?.queued_since).toBeTruthy();
      await client.query("rollback");

      await client.query("begin");
      await client.query("grant select, insert, update on public.ai_flow_runs to authenticated");
      await client.query(
        `create policy queue_health_itest_auth_write on public.ai_flow_runs
         for all to authenticated using (true) with check (true)`
      );
      await client.query("set local role authenticated");
      const authInsert = await client.query<{ id: string }>(
        `insert into public.ai_flow_runs (flow_id, business_id, status, current_step, context)
         values ($1, $2, 'queued', 0, '{}'::jsonb)
         returning id`,
        [flowId, biz]
      );
      const authId = authInsert.rows[0]?.id;
      expect(authId).toBeTruthy();
      await client.query(
        "update public.ai_flow_runs set earliest_claim_at = now() where id = $1",
        [authId]
      );
      const authStamped = await client.query<{ queued_since: string }>(
        "select queued_since from public.ai_flow_runs where id = $1",
        [authId]
      );
      expect(authStamped.rows[0]?.queued_since).toBeTruthy();
      await client.query("rollback");
    } finally {
      await client.end();
    }
  });

  it("lets a second sweep take the lease after it expires", async () => {
    const url = process.env.ITEST_DB_URL;
    if (!url) throw new Error("ITEST_DB_URL is not set");
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      const first = await client.query<{ ok: boolean }>(
        "select public.ai_flow_queue_health_try_lock($1, 180) as ok",
        ["holder-a"]
      );
      expect(first.rows[0]?.ok).toBe(true);
      const overlap = await client.query<{ ok: boolean }>(
        "select public.ai_flow_queue_health_try_lock($1, 180) as ok",
        ["holder-b"]
      );
      expect(overlap.rows[0]?.ok).toBe(false);
      await client.query(
        "update public.ai_flow_queue_health_sweep set locked_until = now() - interval '1 second' where id = 1"
      );
      const after = await client.query<{ ok: boolean }>(
        "select public.ai_flow_queue_health_try_lock($1, 180) as ok",
        ["holder-b"]
      );
      expect(after.rows[0]?.ok).toBe(true);
      await client.query("select public.ai_flow_queue_health_unlock($1)", ["holder-b"]);
    } finally {
      await client.end();
    }
  });

  it("backfills queued_since as a non-superuser without firing revision or updated_at", async () => {
    const url = process.env.ITEST_DB_URL;
    if (!url) throw new Error("ITEST_DB_URL is not set");
    const biz = await seedBusiness(db, "Queue health backfill role");
    const flowId = await createFlow(db, biz, DEF);
    const client = new Client({ connectionString: url });
    await client.connect();
    // A freshly created BYPASSRLS role restarted the local database when
    // this suite switched to it. Use the session user when that user is
    // already a non-superuser, and authenticated otherwise. Rows inserted
    // after the stamp trigger already have queued_since, so this is the
    // migration's assignment without the null filter.
    const stamp = `
      update public.ai_flow_runs
      set queued_since = greatest(
        created_at,
        updated_at,
        case
          when earliest_claim_at is not null and earliest_claim_at <= pg_catalog.now()
            then earliest_claim_at
          else null
        end
      )
      where id = $1
        and status = 'queued'
      returning revision, updated_at
    `;
    try {
      const inserted = await client.query<{ id: string; revision: number; updated_at: string }>(
        `insert into public.ai_flow_runs (flow_id, business_id, status, current_step, context)
         values ($1, $2, 'queued', 0, '{}'::jsonb)
         returning id, revision, updated_at`,
        [flowId, biz]
      );
      const runId = inserted.rows[0]?.id;
      const before = inserted.rows[0];
      expect(runId).toBeTruthy();
      if (!before) throw new Error("queued run was not inserted");

      await client.query("begin");
      const session = await client.query<{ rolsuper: boolean; can_set: boolean }>(
        `select rolsuper,
                has_parameter_privilege(current_user, 'session_replication_role', 'SET') as can_set
         from pg_roles
         where rolname = current_user`
      );
      // The migration runner in this suite can be a superuser. authenticated
      // is not, and this file already switches to it for the index write.
      if (session.rows[0]?.rolsuper || session.rows[0]?.can_set) {
        await client.query("grant select, update on public.ai_flow_runs to authenticated");
        await client.query(
          `create policy queue_health_itest_backfill on public.ai_flow_runs
           for all to authenticated using (true) with check (true)`
        );
        await client.query("set local role authenticated");
      }
      const acting = await client.query<{ rolsuper: boolean; can_set: boolean }>(
        `select rolsuper,
                has_parameter_privilege(current_user, 'session_replication_role', 'SET') as can_set
         from pg_roles
         where rolname = current_user`
      );
      expect(acting.rows[0]?.rolsuper).toBe(false);
      expect(acting.rows[0]?.can_set).toBe(false);
      const control = await client.query<{ revision: number; updated_at: string }>(stamp, [runId]);
      expect(control.rowCount).toBe(1);
      expect(Number(control.rows[0]?.revision)).toBe(Number(before.revision) + 1);
      expect(new Date(control.rows[0]?.updated_at ?? "").getTime()).not.toBe(
        new Date(before.updated_at).getTime()
      );

      await client.query("set local app.skip_row_triggers = 'on'");
      const skipped = await client.query<{ revision: number; updated_at: string }>(stamp, [runId]);
      expect(skipped.rowCount).toBe(1);
      expect(Number(skipped.rows[0]?.revision)).toBe(Number(control.rows[0]?.revision));
      expect(new Date(skipped.rows[0]?.updated_at ?? "").getTime()).toBe(
        new Date(control.rows[0]?.updated_at ?? "").getTime()
      );
      await client.query("rollback");
    } finally {
      try {
        await client.query("rollback");
      } catch {
        // The connection may already be idle.
      }
      await client.end();
    }
  });

  it("hides the sweep lease from authenticated and leaves it readable by service_role", async () => {
    const url = process.env.ITEST_DB_URL;
    if (!url) throw new Error("ITEST_DB_URL is not set");
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      const rel = await client.query<{ enabled: boolean }>(
        `select c.relrowsecurity as enabled
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relname = 'ai_flow_queue_health_sweep'`
      );
      expect(rel.rows[0]?.enabled).toBe(true);
      const policies = await client.query(
        `select policyname from pg_policies
         where schemaname = 'public' and tablename = 'ai_flow_queue_health_sweep'`
      );
      expect(policies.rows).toHaveLength(0);
      const grants = await client.query<{ grantee: string; privilege_type: string }>(
        `select case when a.grantee = 0 then 'PUBLIC' else r.rolname end as grantee,
                a.privilege_type
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
         cross join lateral aclexplode(c.relacl) as a
         left join pg_roles r on r.oid = a.grantee
         where n.nspname = 'public' and c.relname = 'ai_flow_queue_health_sweep'`
      );
      const grantees = new Set(grants.rows.map((row) => row.grantee));
      expect(grantees.has("anon")).toBe(false);
      expect(grantees.has("authenticated")).toBe(false);
      expect(grantees.has("PUBLIC")).toBe(false);
      const servicePrivs = new Set(
        grants.rows.filter((row) => row.grantee === "service_role").map((row) => row.privilege_type)
      );
      for (const privilege of ["DELETE", "INSERT", "SELECT", "UPDATE"]) {
        expect(servicePrivs.has(privilege)).toBe(true);
      }

      const owner = await client.query("select id from public.ai_flow_queue_health_sweep");
      expect(owner.rows).toHaveLength(1);

      await client.query("begin");
      await client.query("set local role service_role");
      const asService = await client.query("select id from public.ai_flow_queue_health_sweep");
      expect(asService.rows).toHaveLength(1);
      await client.query("reset role");

      // Grants without a policy must still hide the row. A missing grant
      // would fail the select with permission denied and would not prove
      // row security.
      await client.query(
        "grant select, insert, update, delete on public.ai_flow_queue_health_sweep to authenticated"
      );
      await client.query("set local role authenticated");
      const hidden = await client.query("select id from public.ai_flow_queue_health_sweep");
      expect(hidden.rows).toHaveLength(0);
      const updated = await client.query(
        "update public.ai_flow_queue_health_sweep set holder = 'queue-health-itest' where id = 1"
      );
      expect(updated.rowCount).toBe(0);
      const deleted = await client.query(
        "delete from public.ai_flow_queue_health_sweep where id = 1"
      );
      expect(deleted.rowCount).toBe(0);
      await client.query("savepoint lease_insert");
      let writeErr: unknown = null;
      try {
        await client.query("insert into public.ai_flow_queue_health_sweep (id) values (1)");
      } catch (err) {
        writeErr = err;
        await client.query("rollback to savepoint lease_insert");
      }
      expect(pgErrorCode(writeErr)).toBe("42501");
      expect(pgErrorMessage(writeErr).toLowerCase()).toContain("row-level security");
      await client.query("rollback");
    } finally {
      try {
        await client.query("rollback");
      } catch {
        // The connection may already be idle.
      }
      await client.end();
    }
  });
});

function pgErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function pgErrorMessage(err: unknown): string {
  if (typeof err === "object" && err !== null && "message" in err) {
    return String((err as { message?: unknown }).message ?? "");
  }
  return "";
}
