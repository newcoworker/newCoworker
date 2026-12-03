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
 * Telnyx IS configured in the harness: the fake app stands in for the
 * Telnyx API (the suite points the worker's TELNYX_API_BASE at it), so a
 * business WITH a business_telnyx_settings profile gets a recorded fake
 * send. A business with no profile dead-letters at "Telnyx messaging is
 * not configured", which is the proof the send was attempted: a suppressed
 * step is recorded skipped/already_booked and the run completes done
 * instead.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  createFlow,
  enqueueRun,
  getRun,
  getSteps,
  resumeReplyLikeWebhook,
  seedBusiness,
  seedContact,
  seedContactInFirstTouchWindow,
  serviceDb,
  SUPABASE_URL,
  tickWorker
} from "./harness";
import { startFakeApp, type FakeApp } from "./fake-app";
import {
  SKIP_IF_BOOKED_RECOVERY_FOR_VAR,
  SKIP_IF_BOOKED_RECOVERY_STEP_IDS_VAR,
  SKIP_IF_BOOKED_RECOVERY_STEPS_VAR,
  SKIP_IF_BOOKED_RECOVERY_VAR
} from "../../supabase/functions/_shared/ai_flows/skip_if_booked";
import {
  buildRecoveryRunInsert,
  planSkipIfBookedRecovery,
  RECOVERY_DEDUPE_KEY_PREFIX,
  type RecoverySourceRun,
  type RecoveryStepRow
} from "@/lib/ai-flows/skip-if-booked-recovery";
import { main as runRecoveryScriptMain } from "../../scripts/oneshot/rerun-skipifbooked-skipped";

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
  fakeApp.telnyxSends.length = 0;
});

/** Business texting number and owner cell for the Telnyx profile. */
const BUSINESS_DID = "+15555550137";
const OWNER_CELL = "+15555550135";

async function seedTelnyx(businessId: string): Promise<void> {
  const { error } = await db.from("business_telnyx_settings").insert({
    business_id: businessId,
    telnyx_messaging_profile_id: "itest-profile",
    telnyx_sms_from_e164: BUSINESS_DID,
    forward_to_e164: OWNER_CELL
  });
  if (error) throw new Error(`telnyx settings: ${error.message}`);
}

/**
 * Call the one-shot script's main() against the local stack: the script
 * reads its env the same way the CLI does, so point it at the itest
 * Supabase URL and service key for the duration of the call.
 */
async function runRecoveryScript(args: string[]): Promise<number> {
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
  process.env.SUPABASE_SERVICE_ROLE_KEY =
    process.env.ITEST_SERVICE_ROLE_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  try {
    return await runRecoveryScriptMain(["node", "rerun-skipifbooked-skipped.ts", ...args]);
  } finally {
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
  }
}

/**
 * Days of week (0=Sun..6=Sat) except today and tomorrow in America/Phoenix,
 * so a flow window on those days is closed right now and stays closed past
 * a midnight boundary during the test.
 */
function closedDaysOfWeek(): number[] {
  const name = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Phoenix",
    weekday: "short"
  }).format(new Date());
  const today = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(name);
  const out: number[] = [];
  for (let i = 2; i <= 6; i += 1) out.push((today + i) % 7);
  return out;
}

/** Dedupe keys of the steps that already have a recovery run, like the script builds them. */
function recoveredKeys(runs: RecoverySourceRun[]): Set<string> {
  const keys = new Set<string>();
  for (const r of runs) {
    const key = r.dedupe_key;
    if (typeof key === "string" && key.startsWith(RECOVERY_DEDUPE_KEY_PREFIX)) {
      keys.add(key);
    }
  }
  return keys;
}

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

/** Five sends, so steps 1 and 4 can be recovered in separate applies. */
function fiveTextFlow(options?: Record<string, unknown>): Record<string, unknown> {
  return {
    version: 1,
    trigger: { channel: "webhook", conditions: [] },
    ...(options ? { options } : {}),
    steps: [0, 1, 2, 3, 4].map((i) => ({
      id: `s_${i}`,
      type: "send_sms",
      to: "{{vars.lead_phone}}",
      body: `Black Friday deal ${i}`
    }))
  };
}

