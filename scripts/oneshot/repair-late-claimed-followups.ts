#!/usr/bin/env tsx
/**
 * Repair runs a late "1" closed AFTER the AI follow-up ladder had already
 * started.
 *
 * Fingerprint (all of it, or the run is left alone):
 *
 *   - routing.late_claimed is true and the run is done
 *   - actions_taken records "handed back to the owner", then "placed an AI
 *     call", then "lead claimed late by <name>", in that order
 *   - a sleep step AFTER the route step is still pending (the ladder was
 *     parked on the next wait when the claim marked the run done)
 *
 * That order is what separates this from a real late claim. A teammate who
 * replied "1" just after the offer window has "lead claimed late" with no AI
 * call between the owner hand-back and the claim. Those rows are printed and
 * skipped.
 *
 * Resume point is that pending sleep, not the route step and not week 1.
 * The sleep planner no-ops when `__slept_<stepId>` is already set (it stamps
 * the marker before parking), so the repair deletes THAT marker. The worker
 * then waits the step's full minutes from the moment it next runs. Earlier
 * week markers stay, so those calls are not repeated.
 *
 * Contact ownership is cleared first, and only while it still names the
 * claimer. A contact owned by someone else now is skipped. See
 * repair-misclaimed-lead-followups.ts for why a requeue with the owner still
 * set closes again immediately.
 *
 * Idempotent: a repaired run leaves status done, and the marker in
 * actions_taken refuses a second pass. Dry-run by default. No customer PII
 * in this file.
 *
 * Usage:
 *   npx tsx scripts/oneshot/repair-late-claimed-followups.ts
 *   npx tsx scripts/oneshot/repair-late-claimed-followups.ts --business <uuid>
 *   npx tsx scripts/oneshot/repair-late-claimed-followups.ts --run <uuid>
 *   npx tsx scripts/oneshot/repair-late-claimed-followups.ts --since 2026-08-01
 *   npx tsx scripts/oneshot/repair-late-claimed-followups.ts --apply
 */
import { pathToFileURL } from "node:url";
import { loadEnv } from "../../debug/_shared.ts";
import { flattenSteps, withResumeMarkerVar } from "../../supabase/functions/_shared/ai_flows/branching.ts";
import { ownershipLeadPhone } from "../../supabase/functions/_shared/ai_flows/claim_owner_gate.ts";
import { isE164, normalizeNanpToE164 } from "../../supabase/functions/_shared/ai_flows/engine.ts";
import type { FlowStep } from "../../supabase/functions/_shared/ai_flows/types.ts";

/** Same prefix the sleep planner stamps before it parks. See steps.ts. */
export function sleepReentryMarker(stepId: string): string {
  return `__slept_${stepId}`;
}

export const REPAIR_MARKER =
  "weekly follow-up resumed: the late claim arrived after AI calls had already started " +
  "(repair-late-claimed-followups.ts)";

const HANDED_BACK = "handed back to the owner";
const PLACED_CALL = "placed an AI call";
const LATE_CLAIM = "lead claimed late by ";

export type RunStepRow = {
  step_index: number;
  step_type: string;
  status: string;
};

export type FlatStepRef = { id: string; type: string };

export type LateClaimRepairDecision =
  | { repair: false; reason: string }
  | { repair: true; claimerName: string; resumeIndex: number; resumeStepId: string };

/**
 * Decide whether this done run is an interrupted post-fallback ladder.
 * Pure: the caller supplies the step rows and the live flattened definition.
 */
