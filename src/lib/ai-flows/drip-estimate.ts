/**
 * Read a flow's queued drip and project when the first and last sends go out.
 *
 * The projection is `estimateDripQueue` in the shared pacer. The first send
 * is the earliest queued step-0 slot. The last send is the latest slot
 * already assigned (an import release speed can be shorter than the flow
 * interval), snapped into the flow's send window. Callers (the flow page,
 * lead import, tag edits, get_flow) render that with the owner's locale.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { getBusinessTimezone } from "@/lib/db/businesses";
import { getAiFlow, listAiFlows, type AiFlowRow } from "@/lib/ai-flows/db";
import {
  dripIntervalMs,
  estimateDripQueue,
  readDripAnchor,
  type DripWindow
} from "../../../supabase/functions/_shared/ai_flows/drip_pacing";
import type { DripQueueView } from "@/lib/ai-flows/drip-queue-phrase";

type Db = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

type LoadOpts = {
  nowMs?: number;
  client?: Db;
  /** Pass null when the business has no timezone, so the lookup is skipped. */
  businessTimeZone?: string | null;
};

type TriggerSlice = {
  channel?: string;
  tag?: string;
  change?: string;
};

type DefinitionSlice = {
  drip?: { intervalMinutes?: unknown };
  timeWindow?: DripWindow;
  trigger?: TriggerSlice;
  triggers?: TriggerSlice[];
};

export type { DripQueueView };

function usableTimeZone(zone: string | null | undefined): string | null {
  if (!zone || !zone.trim()) return null;
  const trimmed = zone.trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return trimmed;
  } catch {
    return null;
  }
}

function displayZone(windowZone: string | undefined, businessZone: string | null): string {
  return usableTimeZone(windowZone) ?? usableTimeZone(businessZone) ?? "UTC";
}

async function storedBusinessZone(
  businessId: string,
  db: Db,
  passed: string | null | undefined
): Promise<string | null> {
  if (passed !== undefined) return passed;
  return getBusinessTimezone(businessId, db);
}

function triggersOf(definition: DefinitionSlice): TriggerSlice[] {
  return [definition.trigger, ...(definition.triggers ?? [])].filter(
    (trigger): trigger is TriggerSlice => trigger !== undefined
  );
}

/** A tag add enrolls this drip flow when a tag_changed trigger watches that tag. */
function flowAcceptsAddedTag(definition: DefinitionSlice, tag: string): boolean {
  if (dripIntervalMs(definition.drip?.intervalMinutes) === null) return false;
  const wanted = tag.trim().toLowerCase();
  return triggersOf(definition).some((trigger) => {
    if (trigger.channel !== "tag_changed") return false;
    if (trigger.change === "removed") return false;
    if (typeof trigger.tag === "string" && trigger.tag.trim().toLowerCase() !== wanted) {
      return false;
    }
    return true;
  });
}

function flowIsWebhookDrip(definition: DefinitionSlice): boolean {
  if (dripIntervalMs(definition.drip?.intervalMinutes) === null) return false;
  return triggersOf(definition).some((trigger) => trigger.channel === "webhook");
}

/**
 * One flow's queue, or null when the flow does not drip or nothing is queued.
 * An anchor read failure returns null so the page that already saved the
 * import or the tag still answers.
 */
export async function dripQueueForFlow(
  businessId: string,
  flow: { id: string; name: string; definition: DefinitionSlice },
  opts: LoadOpts = {}
): Promise<DripQueueView | null> {
  const intervalMs = dripIntervalMs(flow.definition.drip?.intervalMinutes);
  if (!intervalMs) return null;
  const db = opts.client ?? (await createSupabaseServiceClient());
  let anchor;
  try {
    anchor = await readDripAnchor(db, flow.id, businessId);
  } catch (err) {
    console.error("dripQueueForFlow", err);
    return null;
  }
  const nowMs = opts.nowMs ?? Date.now();
  const projected = estimateDripQueue({
    nowMs,
    intervalMs,
    queuedCount: anchor.queuedCount,
    earliestSlotMs: anchor.firstSlotMs,
    latestSlotMs: anchor.anchorMs,
    window: flow.definition.timeWindow ?? null
  });
  if (!projected) return null;
  const businessZone = await storedBusinessZone(businessId, db, opts.businessTimeZone);
  return {
    flowId: flow.id,
    flowName: flow.name,
    queuedCount: projected.queuedCount,
    firstSendAt: new Date(projected.firstSendMs).toISOString(),
    lastSendAt: new Date(projected.lastSendMs).toISOString(),
    timeZone: displayZone(flow.definition.timeWindow?.timezone, businessZone),
    estimatedAt: new Date(nowMs).toISOString()
  };
}

async function viewsFor(
  businessId: string,
  flows: AiFlowRow[],
  opts: LoadOpts,
  db: Db
): Promise<DripQueueView[]> {
  const businessZone = await storedBusinessZone(businessId, db, opts.businessTimeZone);
  const out: DripQueueView[] = [];
  for (const flow of flows) {
    const view = await dripQueueForFlow(businessId, flow, {
      nowMs: opts.nowMs,
      client: db,
      businessTimeZone: businessZone
    });
    if (view) out.push(view);
  }
  return out;
}

/**
 * Queues for enabled drip flows a tag add can start. One flow is listed
 * once even when several of the new tags match it.
 */
export async function dripQueuesForAddedTags(
  businessId: string,
  tags: string[],
  opts: LoadOpts = {}
): Promise<DripQueueView[]> {
  const wanted = tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0);
  if (wanted.length === 0) return [];
  try {
    const db = opts.client ?? (await createSupabaseServiceClient());
    const flows = await listAiFlows(businessId, db);
    const matched: AiFlowRow[] = [];
    for (const flow of flows) {
      if (!flow.enabled) continue;
      if (!wanted.some((tag) => flowAcceptsAddedTag(flow.definition, tag))) continue;
      matched.push(flow);
    }
    return await viewsFor(businessId, matched, opts, db);
  } catch (err) {
    console.error("dripQueuesForAddedTags", err);
    return [];
  }
}

/**
 * After a lead import: the target flow when one was chosen, otherwise every
 * enabled webhook drip flow that still has a queue.
 */
async function queuesForNamedImport(
  businessId: string,
  flowId: string,
  opts: LoadOpts,
  db: Db
): Promise<DripQueueView[]> {
  const flow = await getAiFlow(businessId, flowId, db);
  if (flow === null) return [];
  if (flow.enabled !== true) return [];
  return viewsFor(businessId, [flow], opts, db);
}

async function queuesForWebhookImport(
  businessId: string,
  opts: LoadOpts,
  db: Db
): Promise<DripQueueView[]> {
  const flows = await listAiFlows(businessId, db);
  const matched = flows.filter((flow) => flow.enabled && flowIsWebhookDrip(flow.definition));
  return viewsFor(businessId, matched, opts, db);
}

export async function dripQueuesAfterImport(
  businessId: string,
  flowId: string | undefined,
  opts: LoadOpts = {}
): Promise<DripQueueView[]> {
  try {
    const db = opts.client ?? (await createSupabaseServiceClient());
    return typeof flowId === "string"
      ? await queuesForNamedImport(businessId, flowId, opts, db)
      : await queuesForWebhookImport(businessId, opts, db);
  } catch (err) {
    console.error("dripQueuesAfterImport", err);
    return [];
  }
}
