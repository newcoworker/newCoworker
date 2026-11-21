/**
 * Daily per-tenant contradiction scan.
 *
 * Sources, in the order the detector reads them: identity_md, soul_md,
 * memory_md, active memory facts, every flow's outbound step text
 * (SMS/WhatsApp/comment/email bodies and subjects), and the last 14 days
 * of outbound SMS and email. A fact that disagrees across any two of
 * those becomes one knowledge_conflicts row, the owner gets one alert
 * for it, and the vault re-syncs so the customer-facing coworker holds
 * off quoting it until the owner settles it.
 *
 * Dedupe is by pairwise value agreement (see store.findMatchingConflict):
 * a still-open conflict is never re-asked, and a settled one is never
 * re-created for the same values. An alert that never landed (the
 * dispatch or the alert stamp threw) is retried on the next scan, and
 * the vault re-syncs as soon as a conflict is stored, so a failure
 * later in the run cannot leave the vault quoting a disputed value.
 * Per-tenant failures are collected and the sweep continues, a dead
 * tenant must not silence the fleet.
 *
 * Only live tenants are scanned (businesses.status = 'online').
 * Offline, high-load, and wiped businesses get no alerts and no vault
 * sync.
 *
 * Outbound messages are residency-moved tables (sms_outbound_log,
 * email_log): a vps tenant reads them from the box, everyone else from
 * central, the same branch getNotifications uses.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { getBusinessConfig } from "@/lib/db/configs";
import { listBusinesses, type BusinessRow } from "@/lib/db/businesses";
import { listActiveFactsForBusiness } from "@/lib/memory/graph-db";
import { listAiFlows, type AiFlowRow } from "@/lib/ai-flows/db";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { isVpsReadMode, readMovedRows } from "@/lib/residency/read";
import { scheduleVaultSync } from "@/lib/vps/schedule-vault-sync";
import { logger } from "@/lib/logger";
import { detectConflicts, conflictQuestion, factValuesAgree, type ConflictSource, type DetectedConflict } from "./detect";
import { extractFacts } from "./extract";
import {
  conflictNeedsValueUpdate,
  findMatchingConflict,
  insertConflict,
  listResolvedConflicts,
  markConflictAlerted,
  updateConflictValues,
  type KnowledgeConflictRow
} from "./store";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Outbound window: only recent sends can still mislead the next customer. */
const OUTBOUND_WINDOW_DAYS = 14;

/** Per-table page cap: the window is short, this is a guard, not a filter. */
const OUTBOUND_LIMIT = 200;

type OutboundSmsRow = { id: string; body: string; created_at: string };
type OutboundEmailRow = {
  id: string;
  subject: string | null;
  body_preview: string | null;
  created_at: string;
};

export type RecentOutbound = { sms: OutboundSmsRow[]; email: OutboundEmailRow[] };

type ListOutboundDeps = {
  client?: SupabaseClient;
  /** Injectable mode check (tests); production reads the residency mode. */
  isVpsMode?: (businessId: string) => Promise<boolean>;
  /** Injectable box read (tests); production reads the tenant's box. */
  readMoved?: typeof readMovedRows;
};

/**
 * Recent outbound SMS and email for one tenant. Central tenants read
 * central; vps tenants read the box, where the rows live after the purge.
 * A box read failure surfaces loudly: falling back to central would
 * quietly scan a 72-hour stub as if it were the full 14 days.
 */
export async function listRecentOutboundMessages(
  businessId: string,
  sinceIso: string,
  deps: ListOutboundDeps = {}
): Promise<RecentOutbound> {
  /* c8 ignore start -- production default; tests inject isVpsMode */
  const isVps =
    deps.isVpsMode ??
    (async (bid: string) => {
      const db = await createSupabaseServiceClient();
      return isVpsReadMode(bid, db);
    });
  const readBox = deps.readMoved ?? readMovedRows;
  /* c8 ignore stop */
  const vpsMode = await isVps(businessId);
  if (vpsMode) {
    const [sms, email] = await Promise.all([
      readBox<OutboundSmsRow>(businessId, {
        table: "sms_outbound_log",
        columns: ["id", "body", "created_at"],
        filters: [
          { column: "business_id", op: "eq", value: businessId },
          { column: "created_at", op: "gte", value: sinceIso }
        ],
        order: [{ column: "created_at", ascending: false }],
        limit: OUTBOUND_LIMIT
      }),
      readBox<OutboundEmailRow>(businessId, {
        table: "email_log",
        columns: ["id", "subject", "body_preview", "created_at"],
        filters: [
          { column: "business_id", op: "eq", value: businessId },
          { column: "direction", op: "eq", value: "outbound" },
          { column: "created_at", op: "gte", value: sinceIso }
        ],
        order: [{ column: "created_at", ascending: false }],
        limit: OUTBOUND_LIMIT
      })
    ]);
    return { sms, email };
  }
  /* c8 ignore next -- production default; tests inject a client */
  const db = deps.client ?? (await createSupabaseServiceClient());
  return readCentralOutbound(db, businessId, sinceIso);
}

