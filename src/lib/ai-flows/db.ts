/**
 * AiFlows persistence (Next.js / service-role side).
 *
 * The only app-code writer of `ai_flows` and the owner-facing reader of
 * `ai_flow_runs` / `ai_flow_run_steps` (the async ai-flow-worker writes runs via
 * the service role from the edge runtime). All definition writes go through
 * `parseAiFlowDefinition` so a malformed automation can never be persisted.
 *
 * Schema: supabase/migrations/20260608000000_ai_flows.sql.
 */
import {
  AIFLOW_CAPTURE_HTML_LABEL,
  AIFLOW_CAPTURE_HTML_MAX_BYTES,
  AIFLOW_CAPTURE_HTML_MAX_FILES,
  AIFLOW_CAPTURE_HTML_MAX_TOTAL_BYTES,
  AIFLOW_CAPTURE_IMAGE_MAX_BYTES,
  AIFLOW_CAPTURE_IMAGE_MAX_COUNT,
  AIFLOW_CAPTURE_SIGNED_URL_TTL_S
} from "@/lib/ai-flows/capture-limits";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  AIFLOW_SCREENSHOT_BUCKET,
  listStoredFileNames
} from "@/lib/ai-flows/screenshot-retention";
import {
  DASHBOARD_PAGE_SIZE,
  decodeKeysetCursor,
  keysetOrFilter,
  sliceKeysetPage,
  type SortDir
} from "@/lib/dashboard/keyset";
import {
  type AiFlowDefinition,
  parseAiFlowDefinition
} from "@/lib/ai-flows/schema";
import { hasAdminMfa } from "@/lib/auth/admin-aal";
import {
  applyDebugLevelWrite,
  debugMaxPathsFromResult,
  DebugMaxForbiddenError,
  isDebugMaxStoragePath,
  stripDebugMaxResult,
  withDebugLevelDecision,
  withoutDebugMax,
  type DebugLevelActor
} from "../../../supabase/functions/_shared/ai_flows/debug_capture";
import { softDeleteContentRows } from "@/lib/residency/row-delete";
import { isVpsReadMode, readMovedRows } from "@/lib/residency/read";
import { reentryBlocked } from "../../../supabase/functions/_shared/ai_flows/reentry";
import { isTestModeTrigger } from "../../../supabase/functions/_shared/ai_flows/test_mode";
import {
  dripContextFields,
  dripFloorMs,
  dripIntervalMs,
  isDripRepaceEligible,
  planDripEnrollment,
  readDripAnchor,
  type DripWindow
} from "../../../supabase/functions/_shared/ai_flows/drip_pacing";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

/** Use the caller-supplied client or lazily create a service-role one. */
async function resolveDb(client?: SupabaseClient): Promise<SupabaseClient> {
  return client ?? (await createSupabaseServiceClient());
}

export const AI_FLOW_NAME_MAX = 120;

export type AiFlowRow = {
  id: string;
  business_id: string;
  name: string;
  enabled: boolean;
  definition: AiFlowDefinition;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  /**
   * ISO timestamp of this flow's most-recent run, or null when it has never
   * run. Computed by {@link listAiFlows} (not a stored column) so the dashboard
   * can sort flows by activity and show "last run X ago".
   */
  last_run_at?: string | null;
  /**
   * When `enabled` last flipped (stamped by the trg_ai_flows_enabled_changed
   * DB trigger only on an actual change). NULL = never toggled since
   * creation, display falls back to created_at.
   */
  enabled_changed_at?: string | null;
};

export type AiFlowRunStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "awaiting_agent"
  | "awaiting_reply"
  | "awaiting_call"
  | "done"
  | "failed"
  | "canceled";

export type AiFlowRunRow = {
  id: string;
  flow_id: string;
  business_id: string;
  status: AiFlowRunStatus;
  context: Record<string, unknown>;
  current_step: number;
  /** Total worker claims, including benign re-claims (escalation/resume/defer). */
  attempt_count: number;
  /** Transient-ERROR retries only, what dead-lettering and the UI key off. */
  error_retry_count: number;
  /** Quiet-hour deferral: the claim RPC skips the run until this passes. */
  earliest_claim_at: string | null;
  last_error: string | null;
  claimed_at: string | null;
  dedupe_key: string | null;
  awaiting_agent_e164: string | null;
  respond_by_at: string | null;
  created_at: string;
  updated_at: string;
};

export type AiFlowRunStepRow = {
  id: string;
  run_id: string;
  business_id: string;
  step_index: number;
  step_type: string;
  status: "pending" | "running" | "done" | "failed" | "skipped";
  result: Record<string, unknown> | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  /**
   * Short-lived signed URL for the step's stored browse screenshot, when one
   * was captured (the bucket is private). Attached by the run-detail reader, not
   * a stored column. Lets the dashboard "investigate" a run by showing what each
   * browser step (or the step that failed) actually saw.
   */
  screenshot_url?: string | null;
  /**
   * Signed URL for the "before actions" screenshot, only present on a failed
   * browse_action step. Pairs with `screenshot_url` (the stuck page) to show the
   * page state going into the step vs. where it broke.
   */
  screenshot_before_url?: string | null;
  /**
   * Short-lived signed URL for the captured page source (raw HTML) paired with
   * `screenshot_url`, when one was stored. Lets the investigate view link the
   * exact markup behind a step's screenshot.
   */
  source_url?: string | null;
  /** Signed URL for the page source paired with `screenshot_before_url`. */
  source_before_url?: string | null;
  /**
   * Signed URLs for debug-max captures, keyed by storage path. Present only
   * when a verified platform admin asked for them. Tenants never receive
   * the `debug_max` payload or these URLs.
   */
  debug_max_urls?: Record<string, string>;
};

/** Private bucket the ai-flow-worker writes browse screenshots into. */
const SCREENSHOT_BUCKET = AIFLOW_SCREENSHOT_BUCKET;
const CAPTURE_LIST_PAGE = 100;
const CAPTURE_LIST_MAX = 500;
const CAPTURE_SIGN_BATCH = 100;
/** step-N/ then attempt-K/. Files live in the attempt folder. Do not go deeper. */
const CAPTURE_LIST_MAX_DEPTH = 2;
/**
 * Stop the folder walk after this many storage list calls. Checked before
 * the next call. A debug-max run costs one call for the run root, one per
 * step folder, and one per attempt folder, so 8 was too small for a real
 * run (step 23 never got opened). 64 covers a few dozen steps with a couple
 * of attempts. Past that, the lowest step numbers are the ones already read.
 */
const CAPTURE_LIST_MAX_CALLS = 64;
/** Debug-max directories. Tenants do not open these. */
const CAPTURE_STEP_DIR = /^step-(\d+)$/;
const CAPTURE_ATTEMPT_DIR = /^attempt-(\d+)$/;
const CAPTURE_LEGACY_NAME = /^step-(\d+)(?:-([A-Za-z0-9]+))?\.(jpg|html)$/;
const CAPTURE_NESTED_NAME =
  /^step-(\d+)\/attempt-(\d+)\/action-(\d+)-(before|after)\.(jpg|html)$/;
const CAPTURE_MANIFEST_NAME = /^step-(\d+)\/attempt-(\d+)\/manifest\.json$/;
const CAPTURE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One column list in two shapes: the box data API takes an array of names,
 * supabase-js takes the comma string AND needs it to stay a literal (it
 * parses the literal to type the row, so deriving it with .join() erases
 * that inference). They are therefore declared side by side and pinned
 * equal by a test, which is what stops a routed read and its central twin
 * from drifting a column apart.
 */
const FLOW_COLS =
  "id,business_id,name,enabled,definition,created_by,created_at,updated_at,enabled_changed_at";
export const FLOW_COLUMNS = [
  "id",
  "business_id",
  "name",
  "enabled",
  "definition",
  "created_by",
  "created_at",
  "updated_at",
  "enabled_changed_at"
] as const;
export const FLOW_COLS_FOR_TEST = FLOW_COLS;
const RUN_COLS =
  "id,flow_id,business_id,status,context,current_step,attempt_count,error_retry_count,earliest_claim_at,last_error,claimed_at,dedupe_key,awaiting_agent_e164,respond_by_at,created_at,updated_at";
const STEP_COLS =
  "id,run_id,business_id,step_index,step_type,status,result,debug_capture,error,created_at,updated_at";