/** Two sends on a drip flow (5 minute drip, like the VIP and Past Clients flows). */
function dripTextFlow(): Record<string, unknown> {
  return {
    version: 1,
    trigger: { channel: "webhook", conditions: [] },
    drip: { intervalMinutes: 5 },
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
  await seedContactInFirstTouchWindow(db, businessId, leadPhone);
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
      .select("id,flow_id,business_id,status,current_step,context")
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

    // The planner names both skipped steps for this contact, one plan each.
    const planned = planSkipIfBookedRecovery({
      flowId,
      runs,
      stepRowsByRunId,
      contacts: [leadPhone],
      allowMultiStep: true,
      alreadyRecoveredKeys: new Set(),
      currentSteps: [
        { id: "s_first", type: "send_sms" },
        { id: "s_second", type: "send_sms" }
      ],
      stepPreview: (_f, index, type) => `${type} #${index}`
    });
    expect(planned.plans).toHaveLength(2);
    expect(planned.plans.map((p) => p.step.index)).toEqual([0, 1]);

    // Replay ONLY the second step, to prove the worker honors the list.
    const secondPlan = planned.plans[1];
    const original = runs.find((r) => r.id === runId);
    expect(original).toBeDefined();
    const insert = buildRecoveryRunInsert(secondPlan, original!);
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

    // The recovery run keeps its dedupe key (a failed run is never freed,
    // its send may have gone out), so a second planning pass plans only
    // the step with no recovery run yet (step 0) and reports step 1 as
    // already recovered.
    const { data: rerunRows } = await db
      .from("ai_flow_runs")
      .select("id,flow_id,business_id,status,current_step,context,dedupe_key")
      .eq("flow_id", flowId)
      .order("created_at", { ascending: false });
    const rerunRuns = (rerunRows ?? []) as RecoverySourceRun[];
    const secondPass = planSkipIfBookedRecovery({
      flowId,
      runs: rerunRuns,
      stepRowsByRunId,
      contacts: [leadPhone],
      alreadyRecoveredKeys: recoveredKeys(rerunRuns),
      currentSteps: [
        { id: "s_first", type: "send_sms" },
        { id: "s_second", type: "send_sms" }
      ],
      stepPreview: (_f, index, type) => `${type} #${index}`
    });
    expect(secondPass.plans.map((p) => p.step.index)).toEqual([0]);
    expect(secondPass.skipped).toContainEqual({
      runId,
      reason: "already_recovered",
      stepIndex: 1
    });
  });

  it("refuses a recovery run whose step was renamed after planning", async () => {
    const leadPhone = "+17805550117";
    const { businessId, flowId, runId } = await seedBookedRun("SkipIfBooked Renamed Step", leadPhone);
    await seedTelnyx(businessId);
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    const { data: runRows } = await db
      .from("ai_flow_runs")
      .select("id,flow_id,business_id,status,current_step,context")
      .eq("flow_id", flowId);
    const runs = (runRows ?? []) as RecoverySourceRun[];
    const { data: stepData } = await db
      .from("ai_flow_run_steps")
      .select("run_id,step_index,step_type,status,result")
      .eq("run_id", runId)
      .eq("status", "skipped");
    const planned = planSkipIfBookedRecovery({
      flowId,
      runs,
      stepRowsByRunId: new Map([[runId, (stepData ?? []) as RecoveryStepRow[]]]),
      contacts: [leadPhone],
      allowMultiStep: true,
      alreadyRecoveredKeys: new Set(),
      currentSteps: [
        { id: "s_first", type: "send_sms" },
        { id: "s_second", type: "send_sms" }
      ],
      stepPreview: (_f, index, type) => `${type} #${index}`
    });
    expect(planned.plans.map((p) => p.step.index)).toEqual([0, 1]);
    const original = runs.find((r) => r.id === runId);
    const insert = buildRecoveryRunInsert(planned.plans[1], original!);
    const { data: created, error: insErr } = await db
      .from("ai_flow_runs")
      .insert(insert)
      .select("id")
      .single();
    expect(insErr).toBeNull();
    const recoveryRunId = (created as { id: string }).id;

    // Rename the step in the live definition before the worker ticks.
    const { data: flowRow } = await db
      .from("ai_flows")
      .select("definition")
      .eq("id", flowId)
      .single();
    const definition = (flowRow as { definition: Record<string, unknown> }).definition;
    const steps = definition.steps as Array<Record<string, unknown>>;
    steps[1].id = "s_second_renamed";
    const { error: updErr } = await db
      .from("ai_flows")
      .update({ definition })
      .eq("id", flowId);
    expect(updErr).toBeNull();

    await tickWorker();

    const recoveryRun = await getRun(db, recoveryRunId);
    expect(recoveryRun.status).toBe("canceled");
    expect(recoveryRun.last_error).toContain("changed since the recovery was planned");
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(0);

    // The cancel frees the claim: the dedupe key is null and the recovery
    // markers are stripped, so a later re-apply can retry the step.
    const { data: freedRow, error: freedErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key,context")
      .eq("id", recoveryRunId)
      .single();
    expect(freedErr).toBeNull();
    expect((freedRow as { dedupe_key: string | null }).dedupe_key).toBeNull();
    const freedVars = (
      (freedRow as { context: Record<string, unknown> }).context.vars as Record<string, unknown>
    );
    expect(freedVars[SKIP_IF_BOOKED_RECOVERY_VAR]).toBeUndefined();

    // The cancel stays traceable after the markers are stripped: the
    // system_logs payload names the original run and the step id.
    const { data: cancelLogs, error: cancelLogErr } = await db
      .from("system_logs")
      .select("payload")
      .eq("business_id", businessId)
      .eq("event", "ai_flow_run_canceled_recovery_step_changed");
    expect(cancelLogErr).toBeNull();
    expect(cancelLogs).toHaveLength(1);
    expect((cancelLogs as Array<{ payload: Record<string, unknown> }>)[0].payload).toEqual({
      run_id: recoveryRunId,
      flow_id: flowId,
      step_index: 1,
      original_run_id: runId,
      step_id: "s_second"
    });

    // Restore the step id, then re-apply: the freed claim lets the planner
    // name the step again instead of reporting it already_recovered.
    steps[1].id = "s_second";
    const { error: restoreErr } = await db
      .from("ai_flows")
      .update({ definition })
      .eq("id", flowId);
    expect(restoreErr).toBeNull();
    const retryCode = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--step-index",
      "1",
      "--apply"
    ]);
    expect(retryCode).toBe(0);
    const { data: retryRows, error: retryErr } = await db
      .from("ai_flow_runs")
      .select("id")
      .eq("flow_id", flowId)
      .neq("id", runId)
      .neq("id", recoveryRunId);
    expect(retryErr).toBeNull();
    expect(retryRows).toHaveLength(1);
    const retryRunId = (retryRows as Array<{ id: string }>)[0].id;
    expect(retryRunId).not.toBe(recoveryRunId);

    await tickWorker();
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(1);
    expect((await getRun(db, retryRunId)).status).toBe("done");
  });

  it("frees the claim when the flow is disabled before the recovery tick", async () => {
    const leadPhone = "+17805550118";
    const { businessId, flowId, runId } = await seedBookedRun("SkipIfBooked Disabled Flow", leadPhone);
    await seedTelnyx(businessId);
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    // Create the recovery run for step 1 through the script itself.
    const createCode = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--step-index",
      "1",
      "--apply"
    ]);
    expect(createCode).toBe(0);
    const { data: createdRows, error: createdErr } = await db
      .from("ai_flow_runs")
      .select("id")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(createdErr).toBeNull();
    expect(createdRows).toHaveLength(1);
    const recoveryRunId = (createdRows as Array<{ id: string }>)[0].id;

    // Disable the flow before the worker ticks.
    const { error: disErr } = await db
      .from("ai_flows")
      .update({ enabled: false })
      .eq("id", flowId);
    expect(disErr).toBeNull();

    await tickWorker();

    const recoveryRun = await getRun(db, recoveryRunId);
    expect(recoveryRun.status).toBe("canceled");
    expect(recoveryRun.last_error).toBe("flow disabled");
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(0);

    // The cancel frees the claim: the dedupe key is null and the recovery
    // markers are stripped, so a later re-apply can retry the step.
    const { data: freedRow, error: freedErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key,context")
      .eq("id", recoveryRunId)
      .single();
    expect(freedErr).toBeNull();
    expect((freedRow as { dedupe_key: string | null }).dedupe_key).toBeNull();
    const freedVars = (
      (freedRow as { context: Record<string, unknown> }).context.vars as Record<string, unknown>
    );
    expect(freedVars[SKIP_IF_BOOKED_RECOVERY_VAR]).toBeUndefined();

    // Re-enable the flow, re-apply, and the step sends exactly once.
    const { error: reErr } = await db
      .from("ai_flows")
      .update({ enabled: true })
      .eq("id", flowId);
    expect(reErr).toBeNull();
    const retryCode = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--step-index",
      "1",
      "--apply"
    ]);
    expect(retryCode).toBe(0);
    const { data: retryRows, error: retryErr } = await db
      .from("ai_flow_runs")
      .select("id")
      .eq("flow_id", flowId)
      .neq("id", runId)
      .neq("id", recoveryRunId);
    expect(retryErr).toBeNull();
    expect(retryRows).toHaveLength(1);
    const retryRunId = (retryRows as Array<{ id: string }>)[0].id;
    expect(retryRunId).not.toBe(recoveryRunId);

    await tickWorker();
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(1);
    expect((await getRun(db, retryRunId)).status).toBe("done");
  });

  it("keeps the claim when the flow is disabled after the recovery step sent", async () => {
    const leadPhone = "+17805550119";
    const { businessId, flowId, runId } = await seedBookedRun("SkipIfBooked Disabled After Send", leadPhone);
    await seedTelnyx(businessId);
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    // Create the recovery run for step 1 through the script itself.
    const createCode = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--step-index",
      "1",
      "--apply"
    ]);
    expect(createCode).toBe(0);
    const { data: createdRows, error: createdErr } = await db
      .from("ai_flow_runs")
      .select("id")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(createdErr).toBeNull();
    expect(createdRows).toHaveLength(1);
    const recoveryRunId = (createdRows as Array<{ id: string }>)[0].id;

    // Seed a done step row for the recovery run at the listed index: the
    // step sent, but the run was canceled before the worker recorded it
    // done (a send that landed, then a mid-flight cancel). The guard must
    // treat this as a send that happened.
    const { error: stepErr } = await db.from("ai_flow_run_steps").insert({
      run_id: recoveryRunId,
      business_id: businessId,
      step_index: 1,
      step_type: "send_sms",
      status: "done",
      result: null,
      error: null
    });
    expect(stepErr).toBeNull();

    // Disable the flow before the worker ticks.
    const { error: disErr } = await db
      .from("ai_flows")
      .update({ enabled: false })
      .eq("id", flowId);
    expect(disErr).toBeNull();

    await tickWorker();

    const recoveryRun = await getRun(db, recoveryRunId);
    expect(recoveryRun.status).toBe("canceled");
    expect(recoveryRun.last_error).toBe("flow disabled");

    // The cancel KEEPS the claim: the dedupe key is intact and the
    // recovery markers are still present, so a later re-apply does not
    // send the step a second time.
    const { data: keptRow, error: keptErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key,context")
      .eq("id", recoveryRunId)
      .single();
    expect(keptErr).toBeNull();
    expect((keptRow as { dedupe_key: string | null }).dedupe_key).toBe(
      `skipifbooked-recovery:${runId}:1`
    );
    const keptVars = (
      (keptRow as { context: Record<string, unknown> }).context.vars as Record<string, unknown>
    );
    expect(keptVars[SKIP_IF_BOOKED_RECOVERY_VAR]).toBe("1");
    expect(keptVars[SKIP_IF_BOOKED_RECOVERY_STEPS_VAR]).toBe("1");
    expect(keptVars[SKIP_IF_BOOKED_RECOVERY_FOR_VAR]).toBe(runId);

    // The claim-kept cancel is logged with the original run and step.
    const { data: keptLogs, error: keptLogErr } = await db
      .from("system_logs")
      .select("payload")
      .eq("business_id", businessId)
      .eq("event", "ai_flow_run_canceled_recovery_claim_kept");
    expect(keptLogErr).toBeNull();
    expect(keptLogs).toHaveLength(1);
    expect((keptLogs as Array<{ payload: Record<string, unknown> }>)[0].payload).toEqual({
      run_id: recoveryRunId,
      flow_id: flowId,
      step_index: 1,
      original_run_id: runId,
      step_id: "s_second"
    });

    // Re-enable the flow, re-apply, and nothing is created or sent: the
    // kept claim makes the planner report the step already_recovered.
    const { error: reErr } = await db
      .from("ai_flows")
      .update({ enabled: true })
      .eq("id", flowId);
    expect(reErr).toBeNull();
    const retryCode = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--step-index",
      "1",
      "--apply"
    ]);
    expect(retryCode).toBe(0);
    const { data: retryRows, error: retryErr } = await db
      .from("ai_flow_runs")
      .select("id")
      .eq("flow_id", flowId)
      .neq("id", runId)
      .neq("id", recoveryRunId);
    expect(retryErr).toBeNull();
    expect(retryRows).toHaveLength(0);
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(0);
  });

  it("frees the claim when a parked recovery run's step is deleted", async () => {
    const leadPhone = "+17805550120";
    const { businessId, flowId, runId } = await seedBookedRun("SkipIfBooked Parked Step Removed", leadPhone);
    await seedTelnyx(businessId);
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    // Add a business-hours window that is closed today and tomorrow, so
    // the recovery run parks (defers) instead of sending.
    const { data: flowRow } = await db
      .from("ai_flows")
      .select("definition")
      .eq("id", flowId)
      .single();
    const definition = (flowRow as { definition: Record<string, unknown> }).definition;
    const originalSteps = [...(definition.steps as Array<Record<string, unknown>>)];
    const updated = {
      ...definition,
      timeWindow: {
        timezone: "America/Phoenix",
        start: "09:00",
        end: "17:00",
        daysOfWeek: closedDaysOfWeek()
      }
    };
    const { error: winErr } = await db.from("ai_flows").update({ definition: updated }).eq("id", flowId);
    expect(winErr).toBeNull();

    // Create the recovery run for step 1 through the script itself.
    const createCode = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--step-index",
      "1",
      "--apply"
    ]);
    expect(createCode).toBe(0);
    const { data: createdRows, error: createdErr } = await db
      .from("ai_flow_runs")
      .select("id")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(createdErr).toBeNull();
    expect(createdRows).toHaveLength(1);
    const recoveryRunId = (createdRows as Array<{ id: string }>)[0].id;

    await tickWorker();

    // The recovery run parked by the window at step 1, nothing sent. The
    // pending step row is a deferral (deferred before sending), so it must
    // not make the guard keep the claim.
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(0);
    const parked = await getRun(db, recoveryRunId);
    expect(parked.status).toBe("queued");
    expect(parked.current_step).toBe(1);
    const parkedSteps = await getSteps(db, recoveryRunId);
    const pending = parkedSteps.find((s) => s.step_index === 1);
    expect(pending?.status).toBe("pending");
    expect((pending?.result as { reason?: string })?.reason).toBe("flow_time_window");

    // Delete the parked step from the flow, open the window again, and
    // clear the deferred claim time so the next tick picks the run up.
    const { data: flowRow2 } = await db
      .from("ai_flows")
      .select("definition")
      .eq("id", flowId)
      .single();
    const definition2 = (flowRow2 as { definition: Record<string, unknown> }).definition;
    const { timeWindow: _removed, ...withoutWindow } = definition2;
    const steps2 = (withoutWindow.steps as Array<Record<string, unknown>>).filter(
      (s) => s.id !== "s_second"
    );
    const { error: delErr } = await db
      .from("ai_flows")
      .update({ definition: { ...withoutWindow, steps: steps2 } })
      .eq("id", flowId);
    expect(delErr).toBeNull();
    const { error: clearErr } = await db
      .from("ai_flow_runs")
      .update({ earliest_claim_at: null })
      .eq("id", recoveryRunId);
    expect(clearErr).toBeNull();

    await tickWorker();

    const recoveryRun = await getRun(db, recoveryRunId);
    expect(recoveryRun.status).toBe("canceled");
    expect(recoveryRun.last_error).toContain("no longer exists");
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(0);

    // The cancel frees the claim: the dedupe key is null and the recovery
    // markers are stripped, so a later re-apply can retry the step.
    const { data: freedRow, error: freedErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key,context")
      .eq("id", recoveryRunId)
      .single();
    expect(freedErr).toBeNull();
    expect((freedRow as { dedupe_key: string | null }).dedupe_key).toBeNull();
    const freedVars = (
      (freedRow as { context: Record<string, unknown> }).context.vars as Record<string, unknown>
    );
    expect(freedVars[SKIP_IF_BOOKED_RECOVERY_VAR]).toBeUndefined();

    // Restore the step, then re-apply: the freed claim lets the planner
    // name the step again, and it sends exactly once.
    const { data: flowRow3 } = await db
      .from("ai_flows")
      .select("definition")
      .eq("id", flowId)
      .single();
    const definition3 = (flowRow3 as { definition: Record<string, unknown> }).definition;
    const { error: restoreErr } = await db
      .from("ai_flows")
      .update({ definition: { ...definition3, steps: originalSteps } })
      .eq("id", flowId);
    expect(restoreErr).toBeNull();
    const retryCode = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--step-index",
      "1",
      "--apply"
    ]);
    expect(retryCode).toBe(0);
    const { data: retryRows, error: retryErr } = await db
      .from("ai_flow_runs")
      .select("id")
      .eq("flow_id", flowId)
      .neq("id", runId)
      .neq("id", recoveryRunId);
    expect(retryErr).toBeNull();
    expect(retryRows).toHaveLength(1);
    const retryRunId = (retryRows as Array<{ id: string }>)[0].id;
    expect(retryRunId).not.toBe(recoveryRunId);

    await tickWorker();
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(1);
    expect((await getRun(db, retryRunId)).status).toBe("done");
  });
});