/** The two central reads, kept in their own function so the routing above stays readable. */
async function readCentralOutbound(
  db: SupabaseClient,
  businessId: string,
  sinceIso: string
): Promise<RecentOutbound> {
  // residency: routed - listRecentOutboundMessages sends vps tenants to
  // readMovedRows and only central tenants reach this function, where
  // central is the complete copy. A vps tenant never reads central here.
  const [smsRes, emailRes] = await Promise.all([
    db
      .from("sms_outbound_log")
      .select("id, body, created_at")
      .eq("business_id", businessId)
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: false })
      .limit(OUTBOUND_LIMIT),
    db
      .from("email_log")
      .select("id, subject, body_preview, created_at")
      .eq("business_id", businessId)
      .eq("direction", "outbound")
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: false })
      .limit(OUTBOUND_LIMIT)
  ]);
  if (smsRes.error) throw new Error(`listRecentOutboundMessages(sms): ${smsRes.error.message}`);
  if (emailRes.error) throw new Error(`listRecentOutboundMessages(email): ${emailRes.error.message}`);
  return {
    sms: (smsRes.data ?? []) as OutboundSmsRow[],
    email: (emailRes.data ?? []) as OutboundEmailRow[]
  };
}

/** One outbound text field of one flow step, for the detector. */
export type FlowStepText = {
  stepId: string;
  stepType: string;
  field: "body" | "subject";
  text: string;
};

/**
 * The customer-visible text of a flow definition: send_sms, send_whatsapp,
 * reply_to_comment bodies and send_email subjects and bodies. Anything
 * else in a step (recipients, windows, vars) cannot state a price.
 */
export function collectFlowStepTexts(definition: unknown): FlowStepText[] {
  if (!definition || typeof definition !== "object") return [];
  const steps = (definition as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return [];
  const texts: FlowStepText[] = [];
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    const record = step as Record<string, unknown>;
    const stepId = typeof record.id === "string" ? record.id : null;
    const stepType = typeof record.type === "string" ? record.type : null;
    if (!stepId || !stepType) continue;
    for (const field of ["subject", "body"] as const) {
      const value = record[field];
      if (typeof value === "string" && value.trim() !== "") {
        texts.push({ stepId, stepType, field, text: value });
      }
    }
  }
  return texts;
}

function shortDate(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toISOString().slice(0, 10);
}

type ScanBusinessDeps = {
  client?: SupabaseClient;
  fetchConfig?: typeof getBusinessConfig;
  fetchFacts?: typeof listActiveFactsForBusiness;
  fetchFlows?: typeof listAiFlows;
  fetchOutbound?: (businessId: string, sinceIso: string) => Promise<RecentOutbound>;
  findMatching?: typeof findMatchingConflict;
  /** Resolved rows for the re-ask guard below; production reads the table. */
  listResolved?: typeof listResolvedConflicts;
  insert?: typeof insertConflict;
  updateValues?: typeof updateConflictValues;
  markAlerted?: typeof markConflictAlerted;
  dispatch?: typeof dispatchUrgentNotification;
  scheduleVault?: typeof scheduleVaultSync;
  now?: () => Date;
};

type ScanBusinessResult = {
  businessId: string;
  sourcesScanned: number;
  conflictsFound: number;
  newConflicts: number;
  deduped: number;
  alertsSent: number;
};

function resolveScanDeps(deps: ScanBusinessDeps): Required<
  Omit<ScanBusinessDeps, "client">
> & { client?: SupabaseClient } {
  /* c8 ignore start -- production defaults; tests inject every dep */
  return {
    client: deps.client,
    fetchConfig: deps.fetchConfig ?? getBusinessConfig,
    fetchFacts: deps.fetchFacts ?? listActiveFactsForBusiness,
    fetchFlows: deps.fetchFlows ?? listAiFlows,
    fetchOutbound:
      deps.fetchOutbound ??
      ((businessId: string, sinceIso: string) =>
        listRecentOutboundMessages(
          businessId,
          sinceIso,
          deps.client ? { client: deps.client } : {}
        )),
    findMatching: deps.findMatching ?? findMatchingConflict,
    listResolved: deps.listResolved ?? listResolvedConflicts,
    insert: deps.insert ?? insertConflict,
    updateValues: deps.updateValues ?? updateConflictValues,
    markAlerted: deps.markAlerted ?? markConflictAlerted,
    dispatch: deps.dispatch ?? dispatchUrgentNotification,
    scheduleVault: deps.scheduleVault ?? scheduleVaultSync,
    now: deps.now ?? (() => new Date())
  };
  /* c8 ignore stop */
}