export function classifyLateClaimRepair(args: {
  actions: string;
  lateClaimed: boolean;
  routeStepIndex: number;
  steps: readonly RunStepRow[];
  flat: readonly FlatStepRef[];
}): LateClaimRepairDecision {
  const { actions, lateClaimed, routeStepIndex, steps, flat } = args;
  if (!lateClaimed) return { repair: false, reason: "not marked late_claimed" };
  if (actions.includes(REPAIR_MARKER)) return { repair: false, reason: "already repaired" };
  const handedAt = actions.indexOf(HANDED_BACK);
  const callAt = handedAt < 0 ? -1 : actions.indexOf(PLACED_CALL, handedAt + HANDED_BACK.length);
  const lateAt = callAt < 0 ? -1 : actions.indexOf(LATE_CLAIM, callAt + PLACED_CALL.length);
  if (handedAt < 0 || callAt < 0 || lateAt < 0) {
    return {
      repair: false,
      reason: "actions are not hand-back, then an AI call, then a late claim"
    };
  }
  const claimerName = actions.slice(lateAt + LATE_CLAIM.length).split(";")[0]?.trim() ?? "";
  if (!claimerName) return { repair: false, reason: "late-claim clause names nobody" };

  const pending = steps
    .filter(
      (s) => s.status === "pending" && s.step_type === "sleep" && s.step_index > routeStepIndex
    )
    .sort((a, b) => a.step_index - b.step_index);
  const sleep = pending[0];
  if (!sleep) {
    return { repair: false, reason: "no pending sleep after the route step" };
  }
  const flatStep = flat[sleep.step_index];
  if (!flatStep || flatStep.type !== "sleep" || !flatStep.id) {
    return {
      repair: false,
      reason: `pending sleep at index ${sleep.step_index} is not a sleep in the live definition`
    };
  }
  return {
    repair: true,
    claimerName,
    resumeIndex: sleep.step_index,
    resumeStepId: flatStep.id
  };
}

const LATE_CLAIM_CLAUSE = /(?:; )?lead claimed late by [^;]+/;

/**
 * Clear the false claim and point the resume marker at the interrupted
 * sleep. Deletes only that sleep's re-entry marker so the wait arms again.
 */
export function buildRepairedContext(
  context: Record<string, unknown>,
  resumeStepId: string
): Record<string, unknown> {
  const varsIn = (context.vars ?? {}) as Record<string, unknown>;
  const routing = { ...((context.routing ?? {}) as Record<string, unknown>) };
  delete routing.claimed_by;
  delete routing.claimed_name;
  delete routing.claimed_at_ms;
  delete routing.claim_timeframe;
  delete routing.late_claimed;
  delete routing.late_claim;
  delete routing.last_event;
  delete routing.reply_from;

  const actions = typeof varsIn.actions_taken === "string" ? varsIn.actions_taken : "";
  let cleaned = actions.replace(LATE_CLAIM_CLAUSE, "").replace(/^; /, "");
  if (!cleaned.includes(REPAIR_MARKER)) cleaned += `; ${REPAIR_MARKER}`;

  const vars: Record<string, unknown> = {
    ...varsIn,
    actions_taken: cleaned,
    claimed_agent: "none",
    claimed_agent_phone: "none",
    claimed_agent_eta_minutes: "0"
  };
  delete vars[sleepReentryMarker(resumeStepId)];

  return withResumeMarkerVar({ ...context, routing, vars }, resumeStepId);
}

