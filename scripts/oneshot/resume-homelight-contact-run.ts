#!/usr/bin/env tsx
/**
 * Resume a FAILED AiFlow run whose current step is the HomeLight Contact
 * Details row open. Same row, same step. Status goes back to queued, and
 * last_error / error_retry_count / claimed_at / earliest_claim_at are cleared
 * so the worker retries that step only.
 *
 * Do not use requeue-failed-flow-run.ts for this. That inserts a fresh run
 * at step 0 and would redo the outreach.
 *
 * Run 9106ac0e (Ronald P H., referral 15525971, Oct 26 2026) is refused.
 * Amy already contacted him. Do not pass --apply for that run.
 *
 * Idempotent, dry-run by default, ledger-recorded on a successful write.
 *
 * Usage:
 *   npx tsx scripts/oneshot/resume-homelight-contact-run.ts --run-id <uuid|8 hex>
 *   npx tsx scripts/oneshot/resume-homelight-contact-run.ts --run-id <uuid> --apply
 *
 * Optional: --business-id <uuid> asserts the run belongs to that tenant.
 * Required env: NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL), SUPABASE_SERVICE_ROLE_KEY.
 * Exit codes: 0 dry-run / applied / nothing-to-do, 1 Supabase error, 2 bad arg or refused.
 */
import { pathToFileURL } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { flattenSteps } from "../../supabase/functions/_shared/ai_flows/branching";
import {
  classifyHomeLightContactResume,
  refusesHandledHomeLightRun,
  runIdBounds
} from "../../supabase/functions/_shared/ai_flows/homelight_contact_retry";
import type { FlowStep } from "../../supabase/functions/_shared/ai_flows/types";
import { recordOneshotApplied } from "./_ledger";

type Args = { apply: boolean; runId: string | null; businessId: string | null };

export function parseResumeHomelightArgs(argv: readonly string[]): Args {
  const args: Args = { apply: false, runId: null, businessId: null };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--apply") args.apply = true;
    else if (flag === "--run-id") args.runId = argv[++i] ?? null;
    else if (flag === "--business-id") args.businessId = argv[++i] ?? null;
    else throw new Error(`Unknown argument: ${flag}`);
  }
  return args;
}

function requireEnv(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) {
    console.error(`Missing required env: ${name}`);
    process.exit(2);
  }
  return value;
}

async function main(): Promise<void> {
  let args: Args;
  try {
    args = parseResumeHomelightArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  if (!args.runId) {
    console.error("Required: --run-id <uuid or 8 hex chars>");
    process.exit(2);
  }
  if (refusesHandledHomeLightRun(args.runId)) {
    console.error(
      "Run 9106ac0e (Ronald P H.) was already handled by Amy. Do not resume it."
    );
    process.exit(2);
  }
  const bounds = runIdBounds(args.runId);
  if (!bounds) {
    console.error("Run id must be a full uuid or the first 8 hex characters.");
    process.exit(2);
  }

  const supabaseUrl = requireEnv("NEXT_PUBLIC_SUPABASE_URL", process.env.SUPABASE_URL);
  const serviceKey = requireEnv("SUPABASE_SERVICE_ROLE_KEY");
  const db = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });

  let query = db
    .from("ai_flow_runs")
    .select(
      "id, flow_id, business_id, status, current_step, last_error, error_retry_count, revision"
    );
  if (bounds.eq) query = query.eq("id", bounds.eq);
  else query = query.gte("id", bounds.gte ?? "").lte("id", bounds.lte ?? "");
  if (args.businessId) query = query.eq("business_id", args.businessId);
  const { data, error } = await query.limit(5);
  if (error) {
    console.error(`Read failed: ${error.message}`);
    process.exit(1);
  }
  const runs = (data ?? []) as Array<{
    id: string;
    flow_id: string;
    business_id: string;
    status: string;
    current_step: number;
    last_error: string | null;
    error_retry_count: number | null;
    revision: number;
  }>;
  if (runs.length === 0) {
    console.error(`No run matched ${args.runId}.`);
    process.exit(2);
  }
  if (runs.length > 1) {
    console.error(`More than one run matched ${args.runId}: ${runs.map((run) => run.id).join(", ")}`);
    process.exit(2);
  }
  const run = runs[0];
  if (refusesHandledHomeLightRun(run.id)) {
    console.error(
      "Run 9106ac0e (Ronald P H.) was already handled by Amy. Do not resume it."
    );
    process.exit(2);
  }

  const { data: flow, error: flowErr } = await db
    .from("ai_flows")
    .select("id, definition")
    .eq("id", run.flow_id)
    .maybeSingle();
  if (flowErr) {
    console.error(`Flow read failed: ${flowErr.message}`);
    process.exit(1);
  }
  const definition = (flow as { definition?: { steps?: FlowStep[] } } | null)?.definition;
  const flat = flattenSteps(definition?.steps ?? []);
  const step = flat[run.current_step]?.step ?? null;
  const verdict = classifyHomeLightContactResume({ status: run.status, step });
  console.log(
    `${args.apply ? "APPLY" : "DRY RUN"} ${run.id} status=${run.status} step=${run.current_step} ` +
      `(${step?.id ?? "none"}): ${verdict.action} (${verdict.reason})`
  );
  if (verdict.action === "skip") return;
  if (verdict.action === "refuse") process.exit(2);
  if (!args.apply) {
    console.log("Pass --apply to queue this run again at the contact details step.");
    return;
  }

  const { data: updated, error: updateErr } = await db
    .from("ai_flow_runs")
    .update({
      status: "queued",
      last_error: null,
      error_retry_count: 0,
      claimed_at: null,
      earliest_claim_at: null
    })
    .eq("id", run.id)
    .eq("status", "failed")
    .eq("revision", run.revision)
    .eq("current_step", run.current_step)
    .select("id, status, current_step");
  if (updateErr) {
    console.error(`Update failed: ${updateErr.message}`);
    process.exit(1);
  }
  const rows = (updated ?? []) as Array<{ id: string }>;
  if (rows.length !== 1) {
    console.error("CAS miss: status, revision, or current_step changed underneath us.");
    process.exit(1);
  }
  console.log(`Queued ${run.id} again at step ${run.current_step}.`);
  await recordOneshotApplied(db, {
    scriptPath: process.argv[1] ?? "resume-homelight-contact-run.ts",
    businessId: run.business_id,
    details: {
      run_id: run.id,
      flow_id: run.flow_id,
      current_step: run.current_step,
      step_id: step?.id ?? null
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
