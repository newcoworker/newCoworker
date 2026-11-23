/**
 * options.skipIfBooked and the already_booked recovery path, against the
 * REAL local stack (served ai-flow-worker, real Postgres).
 *
 * A table name, a column name, or a filter predicate cannot be proved by a
 * unit test, so the recovery path's queries (ai_flow_runs by flow, skipped
 * ai_flow_run_steps rows, the recovery marker vars on the inserted run)
 * are exercised here for real, the same reads the one-shot script makes.
 * The worker behavior itself (skip by default, send when opted out, send
 * only the listed steps on a recovery run) is proved by the served worker,
 * not a mock.
 *
 * Telnyx is not configured in the harness, so a send that the worker
 * ATTEMPTS fails the run with "Telnyx messaging is not configured". That
 * failure is the proof the send was attempted: a suppressed step is
 * recorded skipped/already_booked and the run completes done instead.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  createFlow,
  enqueueRun,
  getRun,
  getSteps,
  seedBusiness,
  seedContact,
  serviceDb,
  tickWorker
} from "./harness";
import { startFakeApp, type FakeApp } from "./fake-app";
import {
  SKIP_IF_BOOKED_RECOVERY_FOR_VAR,
  SKIP_IF_BOOKED_RECOVERY_VAR
} from "../../supabase/functions/_shared/ai_flows/skip_if_booked";
import {
  buildRecoveryRunInsert,
  planSkipIfBookedRecovery,
  type RecoverySourceRun,
  type RecoveryStepRow
} from "@/lib/ai-flows/skip-if-booked-recovery";

let fakeApp: FakeApp;
let db: SupabaseClient;

beforeAll(async () => {
  db = serviceDb();
  fakeApp = await startFakeApp();
});

afterAll(async () => {
  await fakeApp.close();
});

beforeEach(() => {
  fakeApp.clearScript();
});

function twoTextFlow(options?: Record<string, unknown>): Record<string, unknown> {
  return {
    version: 1,
    trigger: { channel: "webhook", conditions: [] },
    ...(options ? { options } : {}),
    steps: [
      { id: "s_first", type: "send_sms", to: "{{vars.lead_phone}}", body: "Black Friday deal one" },
      { id: "s_second", type: "send_sms", to: "{{vars.lead_phone}}", body: "Black Friday deal two" }
    ]
  };
}

async function seedBookedRun(
  businessName: string,
  leadPhone: string,
  options?: Record<string, unknown>
): Promise<{ businessId: string; flowId: string; runId: string }> {
  const businessId = await seedBusiness(db, businessName);
  await seedContact(db, businessId, leadPhone);
  const flowId = await createFlow(db, businessId, twoTextFlow(options));
  const runId = await enqueueRun(
    db,
    flowId,
    businessId,
    { channel: "webhook", from: "facebook_lead_ads" },
    { lead_phone: leadPhone, lead_email: "booked@example.com", lead_name: "Booked Lead" }
  );
  return { businessId, flowId, runId };
}

describe("options.skipIfBooked against the real worker", () => {
  it("skips both texts by default when the lead is booked, and the run completes done", async () => {
    const { runId } = await seedBookedRun("SkipIfBooked Default", "+17805550111");
    fakeApp.scriptPrecheck(true);
    await tickWorker();

    expect(fakeApp.precheckCalls.filter((c) => c.body.runId === runId)).toHaveLength(1);
    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    expect(run.context.vars?.__booking_precheck_booked).toBe("1");
    const steps = await getSteps(db, runId);
    expect(steps).toHaveLength(2);
    for (const step of steps) {
      expect(step.status).toBe("skipped");
      expect((step.result as { skipped?: string })?.skipped).toBe("already_booked");
    }
  });

  it("sends when the flow opts out, the precheck is never called", async () => {
    const { runId } = await seedBookedRun("SkipIfBooked Opted Out", "+17805550112", {
      skipIfBooked: false
    });
    fakeApp.scriptPrecheck(true);
    await tickWorker();

    expect(fakeApp.precheckCalls.filter((c) => c.body.runId === runId)).toHaveLength(0);
    const run = await getRun(db, runId);
    expect(run.status).toBe("failed");
    expect(run.last_error).toContain("Telnyx messaging is not configured");
    const steps = await getSteps(db, runId);
    expect(steps[0]?.status).not.toBe("skipped");
    expect((steps[0]?.result as { skipped?: string } | null)?.skipped).not.toBe("already_booked");
  });
});

describe("already_booked recovery against the real worker", () => {
  it("replays only the listed step and never calls the precheck again", async () => {
    const leadPhone = "+17805550113";
    const { flowId, runId } = await seedBookedRun("SkipIfBooked Recovery", leadPhone);
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    // The script's own reads, against the real tables.
    const { data: runRows, error: runsErr } = await db
      .from("ai_flow_runs")
      .select("id,flow_id,business_id,status,context")
      .eq("flow_id", flowId)
      .order("created_at", { ascending: false });
    expect(runsErr).toBeNull();
    const runs = (runRows ?? []) as RecoverySourceRun[];
    const { data: stepData, error: stepsErr } = await db
      .from("ai_flow_run_steps")
      .select("run_id,step_index,step_type,status,result")
      .eq("run_id", runId)
      .eq("status", "skipped");
    expect(stepsErr).toBeNull();
    const stepRowsByRunId = new Map<string, RecoveryStepRow[]>([
      [runId, (stepData ?? []) as RecoveryStepRow[]]
    ]);

    // The planner names both skipped steps for this contact.
    const planned = planSkipIfBookedRecovery({
      flowId,
      runs,
      stepRowsByRunId,
      contacts: [leadPhone],
      alreadyRecoveredRunIds: new Set(),
      stepPreview: (_f, index, type) => `${type} #${index}`
    });
    expect(planned.plans).toHaveLength(1);
    expect(planned.plans[0].steps.map((s) => s.index)).toEqual([0, 1]);

    // Replay ONLY the second step, to prove the worker honors the list.
    const partialPlan = { ...planned.plans[0], steps: planned.plans[0].steps.slice(1) };
    const original = runs.find((r) => r.id === runId);
    expect(original).toBeDefined();
    const insert = buildRecoveryRunInsert(partialPlan, original!);
    const { data: created, error: insErr } = await db
      .from("ai_flow_runs")
      .insert(insert)
      .select("id")
      .single();
    expect(insErr).toBeNull();
    const recoveryRunId = (created as { id: string }).id;

    await tickWorker();

    expect(fakeApp.precheckCalls.filter((c) => c.body.runId === recoveryRunId)).toHaveLength(0);
    const recoverySteps = await getSteps(db, recoveryRunId);
    const first = recoverySteps.find((s) => s.step_index === 0);
    expect(first?.status).toBe("skipped");
    expect((first?.result as { skipped?: string })?.skipped).toBe("recovery_not_included");
    const second = recoverySteps.find((s) => s.step_index === 1);
    expect(second?.status).not.toBe("skipped");
    expect((second?.result as { skipped?: string } | null)?.skipped).not.toBe("already_booked");
    const recoveryRun = await getRun(db, recoveryRunId);
    expect(recoveryRun.last_error).toContain("Telnyx messaging is not configured");

    // The recovery run carries the marker, so a second planning pass finds
    // the original run already recovered and plans nothing.
    const { data: rerunRows } = await db
      .from("ai_flow_runs")
      .select("id,flow_id,business_id,status,context")
      .eq("flow_id", flowId)
      .order("created_at", { ascending: false });
    const rerunRuns = (rerunRows ?? []) as RecoverySourceRun[];
    const alreadyRecovered = new Set<string>();
    for (const r of rerunRuns) {
      const vars = (r.context as { vars?: Record<string, unknown> } | null)?.vars;
      if (vars?.[SKIP_IF_BOOKED_RECOVERY_VAR] === "1" && typeof vars?.[SKIP_IF_BOOKED_RECOVERY_FOR_VAR] === "string") {
        alreadyRecovered.add(vars[SKIP_IF_BOOKED_RECOVERY_FOR_VAR] as string);
      }
    }
    expect(alreadyRecovered.has(runId)).toBe(true);
    const secondPass = planSkipIfBookedRecovery({
      flowId,
      runs: rerunRuns,
      stepRowsByRunId,
      contacts: [leadPhone],
      alreadyRecoveredRunIds: alreadyRecovered,
      stepPreview: (_f, index, type) => `${type} #${index}`
    });
    expect(secondPass.plans).toEqual([]);
    expect(secondPass.skipped).toContainEqual({ runId, reason: "already_recovered" });
  });
});