describe("already_booked recovery from a parked original, via the script", () => {
  function parkedFlow(): Record<string, unknown> {
    return {
      version: 1,
      trigger: { channel: "webhook", conditions: [] },
      steps: [
        { id: "s_greet", type: "send_sms", to: "{{vars.lead_phone}}", body: "Black Friday deal one" },
        { id: "w_reply", type: "wait_for_reply", saveAs: "reply", phoneVar: "lead_phone", timeoutMinutes: 30 },
        {
          id: "b_reply",
          type: "branch",
          branches: [
            {
              id: "yes",
              condition: { var: "reply", contains: "yes" },
              steps: [
                { id: "s_yes", type: "send_sms", to: "{{vars.lead_phone}}", body: "Great, see you Friday" }
              ]
            }
          ],
          else: [
            { id: "s_else", type: "send_sms", to: "{{vars.lead_phone}}", body: "No worries, let us know" }
          ]
        },
        { id: "s_close", type: "send_sms", to: "{{vars.lead_phone}}", body: "Black Friday deal two" }
      ]
    };
  }

  it("replays only the first send while the original waits, and the wait still catches the reply", async () => {
    const leadPhone = "+17805550114";
    const businessId = await seedBusiness(db, "SkipIfBooked Parked Original");
    await seedTelnyx(businessId);
    await seedContactInFirstTouchWindow(db, businessId, leadPhone);
    const flowId = await createFlow(db, businessId, parkedFlow());
    const runId = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: leadPhone, lead_email: "parked@example.com", lead_name: "Parked Lead" }
    );
    fakeApp.scriptPrecheck(true);
    await tickWorker();

    // Original: the greeting skipped already_booked, parked awaiting_reply at the wait.
    const parked = await getRun(db, runId);
    expect(parked.status).toBe("awaiting_reply");
    expect(parked.current_step).toBe(1);
    expect(parked.context.waiting_reply).toMatchObject({ from: leadPhone });
    expect(fakeApp.precheckCalls.filter((c) => c.body.runId === runId)).toHaveLength(1);

    // The script recovers only step 0 of the parked run.
    const code = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--step-index",
      "0",
      "--apply"
    ]);
    expect(code).toBe(0);
    const { data: recoveryRows, error: recErr } = await db
      .from("ai_flow_runs")
      .select("id,context,dedupe_key")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(recErr).toBeNull();
    expect(recoveryRows).toHaveLength(1);
    const recoveryRunId = (recoveryRows as Array<{ id: string }>)[0].id;
    expect((recoveryRows as Array<{ dedupe_key: string }>)[0].dedupe_key).toBe(
      `skipifbooked-recovery:${runId}:0`
    );
    const recoveryContext = (recoveryRows as Array<{ context: Record<string, unknown> }>)[0].context;
    expect(Object.keys(recoveryContext).sort()).toEqual(["trigger", "vars"]);
    const recoveryVars = recoveryContext.vars as Record<string, unknown>;
    expect(recoveryVars[SKIP_IF_BOOKED_RECOVERY_VAR]).toBe("1");
    expect(recoveryVars.__skip_if_booked_recovery_steps).toBe("0");
    expect(recoveryVars[SKIP_IF_BOOKED_RECOVERY_STEP_IDS_VAR]).toBe(JSON.stringify({ 0: "s_greet" }));
    expect(recoveryVars[SKIP_IF_BOOKED_RECOVERY_FOR_VAR]).toBe(runId);
    expect(recoveryVars.__booking_precheck_booked).toBeUndefined();
    expect(recoveryVars.__resume_step_id).toBeUndefined();

    // Audit: one system_logs event and one ledger row for the apply.
    const { data: logRows } = await db
      .from("system_logs")
      .select("id")
      .eq("business_id", businessId)
      .eq("event", "skip_if_booked_recovery_run_created");
    expect(logRows).toHaveLength(1);
    const { data: ledgerRows } = await db
      .from("applied_oneshots")
      .select("id,details")
      .eq("business_id", businessId);
    expect(ledgerRows).toHaveLength(1);
    expect(
      ((ledgerRows as Array<{ details: Record<string, unknown> }>)[0].details.created_runs as string[])
    ).toEqual([recoveryRunId]);

    await tickWorker();

    // The recovery run sent only the greeting, never called the precheck.
    expect(fakeApp.precheckCalls.filter((c) => c.body.runId === recoveryRunId)).toHaveLength(0);
    expect(
      fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone && s.body.text?.includes("Black Friday deal one"))
    ).toHaveLength(1);
    const recoveryRun = await getRun(db, recoveryRunId);
    expect(recoveryRun.status).toBe("done");
    const recoverySteps = await getSteps(db, recoveryRunId);
    expect(recoverySteps.find((s) => s.step_index === 0)?.status).toBe("done");
    for (const index of [1, 2, 3, 4, 5]) {
      const step = recoverySteps.find((s) => s.step_index === index);
      expect(step?.status).toBe("skipped");
      expect((step?.result as { skipped?: string })?.skipped).toBe("recovery_not_included");
    }

    // The original is still parked, untouched, its wait still armed.
    const stillParked = await getRun(db, runId);
    expect(stillParked.status).toBe("awaiting_reply");
    expect(stillParked.context.waiting_reply).toMatchObject({ from: leadPhone });

    // The lead replies: only the original run resumes, its wait catches it.
    const resumed = await resumeReplyLikeWebhook(db, businessId, leadPhone, "yes please");
    expect(resumed).toEqual([runId]);
    await tickWorker();
    const done = await getRun(db, runId);
    expect(done.status).toBe("done");
    expect(done.context.vars?.reply).toBe("yes please");
    expect(fakeApp.precheckCalls.filter((c) => c.body.runId === runId)).toHaveLength(1);
    const steps = await getSteps(db, runId);
    // The yes arm was taken, then suppressed by the booked marker that still
    // rides the original run; the else arm was never taken; the close send
    // is suppressed the same way. Nothing else went out to the lead.
    expect(steps.find((s) => s.step_index === 3)?.status).toBe("skipped");
    expect((steps.find((s) => s.step_index === 3)?.result as { skipped?: string })?.skipped).toBe(
      "already_booked"
    );
    expect(steps.find((s) => s.step_index === 4)?.status).toBe("skipped");
    expect((steps.find((s) => s.step_index === 4)?.result as { skipped?: string })?.skipped).toBe(
      "branch_not_taken"
    );
    expect(steps.find((s) => s.step_index === 5)?.status).toBe("skipped");
    expect((steps.find((s) => s.step_index === 5)?.result as { skipped?: string })?.skipped).toBe(
      "already_booked"
    );
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(1);
  });

  it("holds an opted-out contact: the dry run flags it and the worker skips the send", async () => {
    const leadPhone = "+17805550115";
    const businessId = await seedBusiness(db, "SkipIfBooked Opted Out Recovery");
    await seedTelnyx(businessId);
    await seedContactInFirstTouchWindow(db, businessId, leadPhone, {
      do_not_contact: true,
      phone_unreachable_at: new Date().toISOString()
    });
    const flowId = await createFlow(db, businessId, twoTextFlow());
    const runId = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: leadPhone, lead_email: "opted@example.com", lead_name: "Opted Out" }
    );
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    // Dry run flags the hold before anything is written.
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    try {
      const dryCode = await runRecoveryScript([
        "--flow-id",
        flowId,
        "--run-id",
        runId,
        "--allow-multi-step"
      ]);
      expect(dryCode).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(logs.some((l) => l.includes("HELD at send time"))).toBe(true);
    expect(logs.some((l) => l.includes("do not contact flag is set"))).toBe(true);
    expect(logs.some((l) => l.includes("phone unreachable since"))).toBe(true);

    // Apply: both recovery runs are created, but the worker holds both sends.
    const code = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--allow-multi-step",
      "--apply"
    ]);
    expect(code).toBe(0);
    await tickWorker();
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(0);
    const { data: recoveryRows } = await db
      .from("ai_flow_runs")
      .select("id")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(recoveryRows).toHaveLength(2);
    for (const row of recoveryRows as Array<{ id: string }>) {
      expect((await getRun(db, row.id)).status).toBe("done");
      const steps = await getSteps(db, row.id);
      const sent = steps.filter((s) => s.status === "done");
      expect(sent).toHaveLength(0);
      expect(
        steps
          .filter((s) => (s.result as { skipped?: string } | null)?.skipped === "do_not_contact")
          .map((s) => s.step_index)
      ).toHaveLength(1);
    }
  });

  it("flags a marketing-unsubscribed email step in the dry run", async () => {
    const leadEmail = "unsub@example.com";
    const leadPhone = "+17805550118";
    const businessId = await seedBusiness(db, "SkipIfBooked Email Unsub");
    await seedContact(db, businessId, leadPhone, {
      email: leadEmail,
      marketing_unsubscribed_at: new Date().toISOString()
    });
    const flowId = await createFlow(db, businessId, {
      version: 1,
      trigger: { channel: "webhook", conditions: [] },
      steps: [
        { id: "s_mail", type: "send_email", to: "{{vars.lead_email}}", subject: "Black Friday deal", body: "Deal inside" }
      ]
    });
    const runId = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: leadPhone, lead_email: leadEmail, lead_name: "Unsub Lead" }
    );
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    const steps = await getSteps(db, runId);
    expect(steps).toHaveLength(1);
    expect(steps[0]?.status).toBe("skipped");
    expect((steps[0]?.result as { skipped?: string })?.skipped).toBe("already_booked");

    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    try {
      const dryCode = await runRecoveryScript(["--flow-id", flowId, "--run-id", runId]);
      expect(dryCode).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(logs.some((l) => l.includes("HELD at send time"))).toBe(true);
    expect(logs.some((l) => l.includes("marketing unsubscribed since"))).toBe(true);
  });

  it("defers the recovered send outside the flow window", async () => {
    const leadPhone = "+17805550116";
    const businessId = await seedBusiness(db, "SkipIfBooked Window");
    await seedTelnyx(businessId);
    await seedContact(db, businessId, leadPhone);
    const flowId = await createFlow(db, businessId, twoTextFlow());
    const runId = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: leadPhone, lead_email: "window@example.com", lead_name: "Window Lead" }
    );
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    // Add a business-hours window that is closed today and tomorrow.
    const { data: flowRow } = await db
      .from("ai_flows")
      .select("definition")
      .eq("id", flowId)
      .single();
    const definition = (flowRow as { definition: Record<string, unknown> }).definition;
    const updated = {
      ...definition,
      timeWindow: {
        timezone: "America/Phoenix",
        start: "09:00",
        end: "17:00",
        daysOfWeek: closedDaysOfWeek()
      }
    };
    const { error: updErr } = await db.from("ai_flows").update({ definition: updated }).eq("id", flowId);
    expect(updErr).toBeNull();

    const code = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--allow-multi-step",
      "--apply"
    ]);
    expect(code).toBe(0);
    await tickWorker();

    // Both recovery runs are parked by the window, nothing sent.
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(0);
    const { data: recoveryRows } = await db
      .from("ai_flow_runs")
      .select("id,status,current_step,earliest_claim_at")
      .eq("flow_id", flowId)
      .neq("id", runId)
      .order("created_at");
    expect(recoveryRows).toHaveLength(2);
    for (const row of recoveryRows as Array<{
      id: string;
      status: string;
      earliest_claim_at: string | null;
    }>) {
      expect(row.status).toBe("queued");
      expect(row.earliest_claim_at).not.toBeNull();
      expect(new Date(row.earliest_claim_at!).getTime()).toBeGreaterThan(Date.now());
      const steps = await getSteps(db, row.id);
      const pending = steps.filter((s) => s.status === "pending");
      expect(pending).toHaveLength(1);
      expect((pending[0].result as { reason?: string })?.reason).toBe("flow_time_window");
    }

    // A second apply plans nothing: both steps already have recovery runs.
    const again = await runRecoveryScript(["--flow-id", flowId, "--run-id", runId, "--apply"]);
    expect(again).toBe(0);
    const { data: afterRows } = await db
      .from("ai_flow_runs")
      .select("id")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(afterRows).toHaveLength(2);
  });

  it("skips each requested step when the run has no already_booked steps", async () => {
    const leadPhone = "+17805550119";
    const businessId = await seedBusiness(db, "SkipIfBooked No Booked Steps Step Filter");
    await seedTelnyx(businessId);
    await seedContactInFirstTouchWindow(db, businessId, leadPhone);
    const flowId = await createFlow(db, businessId, twoTextFlow());
    const runId = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: leadPhone, lead_email: "nobooked@example.com", lead_name: "No Booked Lead" }
    );
    fakeApp.scriptPrecheck(false);
    await tickWorker();
    const run = await getRun(db, runId);
    expect(run.status).toBe("done");
    const steps = await getSteps(db, runId);
    expect(steps).toHaveLength(2);
    for (const step of steps) {
      expect(step.status).not.toBe("skipped");
      expect((step.result as { skipped?: string } | null)?.skipped).not.toBe("already_booked");
    }
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(2);

    // Dry run with a step filter: each requested index is skipped as
    // step_not_already_booked, and nothing is planned for recovery.
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    try {
      const dryCode = await runRecoveryScript([
        "--flow-id",
        flowId,
        "--run-id",
        runId,
        "--step-index",
        "0",
        "--step-index",
        "1"
      ]);
      expect(dryCode).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(logs.some((l) => l.includes(`Skipped run ${runId} step 0: step_not_already_booked.`))).toBe(true);
    expect(logs.some((l) => l.includes(`Skipped run ${runId} step 1: step_not_already_booked.`))).toBe(true);
    expect(logs.some((l) => l.includes("Nothing to recover."))).toBe(true);

    // Apply creates no recovery run for a run with no booked steps.
    const code = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--step-index",
      "0",
      "--step-index",
      "1",
      "--apply"
    ]);
    expect(code).toBe(0);
    const { data: recoveryRows } = await db
      .from("ai_flow_runs")
      .select("id")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(recoveryRows).toHaveLength(0);
  });

  /** Original run through the yes arm: s_yes (step 3) skipped already_booked. */
  async function seedYesArmRun(
    leadPhone: string,
    businessName: string
  ): Promise<{ businessId: string; flowId: string; runId: string }> {
    const businessId = await seedBusiness(db, businessName);
    await seedTelnyx(businessId);
    await seedContactInFirstTouchWindow(db, businessId, leadPhone);
    const flowId = await createFlow(db, businessId, parkedFlow());
    const runId = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: leadPhone, lead_email: "arm@example.com", lead_name: "Arm Lead" }
    );
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("awaiting_reply");
    const resumed = await resumeReplyLikeWebhook(db, businessId, leadPhone, "yes please");
    expect(resumed).toEqual([runId]);
    await tickWorker();
    const done = await getRun(db, runId);
    expect(done.status).toBe("done");
    const steps = await getSteps(db, runId);
    expect(
      (steps.find((s) => s.step_index === 3)?.result as { skipped?: string })?.skipped
    ).toBe("already_booked");
    return { businessId, flowId, runId };
  }

  /** Apply the script for one step and return the created recovery run id. */
  async function recoveryRunFor(
    flowId: string,
    runId: string,
    stepIndex: number,
    excludeIds: string[] = []
  ): Promise<string> {
    const code = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--step-index",
      String(stepIndex),
      "--apply"
    ]);
    expect(code).toBe(0);
    let query = db
      .from("ai_flow_runs")
      .select("id")
      .eq("flow_id", flowId)
      .neq("id", runId);
    for (const id of excludeIds) query = query.neq("id", id);
    const { data: recoveryRows, error: recErr } = await query;
    expect(recErr).toBeNull();
    expect(recoveryRows).toHaveLength(1);
    return (recoveryRows as Array<{ id: string }>)[0].id;
  }

  it("replays a branch-arm step and sends it", async () => {
    const leadPhone = "+17805550121";
    const { flowId, runId } = await seedYesArmRun(leadPhone, "SkipIfBooked Branch Arm Send");
    const recoveryRunId = await recoveryRunFor(flowId, runId, 3);
    await tickWorker();
    expect(
      fakeApp.telnyxSends.filter(
        (s) => s.body.to === leadPhone && s.body.text?.includes("Great, see you Friday")
      )
    ).toHaveLength(1);
    const recoveryRun = await getRun(db, recoveryRunId);
    expect(recoveryRun.status).toBe("done");
    const recoverySteps = await getSteps(db, recoveryRunId);
    expect(recoverySteps.find((s) => s.step_index === 3)?.status).toBe("done");
    expect(
      (recoverySteps.find((s) => s.step_index === 3)?.result as { skipped?: string } | null)
        ?.skipped
    ).toBeUndefined();
    expect(fakeApp.precheckCalls.filter((c) => c.body.runId === recoveryRunId)).toHaveLength(0);
  });

  it("fails loudly when the branch choice is missing, frees the dedupe key, and a re-apply retries", async () => {
    const leadPhone = "+17805550122";
    const { businessId, flowId, runId } = await seedYesArmRun(
      leadPhone,
      "SkipIfBooked Branch Choice Missing"
    );
    const recoveryRunId = await recoveryRunFor(flowId, runId, 3);
    // Strip the branch choice from the recovery run's cloned vars.
    const { data: recRow, error: recErr } = await db
      .from("ai_flow_runs")
      .select("context")
      .eq("id", recoveryRunId)
      .single();
    expect(recErr).toBeNull();
    const recContext = (recRow as { context: Record<string, unknown> }).context;
    const recVars = recContext.vars as Record<string, unknown>;
    delete recVars["__branch_b_reply"];
    const { error: updErr } = await db
      .from("ai_flow_runs")
      .update({ context: recContext })
      .eq("id", recoveryRunId);
    expect(updErr).toBeNull();

    await tickWorker();

    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(0);
    const canceled = await getRun(db, recoveryRunId);
    expect(canceled.status).toBe("canceled");
    expect(canceled.last_error).toContain("not on the active branch path");
    const { data: freedRow, error: freedErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key,context")
      .eq("id", recoveryRunId)
      .single();
    expect(freedErr).toBeNull();
    expect((freedRow as { dedupe_key: string | null }).dedupe_key).toBeNull();
    const freedVars = (
      (freedRow as { context: Record<string, unknown> }).context.vars as Record<string, unknown>
    );
    expect(freedVars[SKIP_IF_BOOKED_RECOVERY_VAR]).toBeUndefined();

    // The cancel stays traceable after the markers are stripped: the
    // system_logs payload names the original run and the step id.
    const { data: cancelLogs, error: cancelLogErr } = await db
      .from("system_logs")
      .select("payload")
      .eq("business_id", businessId)
      .eq("event", "ai_flow_run_canceled_recovery_step_off_path");
    expect(cancelLogErr).toBeNull();
    expect(cancelLogs).toHaveLength(1);
    expect((cancelLogs as Array<{ payload: Record<string, unknown> }>)[0].payload).toEqual({
      run_id: recoveryRunId,
      flow_id: flowId,
      step_index: 3,
      original_run_id: runId,
      step_id: "s_yes"
    });

    // Re-apply creates a fresh recovery run for the same step: the key was freed.
    const retryRunId = await recoveryRunFor(flowId, runId, 3, [recoveryRunId]);
    expect(retryRunId).not.toBe(recoveryRunId);
    await tickWorker();
    expect(
      fakeApp.telnyxSends.filter(
        (s) => s.body.to === leadPhone && s.body.text?.includes("Great, see you Friday")
      )
    ).toHaveLength(1);
    expect((await getRun(db, retryRunId)).status).toBe("done");
  });

  it("fails loudly when the branch choice changed after planning", async () => {
    const leadPhone = "+17805550123";
    const { flowId, runId } = await seedYesArmRun(leadPhone, "SkipIfBooked Branch Choice Changed");
    const recoveryRunId = await recoveryRunFor(flowId, runId, 3);
    // Rename the branch step in the live definition before the worker ticks.
    const { data: flowRow, error: flowErr } = await db
      .from("ai_flows")
      .select("definition")
      .eq("id", flowId)
      .single();
    expect(flowErr).toBeNull();
    const definition = (flowRow as { definition: Record<string, unknown> }).definition;
    const steps = definition.steps as Array<Record<string, unknown>>;
    steps[2].id = "b_reply_renamed";
    const { error: updErr } = await db.from("ai_flows").update({ definition }).eq("id", flowId);
    expect(updErr).toBeNull();

    await tickWorker();

    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(0);
    const canceled = await getRun(db, recoveryRunId);
    expect(canceled.status).toBe("canceled");
    expect(canceled.last_error).toContain("not on the active branch path");
    const { data: freedRow, error: freedErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key")
      .eq("id", recoveryRunId)
      .single();
    expect(freedErr).toBeNull();
    expect((freedRow as { dedupe_key: string | null }).dedupe_key).toBeNull();
  });

  it("prints the resolved Telnyx number and the owner-mailbox sender, never businesses.phone", async () => {
    const leadPhone = "+17805550124";
    const leadEmail = "sender@example.com";
    const businessId = await seedBusiness(db, "SkipIfBooked Sender Print");
    await seedTelnyx(businessId);
    await seedContact(db, businessId, leadPhone, { email: leadEmail });
    // businesses.phone is a different number from the Telnyx sender: the
    // dry run must print the Telnyx number and never the business phone.
    const { error: phoneErr } = await db
      .from("businesses")
      .update({ phone: "+15550001111" })
      .eq("id", businessId);
    expect(phoneErr).toBeNull();
    const connectionId = "4c8f27c4-3333-4333-8333-333333333333";
    const { error: connErr } = await db.from("workspace_oauth_connections").insert({
      id: connectionId,
      business_id: businessId,
      provider_config_key: "outlook",
      connection_id: "conn-owner-1",
      metadata: { provider_account_email: "brett@example.com" },
      transport: "direct",
      is_active: true,
      access_token_encrypted: "enc:v1:test",
      refresh_token_encrypted: "enc:v1:test",
      token_expires_at: new Date(Date.now() + 3600_000).toISOString()
    });
    expect(connErr).toBeNull();
    const flowId = await createFlow(db, businessId, {
      version: 1,
      trigger: { channel: "webhook", conditions: [] },
      steps: [
        {
          id: "e_owner",
          type: "send_email",
          to: "{{vars.lead_email}}",
          subject: "Black Friday",
          body: "Deal inside",
          fromConnectionId: connectionId
        },
        { id: "s_text", type: "send_sms", to: "{{vars.lead_phone}}", body: "Black Friday deal" }
      ]
    });
    const runId = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: leadPhone, lead_email: leadEmail, lead_name: "Sender Lead" }
    );
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    const steps = await getSteps(db, runId);
    expect(steps).toHaveLength(2);
    for (const step of steps) {
      expect((step.result as { skipped?: string })?.skipped).toBe("already_booked");
    }

    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    try {
      const dryCode = await runRecoveryScript(["--flow-id", flowId, "--run-id", runId]);
      expect(dryCode).toBe(0);
    } finally {
      spy.mockRestore();
    }
    const joined = logs.join("\n");
    expect(joined).toContain(BUSINESS_DID);
    expect(joined).not.toContain("+15550001111");
    expect(joined).toContain(
      `Email step e_owner sends as owner via microsoft connection ${connectionId}`
    );
    expect(joined).not.toContain("Email from-address for recovered sends");
  });

  it("warns when an owner-mailbox connection is missing", async () => {
    const leadPhone = "+17805550125";
    const leadEmail = "missing@example.com";
    const businessId = await seedBusiness(db, "SkipIfBooked Missing Connection");
    await seedTelnyx(businessId);
    await seedContact(db, businessId, leadPhone, { email: leadEmail });
    const missingId = "5d9f38d5-4444-4444-8444-444444444444";
    const flowId = await createFlow(db, businessId, {
      version: 1,
      trigger: { channel: "webhook", conditions: [] },
      steps: [
        {
          id: "e_owner",
          type: "send_email",
          to: "{{vars.lead_email}}",
          subject: "Black Friday",
          body: "Deal inside",
          fromConnectionId: missingId
        }
      ]
    });
    const runId = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: leadPhone, lead_email: leadEmail, lead_name: "Missing Lead" }
    );
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    const steps = await getSteps(db, runId);
    expect(steps).toHaveLength(1);
    expect((steps[0]?.result as { skipped?: string })?.skipped).toBe("already_booked");

    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    try {
      const dryCode = await runRecoveryScript(["--flow-id", flowId, "--run-id", runId]);
      expect(dryCode).toBe(0);
    } finally {
      spy.mockRestore();
    }
    const joined = logs.join("\n");
    expect(joined).toContain(
      `WARNING: email step e_owner uses connection ${missingId}, which is not connected for this business`
    );
  });
});

