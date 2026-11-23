#!/usr/bin/env tsx
/**
 * One-shot: re-run the steps a flow skipped with `already_booked`, for named
 * contacts (or run ids) only.
 *
 * WHY THIS EXISTS. The booking precheck skips lead-facing sends to anyone
 * with an upcoming appointment. That is right for booking outreach, and
 * wrong for a send whose audience is already booked on purpose: BA Fitness
 * Black Friday sends to current clients were skipped because those clients
 * have coaching calls booked. The flow option `options.skipIfBooked: false`
 * stops future skips; this script recovers the sends that already skipped.
 *
 * HOW IT WORKS. For each named contact (or run id), it finds the flow's runs
 * whose steps were recorded skipped with `already_booked` and inserts ONE
 * new queued ai_flow_runs row per original run. The new run clones the
 * original run's context, stamps the recovery marker vars
 * (__skip_if_booked_recovery = "1", __skip_if_booked_recovery_steps =
 * "2,4"), and starts at step 0. The worker sends ONLY the listed steps and
 * records every other step skipped as recovery_not_included, so a
 * notify_owner or post-goal step the original run already fired is never
 * replayed. The recovery run executes through the NORMAL worker path, so
 * the flow's send window, quiet hours, opt-out / DNC / unsubscribe checks,
 * and sender number are all enforced at send time exactly as for any run.
 * The dry-run pre-screens SMS opt-out (sms_is_opted_out RPC) and DNC
 * (contacts.do_not_contact) and prints who would be held, so the admin sees
 * it before anything is created.
 *
 * RE-ENTRY. The insert goes straight into ai_flow_runs, never through an
 * enqueue function, so the re-entry block (options.allowReentry === false)
 * is never consulted. That bypass covers ONLY the named contacts, because
 * no other run is created. The script never changes the flow's options.
 *
 * IDEMPOTENCY. A second run sends nothing: an original run that already has
 * a recovery run (context vars carry __skip_if_booked_recovery_for) is
 * skipped, and a recovery run whose steps already sent has no
 * already_booked steps left to replay.
 *
 * SAFE BY REFUSAL: refuses when the flow id is missing or disabled, when
 * neither --contact nor --run-id is given, and when a named run id belongs
 * to another flow. Only finished runs (done/failed) are recovered, never a
 * queued or running run, and never a run the owner canceled. Dry-run is the
 * default; --apply writes. NEVER run against production; this is an
 * admin-only recovery path for a named flow and named contacts.
 *
 * Usage:
 *   set -a && source .env && set +a
 *   npx tsx scripts/oneshot/rerun-skipifbooked-skipped.ts --flow-id <uuid> --contact +15551234567 --contact jane@example.com
 *   npx tsx scripts/oneshot/rerun-skipifbooked-skipped.ts --flow-id <uuid> --run-id <uuid> --dry-run
 *   npx tsx scripts/oneshot/rerun-skipifbooked-skipped.ts --flow-id <uuid> --contact +15551234567 --apply
 *
 * Exit codes: 0 planned / applied / dry-run, 1 Supabase error, 2 refused
 * (bad env, missing flow, disabled flow, no selector, or no recoverable run).
 */
import { pathToFileURL } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { flattenSteps } from "../../supabase/functions/_shared/ai_flows/branching";
import type { FlowStep } from "../../supabase/functions/_shared/ai_flows/types";
import {
  SKIP_IF_BOOKED_RECOVERY_FOR_VAR,
  SKIP_IF_BOOKED_RECOVERY_VAR
} from "../../supabase/functions/_shared/ai_flows/skip_if_booked";
import {
  buildRecoveryRunInsert,
  describeRecoveryContact,
  describeRecoveryStep,
  planSkipIfBookedRecovery,
  type RecoverySourceRun,
  type RecoveryStepRow
} from "../../src/lib/ai-flows/skip-if-booked-recovery";
import { recordOneshotApplied } from "./_ledger";

/** Run states that mean the run is still doing (or about to do) the work. */
const ACTIVE_STATUSES = ["queued", "running", "awaiting_agent", "awaiting_reply", "awaiting_call", "awaiting_approval"];

function requireEnv(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback ?? "";
  if (!value) {
    console.error(`Missing ${name}`);
    process.exit(2);
  }
  return value;
}

function argValues(name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < process.argv.length; i += 1) {
    if (process.argv[i] === `--${name}` && process.argv[i + 1]) out.push(process.argv[i + 1]);
  }
  return out;
}

