#!/usr/bin/env tsx
/**
 * Re-pace one BA Fitness drip queue through the same function the
 * dashboard route uses (`repaceFlowDrip`).
 *
 * The Weightloss Champion follow-up enrolled 99 people behind a step-2
 * hold, so their first sends sit after that hold. This rebuilds queued
 * step-0 slots from the next open window, one interval apart, and stamps
 * drip_slot_at. A follow-up hold and any run past step 0 are not loaded
 * into the rewrite.
 *
 * A second run is a no-op once every queued step-0 row has a marker inside
 * the queue cap (count times the interval, plus the same slack the pacer
 * uses). Merge does not apply it.
 *
 *   npx tsx scripts/oneshot/bafitness-repace-drip.ts --business <uuid> --flow <uuid>
 *   npx tsx scripts/oneshot/bafitness-repace-drip.ts --business <uuid> --flow <uuid> --apply
 */
import { pathToFileURL } from "node:url";
import {
  DRIP_ANCHOR_SLACK_MS,
  dripFloorMs,
  dripIntervalMs,
  isDripRepaceEligible,
  type DripWindow
} from "../../supabase/functions/_shared/ai_flows/drip_pacing.ts";

export type QueuedDripRun = {
  id: string;
  status: string;
  current_step: number;
  earliest_claim_at: string | null;
  context: Record<string, unknown> | null;
  created_at: string;
};

export type DripRepacePlan = {
  action: "repace" | "noop" | "refuse";
  reason: string;
  eligible: number;
  unmarked: number;
  stale: number;
  skipped: number;
  floorMs: number | null;
  firstSlotMs: number | null;
  lastSlotMs: number | null;
};