describe("named --run-id selectors resolve outside the --limit window", () => {
  it("an original older than --limit 1 still plans by direct lookup", async () => {
    const leadPhone = "+17805550126";
    const businessId = await seedBusiness(db, "SkipIfBooked Named Run Limit");
    await seedTelnyx(businessId);
    await seedContactInFirstTouchWindow(db, businessId, leadPhone);
    const flowId = await createFlow(db, businessId, twoTextFlow());
    // Two originals for the same lead, the older one clearly outside a
    // --limit 1 scan (explicit created_at so the window is deterministic).
    const runOldId = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: leadPhone, lead_email: "old@example.com", lead_name: "Old Lead" },
      { created_at: new Date(Date.now() - 2 * 3600_000).toISOString() }
    );
    const runNewId = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: leadPhone, lead_email: "new@example.com", lead_name: "New Lead" },
      { created_at: new Date(Date.now() - 3600_000).toISOString() }
    );
    // One booked answer per original run: the precheck is a FIFO queue
    // and each run consumes one call, so a single queued answer would
    // leave the second run to send its steps instead of skipping them.
    fakeApp.scriptPrecheck(true);
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runOldId)).status).toBe("done");
    expect((await getRun(db, runNewId)).status).toBe("done");
    // Both originals skipped both steps as already_booked; that is the
    // precondition the script plans from, so assert it before invoking it.
    for (const originalId of [runOldId, runNewId]) {
      const originalSteps = await getSteps(db, originalId);
      expect(originalSteps).toHaveLength(2);
      for (const step of originalSteps) {
        expect((step.result as { skipped?: string })?.skipped).toBe("already_booked");
      }
    }

    // --limit 1 sees only the newest run, but the named older run resolves
    // by direct lookup and still plans.
    const code = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--limit",
      "1",
      "--run-id",
      runOldId,
      "--step-index",
      "0",
      "--apply"
    ]);
    expect(code).toBe(0);
    const { data: recoveryRows, error: recErr } = await db
      .from("ai_flow_runs")
      .select("id,dedupe_key")
      .eq("flow_id", flowId)
      .neq("id", runOldId)
      .neq("id", runNewId);
    expect(recErr).toBeNull();
    expect(
      (recoveryRows as Array<{ dedupe_key: string }>).map((r) => r.dedupe_key),
      `expected exactly one recovery run for ${runOldId} step 0`
    ).toEqual([`skipifbooked-recovery:${runOldId}:0`]);
    const recoveryRunId = (recoveryRows as Array<{ id: string }>)[0].id;

    await tickWorker();
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(1);
    expect((await getRun(db, recoveryRunId)).status).toBe("done");
  });
});