function argValue(name: string, fallback: string): string {
  const values = argValues(name);
  return values.length > 0 ? values[0] : fallback;
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const flowId = argValue("flow-id", "");
  const contacts = argValues("contact");
  const runIds = argValues("run-id");
  const limit = Number(argValue("limit", "200"));
  if (!flowId) {
    console.error("--flow-id <uuid> is required.");
    process.exit(2);
  }
  if (contacts.length === 0 && runIds.length === 0) {
    console.error("Give at least one --contact <phone|email|name> or --run-id <uuid>.");
    process.exit(2);
  }
  if (!Number.isFinite(limit) || limit < 1) {
    console.error("--limit must be a positive number");
    process.exit(2);
  }

  const db = createClient(
    requireEnv("NEXT_PUBLIC_SUPABASE_URL", process.env.SUPABASE_URL),
    requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
    { auth: { persistSession: false } }
  );

  const { data: flowRow, error: flowErr } = await db
    .from("ai_flows")
    .select("id,business_id,name,enabled,definition")
    .eq("id", flowId)
    .maybeSingle();
  if (flowErr) {
    console.error(`Flow read failed: ${flowErr.message}`);
    process.exit(1);
  }
  const flow = flowRow as {
    id: string;
    business_id: string;
    name: string;
    enabled: boolean;
    definition: { steps?: unknown[]; timeWindow?: Record<string, unknown> } | null;
  } | null;
  if (!flow) {
    console.error(`No flow with id ${flowId}.`);
    process.exit(2);
  }
  if (!flow.enabled) {
    console.error(`"${flow.name}" (${flow.id}) is DISABLED; enable it before recovering.`);
    process.exit(2);
  }
  const businessId = flow.business_id;

  const { data: bizRow } = await db
    .from("businesses")
    .select("phone")
    .eq("id", businessId)
    .maybeSingle();
  const senderNumber =
    (bizRow as { phone?: string | null } | null)?.phone ?? "(business sender number unreadable)";

  const { data: runRows, error: runsErr } = await db
    .from("ai_flow_runs")
    .select("id,flow_id,business_id,status,context")
    .eq("flow_id", flowId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (runsErr) {
    console.error(`Run read failed: ${runsErr.message}`);
    process.exit(1);
  }
  const allRuns = (runRows ?? []) as Array<RecoverySourceRun & { created_at?: string }>;
  if (allRuns.length >= limit) {
    console.log(`Warning: scanned the ${limit} most recent runs only; re-run with --limit to widen.`);
  }
  const activeRuns = allRuns.filter((r) => ACTIVE_STATUSES.includes(r.status));
  if (activeRuns.length > 0) {
    console.log(
      `Note: ${activeRuns.length} run(s) still ${activeRuns.map((r) => r.status).join(", ")}; those are never recovered while in flight.`
    );
  }
  // All runs go to the planner; it reports non-recoverable ones (still
  // queued, canceled) as skipped instead of silently ignoring them.
  const runs = allRuns;

  const alreadyRecoveredRunIds = new Set<string>();
  for (const r of allRuns) {
    const vars = (r.context as { vars?: Record<string, unknown> } | null)?.vars;
    const forId = vars?.[SKIP_IF_BOOKED_RECOVERY_FOR_VAR];
    if (vars?.[SKIP_IF_BOOKED_RECOVERY_VAR] === "1" && typeof forId === "string") {
      alreadyRecoveredRunIds.add(forId);
    }
  }

  const runIdsToScan = runs.map((r) => r.id);
  let stepRows: RecoveryStepRow[] = [];
  if (runIdsToScan.length > 0) {
    const { data: stepData, error: stepsErr } = await db
      .from("ai_flow_run_steps")
      .select("run_id,step_index,step_type,status,result")
      .in("run_id", runIdsToScan)
      .eq("status", "skipped");
    if (stepsErr) {
      console.error(`Step read failed: ${stepsErr.message}`);
      process.exit(1);
    }
    stepRows = (stepData ?? []) as RecoveryStepRow[];
  }
  const stepRowsByRunId = new Map<string, RecoveryStepRow[]>();
  for (const row of stepRows) {
    const list = stepRowsByRunId.get(row.run_id) ?? [];
    list.push(row);
    stepRowsByRunId.set(row.run_id, list);
  }

  const flatSteps = Array.isArray(flow.definition?.steps)
    ? flattenSteps(flow.definition.steps as FlowStep[])
    : [];
  const stepPreview = (_flowId: string, stepIndex: number, _stepType: string): string =>
    describeRecoveryStep((flatSteps[stepIndex]?.step ?? null) as Record<string, unknown> | null);

  const { plans, skipped, unmatchedSelectors } = planSkipIfBookedRecovery({
    flowId,
    runs,
    stepRowsByRunId,
    runIds,
    contacts,
    alreadyRecoveredRunIds,
    stepPreview
  });

  // Pre-screen: SMS opt-out and DNC, per plan contact. Advisory only, the
  // worker re-checks at send time; the dry-run prints who would be held.
  const blockedByRunId = new Map<string, string[]>();
  for (const plan of plans) {
    const blocked: string[] = [];
    const phone = plan.contact.phone;
    if (phone) {
      try {
        const { data: optedOut } = await db.rpc("sms_is_opted_out", {
          p_business_id: businessId,
          p_sender_e164: phone
        });
        if (optedOut === true) blocked.push("SMS opted out (STOP or owner spam)");
      } catch (e) {
        blocked.push(`SMS opt-out check failed (${e instanceof Error ? e.message : String(e)}); worker will fail closed at send`);
      }
      try {
        const { data: contactRows } = await db
          .from("contacts")
          .select("do_not_contact")
          .eq("business_id", businessId)
          .or(`customer_e164.eq.${phone},alias_e164s.cs.{${phone}}`)
          .limit(3);
        if ((contactRows as Array<{ do_not_contact?: boolean }> | null)?.some((r) => r.do_not_contact === true)) {
          blocked.push("do not contact flag is set");
        }
      } catch {
        // DNC read failure is advisory here; the worker enforces it at send.
      }
    }
    if (blocked.length > 0) blockedByRunId.set(plan.originalRunId, blocked);
  }

  console.log(`Flow "${flow.name}" (${flow.id}), business ${businessId}`);
  console.log(`Sender number for recovered sends: ${senderNumber} (the flow's usual sender; unchanged)`);
  const timeWindow = flow.definition?.timeWindow;
  if (timeWindow) {
    console.log(`Send window on the flow: ${JSON.stringify(timeWindow)}; the worker defers recovered sends outside it.`);
  } else {
    console.log("No send window on the flow; quiet hours still apply per step at send time.");
  }
  console.log("Email unsubscribe is checked by the worker at send time.");
  console.log("");

  if (unmatchedSelectors.length > 0) {
    console.log(`No run found for: ${unmatchedSelectors.join(", ")}`);
  }
  for (const s of skipped) {
    console.log(`Skipped run ${s.runId}: ${s.reason}.`);
  }
  if (plans.length === 0) {
    console.log("Nothing to recover.");
    if (skipped.length === 0 && unmatchedSelectors.length === 0) process.exit(2);
    return;
  }
  for (const plan of plans) {
    console.log(`Contact ${describeRecoveryContact(plan.contact)} (original run ${plan.originalRunId}):`);
    for (const step of plan.steps) {
      console.log(`  step ${step.index}: ${step.preview}`);
    }
    const blocked = blockedByRunId.get(plan.originalRunId);
    if (blocked) {
      console.log(`  HELD at send time by the worker: ${blocked.join("; ")}`);
    }
  }

  if (!apply) {
    console.log("\n[dry-run] Nothing written. Re-run with --apply to create the recovery runs.");
    return;
  }

  const created: string[] = [];
  for (const plan of plans) {
    const original = runs.find((r) => r.id === plan.originalRunId);
    if (!original) continue;
    const insert = buildRecoveryRunInsert(plan, original);
    const { data: createdRows, error: insErr } = await db
      .from("ai_flow_runs")
      .insert(insert)
      .select("id");
    if (insErr || (createdRows ?? []).length !== 1) {
      console.error(`Insert failed for original run ${plan.originalRunId}: ${insErr?.message ?? "no row returned"}`);
      process.exit(1);
    }
    created.push((createdRows as Array<{ id: string }>)[0].id);
    console.log(`Created recovery run ${(createdRows as Array<{ id: string }>)[0].id} for original run ${plan.originalRunId}.`);
  }
  await recordOneshotApplied(db, {
    scriptPath: process.argv[1] ?? "rerun-skipifbooked-skipped.ts",
    businessId,
    details: {
      flow_id: flowId,
      flow_name: flow.name,
      created_runs: created,
      original_runs: plans.map((p) => p.originalRunId),
      skipped,
      unmatched_selectors: unmatchedSelectors
    }
  });
  console.log(`\nCreated ${created.length} recovery run(s). The worker claims them within a minute.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