function normalizeName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > AI_FLOW_NAME_MAX) {
    throw new Error(`ai_flow name must be 1-${AI_FLOW_NAME_MAX} characters`);
  }
  return trimmed;
}

export async function listAiFlows(
  businessId: string,
  client?: SupabaseClient
): Promise<AiFlowRow[]> {
  const db = await resolveDb(client);
  // `ai_flows` is residency-moved, so a vps tenant's flows are served from
  // their own box. Central still holds them too (the purge KEEPS ai_flows,
  // see RESIDENCY_CENTRAL_PURGED_TABLES), so this is on-box serving rather
  // than a correctness fix. The box read is still allowed to throw: an
  // unreachable box must reach the page as a failure, not as an empty
  // AiFlows list that reads as "you have none".
  const fetchFlows = async (): Promise<AiFlowRow[]> => {
    if (await isVpsReadMode(businessId, db)) {
      return await readMovedRows<AiFlowRow>(businessId, {
        table: "ai_flows",
        columns: [...FLOW_COLUMNS],
        filters: [
          { column: "business_id", op: "eq", value: businessId },
          { column: "deleted_at", op: "is", value: null }
        ],
        order: [{ column: "created_at", ascending: false }]
      });
    }
    const { data, error } = await db
      .from("ai_flows")
      .select(FLOW_COLS)
      .eq("business_id", businessId)
      .is("deleted_at", null)
      .order("created_at", { ascending: false });
    if (error) throw new Error(`listAiFlows: ${error.message}`);
    return (data ?? []) as AiFlowRow[];
  };
  const flows = await fetchFlows();

  // Attach each flow's most-recent run time so the dashboard can sort by
  // activity (most-recently-run first). Read runs newest-first and keep the
  // first time seen per flow. A failure here must not blank the list, so on
  // error we fall back to the created_at order above.
  // `ai_flow_runs` is NOT residency-moved (see RESIDENCY_MOVED_TABLES), so
  // this one stays central for every tenant. Only the flows above moved.
  const lastRunByFlow = new Map<string, string>();
  const { data: runRows } = await db
    .from("ai_flow_runs")
    .select("flow_id, created_at")
    .eq("business_id", businessId)
    .order("created_at", { ascending: false });
  for (const r of (runRows ?? []) as Array<{ flow_id: string; created_at: string }>) {
    if (!lastRunByFlow.has(r.flow_id)) lastRunByFlow.set(r.flow_id, r.created_at);
  }
  for (const f of flows) f.last_run_at = lastRunByFlow.get(f.id) ?? null;

  // Most-recently-run first; flows that have never run sort last (by their
  // existing created_at order, since the input array is already created_at desc).
  return flows.sort((a, b) => {
    const ar = a.last_run_at;
    const br = b.last_run_at;
    if (ar && br) return ar < br ? 1 : ar > br ? -1 : 0;
    if (ar) return -1;
    if (br) return 1;
    return 0;
  });
}

/** Name + step tree for a set of flow ids, as the Task Center needs them. */
export type AiFlowDefinitionRow = {
  id: string;
  name: string;
  definition: { steps?: unknown } | null;
};

/** Projection shared by the box and central paths so they cannot drift. */
const FLOW_DEFINITION_COLUMNS = ["id", "name", "definition"] as const;

/** The two fields enqueueAiFlowRun's soft-delete and pacing gates need. */
const FLOW_GATE_COLUMNS = ["definition", "deleted_at"] as const;

/**
 * The named flows behind a set of runs.
 *
 * `ai_flows` is a residency-moved table, so for a tenant in vps mode the
 * definitions are served from that tenant's own box. `vpsReadMode` is
 * resolved once by the caller and passed in, so a route running several
 * routed reads makes one decision.
 *
 * CORRECTION (2026-08-20): this comment used to say a central read "returns
 * nothing" for a vps tenant. That is wrong. `residency_purge_business()`
 * (20260707192939_residency_purge.sql) deliberately KEEPS `ai_flows`
 * central, along with contacts, threads, chat and url memory, "until the
 * engine's own reads are residency-routed". Central holds every row, and
 * because central is still the write ingress it is the FRESHER copy.
 *
 * That matters here, because this file does not agree with itself:
 * `getAiFlow`, `listAiFlows` and `createAiFlow` below all read central. A
 * create followed immediately by a list therefore misses the new row until
 * the journal replayer's next tick. Routing this one reader bought no
 * compliance and cost that window. Whether to fix it by routing the rest or
 * by returning this reader to central is an open decision, recorded in
 * MIXED_ROUTING_EXCEPTIONS in tests/residency-read-coverage.test.ts.
 */
export async function listAiFlowDefinitions(
  businessId: string,
  flowIds: readonly string[],
  opts: { client?: SupabaseClient; vpsReadMode: boolean }
): Promise<AiFlowDefinitionRow[]> {
  // Nothing to fetch, and an empty `in` list is an outright error on the box.
  if (flowIds.length === 0) return [];
  if (opts.vpsReadMode) {
    return await readMovedRows<AiFlowDefinitionRow>(businessId, {
      table: "ai_flows",
      columns: [...FLOW_DEFINITION_COLUMNS],
      filters: [
        // The box serves exactly one tenant, so this is already implicit,
        // but every other box read carries it and an id-only filter would
        // be the one place a mis-replicated row could surface unscoped.
        { column: "business_id", op: "eq", value: businessId },
        { column: "id", op: "in", value: [...flowIds] }
      ]
    });
  }
  const db = await resolveDb(opts.client);
  // Central mirrors exactly: ids alone, with no business_id filter, because
  // the ids come from this business's own runs.
  const { data, error } = await db
    .from("ai_flows")
    .select(FLOW_DEFINITION_COLUMNS.join(", "))
    .in("id", [...flowIds]);
  if (error) throw new Error(`listAiFlowDefinitions: ${error.message}`);
  return (data as unknown as AiFlowDefinitionRow[] | null) ?? [];
}

export async function getAiFlow(
  businessId: string,
  id: string,
  client?: SupabaseClient
): Promise<AiFlowRow | null> {
  const db = await resolveDb(client);
  // Residency-moved, same reasoning as listAiFlows: for a vps tenant the row
  // is on their box, and a central miss here is indistinguishable from "this
  // flow does not exist". The box read throws rather than returning null so
  // an unreachable box cannot masquerade as a deleted flow.
  if (await isVpsReadMode(businessId, db)) {
    const rows = await readMovedRows<AiFlowRow>(businessId, {
      table: "ai_flows",
      columns: [...FLOW_COLUMNS],
      filters: [
        { column: "business_id", op: "eq", value: businessId },
        { column: "id", op: "eq", value: id },
        { column: "deleted_at", op: "is", value: null }
      ],
      limit: 1
    });
    return rows[0] ?? null;
  }
  const { data, error } = await db
    .from("ai_flows")
    .select(FLOW_COLS)
    .eq("business_id", businessId)
    .eq("id", id)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) throw new Error(`getAiFlow: ${error.message}`);
  return (data as AiFlowRow | null) ?? null;
}

export type CreateAiFlowInput = {
  businessId: string;
  name: string;
  enabled?: boolean;
  definition: unknown;
  createdBy?: string | null;
  /**
   * Who is writing debug level. Omitted means not a platform admin, so
   * debug max is refused. `isAdminFlag` is ignored by the gate.
   */
  debugActor?: DebugLevelActor;
};

function definitionWithDebugGate(
  definition: AiFlowDefinition,
  stored: { debugLevel?: string; debugMaxUntil?: string; captureStepScreenshots?: boolean } | null,
  actor: DebugLevelActor | undefined
): AiFlowDefinition {
  const decision = applyDebugLevelWrite({
    email: actor?.email,
    aal: actor?.aal,
    adminEmail: process.env.ADMIN_EMAIL,
    isAdminFlag: actor?.isAdminFlag,
    stored,
    incoming: definition.options ?? null,
    nowMs: Date.now()
  });
  if (!decision.ok) throw new DebugMaxForbiddenError();
  return withDebugLevelDecision(definition, decision) as AiFlowDefinition;
}