/**
 * Park a recovery run on a closed flow window, the same setup as the
 * "frees the claim when a parked recovery run's step is deleted" test.
 * The caller then rewrites the pending step row's defer reason, deletes
 * the parked step, and ticks to reach the cancel, so each test proves
 * what one defer reason does to the claim.
 */
async function parkRecoveryRunForClaimTest(
  businessName: string,
  leadPhone: string
): Promise<{
  businessId: string;
  flowId: string;
  runId: string;
  recoveryRunId: string;
}> {
  const { businessId, flowId, runId } = await seedBookedRun(businessName, leadPhone);
  await seedTelnyx(businessId);
  fakeApp.scriptPrecheck(true);
  await tickWorker();
  expect((await getRun(db, runId)).status).toBe("done");

  const { data: flowRow } = await db.from("ai_flows").select("definition").eq("id", flowId).single();
  const definition = (flowRow as { definition: Record<string, unknown> }).definition;
  const updated = {
    ...definition,
    timeWindow: {
      timezone: "America/Phoenix",
      start: "09:00",
      end: "17:00",
      daysOfWeek: closedDaysOfWeek()
    }
  };
  const { error: winErr } = await db.from("ai_flows").update({ definition: updated }).eq("id", flowId);
  expect(winErr).toBeNull();

  const createCode = await runRecoveryScript([
    "--flow-id",
    flowId,
    "--run-id",
    runId,
    "--step-index",
    "1",
    "--apply"
  ]);
  expect(createCode).toBe(0);
  const { data: createdRows, error: createdErr } = await db
    .from("ai_flow_runs")
    .select("id")
    .eq("flow_id", flowId)
    .neq("id", runId);
  expect(createdErr).toBeNull();
  expect(createdRows).toHaveLength(1);
  const recoveryRunId = (createdRows as Array<{ id: string }>)[0].id;

  await tickWorker();
  expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(0);
  const parked = await getRun(db, recoveryRunId);
  expect(parked.status).toBe("queued");
  expect(parked.current_step).toBe(1);
  const parkedSteps = await getSteps(db, recoveryRunId);
  const pending = parkedSteps.find((s) => s.step_index === 1);
  expect(pending?.status).toBe("pending");
  expect((pending?.result as { reason?: string })?.reason).toBe("flow_time_window");
  return { businessId, flowId, runId, recoveryRunId };
}

/** Delete the parked step, open the window, and tick so the worker cancels the parked recovery run. */
async function cancelParkedRecoveryRun(flowId: string, recoveryRunId: string): Promise<void> {
  const { data: flowRow } = await db.from("ai_flows").select("definition").eq("id", flowId).single();
  const definition = (flowRow as { definition: Record<string, unknown> }).definition;
  const { timeWindow: _removed, ...withoutWindow } = definition;
  const steps = (withoutWindow.steps as Array<Record<string, unknown>>).filter(
    (s) => s.id !== "s_second"
  );
  const { error: delErr } = await db
    .from("ai_flows")
    .update({ definition: { ...withoutWindow, steps } })
    .eq("id", flowId);
  expect(delErr).toBeNull();
  const { error: clearErr } = await db
    .from("ai_flow_runs")
    .update({ earliest_claim_at: null })
    .eq("id", recoveryRunId);
  expect(clearErr).toBeNull();
  await tickWorker();
}

