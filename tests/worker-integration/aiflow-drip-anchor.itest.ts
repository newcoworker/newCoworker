/**
 * The drip anchor filter is a real database predicate (status, current_step,
 * and the run context). A mocked query builder cannot prove it. This seeds
 * the rows the BA Fitness incident mixed together, including a legacy
 * step-0 run with no drip marker, and checks the shared reader, re-pace,
 * and bulk cancel against the local database.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { cancelQueuedFlowRuns, repaceFlowDrip } from "@/lib/ai-flows/db";
import { readDripAnchor } from "../../supabase/functions/_shared/ai_flows/drip_pacing";
import { createFlow, seedBusiness, serviceDb } from "./harness";

const DEF = {
  version: 1,
  trigger: { channel: "tag_changed", conditions: [] },
  steps: [{ id: "s1", type: "notify_owner", message: "hi" }],
  drip: { intervalMinutes: 1 },
  timeWindow: { timezone: "America/Phoenix", start: "09:00", end: "17:00" }
};

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

async function insertRun(
  businessId: string,
  flowId: string,
  over: Record<string, unknown>
): Promise<string> {
  const { data, error } = await db
    .from("ai_flow_runs")
    .insert({
      flow_id: flowId,
      business_id: businessId,
      status: "queued",
      current_step: 0,
      context: {},
      ...over
    })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  return (data as { id: string }).id;
}

describe("drip anchor predicate", () => {
  it("ignores a step-2 hold and terminal runs, then re-paces only the drip slots", async () => {
    const biz = await seedBusiness(db, "Drip anchor itest");
    const flowId = await createFlow(db, biz, DEF);
    const other = await createFlow(db, biz, DEF);
    const far = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString();
    const held = await insertRun(biz, flowId, {
      current_step: 2,
      earliest_claim_at: far,
      context: { trigger: { tag: "Engaged" } }
    });
    await insertRun(biz, flowId, {
      status: "canceled",
      earliest_claim_at: far,
      context: { drip_slot_at: far }
    });
    await insertRun(biz, flowId, {
      status: "failed",
      earliest_claim_at: far,
      context: { drip_slot_at: far }
    });
    await insertRun(biz, flowId, {
      status: "done",
      earliest_claim_at: far,
      context: { drip_slot_at: far }
    });
    await insertRun(biz, other, {
      earliest_claim_at: far,
      context: { drip_slot_at: far },
      created_at: "2026-10-28T12:00:00.000Z"
    });
    const second = await insertRun(biz, flowId, {
      earliest_claim_at: far,
      context: { drip_slot_at: far },
      created_at: "2026-10-28T12:00:02.000Z"
    });
    const first = await insertRun(biz, flowId, {
      earliest_claim_at: far,
      context: { drip_slot_at: far },
      created_at: "2026-10-28T12:00:01.000Z"
    });
    const followUp = await insertRun(biz, flowId, {
      earliest_claim_at: far,
      context: { follow_up_hold_until: far, drip_slot_at: "2026-10-28T12:00:00.000Z" },
      created_at: "2026-10-28T11:00:00.000Z"
    });
    const legacy = await insertRun(biz, flowId, {
      earliest_claim_at: far,
      context: { trigger: { tag: "Engaged" } },
      created_at: "2026-10-28T12:00:03.000Z"
    });

    const anchor = await readDripAnchor(db, flowId, biz);
    // Two marked rows plus the unmarked legacy claim. The follow-up hold is not counted.
    expect(anchor.queuedCount).toBe(3);
    expect(anchor.anchorMs).toBe(Date.parse(far));
    expect(anchor.firstSlotMs).toBe(Date.parse(far));

    const before = Date.now();
    const paced = await repaceFlowDrip({ businessId: biz, flowId }, db);
    expect(paced.updated).toBe(3);
    expect(paced.skipped).toBe(1);

    const { data: rows, error } = await db
      .from("ai_flow_runs")
      .select("id, status, earliest_claim_at, context, current_step")
      .eq("flow_id", flowId);
    if (error) throw new Error(error.message);
    const byId = Object.fromEntries(
      (
        rows as Array<{
          id: string;
          earliest_claim_at: string | null;
          status: string;
          context: { drip_slot_at?: string } | null;
        }>
      ).map((row) => [row.id, row])
    );
    const a = Date.parse(byId[first].earliest_claim_at!);
    const b = Date.parse(byId[second].earliest_claim_at!);
    expect(a).toBeGreaterThanOrEqual(before - 1000);
    expect(b - a).toBe(60_000);
    // A timestamptz column comes back with a numeric offset. The value we
    // wrote used a Z suffix. Compare the instant, not the spelling.
    expect(Date.parse(byId[followUp].earliest_claim_at!)).toBe(Date.parse(far));
    expect(Date.parse(byId[held].earliest_claim_at!)).toBe(Date.parse(far));
    expect(byId[held].status).toBe("queued");
    expect(Date.parse(byId[legacy].context?.drip_slot_at ?? "")).toBe(
      Date.parse(byId[legacy].earliest_claim_at!)
    );

    const { data: otherRow } = await db
      .from("ai_flow_runs")
      .select("earliest_claim_at")
      .eq("flow_id", other)
      .eq("status", "queued")
      .single();
    expect(Date.parse((otherRow as { earliest_claim_at: string }).earliest_claim_at)).toBe(
      Date.parse(far)
    );

    const canceled = await cancelQueuedFlowRuns(
      {
        businessId: biz,
        flowId,
        canceledBy: null,
        reason: "cancel_queued"
      },
      db
    );
    expect(canceled).toBeGreaterThanOrEqual(4);
    const { data: heldAfterDefault } = await db
      .from("ai_flow_runs")
      .select("status")
      .eq("id", held)
      .single();
    expect((heldAfterDefault as { status: string }).status).toBe("queued");
    await cancelQueuedFlowRuns(
      {
        businessId: biz,
        flowId,
        canceledBy: null,
        reason: "cancel_queued",
        includeInFlight: true
      },
      db
    );
    const { data: heldAfter } = await db
      .from("ai_flow_runs")
      .select("status")
      .eq("id", held)
      .single();
    expect((heldAfter as { status: string }).status).toBe("canceled");
    const after = await readDripAnchor(db, flowId, biz);
    expect(after).toEqual({ anchorMs: null, firstSlotMs: null, queuedCount: 0 });
  });

  it("returns the earliest slot separately from the latest, and skips a follow-up hold", async () => {
    const biz = await seedBusiness(db, "Drip first slot");
    const flowId = await createFlow(db, biz, DEF);
    const early = "2026-10-31T15:00:00.000Z";
    const late = "2026-10-31T16:39:00.000Z";
    await insertRun(biz, flowId, {
      earliest_claim_at: late,
      context: { drip_slot_at: late }
    });
    await insertRun(biz, flowId, {
      earliest_claim_at: early,
      context: { drip_slot_at: early }
    });
    await insertRun(biz, flowId, {
      earliest_claim_at: "2026-11-02T15:00:00.000Z",
      context: {
        follow_up_hold_until: "2026-11-02T15:00:00.000Z",
        drip_slot_at: early
      }
    });
    const anchor = await readDripAnchor(db, flowId, biz);
    expect(anchor.queuedCount).toBe(2);
    expect(anchor.firstSlotMs).toBe(Date.parse(early));
    expect(anchor.anchorMs).toBe(Date.parse(late));
  });
});