export async function createAiFlow(
  input: CreateAiFlowInput,
  client?: SupabaseClient
): Promise<AiFlowRow> {
  const name = normalizeName(input.name);
  const parsed = parseAiFlowDefinition(input.definition);
  const maySetMax = hasAdminMfa(input.debugActor?.email, input.debugActor?.aal);
  const definition = maySetMax
    ? definitionWithDebugGate(parsed, null, input.debugActor)
    : (withoutDebugMax(parsed) as AiFlowDefinition);
  const db = await resolveDb(client);
  const { data, error } = await db
    .from("ai_flows")
    .insert({
      business_id: input.businessId,
      name,
      // New flows go live on creation unless the caller opts out (e.g. the
      // "duplicate" path passes enabled:false to avoid two identical flows
      // firing on the same trigger). Matches the column default.
      enabled: input.enabled ?? true,
      definition,
      created_by: input.createdBy ?? null
    })
    .select(FLOW_COLS)
    .single();
  if (error) throw new Error(`createAiFlow: ${error.message}`);
  return data as AiFlowRow;
}

export type UpdateAiFlowInput = {
  businessId: string;
  id: string;
  name?: string;
  enabled?: boolean;
  definition?: unknown;
  /**
   * Provenance handed to the ai_flows_snapshot_definition trigger, which
   * copies it onto the version row it writes and then clears it (migration
   * 20260822182135), so the columns are a write-only carrier, never readable
   * state. Best effort: the snapshot happens either way, an unstamped edit
   * just lands in the history with a null source.
   *
   * Fail closed on authenticated paths: when a caller stamps an editSource
   * (dashboard, MCP, an agent surface, white-glove), the actor must come
   * with it. A stamped source with a missing actor refuses the write
   * instead of recording another unattributed version, which is how the
   * Oct 14 dashboard edit landed with actor null. Unstamped writes (debug
   * scripts, one-shots, direct SQL) still land with a null source: the
   * snapshot is never at the writer's discretion, only the attribution is.
   */
  editSource?: string;
  editActor?: string | null;
  /**
   * Stamped onto queued step-0 runs canceled because this update turned the
   * flow off. Not written to the flow row (that would change version
   * attribution). Null when the caller has no user id.
   */
  runCanceledBy?: string | null;
  /** See CreateAiFlowInput.debugActor. */
  debugActor?: DebugLevelActor;
};

export async function updateAiFlow(
  input: UpdateAiFlowInput,
  client?: SupabaseClient
): Promise<AiFlowRow> {
  const patch: Record<string, unknown> = {};
  if (input.name !== undefined) patch.name = normalizeName(input.name);
  if (input.enabled !== undefined) patch.enabled = input.enabled;
  const db = await resolveDb(client);
  if (input.definition !== undefined) {
    const parsed = parseAiFlowDefinition(input.definition);
    const existing = await getAiFlow(input.businessId, input.id, db);
    patch.definition = definitionWithDebugGate(
      parsed,
      existing?.definition.options ?? null,
      input.debugActor
    );
  }
  if (Object.keys(patch).length === 0) {
    throw new Error("updateAiFlow: nothing to update");
  }
  // Fail closed: a stamped source with no actor is an authenticated path
  // that forgot who made the edit, and the version row it writes would
  // record another unattributed change. Refuse before touching the row.
  // The emptiness check above runs first on purpose: provenance alone is
  // never a change, so a stamp-only call still reports "nothing to update".
  if (
    input.editSource !== undefined &&
    input.editSource.trim().length > 0 &&
    (input.editActor === undefined ||
      input.editActor === null ||
      input.editActor.trim().length === 0)
  ) {
    throw new Error(
      `updateAiFlow: editSource "${input.editSource}" requires an editActor; refusing to write an unattributed flow version`
    );
  }
  // Stamped alongside the change, never counted as a change itself: an
  // update carrying ONLY provenance would rewrite the attribution of an edit
  // that already happened, so the emptiness check above runs first.
  if (input.editSource !== undefined) patch.edit_source = input.editSource;
  if (input.editActor !== undefined) patch.edit_actor = input.editActor;
  const { data, error } = await db
    .from("ai_flows")
    .update(patch)
    .eq("business_id", input.businessId)
    .eq("id", input.id)
    .is("deleted_at", null)
    .select(FLOW_COLS)
    .single();
  if (error) throw new Error(`updateAiFlow: ${error.message}`);
  // Turning a flow off releases its unsent first steps. In-flight runs
  // (current_step > 0) keep going. New enrollments after a re-enable then
  // start from now instead of behind a queue that was never going to send.
  if (input.enabled === false) {
    await cancelQueuedFlowRuns(
      {
        businessId: input.businessId,
        flowId: input.id,
        canceledBy: input.runCanceledBy ?? input.editActor ?? null,
        reason: "flow_disabled"
      },
      db
    );
  }
  return data as AiFlowRow;
}

/**
 * Soft-delete an AiFlow: stamp deleted_at/deleted_by and force enabled=false.
 * Owner list/get hide the row; admin restore clears the stamp (flow stays
 * disabled). Runs stay attached: no hard DELETE / CASCADE.
 */