async function gatherSources(
  businessId: string,
  deps: ReturnType<typeof resolveScanDeps>
): Promise<ConflictSource[]> {
  const sinceIso = new Date(
    deps.now().getTime() - OUTBOUND_WINDOW_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();
  const [config, facts, flows, outbound] = await Promise.all([
    deps.fetchConfig(businessId),
    deps.fetchFacts(businessId),
    deps.fetchFlows(businessId),
    deps.fetchOutbound(businessId, sinceIso)
  ]);
  const sources: ConflictSource[] = [];
  if (config?.identity_md) {
    sources.push({
      source: "identity",
      location: "identity.md",
      text: config.identity_md,
      ref: { kind: "identity" }
    });
  }
  if (config?.soul_md) {
    sources.push({
      source: "soul",
      location: "soul.md",
      text: config.soul_md,
      ref: { kind: "soul" }
    });
  }
  if (config?.memory_md) {
    sources.push({
      source: "memory",
      location: "memory.md",
      text: config.memory_md,
      ref: { kind: "memory" }
    });
  }
  for (const fact of facts) {
    const text = `${fact.object_value ?? ""} ${fact.source_text ?? ""}`.trim();
    if (!text) continue;
    sources.push({
      source: "memory_fact",
      location: `memory fact ${fact.predicate}`,
      text,
      ref: {
        kind: "memory_fact",
        factId: fact.id,
        predicate: fact.predicate,
        subjectEntityId: fact.subject_entity_id
      }
    });
  }
  for (const flow of flows as AiFlowRow[]) {
    for (const step of collectFlowStepTexts(flow.definition)) {
      sources.push({
        source: "flow",
        location: `flow ${flow.name}, step ${step.stepId} (${step.stepType})`,
        text: step.text,
        ref: {
          kind: "flow",
          flowId: flow.id,
          flowName: flow.name,
          stepId: step.stepId,
          field: step.field
        }
      });
    }
  }
  for (const sms of outbound.sms) {
    sources.push({
      source: "sms_outbound",
      location: `sent SMS ${shortDate(sms.created_at)}`,
      text: sms.body,
      ref: { kind: "outbound", table: "sms_outbound_log", rowId: sms.id }
    });
  }
  for (const email of outbound.email) {
    const text = `${email.subject ?? ""} ${email.body_preview ?? ""}`.trim();
    if (!text) continue;
    sources.push({
      source: "email_outbound",
      location: `sent email ${shortDate(email.created_at)}`,
      text,
      ref: { kind: "outbound", table: "email_log", rowId: email.id }
    });
  }
  return sources;
}

/** Sources that are history, never live knowledge: sent SMS and email. */
const OUTBOUND_SOURCES = new Set(["sms_outbound", "email_outbound"]);

/**
 * Whether this detected conflict is only the echo of one the owner
 * already settled. Sent messages are never rewritten, so the old value
 * stays in the 14-day window and keeps disagreeing with the confirmed
 * live value; that is not a new conflict. Outbound may still help
 * detect a FIRST conflict, but it must never form a new one against a
 * confirmed value: skip when some cluster still agrees with the
 * confirmed value and every cluster that disagrees with it is
 * outbound-only. A live value that moved on since the confirmation
 * keeps its disagreeing live cluster, so that case still alerts.
 */
function conflictRehashesResolved(
  conflict: DetectedConflict,
  resolvedRows: KnowledgeConflictRow[]
): boolean {
  for (const row of resolvedRows) {
    if (row.fact_key !== conflict.factKey || !row.resolution) continue;
    const confirmed = extractFacts({
      source: "identity",
      location: "confirmed value",
      ref: { kind: "identity" },
      text: row.resolution.confirmedValue
    }).find((fact) => fact.factKey === conflict.factKey);
    if (!confirmed) continue;
    let agrees = false;
    let allDisagreeingOutboundOnly = true;
    for (const value of conflict.values) {
      if (
        factValuesAgree(
          {
            kind: conflict.kind,
            normalized: value.normalized,
            rangeHigh: value.rangeHigh,
            unit: value.unit
          },
          confirmed
        )
      ) {
        agrees = true;
        continue;
      }
      if (!value.locations.every((loc) => OUTBOUND_SOURCES.has(loc.source))) {
        allDisagreeingOutboundOnly = false;
        break;
      }
    }
    if (agrees && allDisagreeingOutboundOnly) return true;
  }
  return false;
}

/**
 * Alert the owner about one conflict, best-effort: a dispatch or
 * stamp failure is logged, never thrown, so one tenant's alert
 * problem cannot strand the vault sync or abort the rest of the scan.
 * True when the alert landed and was stamped.
 */
async function alertForConflict(
  businessId: string,
  conflict: DetectedConflict,
  rowId: string,
  deps: ReturnType<typeof resolveScanDeps>
): Promise<boolean> {
  try {
    await deps.dispatch({
      businessId,
      summary: conflictQuestion(conflict),
      kind: "knowledge_conflict",
      ctaPath: "/dashboard",
      payload: { conflict_id: rowId, fact_key: conflict.factKey }
    });
    await deps.markAlerted(rowId);
    return true;
  } catch (err) {
    logger.error("knowledge-contradiction-sweep: owner alert failed", {
      businessId,
      conflictId: rowId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

/**
 * Scan one tenant: gather, detect, store what is new, alert once per new
 * conflict. Returns the counts; throws only when gathering itself fails
 * or a later insert fails, after the conflicts already stored in this
 * run have been vault-synced.
 */
export async function scanBusiness(
  businessId: string,
  deps: ScanBusinessDeps = {}
): Promise<ScanBusinessResult> {
  const resolved = resolveScanDeps(deps);
  const sources = await gatherSources(businessId, resolved);
  const conflicts = detectConflicts(sources);
  const resolvedRows = conflicts.length > 0 ? await resolved.listResolved(businessId) : [];
  let newConflicts = 0;
  let deduped = 0;
  let alertsSent = 0;
  for (const conflict of conflicts) {
    const existing = await resolved.findMatching(businessId, conflict);
    if (existing) {
      deduped += 1;
      if (existing.status === "open" && conflictNeedsValueUpdate(existing, conflict)) {
        // A genuinely new value joined the disagreement: refresh the
        // stored values and re-ask the owner, best-effort.
        await resolved.updateValues(existing.id, conflict.values);
        if (await alertForConflict(businessId, conflict, existing.id, resolved)) {
          alertsSent += 1;
        }
        resolved.scheduleVault(businessId);
      } else if (existing.status === "open" && !existing.alerted_at) {
        // The first alert never landed (the dispatch or the stamp
        // threw): retry it now and sync the vault, best-effort.
        if (await alertForConflict(businessId, conflict, existing.id, resolved)) {
          alertsSent += 1;
        }
        resolved.scheduleVault(businessId);
      }
      continue;
    }
    if (conflictRehashesResolved(conflict, resolvedRows)) {
      deduped += 1;
      continue;
    }
    const row: KnowledgeConflictRow = await resolved.insert(businessId, conflict);
    newConflicts += 1;
    // The vault syncs as soon as the conflict is stored: a later alert
    // failure, or a later insert failure in this run, must not leave
    // the vault quoting the disputed value.
    resolved.scheduleVault(businessId);
    if (await alertForConflict(businessId, conflict, row.id, resolved)) {
      alertsSent += 1;
    }
  }
  return {
    businessId,
    sourcesScanned: sources.length,
    conflictsFound: conflicts.length,
    newConflicts,
    deduped,
    alertsSent
  };
}

export type ScanAllDeps = ScanBusinessDeps & {
  listBusinesses?: typeof listBusinesses;
};

export type ScanAllResult = {
  scanned: number;
  newConflicts: number;
  deduped: number;
  alertsSent: number;
  errors: Array<{ businessId: string; message: string }>;
};

/** Only live tenants are scanned: offline, high-load, and wiped
 * businesses get no alerts and no vault sync. */
function isScannableBusiness(business: Pick<BusinessRow, "status">): boolean {
  return business.status === "online";
}

/** Scan every live tenant. One tenant's failure is recorded, never fatal. */
export async function scanAllBusinesses(deps: ScanAllDeps = {}): Promise<ScanAllResult> {
  /* c8 ignore start -- production default; tests inject listBusinesses */
  const list = deps.listBusinesses ?? listBusinesses;
  /* c8 ignore stop */
  const businesses = (await list()).filter(isScannableBusiness);
  const result: ScanAllResult = {
    scanned: 0,
    newConflicts: 0,
    deduped: 0,
    alertsSent: 0,
    errors: []
  };
  for (const business of businesses) {
    try {
      const one = await scanBusiness(business.id, deps);
      result.scanned += 1;
      result.newConflicts += one.newConflicts;
      result.deduped += one.deduped;
      result.alertsSent += one.alertsSent;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      result.errors.push({ businessId: business.id, message });
      logger.error("knowledge-contradiction-sweep: tenant scan failed", {
        businessId: business.id,
        error: message
      });
    }
  }
  return result;
}