describe("index-shift edits hold the step, options-only edits still plan", () => {
  it("holds a step whose id shifted under the index after a same-type insert above it", async () => {
    const leadPhone = "+17805550127";
    const { businessId, flowId, runId } = await seedBookedRun(
      "SkipIfBooked Index Shift Hold",
      leadPhone
    );
    await seedTelnyx(businessId);
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");
    const originalSteps = await getSteps(db, runId);
    expect(originalSteps).toHaveLength(2);
    for (const step of originalSteps) {
      expect((step.result as { skipped?: string })?.skipped).toBe("already_booked");
    }

    // Insert a new send_sms step above s_second (index 1). The trigger
    // snapshots the pre-edit definition, so the version row holds the
    // definition live when the skip was written.
    const { data: flowRow } = await db.from("ai_flows").select("definition").eq("id", flowId).single();
    const definition = (flowRow as { definition: Record<string, unknown> }).definition;
    const steps = definition.steps as Array<Record<string, unknown>>;
    const inserted = { id: "s_inserted", type: "send_sms", to: "{{vars.lead_phone}}", body: "Inserted deal" };
    const { error: editErr } = await db
      .from("ai_flows")
      .update({ definition: { ...definition, steps: [steps[0], inserted, steps[1]] } })
      .eq("id", flowId);
    expect(editErr).toBeNull();
    const { data: versionRows, error: verErr } = await db
      .from("ai_flow_definition_versions")
      .select("definition,replaced_at")
      .eq("flow_id", flowId);
    expect(verErr).toBeNull();
    expect(versionRows).toHaveLength(1);
    expect(
      ((versionRows as Array<{ definition: Record<string, unknown> }>)[0].definition.steps as Array<{ id: string }>).map(
        (s) => s.id
      )
    ).toEqual(["s_first", "s_second"]);

    // The type check alone still passes (same type at index 1), so only
    // the live-then id comparison can hold it: no recovery run is created.
    const code = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--step-index",
      "1",
      "--apply"
    ]);
    expect(code).toBe(0);
    const { data: recoveryRows, error: recErr } = await db
      .from("ai_flow_runs")
      .select("id")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(recErr).toBeNull();
    expect(recoveryRows).toHaveLength(0);
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(0);
  });

  it("still plans when an options-only edit leaves the step ids in place", async () => {
    const leadPhone = "+17805550128";
    const { businessId, flowId, runId } = await seedBookedRun(
      "SkipIfBooked Options Only Plans",
      leadPhone
    );
    await seedTelnyx(businessId);
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    // An options-only edit bumps updated_at and snapshots a version row,
    // but the step ids are unchanged, so the step still plans.
    const { data: flowRow } = await db.from("ai_flows").select("definition").eq("id", flowId).single();
    const definition = (flowRow as { definition: Record<string, unknown> }).definition;
    const { error: editErr } = await db
      .from("ai_flows")
      .update({ definition: { ...definition, options: { skipIfBooked: false } } })
      .eq("id", flowId);
    expect(editErr).toBeNull();
    const { data: versionRows, error: verErr } = await db
      .from("ai_flow_definition_versions")
      .select("definition")
      .eq("flow_id", flowId);
    expect(verErr).toBeNull();
    expect(versionRows).toHaveLength(1);

    const code = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--step-index",
      "1",
      "--apply"
    ]);
    expect(code).toBe(0);
    const { data: recoveryRows, error: recErr } = await db
      .from("ai_flow_runs")
      .select("id,dedupe_key")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(recErr).toBeNull();
    expect(
      (recoveryRows as Array<{ dedupe_key: string }>).map((r) => r.dedupe_key)
    ).toEqual([`skipifbooked-recovery:${runId}:1`]);
    const recoveryRunId = (recoveryRows as Array<{ id: string }>)[0].id;

    await tickWorker();
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(1);
    expect((await getRun(db, recoveryRunId)).status).toBe("done");
  });
});

describe("malformed --run-id values", () => {
  it("reports a bad --run-id as run_not_found and keeps processing the valid ones", async () => {
    const leadPhone = "+17805550129";
    const { businessId, flowId, runId } = await seedBookedRun(
      "SkipIfBooked Bad Run Id",
      leadPhone
    );
    await seedTelnyx(businessId);
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => String(a)).join(" "));
    });
    let code: number;
    try {
      code = await runRecoveryScript([
        "--flow-id",
        flowId,
        "--run-id",
        "not-a-uuid",
        "--run-id",
        runId,
        "--step-index",
        "0",
        "--apply"
      ]);
    } finally {
      spy.mockRestore();
    }
    // The old code aborted the whole script here (Postgres rejected the
    // .in() query on the malformed uuid); the valid run still processes.
    expect(code).toBe(0);
    expect(logs.some((l) => l.includes("Skipped run not-a-uuid: run_not_found."))).toBe(true);
    const { data: recoveryRows, error: recErr } = await db
      .from("ai_flow_runs")
      .select("id,dedupe_key")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(recErr).toBeNull();
    expect(
      (recoveryRows as Array<{ dedupe_key: string }>).map((r) => r.dedupe_key)
    ).toEqual([`skipifbooked-recovery:${runId}:0`]);

    await tickWorker();
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(1);
  });
});