export async function deleteAiFlow(
  businessId: string,
  id: string,
  deletedBy: string | null = null,
  client?: SupabaseClient
): Promise<void> {
  const db = await resolveDb(client);
  try {
    const result = await softDeleteContentRows(
      businessId,
      "ai_flows",
      [{ column: "id", op: "eq", value: id }],
      deletedBy,
      { client: db },
      { enabled: false }
    );
    // Queued step-0 runs are not a cascade delete: they are canceled so a
    // flow that is gone cannot still send its unsent first steps. This runs
    // even when the stamp matched nothing, so a retry after a cancel failure
    // still releases the queue.
    await cancelQueuedFlowRuns(
      {
        businessId,
        flowId: id,
        canceledBy: deletedBy,
        reason: "flow_disabled"
      },
      db
    );
    if (result.central === 0 && (result.box ?? 0) === 0) {
      // Idempotent no-op when already gone / never existed, match the old
      // hard-delete's silent "0 rows" behavior.
      return;
    }
  } catch (err) {
    throw new Error(
      `deleteAiFlow: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export type EnqueueAiFlowRunInput = {
  businessId: string;
  flowId: string;
  /** Becomes the run's `context.trigger` (what {{trigger.x}} renders from). */
  trigger: Record<string, unknown>;
  /**
   * Seed vars for `context.vars` (what {{vars.x}} renders from before any
   * extraction step runs). Used by callers that already KNOW the lead's
   * identity, e.g. the texting coworker's start_aiflow_for_contact seeds
   * lead_phone so send steps work without an extract_text step.
   */
  vars?: Record<string, unknown>;
  /** Exactly-once key per (flow, dedupeKey); null skips deduplication. */
  dedupeKey?: string | null;
  /**
   * When set, the worker's claim RPC skips the run until this ISO timestamp
   * passes (same `earliest_claim_at` mechanism quiet-hour deferrals use).
   * Lets bulk enqueues (lead-backlog import) drip runs out over time.
   */
  earliestClaimAt?: string | null;
};

/**
 * Insert a queued run for the worker to claim, the Node-side counterpart of
 * the Telnyx webhook's enqueue (manual "Run now", inbound-email triggers).
 * Returns the row, or null when `dedupeKey` was already enqueued for this
 * flow (unique-violation 23505, the benign "another poller tick got here
 * first" outcome) or when the flow blocks re-entry and `trigger.from`
 * already has a run of it (same "already handled" outcome for callers).
 */
export async function enqueueAiFlowRun(
  input: EnqueueAiFlowRunInput,
  client?: SupabaseClient
): Promise<AiFlowRunRow | null> {
  const db = await resolveDb(client);
  // One definition read serves both flow-level enqueue gates below (re-entry
  // and drip). Best-effort: on a read failure both gates default to "no
  // gate", losing the lead is worse than a duplicate or a burst.
  let definition: { drip?: { intervalMinutes?: number }; timeWindow?: DripWindow } | null = null;
  try {
    type FlowGateRow = {
      definition?: { drip?: { intervalMinutes?: number }; timeWindow?: DripWindow };
      deleted_at?: string | null;
    };
    // Residency-moved. Unrouted, a vps tenant read nothing here and every
    // gate below silently defaulted open: a soft-deleted flow still accepted
    // runs, re-entry stopped blocking repeat enrollments, and drip pacing
    // stopped staggering. The run itself always enqueued, so this was never
    // "automations stop", it was "the gates stop".
    //
    // The box read deliberately sits INSIDE the existing try. An unreachable
    // box then lands in the same catch a central read failure does, which
    // keeps the contract stated above: gates default to no gate, because
    // losing the lead is worse than a duplicate or a burst. Letting it throw
    // out of here would invert that on purpose-built behavior.
    const row: FlowGateRow | null = (await isVpsReadMode(input.businessId, db))
      ? ((
          await readMovedRows<FlowGateRow>(input.businessId, {
            table: "ai_flows",
            columns: [...FLOW_GATE_COLUMNS],
            filters: [
              { column: "business_id", op: "eq", value: input.businessId },
              { column: "id", op: "eq", value: input.flowId }
            ],
            limit: 1
          })
        )[0] ?? null)
      : (((
          await db
            .from("ai_flows")
            .select(FLOW_GATE_COLUMNS.join(", "))
            .eq("id", input.flowId)
            .maybeSingle()
        ).data as FlowGateRow | null) ?? null);
    if (row?.deleted_at) {
      // Soft-deleted flows must not accept new runs (in-flight worker loads
      // by id without this gate so already-queued runs can finish).
      return null;
    }
    definition = row?.definition ?? null;
  } catch (e) {
    console.error("enqueueAiFlowRun definition read", e);
  }

  // Re-entry gate (options.allowReentry === false): a contact who already
  // has a (non-test) run of this flow is not enrolled again. Test runs
  // bypass the gate entirely, testing must always work. The trigger sender
  // (phone OR email, depending on channel) is the identity key; the gate
  // expands it through the contact records for cross-channel matching.
  if (!isTestModeTrigger(input.trigger) && definition) {
    const from = typeof input.trigger.from === "string" ? input.trigger.from : "";
    if (await reentryBlocked(db, input.businessId, input.flowId, definition, from)) {
      return null;
    }
  }

  // Drip pacing (definition.drip). The anchor is the latest
  // context.drip_slot_at among queued step-0 runs, never a delay hold or
  // a later step. An explicit earliestClaimAt from the caller wins (the
  // backlog import computes its own spacing) and is itself the marker when
  // the flow drips. Best-effort: a read failure enqueues immediately.
  // Same planner as the Edge contact-event path (drip_pacing.ts).
  let anchorMs: number | null = null;
  let queuedCount = 0;
  // A failed anchor read drops pacing for THIS enrollment (claimable now,
  // no marker), same as the Edge contact-event path. An explicit caller
  // slot still wins: the backlog already computed it.
  let pace = !input.earliestClaimAt && dripIntervalMs(definition?.drip?.intervalMinutes) !== null;
  if (pace) {
    try {
      const anchor = await readDripAnchor(db, input.flowId, input.businessId);
      anchorMs = anchor.anchorMs;
      queuedCount = anchor.queuedCount;
    } catch (e) {
      pace = false;
      console.error("enqueueAiFlowRun drip", e);
    }
  }
  const plan = planDripEnrollment({
    nowMs: Date.now(),
    intervalMinutes: pace || input.earliestClaimAt ? definition?.drip?.intervalMinutes : undefined,
    anchorMs,
    queuedCount,
    window: definition?.timeWindow ?? null,
    explicitClaimIso: input.earliestClaimAt ?? null
  });
  const earliestClaimAt = plan.earliestClaimAt;
  const { data, error } = await db
    .from("ai_flow_runs")
    .insert({
      flow_id: input.flowId,
      business_id: input.businessId,
      status: "queued",
      context: {
        trigger: input.trigger,
        ...(input.vars && Object.keys(input.vars).length > 0 ? { vars: input.vars } : {}),
        ...dripContextFields(plan)
      },
      current_step: 0,
      dedupe_key: input.dedupeKey ?? null,
      ...(earliestClaimAt ? { earliest_claim_at: earliestClaimAt } : {})
    })
    .select(RUN_COLS)
    .single();
  if (error) {
    if ((error as { code?: string }).code === "23505") return null;
    throw new Error(`enqueueAiFlowRun: ${error.message}`);
  }
  return data as AiFlowRunRow;
}

export type ListRunsOptions = {
  flowId?: string;
  status?: AiFlowRunStatus;
  limit?: number;
};

export async function listAiFlowRuns(
  businessId: string,
  options: ListRunsOptions = {},
  client?: SupabaseClient
): Promise<AiFlowRunRow[]> {
  const db = await resolveDb(client);
  let query = db
    .from("ai_flow_runs")
    .select(RUN_COLS)
    .eq("business_id", businessId);
  if (options.flowId) query = query.eq("flow_id", options.flowId);
  if (options.status) query = query.eq("status", options.status);
  const { data, error } = await query
    .order("created_at", { ascending: false })
    .limit(Math.max(1, Math.min(options.limit ?? 50, 200)));
  if (error) throw new Error(`listAiFlowRuns: ${error.message}`);
  return (data ?? []) as AiFlowRunRow[];
}

export type AiFlowRunPage = {
  rows: AiFlowRunRow[];
  nextCursor: string | null;
};

/** Keyset page of run history. `created_at` plus id, newest first. */
export async function listAiFlowRunsPage(
  businessId: string,
  options: {
    flowId?: string;
    status?: AiFlowRunStatus;
    cursor?: string | null;
    limit?: number;
    dir?: SortDir;
  } = {},
  client?: SupabaseClient
): Promise<AiFlowRunPage> {
  const db = await resolveDb(client);
  const limit = Math.max(1, Math.min(options.limit ?? DASHBOARD_PAGE_SIZE, 100));
  const dir: SortDir = options.dir ?? "desc";
  const ascending = dir === "asc";
  let query = db.from("ai_flow_runs").select(RUN_COLS).eq("business_id", businessId);
  if (options.flowId) query = query.eq("flow_id", options.flowId);
  if (options.status) query = query.eq("status", options.status);
  const cursor = decodeKeysetCursor(options.cursor);
  if (cursor) query = query.or(keysetOrFilter("created_at", cursor, dir));
  const { data, error } = await query
    .order("created_at", { ascending })
    .order("id", { ascending })
    .limit(limit + 1);
  if (error) throw new Error(`listAiFlowRunsPage: ${error.message}`);
  return sliceKeysetPage((data ?? []) as AiFlowRunRow[], limit, (row) => ({
    at: row.created_at,
    id: row.id
  }));
}

export async function getAiFlowRun(
  businessId: string,
  runId: string,
  client?: SupabaseClient
): Promise<AiFlowRunRow | null> {
  const db = await resolveDb(client);
  const { data, error } = await db
    .from("ai_flow_runs")
    .select(RUN_COLS)
    .eq("business_id", businessId)
    .eq("id", runId)
    .maybeSingle();
  if (error) throw new Error(`getAiFlowRun: ${error.message}`);
  return (data as AiFlowRunRow | null) ?? null;
}

export async function listAiFlowRunSteps(
  businessId: string,
  runId: string,
  client?: SupabaseClient,
  options?: { viewerEmail?: string | null; viewerAal?: string | null }
): Promise<AiFlowRunStepRow[]> {
  const db = await resolveDb(client);
  const { data, error } = await db
    .from("ai_flow_run_steps")
    .select(STEP_COLS)
    .eq("business_id", businessId)
    .eq("run_id", runId)
    .order("step_index", { ascending: true });
  if (error) throw new Error(`listAiFlowRunSteps: ${error.message}`);
  const steps = ((data ?? []) as Array<AiFlowRunStepRow & { debug_capture?: unknown }>).map(
    (step) => {
      const { debug_capture: capture, ...rest } = step;
      if (!capture || typeof capture !== "object" || Array.isArray(capture)) return rest;
      const result =
        rest.result && typeof rest.result === "object" && !Array.isArray(rest.result)
          ? { ...rest.result }
          : {};
      return { ...rest, result: { ...result, debug_max: capture } };
    }
  );
  const includeDebugMax = hasAdminMfa(options?.viewerEmail, options?.viewerAal);
  const visible = includeDebugMax
    ? steps
    : steps.map((step) => ({
        ...step,
        result: stripDebugMaxResult(step.result)
      }));
  return await attachScreenshotUrls(db, visible, includeDebugMax);
}

/**
 * Sign short-lived URLs for paths in the private screenshots bucket.
 * Best-effort: a failed batch is skipped, and the caller leaves those URLs
 * empty rather than failing the whole read. Shared by the dashboard run
 * detail and `listAiFlowRunCaptures`.
 */
async function signAiFlowCapturePaths(
  db: SupabaseClient,
  paths: string[]
): Promise<Map<string, string>> {
  const signedByPath = new Map<string, string>();
  const unique = [...new Set(paths)];
  const storage = db.storage.from(SCREENSHOT_BUCKET);
  for (let i = 0; i < unique.length; i += CAPTURE_SIGN_BATCH) {
    const batch = unique.slice(i, i + CAPTURE_SIGN_BATCH);
    const { data, error } = await storage.createSignedUrls(batch, AIFLOW_CAPTURE_SIGNED_URL_TTL_S);
    if (error || !data) continue;
    for (const entry of data) {
      if (entry.path && entry.signedUrl) signedByPath.set(entry.path, entry.signedUrl);
    }
  }
  return signedByPath;
}

/**
 * Which stored paths are still in the bucket.
 *
 * Null means the list failed (or a path could not be checked): the caller
 * signs every path rather than hiding a capture that is probably still there.
 * A path with no folder prefix cannot be listed, so it is treated as present.
 */
async function presentScreenshotPaths(
  db: SupabaseClient,
  paths: string[]
): Promise<Set<string> | null> {
  const grouped = new Map<string, string[]>();
  const present = new Set<string>();
  for (const path of paths) {
    const slash = path.lastIndexOf("/");
    if (slash <= 0) {
      present.add(path);
      continue;
    }
    const prefix = path.slice(0, slash);
    const group = grouped.get(prefix);
    if (group) group.push(path);
    else grouped.set(prefix, [path]);
  }
  for (const [prefix, wanted] of grouped) {
    const names = await listStoredFileNames(async (folder, options) => {
      const { data, error } = await db.storage.from(SCREENSHOT_BUCKET).list(folder, options);
      if (error) return { data: null, error };
      return { data, error: null };
    }, prefix);
    if (names === null) return null;
    for (const path of wanted) {
      if (names.has(path.slice(prefix.length + 1))) present.add(path);
    }
  }
  return present;
}

/**
 * Sign short-lived URLs for each step that stored a browse screenshot
 * (`result.screenshot_path` / `screenshot_before_path`) and/or its paired page
 * source (`result.source_path` / `source_before_path`). The bucket is private,
 * so the dashboard can only reach either via a signed URL.
 *
 * Objects older than the screenshot retention window are gone. A path that is
 * not in the bucket is left unsigned, and the investigate view says the
 * capture is no longer available. A list failure signs anyway: hiding a live
 * capture because the check failed is worse than a link that 404s, and the
 * image element treats a failed load the same way. A signing failure also
 * leaves the URLs undefined rather than failing the whole run-detail read.
 */
async function attachScreenshotUrls(
  db: SupabaseClient,
  steps: AiFlowRunStepRow[],
  includeDebugMax = false
): Promise<AiFlowRunStepRow[]> {
  type PathKey =
    | "screenshot_path"
    | "screenshot_before_path"
    | "source_path"
    | "source_before_path";
  const allKeys: PathKey[] = [
    "screenshot_path",
    "screenshot_before_path",
    "source_path",
    "source_before_path"
  ];
  const pathOf = (s: AiFlowRunStepRow, key: PathKey) =>
    typeof s.result?.[key] === "string" ? (s.result[key] as string) : "";
  const screenPaths = steps.flatMap((s) =>
    allKeys
      .map((k) => pathOf(s, k))
      .filter((p): p is string => p.length > 0 && (includeDebugMax || !isDebugMaxStoragePath(p)))
  );
  const maxPaths = includeDebugMax
    ? steps.flatMap((s) => debugMaxPathsFromResult(s.result).filter((p) => isDebugMaxStoragePath(p)))
    : [];
  const paths = [...screenPaths, ...maxPaths];
  if (paths.length === 0) return steps;
  const present = await presentScreenshotPaths(db, paths);
  const live = present === null ? paths : paths.filter((p) => present.has(p));
  if (live.length === 0) return steps;
  const signedByPath = await signAiFlowCapturePaths(db, live);
  return steps.map((s) => {
    const mainUrl = signedByPath.get(pathOf(s, "screenshot_path"));
    const beforeUrl = signedByPath.get(pathOf(s, "screenshot_before_path"));
    const sourceUrl = signedByPath.get(pathOf(s, "source_path"));
    const sourceBeforeUrl = signedByPath.get(pathOf(s, "source_before_path"));
    const debugUrls: Record<string, string> = {};
    if (includeDebugMax) {
      for (const path of debugMaxPathsFromResult(s.result)) {
        const url = signedByPath.get(path);
        if (url) debugUrls[path] = url;
      }
    }
    if (!mainUrl && !beforeUrl && !sourceUrl && !sourceBeforeUrl && Object.keys(debugUrls).length === 0) {
      return s;
    }
    return {
      ...s,
      ...(mainUrl ? { screenshot_url: mainUrl } : {}),
      ...(beforeUrl ? { screenshot_before_url: beforeUrl } : {}),
      ...(sourceUrl ? { source_url: sourceUrl } : {}),
      ...(sourceBeforeUrl ? { source_before_url: sourceBeforeUrl } : {}),
      ...(Object.keys(debugUrls).length > 0 ? { debug_max_urls: debugUrls } : {})
    };
  });
}

type CaptureSlotFile = {
  path: string;
  size: number | null;
  updated_at: string | null;
};

type CaptureSlot = {
  step: number;
  variant: string | null;
  screenshot: CaptureSlotFile | null;
  html: CaptureSlotFile | null;
};

function captureFileSize(metadata: unknown): number | null {
  if (typeof metadata !== "object" || metadata === null) return null;
  const record = metadata as { size?: unknown; contentLength?: unknown };
  const raw = record.size ?? record.contentLength;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

type ParsedCapture = {
  step: number;
  attempt: number | null;
  action: number | null;
  phase: "before" | "after" | null;
  variant: string | null;
  kind: "jpg" | "html" | "manifest";
  /** True for step-N/attempt-K/... objects. Tenants do not receive these. */
  debugMax: boolean;
};

/**
 * Names written by the worker.
 *
 * Legacy screens stay at the run root: `step-N.jpg`, `step-N.html`, and the
 * optional `step-N-before` pair.
 *
 * Debug max (PR #2182) nests under the run:
 * `step-N/attempt-K/action-M-before.jpg` (and `.html`), `action-M-after.jpg`
 * (and `.html`), plus `step-N/attempt-K/manifest.json` stored as text/plain.
 */
function parseCaptureRelative(relative: string): ParsedCapture | null {
  const nested = CAPTURE_NESTED_NAME.exec(relative);
  if (nested) {
    return {
      step: Number(nested[1]),
      attempt: Number(nested[2]),
      action: Number(nested[3]),
      phase: nested[4] === "after" ? "after" : "before",
      variant: null,
      kind: nested[5] === "html" ? "html" : "jpg",
      debugMax: true
    };
  }
  const manifest = CAPTURE_MANIFEST_NAME.exec(relative);
  if (manifest) {
    return {
      step: Number(manifest[1]),
      attempt: Number(manifest[2]),
      action: null,
      phase: null,
      variant: null,
      kind: "manifest",
      debugMax: true
    };
  }
  const legacy = CAPTURE_LEGACY_NAME.exec(relative);
  if (!legacy) return null;
  return {
    step: Number(legacy[1]),
    attempt: null,
    action: null,
    phase: null,
    variant: legacy[2] ?? null,
    kind: legacy[3] === "html" ? "html" : "jpg",
    debugMax: false
  };
}

function phaseRank(phase: "before" | "after" | null): number {
  if (phase === "before") return 0;
  if (phase === "after") return 1;
  return 2;
}

function safeStorageName(name: unknown): string | null {
  if (typeof name !== "string" || name.length === 0) return null;
  if (name.includes("/") || name.includes("\\") || name === "." || name === "..") return null;
  return name;
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  // A cut that lands inside a multibyte character walks back to the lead byte
  // so the returned string stays valid UTF-8. The lead byte itself is excluded.
  while ((buf[end] & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

type CaptureStorage = ReturnType<SupabaseClient["storage"]["from"]>;

async function downloadCaptureBytes(storage: CaptureStorage, path: string): Promise<Buffer | null> {
  const { data, error } = await storage.download(path);
  if (error || !data) return null;
  return Buffer.from(await data.arrayBuffer());
}

/**
 * List the screenshots and page source stored for one run.
 *
 * Legacy screens sit at `{businessId}/{runId}/step-N.jpg` and the matching
 * `.html` (plus `step-N-before` when a browse saved the page from before the
 * actions). Debug max (the nested layout from the debug-max work) adds
 * `{businessId}/{runId}/step-N/attempt-K/action-M-before.jpg` and `.html`,
 * the same with `after`, and `step-N/attempt-K/manifest.json` (text/plain).
 * Listing walks folders down to the attempt directory and no further.
 * Folder rows do not count toward the 500-object cap. Files are ordered by
 * step number before that cap, so `step-2` is not dropped in favor of
 * `step-10`. A list error throws: an empty folder and a failed read must
 * not look the same.
 *
 * `includeDebugMax` is only for a verified platform admin. Owners and
 * managers still receive the legacy files. Nested objects are omitted
 * entirely for everyone else, the same idea as stripping `debug_max` from
 * a tenant's run detail.
 */
export async function listAiFlowRunCaptures(
  businessId: string,
  runId: string,
  options?: {
    step?: number;
    includeHtml?: boolean;
    includeImage?: boolean;
    includeDebugMax?: boolean;
  },
  client?: SupabaseClient
): Promise<{
  run_id: string;
  business_id: string;
  expires_in_seconds: number;
  captures: Array<{
    step: number;
    attempt: number | null;
    action: number | null;
    phase: "before" | "after" | null;
    variant: string | null;
    screenshot_path: string | null;
    screenshot_size: number | null;
    screenshot_updated_at: string | null;
    screenshot_url: string | null;
    html_path: string | null;
    html_size: number | null;
    html_updated_at: string | null;
    html_url: string | null;
    html?: string;
    html_truncated?: boolean;
    html_label?: string;
    manifest_path: string | null;
    manifest_size: number | null;
    manifest_updated_at: string | null;
    manifest_url: string | null;
  }>;
  image_note: string | null;
  html_note: string | null;
  skipped_unrecognized: number;
  skipped_note: string | null;
  truncated_note: string | null;
  images: Array<{ data: string; mimeType: "image/jpeg" }>;
}> {
  if (!CAPTURE_ID.test(businessId) || !CAPTURE_ID.test(runId)) {
    throw new Error("listAiFlowRunCaptures: invalid id");
  }
  const db = await resolveDb(client);
  const storage = db.storage.from(SCREENSHOT_BUCKET);
  const root = `${businessId}/${runId}`;
  const stepFilter = options?.step;
  const includeHtml = options?.includeHtml === true;
  const includeImage = options?.includeImage === true;
  const includeDebugMax = options?.includeDebugMax === true;

  type ListedRow = { name?: unknown; id?: unknown; updated_at?: unknown; metadata?: unknown };
  type Collected = { relative: string; row: ListedRow };

  let skipped = 0;
  let listCalls = 0;
  let truncated = false;
  const files: Collected[] = [];
  const listPages = async (folder: string): Promise<ListedRow[]> => {
    const out: ListedRow[] = [];
    for (let offset = 0; ; offset += CAPTURE_LIST_PAGE) {
      if (listCalls >= CAPTURE_LIST_MAX_CALLS) {
        truncated = true;
        break;
      }
      listCalls += 1;
      const { data, error } = await storage.list(folder, {
        limit: CAPTURE_LIST_PAGE,
        offset,
        sortBy: { column: "name", order: "asc" }
      });
      if (error) throw new Error(`listAiFlowRunCaptures: ${error.message}`);
      const rows = (data ?? []) as ListedRow[];
      out.push(...rows);
      // A short page ends the folder. A page longer than the limit is the
      // whole folder in one response (the API ignored limit). Either way,
      // do not ask for the next offset.
      if (rows.length !== CAPTURE_LIST_PAGE) break;
    }
    return out;
  };

  const walk = async (folder: string, relativeDir: string, depth: number): Promise<void> => {
    const rows = await listPages(folder);
    const pending: Array<{ name: string; index: number }> = [];
    for (const row of rows) {
      const name = safeStorageName(row.name);
      // Folders have a null id. They do not consume the object cap.
      if (row.id === null) {
        if (!name) continue;
        const stepDir = CAPTURE_STEP_DIR.exec(name);
        const attemptDir = CAPTURE_ATTEMPT_DIR.exec(name);
        const debugDir = stepDir !== null || attemptDir !== null;
        // step-N/ and attempt-K/ are debug max. Leaving them unopened means
        // a tenant's skipped count cannot reveal that those folders exist.
        if (!includeDebugMax && debugDir) continue;
        // A requested step opens only that step folder, then its attempts.
        // The other step folders are not listed.
        if (stepFilter !== undefined && stepDir && Number(stepDir[1]) !== stepFilter) continue;
        if (stepFilter !== undefined && !debugDir) continue;
        if (depth >= CAPTURE_LIST_MAX_DEPTH) continue;
        const index = stepDir
          ? Number(stepDir[1])
          : attemptDir
            ? Number(attemptDir[1])
            : Number.MAX_SAFE_INTEGER;
        pending.push({ name, index });
        continue;
      }
      if (!name) {
        skipped += 1;
        continue;
      }
      files.push({ relative: relativeDir ? `${relativeDir}/${name}` : name, row });
    }
    // Text order is step-10 before step-2. Numeric order keeps the lowest
    // steps when the call cap cuts the walk short.
    pending.sort((a, b) => a.index - b.index);
    for (const dir of pending) {
      if (truncated) break;
      const nextDir = relativeDir ? `${relativeDir}/${dir.name}` : dir.name;
      await walk(`${folder}/${dir.name}`, nextDir, depth + 1);
    }
  };
  await walk(root, "", 0);

  const recognized: Array<{ parsed: ParsedCapture; relative: string; row: ListedRow }> = [];
  for (const file of files) {
    const parsed = parseCaptureRelative(file.relative);
    if (!parsed) {
      skipped += 1;
      continue;
    }
    if (stepFilter !== undefined && parsed.step !== stepFilter) continue;
    recognized.push({ parsed, relative: file.relative, row: file.row });
  }
  recognized.sort(
    (a, b) =>
      a.parsed.step - b.parsed.step ||
      (a.parsed.attempt ?? -1) - (b.parsed.attempt ?? -1) ||
      (a.parsed.action ?? 1_000_000) - (b.parsed.action ?? 1_000_000) ||
      phaseRank(a.parsed.phase) - phaseRank(b.parsed.phase) ||
      (a.parsed.variant ?? "").localeCompare(b.parsed.variant ?? "")
  );
  const kept = recognized.slice(0, CAPTURE_LIST_MAX);

  type Slot = {
    step: number;
    attempt: number | null;
    action: number | null;
    phase: "before" | "after" | null;
    variant: string | null;
    screenshot: CaptureSlotFile | null;
    html: CaptureSlotFile | null;
    manifest: CaptureSlotFile | null;
  };
  const slots = new Map<string, Slot>();
  for (const item of kept) {
    const key = [
      item.parsed.step,
      item.parsed.attempt ?? "",
      item.parsed.action ?? "",
      item.parsed.phase ?? "",
      item.parsed.variant ?? ""
    ].join(":");
    let slot = slots.get(key);
    if (!slot) {
      slot = {
        step: item.parsed.step,
        attempt: item.parsed.attempt,
        action: item.parsed.action,
        phase: item.parsed.phase,
        variant: item.parsed.variant,
        screenshot: null,
        html: null,
        manifest: null
      };
      slots.set(key, slot);
    }
    const stored: CaptureSlotFile = {
      path: `${root}/${item.relative}`,
      size: captureFileSize(item.row.metadata),
      updated_at: typeof item.row.updated_at === "string" ? item.row.updated_at : null
    };
    if (item.parsed.kind === "html") slot.html = stored;
    else if (item.parsed.kind === "manifest") slot.manifest = stored;
    else slot.screenshot = stored;
  }

  const ordered = [...slots.values()];
  const paths = ordered.flatMap((slot) =>
    [slot.screenshot?.path, slot.html?.path, slot.manifest?.path].filter((path): path is string => !!path)
  );
  const signed = paths.length === 0 ? new Map<string, string>() : await signAiFlowCapturePaths(db, paths);

  let htmlInlined = 0;
  let htmlOmitted = false;
  let htmlUnreadable = false;
  let htmlSkippedSize = false;
  const images: Array<{ data: string; mimeType: "image/jpeg" }> = [];
  const imageNotes: string[] = [];
  if (includeImage && stepFilter === undefined) {
    imageNotes.push(
      "Pass step to attach a screenshot inline. Every capture still has a signed URL."
    );
  }

  const captures = [];
  for (const slot of ordered) {
    let htmlBody: { text: string; truncated: boolean } | null = null;
    if (includeHtml && slot.html) {
      // Four files, and never a single object over 1 MB. Step does not lift this.
      if (htmlInlined >= AIFLOW_CAPTURE_HTML_MAX_FILES) {
        htmlOmitted = true;
      } else {
        const known = slot.html.size;
        // Unknown size, or a single object over the 1 MB budget: do not
        // download it. A smaller file is still truncated to the per-file cap.
        if (known == null || known > AIFLOW_CAPTURE_HTML_MAX_TOTAL_BYTES) {
          htmlSkippedSize = true;
        } else {
          const bytes = await downloadCaptureBytes(storage, slot.html.path);
          if (!bytes) htmlUnreadable = true;
          else {
            htmlBody = truncateUtf8(bytes.toString("utf8"), AIFLOW_CAPTURE_HTML_MAX_BYTES);
            htmlInlined += 1;
          }
        }
      }
    }
    captures.push({
      step: slot.step,
      attempt: slot.attempt,
      action: slot.action,
      phase: slot.phase,
      variant: slot.variant,
      screenshot_path: slot.screenshot?.path ?? null,
      screenshot_size: slot.screenshot?.size ?? null,
      screenshot_updated_at: slot.screenshot?.updated_at ?? null,
      screenshot_url: slot.screenshot ? (signed.get(slot.screenshot.path) ?? null) : null,
      html_path: slot.html?.path ?? null,
      html_size: slot.html?.size ?? null,
      html_updated_at: slot.html?.updated_at ?? null,
      html_url: slot.html ? (signed.get(slot.html.path) ?? null) : null,
      ...(htmlBody
        ? {
            html: htmlBody.text,
            html_truncated: htmlBody.truncated,
            html_label: AIFLOW_CAPTURE_HTML_LABEL
          }
        : {}),
      manifest_path: slot.manifest?.path ?? null,
      manifest_size: slot.manifest?.size ?? null,
      manifest_updated_at: slot.manifest?.updated_at ?? null,
      manifest_url: slot.manifest ? (signed.get(slot.manifest.path) ?? null) : null
    });
  }

  if (includeImage && stepFilter !== undefined) {
    let skippedLarge = false;
    let skippedCount = false;
    let unreadable = false;
    for (const slot of ordered) {
      if (!slot.screenshot) continue;
      if (images.length >= AIFLOW_CAPTURE_IMAGE_MAX_COUNT) {
        skippedCount = true;
        break;
      }
      const known = slot.screenshot.size;
      // No metadata size means the object could be anything. Do not download
      // it to find out. A known size over the cap is the same decision.
      if (known == null || known > AIFLOW_CAPTURE_IMAGE_MAX_BYTES) {
        skippedLarge = true;
        continue;
      }
      const bytes = await downloadCaptureBytes(storage, slot.screenshot.path);
      if (!bytes) {
        unreadable = true;
        continue;
      }
      if (bytes.length > AIFLOW_CAPTURE_IMAGE_MAX_BYTES) {
        skippedLarge = true;
        continue;
      }
      images.push({ data: bytes.toString("base64"), mimeType: "image/jpeg" });
    }
    if (skippedLarge) {
      imageNotes.push("A screenshot was too large to attach inline. Use its signed URL.");
    }
    if (skippedCount) {
      imageNotes.push(
        `Only the first ${AIFLOW_CAPTURE_IMAGE_MAX_COUNT} screenshots for that step were attached.`
      );
    }
    if (unreadable) {
      imageNotes.push("A screenshot could not be read inline. Use its signed URL.");
    }
  }

  const htmlNotes: string[] = [];
  if (htmlOmitted) {
    htmlNotes.push(
      `Page source was inlined for the first ${AIFLOW_CAPTURE_HTML_MAX_FILES} captures, up to ${AIFLOW_CAPTURE_HTML_MAX_TOTAL_BYTES / (1024 * 1024)} MB total. Every capture still has an html_url.`
    );
  }
  if (htmlSkippedSize) {
    htmlNotes.push(
      "Page source with no size, or larger than 1 MB, was left as a signed URL."
    );
  }
  if (htmlUnreadable) {
    htmlNotes.push("Page source for one capture could not be read. Its signed URL is still included.");
  }

  return {
    run_id: runId,
    business_id: businessId,
    expires_in_seconds: AIFLOW_CAPTURE_SIGNED_URL_TTL_S,
    captures,
    image_note: imageNotes.length > 0 ? imageNotes.join(" ") : null,
    html_note: htmlNotes.length > 0 ? htmlNotes.join(" ") : null,
    skipped_unrecognized: skipped,
    skipped_note:
      skipped > 0
        ? `${skipped} stored objects did not match a capture name and were left out.`
        : null,
    truncated_note: truncated
      ? "The capture list was cut short before every folder was read."
      : null,
    images
  };
}

export type ApprovalDecision = "approve" | "skip" | "bypass_quiet_hours" | "deny";

/**
 * Resolve an `awaiting_approval` run.
 *   - approve → back to `queued`; the worker resumes at `current_step`.
 *   - skip    → back to `queued`; the worker skips the step the gate guards
 *               (the one directly after it) and the rest of the flow continues.
 *   - bypass_quiet_hours → back to `queued`; approve AND lift quiet-hours
 *               deferral from every remaining send_sms step in this run.
 *   - deny    → `canceled`; the whole workflow stops (always the LAST option
 *               wherever the choices are numbered).
 * The decision (+ optional note) is merged into `context.approval` for the
 * audit trail. Throws if the run is not currently awaiting approval (already
 * decided / wrong tenant / missing).
 */
export async function decideAiFlowApproval(
  args: {
    businessId: string;
    runId: string;
    decision: ApprovalDecision;
    decidedBy?: string | null;
    note?: string;
  },
  client?: SupabaseClient
): Promise<AiFlowRunRow> {
  const db = await resolveDb(client);
  const current = await getAiFlowRun(args.businessId, args.runId, db);
  if (!current) {
    throw new Error("decideAiFlowApproval: run not found");
  }
  if (current.status !== "awaiting_approval") {
    throw new Error("decideAiFlowApproval: run is not awaiting approval");
  }
  const nextStatus: AiFlowRunStatus = args.decision === "deny" ? "canceled" : "queued";
  const context = {
    ...current.context,
    approval: {
      decision: args.decision,
      decided_by: args.decidedBy ?? null,
      note: args.note ?? null,
      decided_at: new Date().toISOString()
    }
  };
  const { data, error } = await db
    .from("ai_flow_runs")
    .update({ status: nextStatus, context, claimed_at: null })
    .eq("business_id", args.businessId)
    .eq("id", args.runId)
    .eq("status", "awaiting_approval")
    .select(RUN_COLS)
    .single();
  if (error) throw new Error(`decideAiFlowApproval: ${error.message}`);
  return data as AiFlowRunRow;
}

/**
 * Run states an owner may STOP from the dashboard, every non-terminal state,
 * including `running`. A running run cancels COOPERATIVELY: the worker
 * re-reads the run's status at each step boundary and quits when it sees
 * `canceled` (the step already in flight completes), and every worker state
 * write is guarded with `.neq(status, canceled)` so a cancel is never
 * overwritten by a late persist. Terminal states have nothing to stop.
 */
export const CANCELABLE_RUN_STATUSES = [
  "queued",
  "running",
  "awaiting_approval",
  "awaiting_agent",
  "awaiting_reply",
  "awaiting_call"
] as const;

/**
 * The largest `current_step` among this flow's runs that are still in
 * flight, or null when nothing is parked.
 *
 * This is the number that decides whether an edit is safe to apply.
 * `current_step` is a flat index over the FLATTENED definition (see
 * _shared/ai_flows/branching.ts), so inserting or removing a step ahead of a
 * parked run renumbers everything after it and resumes that run on a
 * different instruction than the one it parked on. Comparing the first
 * index where two definitions diverge against this value answers "would any
 * live run move?" without guessing.
 *
 * Reuses CANCELABLE_RUN_STATUSES rather than re-listing the non-terminal
 * states: the two questions ("what can the owner stop?" and "what is still
 * in flight?") have the same answer, and a state added to one and not the
 * other would be a silent gap.
 */
export async function highestActiveRunStep(
  businessId: string,
  flowId: string,
  client?: SupabaseClient
): Promise<number | null> {
  const db = await resolveDb(client);
  const { data, error } = await db
    .from("ai_flow_runs")
    .select("current_step")
    .eq("business_id", businessId)
    .eq("flow_id", flowId)
    .in("status", CANCELABLE_RUN_STATUSES as unknown as string[])
    .order("current_step", { ascending: false })
    .limit(1);
  if (error) throw new Error(`highestActiveRunStep: ${error.message}`);
  const rows = (data ?? []) as Array<{ current_step: number }>;
  return rows.length > 0 ? rows[0].current_step : null;
}

/**
 * Owner "Stop this run": flip a non-terminal run to `canceled` so nothing
 * further sends. Status-guarded at the DB (the update matches only cancelable
 * states), so racing a terminal write loses cleanly, the run either cancels
 * or the caller gets a conflict to surface. Every resume path (claim RPC,
 * offer escalation, reply sweeps, inbound webhooks) filters on the waiting
 * status it owns, and the worker both checks for `canceled` at step
 * boundaries and guards its own writes, so a canceled run can never be picked
 * back up or overwritten. Who stopped it (and from which state) is recorded
 * in `context.canceled` for the audit trail.
 */
export async function cancelAiFlowRun(
  args: { businessId: string; runId: string; canceledBy?: string | null },
  client?: SupabaseClient
): Promise<AiFlowRunRow> {
  const db = await resolveDb(client);
  const current = await getAiFlowRun(args.businessId, args.runId, db);
  if (!current) {
    throw new Error("cancelAiFlowRun: run not found");
  }
  if (!(CANCELABLE_RUN_STATUSES as readonly string[]).includes(current.status)) {
    throw new Error(`cancelAiFlowRun: run is ${current.status} and cannot be stopped`);
  }
  const context = {
    ...current.context,
    canceled: {
      by: args.canceledBy ?? null,
      at: new Date().toISOString(),
      from_status: current.status
    }
  };
  const { data, error } = await db
    .from("ai_flow_runs")
    .update({ status: "canceled", context, claimed_at: null })
    .eq("business_id", args.businessId)
    .eq("id", args.runId)
    .in("status", [...CANCELABLE_RUN_STATUSES])
    .select(RUN_COLS)
    .single();
  if (error) {
    // PGRST116 = the guarded update matched zero rows: the worker claimed the
    // run (or a duplicate cancel landed) between the pre-read and the write.
    // Same owner-facing outcome as the pre-read guard, not a server error.
    if ((error as { code?: string }).code === "PGRST116") {
      throw new Error("cancelAiFlowRun: run is no longer waiting and cannot be stopped");
    }
    throw new Error(`cancelAiFlowRun: ${error.message}`);
  }
  return data as AiFlowRunRow;
}

/** Page size for queued-run release and re-pace. */
const DRIP_QUEUE_PAGE = 200;

/**
 * Cancel queued runs of one flow, using the same status guard and
 * `context.canceled` audit shape as {@link cancelAiFlowRun}.
 *
 * By default only queued step-0 runs are canceled (unsent first sends).
 * `includeInFlight` also cancels queued runs past step 0, such as a
 * follow-up that is waiting to claim. Running and waiting runs are never
 * matched, because the query requires status queued. Other flows are not
 * touched. Canceled, failed, and done rows are not queued.
 */
export async function cancelQueuedFlowRuns(
  args: {
    businessId: string;
    flowId: string;
    canceledBy?: string | null;
    reason: "flow_disabled" | "cancel_queued";
    /** Also cancel queued runs that have moved past step 0. Default false. */
    includeInFlight?: boolean;
  },
  client?: SupabaseClient
): Promise<number> {
  const db = await resolveDb(client);
  let canceled = 0;
  // Re-read the front of the queued set each pass. A successful cancel
  // drops the row out of status=queued, so the next page is the next
  // still-queued rows rather than an offset into a moving list.
  for (;;) {
    let query = db
      .from("ai_flow_runs")
      .select("id, context, status")
      .eq("business_id", args.businessId)
      .eq("flow_id", args.flowId)
      .eq("status", "queued");
    if (args.includeInFlight !== true) query = query.eq("current_step", 0);
    const { data, error } = await query.order("id", { ascending: true }).limit(DRIP_QUEUE_PAGE);
    if (error) throw new Error(`cancelQueuedFlowRuns: ${error.message}`);
    const rows = (data ?? []) as Array<{
      id: string;
      status: string;
      context: Record<string, unknown> | null;
    }>;
    if (rows.length === 0) break;
    for (const row of rows) {
      const context = {
        ...(row.context ?? {}),
        canceled: {
          by: args.canceledBy ?? null,
          at: new Date().toISOString(),
          from_status: row.status,
          reason: args.reason
        }
      };
      // Re-check queued, and step 0 unless the caller asked for later
      // steps. A run the worker claims or advances between the read and
      // this write must not be canceled: status running is cancelable for
      // a single Stop, and this path is only the still-queued set.
      let update = db
        .from("ai_flow_runs")
        .update({ status: "canceled", context, claimed_at: null })
        .eq("business_id", args.businessId)
        .eq("flow_id", args.flowId)
        .eq("id", row.id)
        .eq("status", "queued");
      if (args.includeInFlight !== true) update = update.eq("current_step", 0);
      const { data: updated, error: updErr } = await update.select("id");
      if (updErr) throw new Error(`cancelQueuedFlowRuns: ${updErr.message}`);
      if (((updated ?? []) as Array<{ id: string }>).length > 0) canceled += 1;
    }
    if (rows.length < DRIP_QUEUE_PAGE) break;
  }
  return canceled;
}

/** created_at, then id. Both directions are total so a tie on id still orders. */
function compareDripRepaceOrder(
  a: { created_at: string; id: string },
  b: { created_at: string; id: string }
): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  return a.id < b.id ? -1 : 1;
}

export type RepaceFlowDripResult = {
  flowId: string;
  /** Runs whose slot was rewritten. */
  updated: number;
  /** Queued step-0 rows that were held or otherwise not drip-slotted. */
  skipped: number;
};

/**
 * Recompute drip slots for one flow's queued step-0 drip sends, in
 * created_at order, spaced by the flow's interval, starting at now or the
 * next open window. Does not touch runs past step 0, follow-up holds, or
 * any other flow. A queued step-0 row with no marker is included, and the
 * rewrite stamps drip_slot_at.
 */
export async function repaceFlowDrip(
  args: { businessId: string; flowId: string },
  client?: SupabaseClient
): Promise<RepaceFlowDripResult> {
  const db = await resolveDb(client);
  const flow = await getAiFlow(args.businessId, args.flowId, db);
  if (!flow) throw new Error("repaceFlowDrip: flow not found");
  const intervalMs = dripIntervalMs(flow.definition?.drip?.intervalMinutes);
  if (!intervalMs) throw new Error("repaceFlowDrip: flow has no drip interval");
  const window = flow.definition.timeWindow ?? null;

  type SlotRow = {
    id: string;
    status: string;
    current_step: number;
    earliest_claim_at: string | null;
    context: Record<string, unknown> | null;
    created_at: string;
  };
  const loaded: SlotRow[] = [];
  for (let offset = 0; ; offset += DRIP_QUEUE_PAGE) {
    const { data, error } = await db
      .from("ai_flow_runs")
      .select("id, status, current_step, earliest_claim_at, context, created_at")
      .eq("business_id", args.businessId)
      .eq("flow_id", args.flowId)
      .eq("status", "queued")
      .eq("current_step", 0)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, offset + DRIP_QUEUE_PAGE - 1);
    if (error) throw new Error(`repaceFlowDrip: ${error.message}`);
    const batch = (data ?? []) as SlotRow[];
    loaded.push(...batch);
    if (batch.length < DRIP_QUEUE_PAGE) break;
  }
  const eligible = loaded.filter((row) => isDripRepaceEligible(row)).sort(compareDripRepaceOrder);
  let slot = dripFloorMs(Date.now(), window);
  let updated = 0;
  for (const row of eligible) {
    const iso = new Date(slot).toISOString();
    const context = { ...(row.context ?? {}), drip_slot_at: iso };
    const { data, error } = await db
      .from("ai_flow_runs")
      .update({ earliest_claim_at: iso, context })
      .eq("business_id", args.businessId)
      .eq("flow_id", args.flowId)
      .eq("id", row.id)
      .eq("status", "queued")
      .eq("current_step", 0)
      .select("id");
    if (error) throw new Error(`repaceFlowDrip: ${error.message}`);
    if (((data ?? []) as Array<{ id: string }>).length > 0) updated += 1;
    slot += intervalMs;
  }
  return { flowId: args.flowId, updated, skipped: loaded.length - eligible.length };
}