function markerMs(context: Record<string, unknown> | null): number | null {
  const slot = context?.drip_slot_at;
  if (typeof slot !== "string") return null;
  const ms = Date.parse(slot);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Decide whether this queue still needs a rebuild.
 *
 * Unmarked means a queued step-0 row that is not a follow-up hold and has
 * no drip_slot_at. Stale means a marker later than the floor plus
 * (eligible count times the interval) plus slack. Anything else is already
 * the shape re-pace would write, so calling it again would only slide the
 * slots forward.
 */
export function planQueuedDripRepace(args: {
  nowMs: number;
  intervalMinutes: unknown;
  window?: DripWindow | null;
  runs: readonly QueuedDripRun[];
}): DripRepacePlan {
  const intervalMs = dripIntervalMs(args.intervalMinutes);
  if (!intervalMs) {
    return {
      action: "refuse",
      reason: "flow has no drip interval",
      eligible: 0,
      unmarked: 0,
      stale: 0,
      skipped: args.runs.length,
      floorMs: null,
      firstSlotMs: null,
      lastSlotMs: null
    };
  }
  const eligible = args.runs.filter((row) => isDripRepaceEligible(row));
  const skipped = args.runs.length - eligible.length;
  const floorMs = dripFloorMs(args.nowMs, args.window ?? null);
  if (eligible.length === 0) {
    return {
      action: "noop",
      reason: "no queued step-0 drip runs",
      eligible: 0,
      unmarked: 0,
      stale: 0,
      skipped,
      floorMs,
      firstSlotMs: null,
      lastSlotMs: null
    };
  }
  const cap = floorMs + eligible.length * intervalMs + DRIP_ANCHOR_SLACK_MS;
  let unmarked = 0;
  let stale = 0;
  for (const row of eligible) {
    const marker = markerMs(row.context);
    if (marker === null) unmarked += 1;
    else if (marker > cap) stale += 1;
  }
  if (unmarked === 0 && stale === 0) {
    return {
      action: "noop",
      reason: "no unmarked or stale step-0 runs",
      eligible: eligible.length,
      unmarked,
      stale,
      skipped,
      floorMs,
      firstSlotMs: null,
      lastSlotMs: null
    };
  }
  return {
    action: "repace",
    reason: unmarked > 0 ? "unmarked step-0 runs" : "stale step-0 markers",
    eligible: eligible.length,
    unmarked,
    stale,
    skipped,
    floorMs,
    firstSlotMs: floorMs,
    lastSlotMs: floorMs + (eligible.length - 1) * intervalMs
  };
}

export function writtenSlotSpan(runs: readonly QueuedDripRun[]): {
  count: number;
  first: string | null;
  last: string | null;
} {
  const slots = runs
    .filter((row) => isDripRepaceEligible(row))
    .map((row) => markerMs(row.context))
    .filter((ms): ms is number => ms !== null)
    .sort((a, b) => a - b);
  if (slots.length === 0) return { count: 0, first: null, last: null };
  return {
    count: slots.length,
    first: new Date(slots[0]).toISOString(),
    last: new Date(slots[slots.length - 1]).toISOString()
  };
}

type FlowRow = {
  id: string;
  business_id: string;
  name: string;
  definition: {
    drip?: { intervalMinutes?: unknown };
    timeWindow?: DripWindow | null;
  } | null;
};

function iso(ms: number | null): string {
  return ms === null ? "none" : new Date(ms).toISOString();
}

export async function runQueuedDripRepace(args: {
  apply: boolean;
  businessId: string;
  flowId: string;
  nowMs: number;
  loadFlow: () => Promise<FlowRow | null>;
  loadRuns: () => Promise<QueuedDripRun[]>;
  repace: (input: { businessId: string; flowId: string }) => Promise<{ updated: number; skipped: number }>;
  record?: (details: Record<string, unknown>) => Promise<void>;
  log?: (line: string) => void;
}): Promise<{
  action: "repace" | "noop" | "refuse";
  updated: number;
  firstSlot: string | null;
  lastSlot: string | null;
}> {
  const log = args.log ?? ((line: string) => console.log(line));
  const flow = await args.loadFlow();
  if (!flow) {
    log("[oneshot] flow not found");
    return { action: "refuse", updated: 0, firstSlot: null, lastSlot: null };
  }
  if (flow.business_id !== args.businessId) {
    log("[oneshot] flow does not belong to this business");
    return { action: "refuse", updated: 0, firstSlot: null, lastSlot: null };
  }
  const runs = await args.loadRuns();
  const plan = planQueuedDripRepace({
    nowMs: args.nowMs,
    intervalMinutes: flow.definition?.drip?.intervalMinutes,
    window: flow.definition?.timeWindow ?? null,
    runs
  });
  log(
    `[oneshot] ${flow.name}: eligible ${plan.eligible}, unmarked ${plan.unmarked}, stale ${plan.stale}, skipped ${plan.skipped}`
  );
  if (plan.action === "refuse") {
    log(`[oneshot] refuse: ${plan.reason}`);
    return { action: "refuse", updated: 0, firstSlot: null, lastSlot: null };
  }
  if (plan.action === "noop") {
    log(`[oneshot] noop: ${plan.reason}`);
    return { action: "noop", updated: 0, firstSlot: null, lastSlot: null };
  }
  log(`[oneshot] first ${iso(plan.firstSlotMs)} last ${iso(plan.lastSlotMs)}`);
  if (!args.apply) {
    log("[oneshot] dry run. Re-run with --apply to write.");
    return { action: "repace", updated: 0, firstSlot: iso(plan.firstSlotMs), lastSlot: iso(plan.lastSlotMs) };
  }
  const result = await args.repace({ businessId: args.businessId, flowId: args.flowId });
  const span = writtenSlotSpan(await args.loadRuns());
  log(`[oneshot] wrote ${result.updated}, first ${span.first ?? "none"} last ${span.last ?? "none"}`);
  if (result.updated > 0) {
    await args.record?.({
      flowId: args.flowId,
      updated: result.updated,
      skipped: result.skipped,
      firstSlot: span.first,
      lastSlot: span.last
    });
  }
  return { action: "repace", updated: result.updated, firstSlot: span.first, lastSlot: span.last };
}

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { loadEnv } = await import("../../debug/_shared.ts");
  loadEnv();
  const businessId = argValue("--business") ?? process.env.BAFITNESS_BUSINESS_ID;
  const flowId = argValue("--flow") ?? process.env.BAFITNESS_DRIP_FLOW_ID;
  const uuid = /^[0-9a-f-]{36}$/i;
  if (!businessId || !uuid.test(businessId) || !flowId || !uuid.test(flowId)) {
    console.error("[oneshot] pass --business <uuid> and --flow <uuid>");
    process.exit(2);
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  if (!url || !key) {
    console.error("[oneshot] NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
    process.exit(2);
  }
  const { createClient } = await import("@supabase/supabase-js");
  const { repaceFlowDrip } = await import("../../src/lib/ai-flows/db.ts");
  const { recordOneshotApplied } = await import("./_ledger.ts");
  const db = createClient(url, key, { auth: { persistSession: false } });
  const PAGE = 200;

  const outcome = await runQueuedDripRepace({
    apply: process.argv.includes("--apply"),
    businessId,
    flowId,
    nowMs: Date.now(),
    loadFlow: async () => {
      const { data, error } = await db
        .from("ai_flows")
        .select("id, business_id, name, definition")
        .eq("id", flowId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return data as FlowRow | null;
    },
    loadRuns: async () => {
      const loaded: QueuedDripRun[] = [];
      for (let offset = 0; ; offset += PAGE) {
        const { data, error } = await db
          .from("ai_flow_runs")
          .select("id, status, current_step, earliest_claim_at, context, created_at")
          .eq("business_id", businessId)
          .eq("flow_id", flowId)
          .eq("status", "queued")
          .eq("current_step", 0)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(offset, offset + PAGE - 1);
        if (error) throw new Error(error.message);
        const batch = (data ?? []) as QueuedDripRun[];
        loaded.push(...batch);
        if (batch.length < PAGE) break;
      }
      return loaded;
    },
    repace: (input) => repaceFlowDrip(input, db as never),
    record: (details) =>
      recordOneshotApplied(db as never, {
        scriptPath: process.argv[1] ?? "bafitness-repace-drip.ts",
        businessId,
        details
      })
  });
  if (outcome.action === "refuse") process.exit(1);
}