describe("durable-fix follow-up: one step per apply, pacing, inbound-reply guard", () => {
  it("replays only the first step per run by default, and both with --allow-multi-step", async () => {
    const leadPhone = "+17805550133";
    const { businessId, flowId, runId } = await seedBookedRun(
      "SkipIfBooked One Step Default",
      leadPhone
    );
    await seedTelnyx(businessId);
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    // Default apply: only step 0 is replayed; step 1 is reported refused.
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    let code: number;
    try {
      code = await runRecoveryScript(["--flow-id", flowId, "--run-id", runId, "--apply"]);
    } finally {
      spy.mockRestore();
    }
    expect(code).toBe(0);
    expect(logs.some((l) => l.includes(`Skipped run ${runId} step 1: multi_step_refused.`))).toBe(
      true
    );
    const { data: firstRows, error: firstErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(firstErr).toBeNull();
    expect((firstRows as Array<{ dedupe_key: string }>).map((r) => r.dedupe_key)).toEqual([
      `skipifbooked-recovery:${runId}:0`
    ]);

    // A second apply with --allow-multi-step replays step 1.
    const again = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--allow-multi-step",
      "--apply"
    ]);
    expect(again).toBe(0);
    const { data: allRows, error: allErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(allErr).toBeNull();
    expect(
      (allRows as Array<{ dedupe_key: string }>).map((r) => r.dedupe_key).sort()
    ).toEqual([`skipifbooked-recovery:${runId}:0`, `skipifbooked-recovery:${runId}:1`]);
  });

  it("paces a batch with --not-before and --spread-minutes, and the worker leaves future runs queued", async () => {
    const leadPhone = "+17805550134";
    const { businessId, flowId, runId } = await seedBookedRun("SkipIfBooked Pacing", leadPhone);
    await seedTelnyx(businessId);
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    const notBefore = new Date(Date.now() + 2 * 3600_000);
    const code = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--allow-multi-step",
      "--not-before",
      notBefore.toISOString(),
      "--spread-minutes",
      "30",
      "--apply"
    ]);
    expect(code).toBe(0);
    const { data: recoveryRows, error: recErr } = await db
      .from("ai_flow_runs")
      .select("id,dedupe_key,earliest_claim_at")
      .eq("flow_id", flowId)
      .neq("id", runId)
      .order("dedupe_key");
    expect(recErr).toBeNull();
    expect(recoveryRows).toHaveLength(2);
    const rows = recoveryRows as Array<{
      id: string;
      dedupe_key: string;
      earliest_claim_at: string | null;
    }>;
    expect(rows[0].dedupe_key).toBe(`skipifbooked-recovery:${runId}:0`);
    expect(rows[1].dedupe_key).toBe(`skipifbooked-recovery:${runId}:1`);
    expect(new Date(rows[0].earliest_claim_at!).getTime()).toBe(notBefore.getTime());
    expect(new Date(rows[1].earliest_claim_at!).getTime()).toBe(notBefore.getTime() + 30 * 60_000);

    // The worker cannot claim either run before its earliest_claim_at:
    // a tick leaves both queued and sends nothing.
    await tickWorker();
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(0);
    for (const row of rows) {
      expect((await getRun(db, row.id)).status).toBe("queued");
    }
  });

  it("holds later steps when the contact replied after the original run started", async () => {
    const leadPhone = "+17805550135";
    const { businessId, flowId, runId } = await seedBookedRun(
      "SkipIfBooked Reply Guard",
      leadPhone
    );
    await seedTelnyx(businessId);
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    // The contact texted back after the original run started.
    const { data: originalRow, error: origErr } = await db
      .from("ai_flow_runs")
      .select("created_at")
      .eq("id", runId)
      .single();
    expect(origErr).toBeNull();
    const runCreatedAt = (originalRow as { created_at: string }).created_at;
    const replyAt = new Date(new Date(runCreatedAt).getTime() + 60_000).toISOString();
    const { error: replyErr } = await db.from("sms_inbound_jobs").insert({
      business_id: businessId,
      customer_e164: leadPhone,
      payload: { text: "yes, I booked already" },
      created_at: replyAt
    });
    expect(replyErr).toBeNull();

    // Even with --allow-multi-step, only the first step is replayed.
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    let code: number;
    try {
      code = await runRecoveryScript([
        "--flow-id",
        flowId,
        "--run-id",
        runId,
        "--allow-multi-step",
        "--apply"
      ]);
    } finally {
      spy.mockRestore();
    }
    expect(code).toBe(0);
    expect(
      logs.some((l) => l.includes(`Skipped run ${runId} step 1: inbound_reply_after_run_start.`))
    ).toBe(true);
    // The held line names the contact and the reply time (the database
    // returns the time in its own ISO format, so compare as a moment).
    const heldLine = logs.find((l) => l.includes("replied at"));
    expect(heldLine).toBeDefined();
    expect(heldLine).toContain(leadPhone);
    const replyAtInLog = heldLine?.match(/replied at ([^;]+);/)?.[1];
    expect(replyAtInLog).toBeDefined();
    expect(new Date(replyAtInLog!).getTime()).toBe(new Date(replyAt).getTime());
    const { data: recoveryRows, error: recErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(recErr).toBeNull();
    expect((recoveryRows as Array<{ dedupe_key: string }>).map((r) => r.dedupe_key)).toEqual([
      `skipifbooked-recovery:${runId}:0`
    ]);
  });

  it("refuses a bad --not-before and a bad --spread-minutes with exit 2", async () => {
    const leadPhone = "+17805550136";
    const { flowId, runId } = await seedBookedRun("SkipIfBooked Bad Pacing", leadPhone);
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");
    expect(
      await runRecoveryScript(["--flow-id", flowId, "--run-id", runId, "--not-before", "next friday"])
    ).toBe(2);
    expect(
      await runRecoveryScript(["--flow-id", flowId, "--run-id", runId, "--spread-minutes", "-5"])
    ).toBe(2);
    const { data: recoveryRows, error: recErr } = await db
      .from("ai_flow_runs")
      .select("id")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(recErr).toBeNull();
    expect(recoveryRows).toHaveLength(0);
  });

  it("F1: a later step alone is held across applies when an earlier step was already recovered and the contact texted since", async () => {
    const leadPhone = "+17805550137";
    const businessId = await seedBusiness(db, "SkipIfBooked Cross Apply Guard");
    await seedTelnyx(businessId);
    const flowId = await createFlow(db, businessId, fiveTextFlow());
    const runId = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: leadPhone, lead_email: "crossapply@example.com", lead_name: "Cross Apply" }
    );
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    // First apply recovers step 1.
    expect(
      await runRecoveryScript([
        "--flow-id",
        flowId,
        "--run-id",
        runId,
        "--step-index",
        "1",
        "--apply"
      ])
    ).toBe(0);

    // The contact texted back after the original run started.
    const { data: originalRow, error: origErr } = await db
      .from("ai_flow_runs")
      .select("created_at")
      .eq("id", runId)
      .single();
    expect(origErr).toBeNull();
    const runCreatedAt = (originalRow as { created_at: string }).created_at;
    const replyAt = new Date(new Date(runCreatedAt).getTime() + 60_000).toISOString();
    const { error: replyErr } = await db.from("sms_inbound_jobs").insert({
      business_id: businessId,
      customer_e164: leadPhone,
      payload: { text: "I already booked" },
      created_at: replyAt
    });
    expect(replyErr).toBeNull();

    // Second apply asks for step 4 alone: held, nothing created.
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    let code: number;
    try {
      code = await runRecoveryScript([
        "--flow-id",
        flowId,
        "--run-id",
        runId,
        "--step-index",
        "4",
        "--apply"
      ]);
    } finally {
      spy.mockRestore();
    }
    expect(code).toBe(0);
    expect(
      logs.some((l) => l.includes(`Skipped run ${runId} step 4: inbound_reply_after_run_start.`))
    ).toBe(true);
    const { data: recoveryRows, error: recErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(recErr).toBeNull();
    expect((recoveryRows as Array<{ dedupe_key: string }>).map((r) => r.dedupe_key)).toEqual([
      `skipifbooked-recovery:${runId}:1`
    ]);
  });

  it("F5: a step-1 recovery run outside the window does not hold step 4 (round 6 item 2)", async () => {
    const leadPhone = "+17805550140";
    const businessId = await seedBusiness(db, "SkipIfBooked Out Of Window Recovery");
    await seedTelnyx(businessId);
    const flowId = await createFlow(db, businessId, fiveTextFlow());
    const runId = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: leadPhone, lead_email: "window@example.com", lead_name: "Window" }
    );
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    // First apply recovers step 1.
    expect(
      await runRecoveryScript([
        "--flow-id",
        flowId,
        "--run-id",
        runId,
        "--step-index",
        "1",
        "--apply"
      ])
    ).toBe(0);
    const { data: firstRows, error: firstErr } = await db
      .from("ai_flow_runs")
      .select("id,dedupe_key")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(firstErr).toBeNull();
    expect((firstRows as Array<{ dedupe_key: string }>).map((r) => r.dedupe_key)).toEqual([
      `skipifbooked-recovery:${runId}:1`
    ]);
    const recoveryRunId = (firstRows as Array<{ id: string }>)[0].id;

    // The step-1 recovery run's own send, logged after the step-4 skip
    // time, the same shape the worker writes for its sends.
    const { data: skipRow, error: skipErr } = await db
      .from("ai_flow_run_steps")
      .select("created_at")
      .eq("run_id", runId)
      .eq("step_index", 4)
      .single();
    expect(skipErr).toBeNull();
    const skipAt = (skipRow as { created_at: string }).created_at;
    const sentAt = new Date(new Date(skipAt).getTime() + 60_000).toISOString();
    const { error: logErr } = await db.from("sms_outbound_log").insert({
      business_id: businessId,
      to_e164: leadPhone,
      from_e164: BUSINESS_DID,
      body: "Black Friday deal 1",
      source: "ai_flow",
      run_id: recoveryRunId,
      flow_id: flowId,
      telnyx_message_id: null,
      channel: "sms",
      created_at: sentAt
    });
    expect(logErr).toBeNull();

    // Push the step-1 recovery run outside a --limit 1 window: backdate
    // it, and enqueue a newer decoy run for another lead, so the scan sees
    // only the decoy while the named original still resolves by direct
    // lookup. The decoy is inserted done, never queued: a queued decoy
    // would be claimed by the next test's tickWorker and eat its
    // scriptPrecheck answer.
    const oldAt = new Date(Date.now() - 2 * 3600_000).toISOString();
    const { error: backdateErr } = await db
      .from("ai_flow_runs")
      .update({ created_at: oldAt })
      .eq("id", recoveryRunId);
    expect(backdateErr).toBeNull();
    const decoyPhone = "+17805550141";
    await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: decoyPhone, lead_email: "decoy@example.com", lead_name: "Decoy" },
      { status: "done" }
    );

    // Second apply asks for step 4 alone, with a window that excludes the
    // step-1 recovery run: it plans, it is not held as already_sent_out_of_band.
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    let code: number;
    try {
      code = await runRecoveryScript([
        "--flow-id",
        flowId,
        "--limit",
        "1",
        "--run-id",
        runId,
        "--step-index",
        "4",
        "--apply"
      ]);
    } finally {
      spy.mockRestore();
    }
    expect(code).toBe(0);
    expect(
      logs.some((l) => l.includes(`Skipped run ${runId} step 4: already_sent_out_of_band.`))
    ).toBe(false);
    const { data: recoveryRows, error: recErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(recErr).toBeNull();
    // The decoy run has no dedupe key; only the recovery keys count.
    expect(
      (recoveryRows as Array<{ dedupe_key: string | null }>)
        .map((r) => r.dedupe_key)
        .filter((k): k is string => typeof k === "string")
        .sort()
    ).toEqual(
      [`skipifbooked-recovery:${runId}:1`, `skipifbooked-recovery:${runId}:4`].sort()
    );
  });

  it("lUXL: a --contact apply over duplicate leads holds the typo number when the real sibling replied", async () => {
    const REAL = "+17805550150";
    const TYPO = "+17805550151";
    const DUP_EMAIL = "duplicate-lead@example.com";
    const businessId = await seedBusiness(db, "SkipIfBooked Duplicate Leads");
    await seedTelnyx(businessId);
    await seedContactInFirstTouchWindow(db, businessId, REAL, { email: DUP_EMAIL });
    await seedContact(db, businessId, TYPO, { email: DUP_EMAIL });
    const flowId = await createFlow(db, businessId, twoTextFlow());
    // The typo run is enqueued first so the corrected run is newer: the
    // scan lists newest first, so the corrected plan is processed first
    // and the shared sibling cache is the bug's trigger.
    const runTypo = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: TYPO, lead_email: DUP_EMAIL, lead_name: "Dup Lead" }
    );
    const runReal = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: REAL, lead_email: DUP_EMAIL, lead_name: "Dup Lead" }
    );
    // One tick claims at most three queued runs, and earlier tests leave
    // queued recovery runs behind (F5 leaves its step-1 and step-4 recovery
    // runs), so a single tick may never reach the newer run: on the r7 head
    // runReal was still queued after one tick (Worker Integration run
    // 45916076280) and the leftover then ate row 1d's tick and precheck
    // answer. Tick until both seeded runs finish so nothing is left queued.
    // Each original run needs its own booked:true precheck answer; top the
    // script up every attempt so a leftover original run can never starve
    // one (beforeEach clears the script, so nothing leaks to the next test).
    for (let attempt = 0; attempt < 10; attempt += 1) {
      fakeApp.scriptPrecheck(true);
      fakeApp.scriptPrecheck(true);
      await tickWorker();
      const real = await getRun(db, runReal);
      const typo = await getRun(db, runTypo);
      if (real.status === "done" && typo.status === "done") break;
      if (attempt === 9) {
        throw new Error(
          `lUXL setup: seeded runs did not finish (real=${real.status}, typo=${typo.status})`
        );
      }
    }
    expect((await getRun(db, runReal)).status).toBe("done");
    expect((await getRun(db, runTypo)).status).toBe("done");

    // The real sibling replied after the runs started.
    const { data: realRow, error: realErr } = await db
      .from("ai_flow_runs")
      .select("created_at")
      .eq("id", runReal)
      .single();
    expect(realErr).toBeNull();
    const replyAt = new Date(
      new Date((realRow as { created_at: string }).created_at).getTime() + 60_000
    ).toISOString();
    const { error: replyErr } = await db.from("sms_inbound_jobs").insert({
      business_id: businessId,
      customer_e164: REAL,
      payload: { text: "I already booked" },
      created_at: replyAt
    });
    expect(replyErr).toBeNull();

    // One --contact apply by the shared email covers both runs.
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    let code: number;
    try {
      code = await runRecoveryScript(["--flow-id", flowId, "--contact", DUP_EMAIL, "--apply"]);
    } finally {
      spy.mockRestore();
    }
    expect(code).toBe(0);
    expect(
      logs.some((l) => l.includes(`Skipped run ${runTypo} step 0: possible_wrong_number.`))
    ).toBe(true);
    // Step 0 is the real run's first send, which applyInboundReplyGuard
    // leaves unguarded (mhqh, real): the sibling's reply does not hold it,
    // so the apply recovers it and the worker texts the real number.
    expect(
      logs.some((l) =>
        l.includes(`Skipped run ${runReal} step 0: inbound_reply_after_run_start.`)
      )
    ).toBe(false);
    // Exactly one recovery row, for the real run's step 0; the mistyped
    // number is never texted.
    const { data: recoveryRows, error: recErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key")
      .eq("flow_id", flowId)
      .neq("id", runReal)
      .neq("id", runTypo);
    expect(recErr).toBeNull();
    expect(recoveryRows).toHaveLength(1);
    expect(
      (recoveryRows as Array<{ dedupe_key: string }>).map((r) => r.dedupe_key)
    ).toEqual([`skipifbooked-recovery:${runReal}:0`]);
    await tickWorker();
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === TYPO)).toHaveLength(0);
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === REAL)).toHaveLength(1);
  });

  it("row 1d: a manual text after the skip holds the step, and the dry run inserts nothing", async () => {
    const leadPhone = "+17805550138";
    const { businessId, flowId, runId } = await seedBookedRun(
      "SkipIfBooked Out Of Band Duplicate",
      leadPhone
    );
    await seedTelnyx(businessId);
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    // A hand-sent text through the MCP after the original run skipped:
    // logged with source "mcp" and a null run_id, after the skip time.
    const { data: skipRow, error: skipErr } = await db
      .from("ai_flow_run_steps")
      .select("created_at")
      .eq("run_id", runId)
      .eq("step_index", 0)
      .single();
    expect(skipErr).toBeNull();
    const skipAt = (skipRow as { created_at: string }).created_at;
    const manualAt = new Date(new Date(skipAt).getTime() + 60_000).toISOString();
    const { error: manualErr } = await db.from("sms_outbound_log").insert({
      business_id: businessId,
      to_e164: leadPhone,
      from_e164: BUSINESS_DID,
      body: "Hi, the Black Friday deal is live now",
      source: "mcp",
      run_id: null,
      flow_id: null,
      telnyx_message_id: null,
      channel: "sms",
      created_at: manualAt
    });
    expect(manualErr).toBeNull();

    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    let code: number;
    try {
      code = await runRecoveryScript(["--flow-id", flowId, "--run-id", runId]);
    } finally {
      spy.mockRestore();
    }
    expect(code).toBe(0);
    expect(
      logs.some((l) => l.includes(`Skipped run ${runId} step 0: already_sent_out_of_band.`))
    ).toBe(true);
    const heldLine = logs.find((l) => l.includes("already sent out of band at"));
    expect(heldLine).toBeDefined();
    expect(heldLine).toContain("mcp");
    expect(heldLine).toContain("Hi, the Black Friday deal is live now");
    const { data: recoveryRows, error: recErr } = await db
      .from("ai_flow_runs")
      .select("id")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(recErr).toBeNull();
    expect(recoveryRows).toHaveLength(0);
  });

  it("F3: an email-only contact's later step is held when an inbound email arrived after the run started", async () => {
    const leadEmail = "emailguard@example.com";
    const businessId = await seedBusiness(db, "SkipIfBooked Email Guard");
    const flowId = await createFlow(db, businessId, {
      version: 1,
      trigger: { channel: "webhook", conditions: [] },
      steps: [
        {
          id: "s_mail_first",
          type: "send_email",
          to: "{{vars.lead_email}}",
          subject: "Black Friday deal one",
          body: "Deal one inside"
        },
        {
          id: "s_mail_second",
          type: "send_email",
          to: "{{vars.lead_email}}",
          subject: "Black Friday deal two",
          body: "Deal two inside"
        }
      ]
    });
    const runId = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook" },
      { lead_email: leadEmail, lead_name: "Email Guard" }
    );
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");
    const steps = await getSteps(db, runId);
    expect(steps).toHaveLength(2);
    expect(
      steps.every(
        (s) => s.status === "skipped" && (s.result as { skipped?: string })?.skipped === "already_booked"
      )
    ).toBe(true);

    // The contact emailed back after the original run started.
    const { data: originalRow, error: origErr } = await db
      .from("ai_flow_runs")
      .select("created_at")
      .eq("id", runId)
      .single();
    expect(origErr).toBeNull();
    const runCreatedAt = (originalRow as { created_at: string }).created_at;
    const replyAt = new Date(new Date(runCreatedAt).getTime() + 60_000).toISOString();
    const { error: emailErr } = await db.from("email_log").insert({
      business_id: businessId,
      direction: "inbound",
      from_email: leadEmail,
      subject: "Re: Black Friday deal one",
      body_preview: "I already booked",
      source: "email_trigger",
      created_at: replyAt
    });
    expect(emailErr).toBeNull();

    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    let code: number;
    try {
      code = await runRecoveryScript([
        "--flow-id",
        flowId,
        "--run-id",
        runId,
        "--allow-multi-step",
        "--apply"
      ]);
    } finally {
      spy.mockRestore();
    }
    expect(code).toBe(0);
    expect(
      logs.some((l) => l.includes(`Skipped run ${runId} step 1: inbound_reply_after_run_start.`))
    ).toBe(true);
    const { data: recoveryRows, error: recErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(recErr).toBeNull();
    expect((recoveryRows as Array<{ dedupe_key: string }>).map((r) => r.dedupe_key)).toEqual([
      `skipifbooked-recovery:${runId}:0`
    ]);
  });

  it("F4: a drip flow refuses --not-before and --spread-minutes with exit 2, and still applies without pacing", async () => {
    const leadPhone = "+17805550139";
    const businessId = await seedBusiness(db, "SkipIfBooked Drip Pacing");
    await seedTelnyx(businessId);
    const flowId = await createFlow(db, businessId, dripTextFlow());
    const runId = await enqueueRun(
      db,
      flowId,
      businessId,
      { channel: "webhook", from: "facebook_lead_ads" },
      { lead_phone: leadPhone, lead_email: "drip@example.com", lead_name: "Drip Lead" }
    );
    fakeApp.scriptPrecheck(true);
    await tickWorker();
    expect((await getRun(db, runId)).status).toBe("done");

    const notBefore = new Date(Date.now() + 2 * 3600_000);
    expect(
      await runRecoveryScript([
        "--flow-id",
        flowId,
        "--run-id",
        runId,
        "--not-before",
        notBefore.toISOString(),
        "--apply"
      ])
    ).toBe(2);
    expect(
      await runRecoveryScript([
        "--flow-id",
        flowId,
        "--run-id",
        runId,
        "--spread-minutes",
        "30",
        "--apply"
      ])
    ).toBe(2);
    const { data: refusedRows, error: refusedErr } = await db
      .from("ai_flow_runs")
      .select("id")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(refusedErr).toBeNull();
    expect(refusedRows).toHaveLength(0);

    // The refusal is scoped to pacing flags: a plain apply still works.
    expect(await runRecoveryScript(["--flow-id", flowId, "--run-id", runId, "--apply"])).toBe(0);
    const { data: recoveryRows, error: recErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key")
      .eq("flow_id", flowId)
      .neq("id", runId);
    expect(recErr).toBeNull();
    expect((recoveryRows as Array<{ dedupe_key: string }>).map((r) => r.dedupe_key)).toEqual([
      `skipifbooked-recovery:${runId}:0`
    ]);
  });
});

