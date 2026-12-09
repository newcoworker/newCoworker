/**
 * merge_ai_flow_debug_counters against real Postgres.
 *
 * The worker used to read context and write it back. A var saved between
 * those two calls disappeared. One UPDATE with jsonb || keeps the other keys.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createFlow, enqueueRun, getRun, seedBusiness, serviceDb } from "./harness";

const DEFINITION = parseAiFlowDefinition({
  version: 1,
  trigger: { channel: "manual" },
  steps: [{ id: "s1", type: "notify_owner", message: "Hello" }]
});

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

describe("merge_ai_flow_debug_counters", () => {
  it("adds the counters and keeps vars written on the row", async () => {
    const businessId = await seedBusiness(db, "Debug counters");
    const flowId = await createFlow(db, businessId, DEFINITION as unknown as Record<string, unknown>);
    const runId = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "manual" },
      { lead_phone: "+14165550100" }
    );

    const first = await db.rpc("merge_ai_flow_debug_counters", {
      p_run_id: runId,
      p_debug_capture_bytes: null,
      p_debug_attempt_seq: 2
    });
    expect(first.error).toBeNull();

    const afterSeq = await getRun(db, runId);
    expect(afterSeq.context.vars).toEqual({ lead_phone: "+14165550100" });
    expect(afterSeq.context.trigger).toEqual({ channel: "manual" });
    expect(afterSeq.context).not.toHaveProperty("debugCaptureBytes");
    expect((afterSeq.context as { debugAttemptSeq?: number }).debugAttemptSeq).toBe(2);

    const { error: wrote } = await db
      .from("ai_flow_runs")
      .update({
        context: {
          ...afterSeq.context,
          vars: { lead_phone: "+14165550100", city: "Mesa" }
        }
      })
      .eq("id", runId);
    expect(wrote).toBeNull();

    const second = await db.rpc("merge_ai_flow_debug_counters", {
      p_run_id: runId,
      p_debug_capture_bytes: 1200,
      p_debug_attempt_seq: 3
    });
    expect(second.error).toBeNull();

    const afterBytes = await getRun(db, runId);
    expect(afterBytes.context.vars).toEqual({ lead_phone: "+14165550100", city: "Mesa" });
    expect(afterBytes.context.trigger).toEqual({ channel: "manual" });
    expect((afterBytes.context as { debugAttemptSeq?: number }).debugAttemptSeq).toBe(3);
    expect((afterBytes.context as { debugCaptureBytes?: number }).debugCaptureBytes).toBe(1200);

    const lower = await db.rpc("merge_ai_flow_debug_counters", {
      p_run_id: runId,
      p_debug_capture_bytes: 50,
      p_debug_attempt_seq: 1
    });
    expect(lower.error).toBeNull();
    const higher = await db.rpc("merge_ai_flow_debug_counters", {
      p_run_id: runId,
      p_debug_capture_bytes: 4000,
      p_debug_attempt_seq: 5
    });
    expect(higher.error).toBeNull();
    const overlapped = await getRun(db, runId);
    expect((overlapped.context as { debugAttemptSeq?: number }).debugAttemptSeq).toBe(5);
    expect((overlapped.context as { debugCaptureBytes?: number }).debugCaptureBytes).toBe(4000);
    expect(overlapped.context.vars).toEqual({ lead_phone: "+14165550100", city: "Mesa" });

    const { error: replaced } = await db
      .from("ai_flow_runs")
      .update({
        context: {
          vars: { lead_phone: "+14165550100", city: "Mesa" },
          trigger: { channel: "manual" },
          debugAttemptSeq: 1,
          debugCaptureBytes: 10
        }
      })
      .eq("id", runId);
    expect(replaced).toBeNull();
    const kept = await getRun(db, runId);
    expect((kept.context as { debugAttemptSeq?: number }).debugAttemptSeq).toBe(5);
    expect((kept.context as { debugCaptureBytes?: number }).debugCaptureBytes).toBe(4000);
    expect(kept.context.vars).toEqual({ lead_phone: "+14165550100", city: "Mesa" });
  });
});