type RunRow = {
  id: string;
  business_id: string;
  flow_id: string;
  status: string;
  current_step: number;
  revision: number;
  updated_at: string;
  context: Record<string, unknown> | null;
};

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  loadEnv();
  const apply = process.argv.includes("--apply");
  const businessId = argValue("--business") ?? null;
  const runId = argValue("--run") ?? null;
  const since = argValue("--since") ?? "2026-08-01T00:00:00.000Z";

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!url || !key) {
    console.error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY required in .env");
    process.exit(2);
  }

  const { createClient } = await import("@supabase/supabase-js");
  const { recordOneshotApplied } = await import("./_ledger.ts");
  const db = createClient(url, key, { auth: { persistSession: false } });

  const PAGE = 500;
  const rows: RunRow[] = [];
  for (let from = 0; ; from += PAGE) {
    let query = db
      .from("ai_flow_runs")
      .select("id, business_id, flow_id, status, current_step, revision, updated_at, context")
      .eq("status", "done")
      .filter("context->routing->>late_claimed", "eq", "true")
      .gte("updated_at", since)
      .order("updated_at", { ascending: true })
      .range(from, from + PAGE - 1);
    if (businessId) query = query.eq("business_id", businessId);
    if (runId) query = query.eq("id", runId);
    const { data, error } = await query;
    if (error) {
      console.error(`read ai_flow_runs: ${error.message}`);
      process.exit(1);
    }
    const batch = (data ?? []) as RunRow[];
    rows.push(...batch);
    if (batch.length < PAGE) break;
  }

  console.log(
    `${apply ? "APPLY" : "DRY RUN"}: ${rows.length} done late-claimed run(s) since ${since.slice(0, 10)}`
  );

  const flatCache = new Map<string, FlatStepRef[]>();
  async function flatFor(flowId: string): Promise<FlatStepRef[]> {
    const cached = flatCache.get(flowId);
    if (cached) return cached;
    const { data, error } = await db.from("ai_flows").select("definition").eq("id", flowId).maybeSingle();
    if (error) throw new Error(`read flow ${flowId}: ${error.message}`);
    const definition = (data as { definition?: { steps?: unknown } } | null)?.definition;
    const steps = Array.isArray(definition?.steps) ? (definition.steps as FlowStep[]) : [];
    const flat = flattenSteps(steps).map((e) => ({ id: e.step.id, type: e.step.type }));
    flatCache.set(flowId, flat);
    return flat;
  }

  let repaired = 0;
  let skipped = 0;
  let ownersCleared = 0;
  const touched: Record<string, unknown>[] = [];

  for (const run of rows) {
    const context = run.context ?? {};
    const vars = (context.vars ?? {}) as Record<string, unknown>;
    const routing = (context.routing ?? {}) as Record<string, unknown>;
    const actions = typeof vars.actions_taken === "string" ? vars.actions_taken : "";
    const leadName = typeof vars.lead_name === "string" && vars.lead_name ? vars.lead_name : "(unnamed lead)";
    const label = `${run.id}  (${run.updated_at.slice(0, 10)}, ${leadName})`;
    const routeStepIndex = typeof routing.route_step_index === "number" ? routing.route_step_index : -1;

    const { data: stepRows, error: stepErr } = await db
      .from("ai_flow_run_steps")
      .select("step_index, step_type, status")
      .eq("run_id", run.id);
    if (stepErr) {
      console.log(`  SKIP ${label}: step read failed: ${stepErr.message}`);
      skipped++;
      continue;
    }

    let flat: FlatStepRef[];
    try {
      flat = await flatFor(run.flow_id);
    } catch (e) {
      console.log(`  SKIP ${label}: ${e instanceof Error ? e.message : String(e)}`);
      skipped++;
      continue;
    }

    const decision = classifyLateClaimRepair({
      actions,
      lateClaimed: routing.late_claimed === true,
      routeStepIndex,
      steps: (stepRows ?? []) as RunStepRow[],
      flat
    });
    if (!decision.repair) {
      console.log(`  skip ${label}: ${decision.reason}`);
      skipped++;
      continue;
    }

    const claimedBy = typeof routing.claimed_by === "string" ? routing.claimed_by : "";
    const rawLeadPhone = typeof vars.lead_phone === "string" ? vars.lead_phone.trim() : "";
    const triggerFrom =
      typeof (context.trigger as { from?: unknown } | undefined)?.from === "string"
        ? ((context.trigger as { from: string }).from ?? "").trim()
        : "";
    const leadPhone =
      ownershipLeadPhone(
        Object.prototype.hasOwnProperty.call(vars, "lead_phone"),
        rawLeadPhone ? (isE164(rawLeadPhone) ? rawLeadPhone : normalizeNanpToE164(rawLeadPhone)) : null,
        triggerFrom && isE164(triggerFrom) ? triggerFrom : null
      ) ?? "";

    console.log(
      `  ${label}\n` +
        `      late claim by ${decision.claimerName}, resuming at step ${decision.resumeIndex} ` +
        `("${decision.resumeStepId}"), which re-arms that sleep`
    );

    if (!leadPhone || !claimedBy) {
      console.log(`      SKIPPED: no lead phone or claimer phone, so ownership cannot be checked`);
      skipped++;
      continue;
    }

    const ownedPredicate = `customer_e164.eq.${leadPhone},alias_e164s.cs.{${leadPhone}}`;
    const { data: contactRow, error: contactErr } = await db
      .from("contacts")
      .select("id, owner_employee_id")
      .eq("business_id", run.business_id)
      .or(ownedPredicate)
      .maybeSingle();
    if (contactErr) {
      console.log(`      SKIPPED: contact read failed: ${contactErr.message}`);
      skipped++;
      continue;
    }
    const contact = contactRow as { id?: string; owner_employee_id?: string | null } | null;
    const { data: memberRow, error: memberErr } = await db
      .from("ai_flow_team_members")
      .select("id, name")
      .eq("business_id", run.business_id)
      .eq("phone_e164", claimedBy)
      .maybeSingle();
    if (memberErr) {
      console.log(`      SKIPPED: roster read failed: ${memberErr.message}`);
      skipped++;
      continue;
    }
    const member = memberRow as { id?: string; name?: string } | null;
    const ownerId = contact?.owner_employee_id ?? null;
    if (ownerId && (!member?.id || ownerId !== member.id)) {
      console.log(
        `      SKIPPED: contact owner is not ${decision.claimerName}, so this claim is not the current owner`
      );
      skipped++;
      continue;
    }

    const nextContext = buildRepairedContext(context, decision.resumeStepId);
    touched.push({
      run_id: run.id,
      business_id: run.business_id,
      lead_name: leadName,
      claimed_as: decision.claimerName,
      resume_step: decision.resumeIndex,
      resume_step_id: decision.resumeStepId,
      clear_owner: Boolean(ownerId)
    });

    if (!apply) {
      console.log(
        ownerId
          ? `      would clear contact owner (${decision.claimerName}) and requeue`
          : `      contact has no owner; would requeue`
      );
      continue;
    }

    if (ownerId && contact?.id && member?.id) {
      const { error: wipeErr } = await db
        .from("contacts")
        .update({ owner_employee_id: null, updated_at: new Date().toISOString() })
        .eq("business_id", run.business_id)
        .eq("id", contact.id)
        .eq("owner_employee_id", member.id);
      if (wipeErr) {
        console.log(`      SKIPPED: contact owner clear failed: ${wipeErr.message}`);
        skipped++;
        continue;
      }
      const { data: after, error: afterErr } = await db
        .from("contacts")
        .select("owner_employee_id")
        .eq("id", contact.id)
        .maybeSingle();
      if (afterErr || (after as { owner_employee_id?: string | null } | null)?.owner_employee_id) {
        console.log(`      SKIPPED: contact owner still set after the clear`);
        skipped++;
        continue;
      }
      ownersCleared++;
      console.log(`      cleared contact owner (${decision.claimerName})`);
    }

    const { data: updated, error: updateErr } = await db
      .from("ai_flow_runs")
      .update({
        status: "queued",
        current_step: decision.resumeIndex,
        awaiting_agent_e164: null,
        respond_by_at: null,
        earliest_claim_at: null,
        last_error: null,
        error_retry_count: 0,
        context: nextContext,
        updated_at: new Date().toISOString()
      })
      .eq("id", run.id)
      .eq("revision", run.revision)
      .eq("status", "done")
      .select("id");
    if (updateErr) {
      console.error(`      update failed: ${updateErr.message}`);
      continue;
    }
    if ((updated ?? []).length === 0) {
      console.error(`      update matched no rows (run changed underneath us); left alone`);
      continue;
    }
    repaired++;
    console.log(`      requeued at step ${decision.resumeIndex}`);
  }

  console.log(
    `\n${apply ? `Restarted ${repaired} run(s), cleared ${ownersCleared} contact owner(s)` : `Would restart ${touched.length} run(s)`}` +
      `, ${skipped} skipped.`
  );
  if (!apply) {
    console.log("Re-run with --apply to land it.");
  } else if (repaired > 0) {
    const businesses = [...new Set(touched.map((t) => String(t.business_id)))];
    for (const id of businesses) {
      await recordOneshotApplied(db, {
        scriptPath: process.argv[1] ?? "repair-late-claimed-followups.ts",
        businessId: id,
        details: {
          repaired,
          skipped,
          owners_cleared: ownersCleared,
          runs: touched.filter((t) => t.business_id === id)
        }
      });
    }
  }
  process.exit(0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