describe("recovery claim on cancel: the defer reason decides", () => {
  it("keeps the claim when the parked step deferred after a follow_up_cadence send", async () => {
    const leadPhone = "+17805550130";
    const { flowId, runId, recoveryRunId } = await parkRecoveryRunForClaimTest(
      "SkipIfBooked Cadence Defer Keeps Claim",
      leadPhone
    );
    // The cadence step sent a touch and then deferred to the next one, so
    // the pending row carries a post-send defer reason. The row is set
    // directly because driving a real cadence send plus defer would need a
    // cadence flow; the guard reads only this row, and the worker writes
    // exactly this shape for a cadence defer.
    const { data: parkedSteps } = await db
      .from("ai_flow_run_steps")
      .select("result")
      .eq("run_id", recoveryRunId)
      .eq("step_index", 1)
      .single();
    const parkedResult = (parkedSteps as { result: Record<string, unknown> }).result;
    const { error: setErr } = await db
      .from("ai_flow_run_steps")
      .update({ result: { ...parkedResult, reason: "next_touch" } })
      .eq("run_id", recoveryRunId)
      .eq("step_index", 1);
    expect(setErr).toBeNull();

    await cancelParkedRecoveryRun(flowId, recoveryRunId);

    const recoveryRun = await getRun(db, recoveryRunId);
    expect(recoveryRun.status).toBe("canceled");
    expect(recoveryRun.last_error).toContain("no longer exists");
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(0);
    const { data: keptRow, error: keptErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key,context")
      .eq("id", recoveryRunId)
      .single();
    expect(keptErr).toBeNull();
    expect((keptRow as { dedupe_key: string | null }).dedupe_key).toBe(
      `skipifbooked-recovery:${runId}:1`
    );
    expect(
      ((keptRow as { context: Record<string, unknown> }).context.vars as Record<string, unknown>)[
        SKIP_IF_BOOKED_RECOVERY_VAR
      ]
    ).toBe("1");

    // The kept claim refuses a re-apply as already_recovered, so no
    // second send is created for the step.
    const reapplyCode = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--step-index",
      "1",
      "--apply"
    ]);
    expect(reapplyCode).toBe(0);
    const { data: allRuns } = await db.from("ai_flow_runs").select("id").eq("flow_id", flowId);
    expect(allRuns).toHaveLength(2);
  });

  it("keeps the claim when the parked step deferred after a quiet-hours email", async () => {
    const leadPhone = "+17805550131";
    const { flowId, runId, recoveryRunId } = await parkRecoveryRunForClaimTest(
      "SkipIfBooked Quiet Hours Emailed Keeps Claim",
      leadPhone
    );
    // Quiet hours held the text but the email fallback went out, so the
    // step already sent something. The row is set directly: the guard
    // reads only this row, and the worker writes exactly this shape when
    // the quiet-hours email fallback fires.
    const { data: parkedSteps } = await db
      .from("ai_flow_run_steps")
      .select("result")
      .eq("run_id", recoveryRunId)
      .eq("step_index", 1)
      .single();
    const parkedResult = (parkedSteps as { result: Record<string, unknown> }).result;
    const { error: setErr } = await db
      .from("ai_flow_run_steps")
      .update({ result: { ...parkedResult, reason: "sms_quiet_hours_emailed" } })
      .eq("run_id", recoveryRunId)
      .eq("step_index", 1);
    expect(setErr).toBeNull();

    await cancelParkedRecoveryRun(flowId, recoveryRunId);

    const recoveryRun = await getRun(db, recoveryRunId);
    expect(recoveryRun.status).toBe("canceled");
    expect(recoveryRun.last_error).toContain("no longer exists");
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(0);
    const { data: keptRow, error: keptErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key,context")
      .eq("id", recoveryRunId)
      .single();
    expect(keptErr).toBeNull();
    expect((keptRow as { dedupe_key: string | null }).dedupe_key).toBe(
      `skipifbooked-recovery:${runId}:1`
    );
    expect(
      ((keptRow as { context: Record<string, unknown> }).context.vars as Record<string, unknown>)[
        SKIP_IF_BOOKED_RECOVERY_VAR
      ]
    ).toBe("1");

    const reapplyCode = await runRecoveryScript([
      "--flow-id",
      flowId,
      "--run-id",
      runId,
      "--step-index",
      "1",
      "--apply"
    ]);
    expect(reapplyCode).toBe(0);
    const { data: allRuns } = await db.from("ai_flow_runs").select("id").eq("flow_id", flowId);
    expect(allRuns).toHaveLength(2);
  });

  it("frees the claim when the parked step deferred on sms_quiet_hours with no email sent", async () => {
    const leadPhone = "+17805550132";
    const { flowId, runId, recoveryRunId } = await parkRecoveryRunForClaimTest(
      "SkipIfBooked Quiet Hours Frees Claim",
      leadPhone
    );
    // Quiet hours held the text and no email went out: a pre-send defer,
    // so the claim frees and a later re-apply can retry the step. The row
    // is set directly; the worker writes exactly this shape for a plain
    // quiet-hours defer.
    const { data: parkedSteps } = await db
      .from("ai_flow_run_steps")
      .select("result")
      .eq("run_id", recoveryRunId)
      .eq("step_index", 1)
      .single();
    const parkedResult = (parkedSteps as { result: Record<string, unknown> }).result;
    const { error: setErr } = await db
      .from("ai_flow_run_steps")
      .update({ result: { ...parkedResult, reason: "sms_quiet_hours" } })
      .eq("run_id", recoveryRunId)
      .eq("step_index", 1);
    expect(setErr).toBeNull();

    await cancelParkedRecoveryRun(flowId, recoveryRunId);

    const recoveryRun = await getRun(db, recoveryRunId);
    expect(recoveryRun.status).toBe("canceled");
    expect(recoveryRun.last_error).toContain("no longer exists");
    expect(fakeApp.telnyxSends.filter((s) => s.body.to === leadPhone)).toHaveLength(0);
    const { data: freedRow, error: freedErr } = await db
      .from("ai_flow_runs")
      .select("dedupe_key,context")
      .eq("id", recoveryRunId)
      .single();
    expect(freedErr).toBeNull();
    expect((freedRow as { dedupe_key: string | null }).dedupe_key).toBeNull();
    expect(
      ((freedRow as { context: Record<string, unknown> }).context.vars as Record<string, unknown>)[
        SKIP_IF_BOOKED_RECOVERY_VAR
      ]
    ).toBeUndefined();
  });
});
