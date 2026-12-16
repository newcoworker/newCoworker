/**
 * Daily per-tenant contradiction scan.
 *
 * Sources, in the order the detector reads them: identity_md, soul_md,
 * memory_md, active memory facts, every enabled flow's outbound step
 * text (SMS/WhatsApp/comment/email bodies and subjects), and the last
 * 14 days of outbound SMS and email. Disabled flows are skipped.
 * The sweep's own owner alerts are skipped. Brand sections stay in
 * their own sources so one brand's terms are not compared with another's. A fact that disagrees across any two of
 * those becomes one knowledge_conflicts row, the owner gets one alert
 * for it, and the vault re-syncs so the customer-facing coworker holds
 * off quoting it until the owner settles it.
 *
 * Dedupe is by pairwise value agreement (see store.findMatchingConflict):
 * a still-open conflict is never re-asked, and a settled one is never
 * re-created for the same values. An alert is claimed before it is sent
 * (see alertConflict): the scan atomically stamps dispatched_at only
 * when both stamps are still null, sends only when exactly one row was
 * claimed, and releases the claim when the send fails, so a second run
 * (or a second sweep overlapping the first) cannot send the same alert
 * twice, even if the first run is killed between the claim and the
 * send. An alert whose dispatch landed is retried on the next scan
 * inside a 7-day re-dispatch window (see shouldRetryAlert); a dispatch
 * that landed is never sent again, the retry only re-stamps it (see
 * dispatched_at in store.ts). The vault re-syncs as soon as a conflict
 * is stored, so a failure later in the run cannot leave the vault
 * quoting a disputed value. The fleet sweep runs in bounded-concurrency
 * batches under a time budget and resumes where it stopped instead of
 * silently timing out (see scanAllBusinesses).
 * Policy and offer disagreements (refunds, cancellation, guarantees,
 * promos) are extracted by the model (see policy.ts) and only reach
 * an owner at high confidence; lower-confidence detections are
 * dropped, never stored or alerted.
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
import { getBusiness, listBusinesses, type BusinessRow } from "@/lib/db/businesses";
import { getNotificationPreferences } from "@/lib/db/notification-preferences";
import { recordSystemLog } from "@/lib/db/system-logs";
import {
  listActiveFactsForBusiness,
  listMemoryEntities,
  type MemoryEntityRow,
  type MemoryFactRow
} from "@/lib/memory/graph-db";
import { listAiFlows, type AiFlowRow } from "@/lib/ai-flows/db";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { isVpsReadMode, readMovedRows } from "@/lib/residency/read";
import { scheduleVaultSync } from "@/lib/vps/schedule-vault-sync";
import { logger } from "@/lib/logger";
import {
  detectConflicts,
  conflictDigest,
  KNOWLEDGE_CONFLICTS_HREF,
  factValuesAgree,
  contactPhonesFromEntities,
  isBusinessOwnOrganization,
  type ConflictSource,
  type DetectContacts,
  type DetectedConflict,
  type DetectionDrop
} from "./detect";
import {
  knowledgeContradictionAlertsEnabled,
  knowledgeContradictionDryRunEnv
} from "./flags";
import {
  detectPolicyConflicts,
  extractPolicyFacts,
  type PolicyConflict,
  type PolicyExtractResult,
  type PolicySource
} from "./policy";
import {
  claimConflictDispatch,
  conflictNeedsValueUpdate,
  detectedConflictMatchesRow,
  findMatchingConflict,
  insertConflict,
  listOpenConflicts,
  listResolvedConflicts,
  markConflictAlerted,
  mergeConflictLocations,
  releaseConflictDispatch,
  retireFalsePositiveConflict,
  updateConflictValues,
  type KnowledgeConflictRow
} from "./store";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Outbound window: only recent sends can still mislead the next customer. */
const OUTBOUND_WINDOW_DAYS = 14;

/**
 * Re-dispatch cap (round 5): an open conflict whose owner alert
 * dispatch never landed (dispatch failed, so dispatched_at stayed
 * null) is re-dispatched for at most this many days after it was
 * first detected. Past the window the scan stops alerting it: the row
 * stays open and visible on the dashboard, and the vault hold-off
 * still applies, but a stuck conflict must not alert forever. The cap
 * gates dispatch only, never the stamp: a dispatch that already
 * landed is never sent again, so retrying its stamp needs no cap (see
 * shouldRetryAlert). A value update is not a re-dispatch (it carries
 * a new value the owner has not seen), so the cap does not apply to it.
 */
const CONFLICT_ALERT_RETRY_WINDOW_DAYS = 7;

/**
 * Per-tenant bound on the policy-extraction model call (fix 4). The
 * model call had no timeout: one hung tenant could eat the whole
 * sweep and the route would be killed at its 150s cap, writing no
 * cron_sweep_runs row, so the next run rescanned the head and starved
 * the tail. A tenant whose extraction aborts returns
 * generation_failed and the deterministic scan still runs, so the
 * abort costs one tenant's policy facts, never the sweep.
 */
const POLICY_EXTRACT_TIMEOUT_MS = 30_000;

/** The route's maxDuration (see the sweep route): the sweep must finish inside this. */
const SWEEP_ROUTE_CAP_MS = 150_000;

/**
 * Worst-case batch reserve (fix 4): one bounded model call plus the
 * reads, the response, and the cron_sweep_runs row. A batch starts
 * only when this much time still fits under the route cap, so a run
 * that stops early still writes its resume row.
 */
const SWEEP_BATCH_RESERVE_MS = POLICY_EXTRACT_TIMEOUT_MS + 15_000;

/**
 * Whether an open, never-alerted row still needs an alert attempt.
 * Pure, so tests can pin the boundary without a scan. The only caller
 * is the sweep's retry branch, which runs only for rows whose alert
 * never landed, so alerted_at is always null here.
 *
 *   - dispatched_at set, alerted_at null: the dispatch landed and
 *     only the stamp failed, so the scan retries ONLY the stamp. No
 *     message is sent on that path, so the re-dispatch cap does not
 *     apply and the retry is not time-limited.
 *   - neither set: the dispatch never landed, so the scan may dispatch
 *     again only inside the re-dispatch window after detection.
 */
function shouldRetryAlert(
  row: Pick<KnowledgeConflictRow, "alerted_at" | "dispatched_at" | "detected_at">,
  now: Date
): boolean {
  if (row.dispatched_at != null) return true;
  const detectedMs = Date.parse(row.detected_at);
  // An undated row cannot be shown stale, so it retries: real rows
  // always carry detected_at (not null in the table), this only covers
  // callers that hand the helper a partial row.
  if (!Number.isFinite(detectedMs)) return true;
  return now.getTime() - detectedMs <= CONFLICT_ALERT_RETRY_WINDOW_DAYS * 24 * 60 * 60 * 1000;
}

/** Per-table page cap: the window is short, this is a guard, not a filter. */
const OUTBOUND_LIMIT = 200;

type OutboundSmsRow = { id: string; body: string; created_at: string; to_e164?: string | null };
type OutboundEmailRow = {
  id: string;
  subject: string | null;
  body_preview: string | null;
  created_at: string;
};

type RecentOutbound = { sms: OutboundSmsRow[]; email: OutboundEmailRow[] };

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
async function listRecentOutboundMessages(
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
        columns: ["id", "body", "created_at", "to_e164"],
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
      .select("id, body, created_at, to_e164")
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
type FlowStepText = {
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
function collectFlowStepTexts(definition: unknown): FlowStepText[] {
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
  fetchEntities?: typeof listMemoryEntities;
  fetchBusiness?: typeof getBusiness;
  /** Contact and outbound phones, plus contact addresses, for the detector. */
  fetchContacts?: (businessId: string, sinceIso: string) => Promise<DetectContacts>;
  fetchFlows?: typeof listAiFlows;
  fetchOutbound?: (businessId: string, sinceIso: string) => Promise<RecentOutbound>;
  findMatching?: typeof findMatchingConflict;
  /** Resolved rows for the re-ask guard below; production reads the table. */
  listResolved?: typeof listResolvedConflicts;
  insert?: typeof insertConflict;
  updateValues?: typeof updateConflictValues;
  /** Folds newly found locations into an open row (tests); production merges into the store. */
  mergeLocations?: typeof mergeConflictLocations;
  markAlerted?: typeof markConflictAlerted;
  /**
   * The atomic dispatch claim (tests); production claims dispatched_at
   * only when both stamps are still null. Replaces the old
   * markDispatched stamp: the claim is the send gate, not a record
   * written after the fact.
   */
  claimDispatched?: typeof claimConflictDispatch;
  /** Releases a claim after a failed send (tests); production clears dispatched_at. */
  releaseDispatched?: typeof releaseConflictDispatch;
  dispatch?: typeof dispatchUrgentNotification;
  scheduleVault?: typeof scheduleVaultSync;
  /** Injectable policy extraction (tests); production runs the model. */
  extractPolicies?: (
    businessId: string,
    sources: PolicySource[],
    opts?: { signal?: AbortSignal }
  ) => Promise<PolicyExtractResult>;
  now?: () => Date;
  /** Owner toggle. Missing or unreadable prefs stay on. The kill switch is separate. */
  contradictionAlertsEnabled?: (businessId: string) => Promise<boolean>;
  /** Whether a knowledge_conflict notification was sent in the last 7 days. */
  hasRecentDigest?: (businessId: string, now: Date) => Promise<boolean>;
  /** Whether this tenant already has any knowledge_conflicts row. */
  hasPriorConflicts?: (businessId: string) => Promise<boolean>;
  /** Open rows, so a phone conflict the detector no longer emits can be retired. */
  listOpen?: typeof listOpenConflicts;
  /** Dismiss an open row the detector no longer emits. */
  retireFalsePositive?: typeof retireFalsePositiveConflict;
  /** Review mode: detect and record, never store, hold off, or alert. */
  dryRun?: boolean;
  /** Review mode: include groups the detector dropped, and why. */
  verbose?: boolean;
};

type KnowledgeConflictFinding = {
  businessId: string;
  alertText: string;
  conflicts: Array<{
    factKey: string;
    factLabel: string;
    kind: string;
    question: string;
    values: string[];
  }>;
  /** Groups the detector dropped, when the scan was asked to list them. */
  dropped?: DetectionDrop[];
};

type ScanBusinessResult = {
  businessId: string;
  sourcesScanned: number;
  conflictsFound: number;
  newConflicts: number;
  deduped: number;
  alertsSent: number;
  finding: KnowledgeConflictFinding | null;
};

/* c8 ignore start -- production IO; tests inject these deps */
async function loadEntities(businessId: string): Promise<MemoryEntityRow[]> {
  try {
    return await listMemoryEntities(businessId);
  } catch (err) {
    // The contact list must still load. A failed entity read drops
    // organization phones from the contact set, but customer rows in
    // the contacts table stay, so a lead number is still suppressed.
    logger.warn("knowledge-contradiction-sweep: entity read failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return [];
  }
}

async function loadContactSet(businessId: string, _sinceIso: string): Promise<DetectContacts> {
  try {
    const db = await createSupabaseServiceClient();
    const business = await getBusiness(businessId, db);
    // Recent outbound recipients are added in gatherSources from the
    // residency-routed outbound read. sms_outbound_log is purged from
    // central for a vps tenant, so this helper does not query it.
    const [entities, contactsRes] = await Promise.all([
      loadEntities(businessId),
      db.from("contacts").select("customer_e164, alias_e164s").eq("business_id", businessId).limit(2000)
    ]);
    // The business's own organization is the business, not a contact.
    // Its phones stay eligible as the business line. Customer, vendor,
    // and other organization phones are still contacts.
    const phones = contactPhonesFromEntities(entities, business?.name ?? "");
    const addresses: string[] = [];
    const contactRows = (contactsRes.data ?? []) as Array<{
      customer_e164?: string | null;
      alias_e164s?: string[] | null;
    }>;
    for (const row of contactRows) {
      if (row.customer_e164) phones.push(row.customer_e164);
      for (const alias of row.alias_e164s ?? []) phones.push(alias);
    }
    return {
      phones,
      addresses,
      businessPhone: business?.phone ?? null,
      businessAddress: business?.address ?? null
    };
  } catch (err) {
    logger.warn("knowledge-contradiction-sweep: contact read failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return {};
  }
}

async function readOwnerWantsContradictionAlerts(businessId: string): Promise<boolean> {
  try {
    const prefs = await getNotificationPreferences(businessId);
    if (!prefs) return true; // pragma: allowlist secret
    return prefs.knowledge_contradiction_alerts !== false;
  } catch (err) {
    logger.warn("knowledge-contradiction-sweep: preference read failed, alerts stay on", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return true; // pragma: allowlist secret
  }
}

async function readRecentDigest(businessId: string, now: Date): Promise<boolean> {
  try {
    const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const db = await createSupabaseServiceClient();
    const vps = await isVpsReadMode(businessId, db);
    if (vps) {
      const rows = await readMovedRows<{ id: string }>(businessId, {
        table: "notifications",
        columns: ["id"],
        filters: [
          { column: "business_id", op: "eq", value: businessId },
          { column: "kind", op: "eq", value: "knowledge_conflict" },
          { column: "status", op: "eq", value: "sent" },
          { column: "created_at", op: "gte", value: since }
        ],
        limit: 1
      });
      return rows.length > 0;
    }
    const { data, error } = await db
      .from("notifications")
      .select("id")
      .eq("business_id", businessId)
      .eq("kind", "knowledge_conflict")
      .eq("status", "sent")
      .gte("created_at", since)
      .limit(1);
    if (error) throw new Error(error.message);
    return (data ?? []).length > 0;
  } catch (err) {
    logger.warn("knowledge-contradiction-sweep: digest lookup failed, not treating it as recent", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

async function readOpenConflicts(businessId: string): Promise<KnowledgeConflictRow[]> {
  try {
    return await listOpenConflicts(businessId);
  } catch (err) {
    logger.warn("knowledge-contradiction-sweep: open-conflict read failed, not retiring", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return [];
  }
}

async function readPriorConflicts(businessId: string): Promise<boolean> {
  try {
    const db = await createSupabaseServiceClient();
    const { count, error } = await db
      .from("knowledge_conflicts")
      .select("id", { count: "exact", head: true }) // pragma: allowlist secret
      .eq("business_id", businessId);
    if (error) throw new Error(error.message);
    return (count ?? 0) > 0;
  } catch (err) {
    logger.warn("knowledge-contradiction-sweep: prior-conflict lookup failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}
/* c8 ignore stop */

function resolveScanDeps(deps: ScanBusinessDeps): Required<
  Omit<ScanBusinessDeps, "client">
> & { client?: SupabaseClient } {
  /* c8 ignore start -- production defaults; tests inject every dep */
  return {
    client: deps.client,
    fetchConfig: deps.fetchConfig ?? getBusinessConfig,
    fetchFacts: deps.fetchFacts ?? listActiveFactsForBusiness,
    // listMemoryEntities throws on failure. gatherSources records that
    // and skips phone-conflict retirement. loadEntities swallows the
    // same failure for the contact list, so customer phones stay suppressed.
    fetchEntities: deps.fetchEntities ?? listMemoryEntities,
    fetchBusiness:
      deps.fetchBusiness ??
      (async (id: string) => {
        try {
          return await getBusiness(id);
        } catch {
          return null;
        }
      }),
    fetchContacts: deps.fetchContacts ?? loadContactSet,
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
    mergeLocations: deps.mergeLocations ?? mergeConflictLocations,
    markAlerted: deps.markAlerted ?? markConflictAlerted,
    claimDispatched: deps.claimDispatched ?? claimConflictDispatch,
    releaseDispatched: deps.releaseDispatched ?? releaseConflictDispatch,
    dispatch: deps.dispatch ?? dispatchUrgentNotification,
    scheduleVault: deps.scheduleVault ?? scheduleVaultSync,
    extractPolicies: deps.extractPolicies ?? extractPolicyFacts,
    now: deps.now ?? (() => new Date()),
    contradictionAlertsEnabled: deps.contradictionAlertsEnabled ?? readOwnerWantsContradictionAlerts,
    hasRecentDigest: deps.hasRecentDigest ?? readRecentDigest,
    hasPriorConflicts: deps.hasPriorConflicts ?? readPriorConflicts,
    listOpen: deps.listOpen ?? readOpenConflicts,
    retireFalsePositive: deps.retireFalsePositive ?? retireFalsePositiveConflict,
    dryRun: deps.dryRun === true, // pragma: allowlist secret
    verbose: Boolean(deps.verbose)
  };
  /* c8 ignore stop */
}

/** <!-- vfm-brand:identity:start --> ... <!-- vfm-brand:identity:end -->, and the same for fillrate. */
const BRAND_BLOCK_RE =
  /<!--\s*([\w-]+)-brand:[^>\n]*:start\s*-->([\s\S]*?)<!--\s*\1-brand:[^>\n]*:end\s*-->/gi;

/**
 * Brand blocks become their own sources. They are not the business
 * subject, so one brand's prices and terms are never compared with
 * another's or with the rest of the document.
 */
function expandBrandSources(source: ConflictSource): ConflictSource[] {
  const blocks: ConflictSource[] = [];
  let cursor = 0;
  let outside = "";
  for (const match of source.text.matchAll(BRAND_BLOCK_RE)) {
    const index = match.index as number;
    outside += source.text.slice(cursor, index);
    outside += "\n";
    cursor = index + match[0].length;
    const key = (match[1] as string).toLowerCase();
    const body = match[2] as string;
    blocks.push({
      ...source,
      location: `${source.location} (${key})`,
      text: body,
      subject: `brand:${key}`
    });
  }
  if (blocks.length === 0) return [source];
  outside += source.text.slice(cursor);
  return [{ ...source, text: outside }, ...blocks];
}

function pushDocument(sources: ConflictSource[], source: ConflictSource): void {
  for (const part of expandBrandSources(source)) sources.push(part);
}

/** The sweep's own owner alerts must not be read back as business knowledge. */
function isOwnOwnerAlert(text: string): boolean {
  return /New Coworker Alert\s*:/i.test(text) || /Urgent:\s*Your AI says/i.test(text); // pragma: allowlist secret
}

async function gatherSources(
  businessId: string,
  deps: ReturnType<typeof resolveScanDeps>
): Promise<{ sources: ConflictSource[]; contacts: DetectContacts; entityReadFailed: boolean }> {
  const sinceIso = new Date(
    deps.now().getTime() - OUTBOUND_WINDOW_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();
  const entityLoad = deps.fetchEntities(businessId).then(
    (rows) => ({ rows, failed: false }),
    (err: unknown) => {
      logger.warn("knowledge-contradiction-sweep: entity read failed", {
        businessId,
        error: err instanceof Error ? err.message : String(err)
      });
      return { rows: [] as MemoryEntityRow[], failed: true }; // pragma: allowlist secret
    }
  );
  const [config, facts, loadedEntities, business, flows, outbound, contacts] = await Promise.all([
    deps.fetchConfig(businessId),
    deps.fetchFacts(businessId),
    entityLoad,
    deps.fetchBusiness(businessId),
    deps.fetchFlows(businessId),
    deps.fetchOutbound(businessId, sinceIso),
    deps.fetchContacts(businessId, sinceIso)
  ]);
  const entities = loadedEntities.rows;
  const entityReadFailed = loadedEntities.failed;
  const entityById = new Map(entities.map((entity) => [entity.id, entity]));
  const businessName = business?.name ?? "";
  const contactSet: DetectContacts = {
    ...contacts,
    businessPhone: contacts.businessPhone ?? business?.phone ?? null,
    businessAddress: contacts.businessAddress ?? business?.address ?? null
  };
  for (const sms of outbound.sms) {
    if (isOwnOwnerAlert(sms.body)) continue;
    if (sms.to_e164) contactSet.phones = [...(contactSet.phones ?? []), sms.to_e164];
  }
  const sources: ConflictSource[] = [];
  if (config?.identity_md) {
    pushDocument(sources, {
      source: "identity",
      location: "identity.md",
      text: config.identity_md,
      ref: { kind: "identity" },
      subject: "self"
    });
  }
  if (config?.soul_md) {
    pushDocument(sources, {
      source: "soul",
      location: "soul.md",
      text: config.soul_md,
      ref: { kind: "soul" },
      subject: "self"
    });
  }
  if (config?.memory_md) {
    pushDocument(sources, {
      source: "memory",
      location: "memory.md",
      text: config.memory_md,
      ref: { kind: "memory" },
      subject: "self"
    });
  }
  for (const fact of facts as MemoryFactRow[]) {
    if (SKIP_MEMORY_FACT_SOURCES.has(fact.source)) continue;
    const entity = entityById.get(fact.subject_entity_id);
    if (isSkippedSubject(entity)) continue;
    const offering = isOfferingPrice(entity, fact.predicate);
    const businessSubject = isBusinessEntity(entity, businessName) || offering;
    if (!businessSubject && !isBusinessFactPredicate(fact.predicate)) continue;
    // object_value only. source_text is the raw conversation or document
    // chunk and stays off the extractor; the card can still quote it.
    let text = (fact.object_value ?? "").trim();
    if (!text) continue;
    if (offering) {
      const name = (entity as MemoryEntityRow).canonical_name.trim();
      if (name !== "" && !text.toLowerCase().startsWith(name.toLowerCase())) {
        text = `${name}: ${text}`;
      }
    }
    sources.push({
      source: "memory_fact",
      location: `memory fact ${fact.predicate}`,
      text,
      subject: businessSubject ? "self" : fact.subject_entity_id,
      ref: {
        kind: "memory_fact",
        factId: fact.id,
        predicate: fact.predicate,
        subjectEntityId: fact.subject_entity_id
      }
    });
  }
  for (const flow of flows as AiFlowRow[]) {
    if (flow.enabled === false) continue;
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
        },
        subject: "self"
      });
    }
  }
  for (const sms of outbound.sms) {
    if (isOwnOwnerAlert(sms.body)) continue;
    sources.push({
      source: "sms_outbound",
      location: `sent SMS ${shortDate(sms.created_at)}`,
      text: sms.body,
      ref: { kind: "outbound", table: "sms_outbound_log", rowId: sms.id },
      subject: "self"
    });
  }
  for (const email of outbound.email) {
    const text = `${email.subject ?? ""} ${email.body_preview ?? ""}`.trim();
    if (!text || isOwnOwnerAlert(text)) continue;
    sources.push({
      source: "email_outbound",
      location: `sent email ${shortDate(email.created_at)}`,
      text,
      ref: { kind: "outbound", table: "email_log", rowId: email.id },
      subject: "self"
    });
  }
  return { sources, contacts: contactSet, entityReadFailed };
}

/**
 * An open phone row this scan did not detect again is a formatting
 * duplicate or a cross-role false positive. Dismiss it so the owner
 * card and the hold-off stop quoting a disagreement that is not one.
 * A real disagreement is still in `detected` and is left open.
 */
async function retireUndetectedPhoneConflicts(
  businessId: string,
  detected: DetectedConflict[],
  deps: ReturnType<typeof resolveScanDeps>,
  entityReadFailed: boolean
): Promise<void> {
  // A failed entity read drops business phone facts off "self", so a
  // real conflict can vanish for this run. Leave open rows alone.
  // A later successful scan must still be able to see them.
  if (entityReadFailed) return;
  let open: KnowledgeConflictRow[] = [];
  try {
    open = await deps.listOpen(businessId);
  } catch (err) {
    logger.warn("knowledge-contradiction-sweep: open-conflict read failed, not retiring", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return;
  }
  for (const row of open) {
    if (row.kind !== "phone" || row.status !== "open") continue;
    if (detected.some((conflict) => detectedConflictMatchesRow(row, conflict))) continue;
    try {
      const retired = await deps.retireFalsePositive(row.id);
      if (retired) deps.scheduleVault(businessId);
    } catch (err) {
      logger.warn("knowledge-contradiction-sweep: could not retire phone conflict", {
        businessId,
        conflictId: row.id,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
}

/** Sources that are history, never live knowledge: sent SMS and email. */
const OUTBOUND_SOURCES = new Set(["sms_outbound", "email_outbound"]);

/** Fact surfaces that quote customers, leads, or calls, never the business. */
const SKIP_MEMORY_FACT_SOURCES = new Set([
  "customer_sms",
  "voice_call",
  "email_unanswered",
  "customer_pinned_notes",
  "aiflow_lead"
]);

function isBusinessFactPredicate(predicate: string): boolean {
  const name = predicate.toLowerCase();
  return (
    name.includes("price") ||
    name.includes("fee") ||
    name.includes("hours") ||
    name.includes("phone") ||
    name.includes("address") ||
    name.includes("offer")
  );
}

function isSkippedSubject(entity: MemoryEntityRow | undefined): boolean {
  if (!entity) return false;
  if (entity.customer_e164) return true; // pragma: allowlist secret
  return entity.kind === "person" || entity.kind === "place";
}

/** A service or product the business sells. */
function isBusinessOffering(entity: MemoryEntityRow | undefined): boolean {
  if (!entity) return false;
  return entity.kind === "service" || entity.kind === "product";
}

/**
 * Only a price or fee on that service or product is the business's own
 * fact, labeled with the offering's name. Hours, phones, and other
 * notes stay on the entity and are not compared with the business.
 */
function isOfferingPrice(entity: MemoryEntityRow | undefined, predicate: string): boolean {
  if (!isBusinessOffering(entity)) return false;
  const name = predicate.toLowerCase();
  return name.includes("price") || name.includes("fee");
}

function isBusinessEntity(entity: MemoryEntityRow | undefined, businessName: string): boolean {
  if (!entity || isSkippedSubject(entity)) return false;
  return isBusinessOwnOrganization(entity, businessName);
}

/** Phones and emails masked for a review log an operator can read. */
function maskReviewText(value: string): string {
  const emails = value.replace(/\b([A-Z0-9._%+-])[A-Z0-9._%+-]*@([A-Z0-9.-]+\.[A-Z]{2,})\b/gi, "$1***@$2");
  return emails.replace(/\+?\d[\d\s().-]{8,}\d/g, (phone) => {
    const digits = phone.replace(/\D/g, "");
    if (digits.length < 10) return phone;
    return `***-***-${digits.slice(-4)}`;
  });
}

/**
 * Claim, then send (round 6). The dispatch is gated by an atomic
 * claim on the row, so two runs can never send the same alert:
 *
 *   - Claim first: set dispatched_at only when both stamps are still
 *     null. A lost claim (0 rows updated) means another run claimed
 *     it, or it already alerted, so this run sends nothing and the
 *     alert counts as not sent.
 *   - Send only when the claim won. A failed send releases the claim
 *     (dispatched_at back to null), so the next scan retries the
 *     dispatch itself inside the re-dispatch window.
 *   - On a successful send, stamp alerted_at best-effort. The claim
 *     already recorded dispatched_at, so no separate dispatched stamp
 *     runs. A failed alert stamp leaves dispatched_at set and
 *     alerted_at null, so the next scan retries ONLY the stamp.
 *   - A run killed between the claim and the send leaves dispatched_at
 *     set with no message sent. That is the one hole a claim cannot
 *     close, and it is why the alerted_at stamp matters: the next
 *     scan sees dispatched_at set and retries only the stamp, so the
 *     owner is never sent a second message for it.
 *
 * Each step logs its own failure and never throws, so one tenant's
 * alert problem cannot strand the vault sync or abort the rest of
 * the scan. True means that step landed. `sent` is true only when a
 * message actually left in this run: alertsSent counts sends, not
 * stamp-only retries.
 */
async function dispatchDigestAlert(
  businessId: string,
  conflicts: DetectedConflict[],
  rowIds: string[],
  dashboardOnly: boolean,
  dispatch: ReturnType<typeof resolveScanDeps>["dispatch"]
): Promise<boolean> {
  try {
    await dispatch({
      businessId,
      summary: conflictDigest(conflicts),
      kind: "knowledge_conflict",
      ctaPath: KNOWLEDGE_CONFLICTS_HREF,
      dashboardOnly,
      payload: {
        conflict_ids: rowIds,
        fact_keys: conflicts.map((conflict) => conflict.factKey)
      }
    });
    return true;
  } catch (err) {
    logger.error("knowledge-contradiction-sweep: owner alert dispatch failed", {
      businessId,
      conflictIds: rowIds,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

async function stampConflictAlerted(
  businessId: string,
  rowId: string,
  markAlerted: ReturnType<typeof resolveScanDeps>["markAlerted"]
): Promise<boolean> {
  try {
    await markAlerted(rowId);
    return true;
  } catch (err) {
    logger.error("knowledge-contradiction-sweep: owner alert stamp failed", {
      businessId,
      conflictId: rowId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

/**
 * Claim the right to send this alert before sending anything. The
 * recorder always comes from resolved scan deps, so it is never
 * missing here: a claim that throws is lost, never sent.
 */
async function claimAlertDispatch(
  businessId: string,
  rowId: string,
  claimDispatched: ReturnType<typeof resolveScanDeps>["claimDispatched"]
): Promise<boolean> {
  try {
    return await claimDispatched(rowId);
  } catch (err) {
    logger.error("knowledge-contradiction-sweep: owner alert dispatch claim failed", {
      businessId,
      conflictId: rowId,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }
}

/**
 * Release a claim after a failed send, so the next scan retries the
 * dispatch itself. Best effort: a failed release is logged and the
 * alert still counts as not sent. The row keeps dispatched_at set,
 * so the next scan treats it as stamp-only retry rather than
 * re-sending, which is the safe direction.
 */
async function releaseAlertDispatch(
  businessId: string,
  rowId: string,
  releaseDispatched: ReturnType<typeof resolveScanDeps>["releaseDispatched"]
): Promise<void> {
  try {
    await releaseDispatched(rowId);
  } catch (err) {
    logger.error("knowledge-contradiction-sweep: owner alert dispatch claim release failed", {
      businessId,
      conflictId: rowId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

type DigestItem = {
  conflict: DetectedConflict;
  rowId: string;
  alreadyDispatched: boolean;
};

function reviewFinding(
  businessId: string,
  conflicts: DetectedConflict[],
  dropped?: DetectionDrop[]
): KnowledgeConflictFinding {
  return {
    businessId,
    alertText: conflicts.length === 0 ? "" : maskReviewText(conflictDigest(conflicts)),
    conflicts: conflicts.map((conflict) => ({
      factKey: conflict.factKey,
      factLabel: conflict.factLabel,
      kind: conflict.kind,
      question: maskReviewText(conflictDigest([conflict])),
      values: conflict.values.map((value) => maskReviewText(value.displayValue))
    })),
    ...(dropped && dropped.length > 0 ? { dropped } : {})
  };
}

/**
 * One digest for every conflict this run still owes the owner.
 * A value update is not in `items`: the card refreshes with no message.
 * The owner toggle and the 7-day cap both skip the send. The first
 * sweep for a tenant with no prior rows writes the dashboard
 * notification only.
 */
async function sendConflictDigest(
  businessId: string,
  items: DigestItem[],
  deps: ReturnType<typeof resolveScanDeps>,
  hadPrior: boolean
): Promise<boolean> {
  if (items.length === 0) return false;
  if (!(await deps.contradictionAlertsEnabled(businessId))) return false;
  if (await deps.hasRecentDigest(businessId, deps.now())) {
    logger.warn("knowledge-contradiction-sweep: digest cap reached, not alerting", { businessId });
    return false;
  }
  const claimed: DigestItem[] = [];
  for (const item of items) {
    if (item.alreadyDispatched) {
      claimed.push(item);
      continue;
    }
    if (await claimAlertDispatch(businessId, item.rowId, deps.claimDispatched)) claimed.push(item);
  }
  if (claimed.length === 0) return false;
  const needsSend = claimed.some((item) => !item.alreadyDispatched);
  if (!needsSend) {
    for (const item of claimed) {
      await stampConflictAlerted(businessId, item.rowId, deps.markAlerted);
    }
    return false;
  }
  const sent = await dispatchDigestAlert(
    businessId,
    claimed.map((item) => item.conflict),
    claimed.map((item) => item.rowId),
    !hadPrior,
    deps.dispatch
  );
  if (!sent) {
    for (const item of claimed) {
      if (!item.alreadyDispatched) await releaseAlertDispatch(businessId, item.rowId, deps.releaseDispatched);
    }
    return false;
  }
  for (const item of claimed) {
    await stampConflictAlerted(businessId, item.rowId, deps.markAlerted);
  }
  return true; // pragma: allowlist secret
}

/**
 * Scan one tenant: gather, detect, store what is new, alert once per new
 * conflict. Returns the counts; throws only when gathering itself fails
 * or a later insert fails, after the conflicts already stored in this
 * run have been vault-synced.
 */
async function scanBusiness(
  businessId: string,
  deps: ScanBusinessDeps = {}
): Promise<ScanBusinessResult> {
  const resolved = resolveScanDeps(deps);
  const gathered = await gatherSources(businessId, resolved);
  const sources = gathered.sources;
  const drops: DetectionDrop[] = [];
  const deterministic = detectConflicts(
    sources,
    gathered.contacts,
    resolved.verbose ? drops : undefined
  );
  // Policy/offer facts come from the model (gap (c)); a failed or
  // unconfigured extraction contributes nothing and never blocks the
  // deterministic scan. Lower-confidence policy detections are
  // dropped here, never stored: the retry path below re-alerts any
  // open unalerted row, so storing one would alert it anyway.
  const policySources: PolicySource[] = sources
    .filter((source) => source.subject === "self")
    .map((source) => ({
      source: source.source,
      location: source.location,
      ref: source.ref,
      text: source.text
    }));
  // The policy extraction runs under a per-tenant timeout (fix 4):
  // one hung model call must not eat the sweep. An aborted call
  // returns generation_failed inside extractPolicyFacts and the
  // deterministic scan still runs.
  const policyController = new AbortController();
  const policyTimeout = setTimeout(() => policyController.abort(), POLICY_EXTRACT_TIMEOUT_MS);
  let policyExtracted: PolicyExtractResult;
  try {
    policyExtracted = await resolved.extractPolicies(businessId, policySources, {
      signal: policyController.signal
    });
  } finally {
    clearTimeout(policyTimeout);
  }
  const extractedPolicyFacts = policyExtracted.ok ? policyExtracted.facts : [];
  const policyFacts = extractedPolicyFacts.filter((fact) => {
    if (!OUTBOUND_SOURCES.has(fact.source)) return true; // pragma: allowlist secret
    return extractedPolicyFacts.some(
      (live) =>
        !OUTBOUND_SOURCES.has(live.source) &&
        factValuesAgree(
          { kind: "policy", normalized: live.normalized },
          { kind: "policy", normalized: fact.normalized }
        )
    );
  });
  const policyConflicts: PolicyConflict[] = detectPolicyConflicts(policyFacts);
  const alertablePolicy = policyConflicts.filter((conflict) => conflict.alertable);
  if (policyConflicts.length > alertablePolicy.length) {
    logger.warn("knowledge-contradiction-sweep: low-confidence policy conflict dropped, not alerted", {
      businessId,
      dropped: policyConflicts.length - alertablePolicy.length
    });
  }
  const conflicts: DetectedConflict[] = [...deterministic, ...alertablePolicy];
  if (resolved.dryRun) {
    const finding = reviewFinding(businessId, conflicts, resolved.verbose ? drops : undefined);
    if (conflicts.length > 0) {
      await recordSystemLog({
        businessId,
        source: "knowledge-contradiction-sweep",
        level: "info",
        event: "knowledge_contradiction_dry_run",
        message: finding.alertText.slice(0, 500),
        payload: { conflicts: finding.conflicts }
      });
    }
    return {
      businessId,
      sourcesScanned: sources.length,
      conflictsFound: conflicts.length,
      newConflicts: 0,
      deduped: 0,
      alertsSent: 0,
      finding
    };
  }
  // Read this BEFORE the insert loop. A count taken after the inserts
  // sees this run's own rows and treats a first sweep as a later one,
  // so the dashboard-only path never applies.
  const hadPrior = conflicts.length > 0 ? await resolved.hasPriorConflicts(businessId) : false;
  let newConflicts = 0;
  let deduped = 0;
  const digest: DigestItem[] = [];
  for (const conflict of conflicts) {
    const existing = await resolved.findMatching(businessId, conflict);
    if (existing) {
      deduped += 1;
      // A resolved row was rewritten. A dismissed row was left as
      // written. Either way the same value set stays suppressed: no
      // merge, no refresh, no alert. A genuinely new value does not
      // exact-match, so findMatching returns null and the insert
      // below opens a new conflict.
      if (existing.status === "dismissed" || existing.status === "resolved") {
        continue;
      }
      if (existing.status === "open" && !conflictNeedsValueUpdate(existing, conflict)) {
        // The same disagreement (or a subset of it): fold any locations
        // this sweep found into the stored row, so the card names every
        // place stating each value. The alert stamps are untouched and
        // no re-alert is sent: the owner was already asked about this.
        await resolved.mergeLocations(existing, conflict);
      }
      if (existing.status === "open" && conflictNeedsValueUpdate(existing, conflict)) {
        // A genuinely new value joined the disagreement: refresh the
        // stored values and re-ask the owner, best-effort. When the row
        // was settled between the match and the write the update
        // returns null, so the re-alert is skipped: the owner was
        // already answered by the resolution, and the vault still syncs.
        await resolved.updateValues(existing.id, conflict.values);
        // The card and the vault refresh either way. A value update does
        // not send another digest.
        resolved.scheduleVault(businessId);
      } else if (existing.status === "open" && !existing.alerted_at) {
        // The first alert never fully landed: retry it now, inside
        // the re-dispatch window, and sync the vault, best-effort.
        // Past the window the row stays open but silent; see
        // shouldRetryAlert. When the dispatch already landed
        // (dispatched_at set) the retry only re-stamps it and never
        // dispatches again, so the owner is asked once per alert.
        if (shouldRetryAlert(existing, resolved.now())) {
          digest.push({
            conflict,
            rowId: existing.id,
            alreadyDispatched: existing.dispatched_at != null
          });
          resolved.scheduleVault(businessId);
        } else {
          logger.warn("knowledge-contradiction-sweep: re-dispatch cap reached, not re-alerting", {
            businessId,
            conflictId: existing.id,
            factKey: conflict.factKey
          });
        }
      }
      continue;
    }
    const row: KnowledgeConflictRow = await resolved.insert(businessId, conflict);
    newConflicts += 1;
    // The vault syncs as soon as the conflict is stored: a later alert
    // failure, or a later insert failure in this run, must not leave
    // the vault quoting the disputed value.
    resolved.scheduleVault(businessId);
    digest.push({ conflict, rowId: row.id, alreadyDispatched: false });
  }
  const alertsSent = (await sendConflictDigest(businessId, digest, resolved, hadPrior)) ? 1 : 0;
  await retireUndetectedPhoneConflicts(businessId, conflicts, resolved, gathered.entityReadFailed);
  return {
    businessId,
    sourcesScanned: sources.length,
    conflictsFound: conflicts.length,
    newConflicts,
    deduped,
    alertsSent,
    finding: null
  };
}

export type ScanAllDeps = ScanBusinessDeps & {
  listBusinesses?: typeof listBusinesses;
  /** One tenant scan (tests); production runs the real scanBusiness. */
  scanOne?: typeof scanBusiness;
  /**
   * Resume position: the first tenant the next run should scan, from
   * the previous run's result.resumeFrom. Null starts at the top.
   * The route reads it from the last cron_sweep_runs row, so no new
   * table is needed to carry it between runs.
   */
  resumeFrom?: string | null;
  /** Per-run time budget in ms; the sweep stops starting new tenants past it. */
  timeBudgetMs?: number;
  /** Clock for the budget check (tests); production uses Date.now. */
  nowMs?: () => number;
};

export type ScanAllResult = {
  scanned: number;
  newConflicts: number;
  deduped: number;
  alertsSent: number;
  errors: Array<{ businessId: string; message: string }>;
  /** True when the budget ran out with tenants unscanned. */
  partial: boolean;
  /** Ids never attempted this run, in scan order. */
  unscanned: string[];
  /** First unscanned tenant id, or null when the fleet was fully covered. */
  resumeFrom: string | null;
  /** Whether the alerts kill switch skipped the run. */
  skipped?: boolean;
  /** Dry-run review, one entry per tenant that had anything to report. */
  findings?: KnowledgeConflictFinding[];
};

function emptySweepResult(skipped = false): ScanAllResult {
  return {
    scanned: 0,
    newConflicts: 0,
    deduped: 0,
    alertsSent: 0,
    errors: [],
    partial: false,
    unscanned: [],
    resumeFrom: null,
    skipped,
    findings: []
  };
}

/**
 * Tenants scanned at once. Three bounds the concurrent Gemini calls
 * without serialising the fleet: with one slow tenant per batch the
 * sweep still finishes a batch before the budget check runs again.
 */
const SWEEP_SCAN_CONCURRENCY = 3;

/**
 * Time budget for one sweep run. The Edge bridge 504s at 150s, so the
 * sweep stops starting new tenants at 120s and leaves the rest for
 * the next run, with 30s of headroom for the response and the
 * cron_sweep_runs row. pg_net waits 280s, but that ceiling is never
 * reachable through the bridge, so it does not set the budget.
 */
const SWEEP_TIME_BUDGET_MS = 120_000;

/** Only live tenants are scanned: offline, high-load, and wiped
 * businesses get no alerts and no vault sync. */
function isScannableBusiness(business: Pick<BusinessRow, "status">): boolean {
  return business.status === "online";
}

/** Scan every live tenant. One tenant's failure is recorded, never fatal. */
export async function scanAllBusinesses(deps: ScanAllDeps = {}): Promise<ScanAllResult> {
  const dryRun = deps.dryRun === true || knowledgeContradictionDryRunEnv(); // pragma: allowlist secret
  if (!dryRun && !knowledgeContradictionAlertsEnabled()) {
    logger.info("knowledge-contradiction-sweep: alerts disabled, skipping run");
    return emptySweepResult(true); // pragma: allowlist secret
  }
  /* c8 ignore start -- production default; tests inject listBusinesses */
  const list = deps.listBusinesses ?? listBusinesses;
  const scanOne = deps.scanOne ?? scanBusiness;
  /* c8 ignore stop */
  const timeBudgetMs = deps.timeBudgetMs ?? SWEEP_TIME_BUDGET_MS;
  const nowMs = deps.nowMs ?? Date.now;
  const startedAt = nowMs();
  // Stable id order, so a resume position means the same thing on
  // every run no matter what order listBusinesses returns.
  const businesses = (await list()).filter(isScannableBusiness).sort((a, b) => a.id.localeCompare(b.id));
  // Resume is inclusive: the stored id is the first tenant the next
  // run should scan. A stored id that is gone (tenant deleted or
  // offline) starts at the first greater id; past the end wraps to
  // the top, since everything after it was already covered.
  let startIndex = 0;
  if (deps.resumeFrom) {
    const resumeFrom = deps.resumeFrom;
    const at = businesses.findIndex((b) => b.id === resumeFrom);
    if (at !== -1) {
      startIndex = at;
    } else {
      const after = businesses.findIndex((b) => b.id > resumeFrom);
      startIndex = after === -1 ? 0 : after;
    }
  }
  const queue = businesses.slice(startIndex);
  const findings: KnowledgeConflictFinding[] = [];
  const result: ScanAllResult = {
    scanned: 0,
    newConflicts: 0,
    deduped: 0,
    alertsSent: 0,
    errors: [],
    partial: false,
    unscanned: [],
    resumeFrom: null,
    findings
  };
  let attempted = 0;
  while (attempted < queue.length) {
    // Budget check per batch, not per tenant: a batch already in
    // flight runs to completion, so one slow tenant cannot strand the
    // tenants behind it mid-batch, and the stop point stays a clean
    // batch boundary the next run can resume from.
    if (nowMs() - startedAt >= timeBudgetMs) break;
    // Route-cap guard (fix 4): do not start a batch unless a
    // worst-case batch still fits under the route cap. A timeout kill
    // writes no cron_sweep_runs row, so a batch that overruns would
    // rescan the head and starve the tail on the next run; stopping
    // early still writes the resume row for the unscanned tenants.
    if (nowMs() - startedAt + SWEEP_BATCH_RESERVE_MS > SWEEP_ROUTE_CAP_MS) break;
    const batch = queue.slice(attempted, attempted + SWEEP_SCAN_CONCURRENCY);
    const settled = await Promise.allSettled(
      batch.map((business) => scanOne(business.id, { ...deps, dryRun }))
    );
    for (let i = 0; i < batch.length; i += 1) {
      const business = batch[i];
      const outcome = settled[i];
      if (outcome.status === "fulfilled") {
        result.scanned += 1;
        result.newConflicts += outcome.value.newConflicts;
        result.deduped += outcome.value.deduped;
        result.alertsSent += outcome.value.alertsSent;
        const finding = outcome.value.finding;
        if (
          finding &&
          (finding.conflicts.length > 0 || (finding.dropped?.length ?? 0) > 0)
        ) {
          findings.push(finding);
        }
      } else {
        const reason = outcome.reason;
        const message = reason instanceof Error ? reason.message : String(reason);
        result.errors.push({ businessId: business.id, message });
        logger.error("knowledge-contradiction-sweep: tenant scan failed", {
          businessId: business.id,
          error: message
        });
      }
    }
    attempted += batch.length;
  }
  const unscanned = queue.slice(attempted).map((b) => b.id);
  if (unscanned.length > 0) {
    // A partial sweep must be visible, not a silent timeout: the
    // error entry is what withSweepRun counts into error_count, which
    // is what the cron-sweep-watchdog reads to email the operator.
    // The resume position rides the same result into the
    // cron_sweep_runs summary, so the next run picks these tenants up.
    result.partial = true;
    result.unscanned = unscanned;
    result.resumeFrom = unscanned[0];
    const message =
      `partial sweep: time budget exhausted with ${unscanned.length} of ${queue.length} ` +
      `tenants unscanned, resumes next run from ${result.resumeFrom}`;
    result.errors.push({ businessId: "sweep", message });
    logger.error("knowledge-contradiction-sweep: partial sweep, tenants unscanned", {
      scanned: result.scanned,
      unscanned: unscanned.length,
      total: queue.length,
      resumeFrom: result.resumeFrom
    });
  }
  return result;
}
