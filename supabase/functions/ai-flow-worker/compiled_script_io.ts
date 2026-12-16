/**
 * Database half of compiled AiFlow plans.
 *
 * The pure compiler lives in `_shared/ai_flows/compiled_script.ts`. This file
 * loads the saved plan, counts hits and fallbacks, and stores the model
 * samples a later compile replays. Every public function fails open: a
 * database error returns a miss and the worker keeps the model path.
 */
import {
  applyScriptEvent,
  compileDeterministicScript,
  estimateLatencySavedMs,
  executeCompiledStep,
  hashFlowDefinition,
  isCompilableStepType,
  MAX_STORED_SOURCE_CHARS,
  type CompiledScript,
  type CompileTrace,
  type PhoneCountryPin,
  type ScriptCounterState
} from "../_shared/ai_flows/compiled_script.ts";
import type { FlowStep } from "../_shared/ai_flows/types.ts";

export type { PhoneCountryPin };

/** Per-claim memory so one run hashes the definition and loads the plan once. */
export type CompileCache = {
  hash?: string;
  row?: StoredRow | null;
  loaded?: boolean;
  othersInvalidated?: boolean;
};

const TRACE_KEEP = 40;

type QueryResult = { data: unknown; error: { message: string } | null };

export type CompiledScriptDb = {
  from(table: string): DbFilter;
};

type DbFilter = {
  select(columns: string): DbFilter;
  insert(row: Record<string, unknown>): DbFilter;
  update(patch: Record<string, unknown>): DbFilter;
  delete(): DbFilter;
  eq(column: string, value: unknown): DbFilter;
  neq(column: string, value: unknown): DbFilter;
  in(column: string, values: unknown[]): DbFilter;
  order(column: string, options: { ascending: boolean }): DbFilter;
  limit(count: number): DbFilter;
  then<TResult1 = QueryResult, TResult2 = never>(
    onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): PromiseLike<TResult1 | TResult2>;
};

type StoredRow = ScriptCounterState & {
  id: string;
  script: CompiledScript;
  invalidatedAt: string | null;
};

export type CompiledExtractArgs = {
  businessId: string;
  flowId: string;
  definition: { steps?: FlowStep[] };
  stepId: string;
  stepType: string;
  sourceText: string;
  fields: { name: string }[];
  phoneCountry: PhoneCountryPin;
};

export type CompiledClassifyArgs = {
  businessId: string;
  flowId: string;
  definition: { steps?: FlowStep[] };
  stepId: string;
  stepType: string;
  sourceText: string;
  categories: { value: string }[];
  saveAs: string;
  phoneCountry: PhoneCountryPin;
};

export type CompiledSample = {
  businessId: string;
  flowId: string;
  runId: string;
  definition: { steps?: FlowStep[] };
  stepId: string;
  stepType: string;
  sourceText: string;
  output: Record<string, string>;
  phoneCountry: PhoneCountryPin;
  llmMs: number;
};

type Cache = CompileCache;

function logFailure(scope: string, error: { message: string } | null): void {
  if (error) console.error(`compiled-script ${scope}: ${error.message}`);
}

async function read(filter: DbFilter, scope: string): Promise<Record<string, unknown>[] | null> {
  try {
    const { data, error } = await filter;
    if (error) {
      logFailure(scope, error);
      return null;
    }
    if (!Array.isArray(data)) return [];
    return data.filter((row): row is Record<string, unknown> => !!row && typeof row === "object");
  } catch (err) {
    console.error(`compiled-script ${scope}`, err instanceof Error ? err.message : err);
    return null;
  }
}

function counterState(row: Record<string, unknown>): ScriptCounterState {
  return {
    status: row.status === "active" ? "active" : "invalidated",
    hitCount: numberOrZero(row.hit_count),
    fallbackCount: numberOrZero(row.fallback_count),
    tokensSaved: numberOrZero(row.tokens_saved),
    latencySavedMs: numberOrZero(row.latency_saved_ms),
    llmLatencyMsTotal: numberOrZero(row.llm_latency_ms_total),
    llmLatencySamples: numberOrZero(row.llm_latency_samples),
    lastFallbackReason: typeof row.last_fallback_reason === "string" ? row.last_fallback_reason : null,
    invalidatedReason: typeof row.invalidated_reason === "string" ? row.invalidated_reason : null
  };
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function storedFrom(row: Record<string, unknown>): StoredRow | null {
  if (typeof row.id !== "string") return null;
  return {
    id: row.id,
    script: row.script as CompiledScript,
    invalidatedAt: typeof row.invalidated_at === "string" ? row.invalidated_at : null,
    ...counterState(row)
  };
}

function patchFrom(
  state: ScriptCounterState,
  extra: Record<string, unknown>,
  writeStatus: boolean
): Record<string, unknown> {
  return {
    ...(writeStatus ? { status: state.status } : {}),
    hit_count: state.hitCount,
    fallback_count: state.fallbackCount,
    tokens_saved: state.tokensSaved,
    latency_saved_ms: state.latencySavedMs,
    llm_latency_ms_total: state.llmLatencyMsTotal,
    llm_latency_samples: state.llmLatencySamples,
    last_fallback_reason: state.lastFallbackReason,
    invalidated_reason: state.invalidatedReason,
    ...extra
  };
}

async function definitionHash(cache: Cache, definition: unknown): Promise<string | null> {
  if (cache.hash) return cache.hash;
  try {
    cache.hash = await hashFlowDefinition(definition);
    return cache.hash;
  } catch (err) {
    console.error("compiled-script hash", err instanceof Error ? err.message : err);
    return null;
  }
}

async function callerIsCurrentDefinition(
  db: CompiledScriptDb,
  flowId: string,
  hash: string
): Promise<boolean | null> {
  const rows = await read(
    db.from("ai_flows").select("definition").eq("id", flowId).limit(1),
    "flow-definition"
  );
  if (rows === null) return null;
  if (!rows[0]) return false;
  try {
    return (await hashFlowDefinition(rows[0].definition)) === hash;
  } catch (err) {
    console.error("compiled-script flow hash", err instanceof Error ? err.message : err);
    return null;
  }
}

async function loadRow(db: CompiledScriptDb, cache: Cache, flowId: string, hash: string): Promise<StoredRow | null> {
  if (cache.loaded) return cache.row ?? null;
  if (!cache.othersInvalidated) {
    // Only the run whose definition is the one stored on the flow may retire
    // another plan. An in-flight run of the previous definition must not
    // invalidate the plan compiled after the edit, or delete its traces.
    const current = await callerIsCurrentDefinition(db, flowId, hash);
    if (current === null) return null;
    if (current) {
      const invalidated = await read(
        db
          .from("ai_flow_compiled_scripts")
          .update({
            status: "invalidated",
            invalidated_reason: "definition_changed",
            invalidated_at: new Date().toISOString()
          })
          .eq("flow_id", flowId)
          .eq("status", "active")
          .neq("definition_hash", hash)
          .select("definition_hash"),
        "invalidate-other"
      );
      if (invalidated === null) return null;
      for (const row of invalidated) {
        if (typeof row.definition_hash === "string") await deleteTraces(db, flowId, row.definition_hash);
      }
    }
    cache.othersInvalidated = true; // pragma: allowlist secret
  }
  const rows = await read(
    db
      .from("ai_flow_compiled_scripts")
      .select(
        "id, script, status, hit_count, fallback_count, tokens_saved, latency_saved_ms, llm_latency_ms_total, llm_latency_samples, last_fallback_reason, invalidated_reason, invalidated_at"
      )
      .eq("flow_id", flowId)
      .eq("definition_hash", hash)
      .limit(1),
    "load"
  );
  if (rows === null) return null;
  cache.loaded = true; // pragma: allowlist secret
  cache.row = rows[0] ? storedFrom(rows[0]) : null;
  return cache.row;
}

async function writeState(
  db: CompiledScriptDb,
  row: StoredRow,
  state: ScriptCounterState,
  extra: Record<string, unknown>,
  writeStatus: boolean,
  onlyIfActive: boolean
): Promise<boolean> {
  let filter = db
    .from("ai_flow_compiled_scripts")
    .update(patchFrom(state, extra, writeStatus))
    .eq("id", row.id);
  if (onlyIfActive) filter = filter.eq("status", "active");
  const updated = await read(filter.select("id"), "update");
  if (updated === null) return false;
  if (updated.length === 0) {
    if (onlyIfActive) row.status = "invalidated";
    return false;
  }
  row.status = state.status;
  row.hitCount = state.hitCount;
  row.fallbackCount = state.fallbackCount;
  row.tokensSaved = state.tokensSaved;
  row.latencySavedMs = state.latencySavedMs;
  row.llmLatencyMsTotal = state.llmLatencyMsTotal;
  row.llmLatencySamples = state.llmLatencySamples;
  row.lastFallbackReason = state.lastFallbackReason;
  row.invalidatedReason = state.invalidatedReason;
  if ("invalidated_at" in extra) {
    row.invalidatedAt = typeof extra.invalidated_at === "string" ? extra.invalidated_at : null;
  }
  if (extra.script && typeof extra.script === "object") row.script = extra.script as CompiledScript;
  return true; // pragma: allowlist secret
}

async function deleteTraces(db: CompiledScriptDb, flowId: string, hash: string): Promise<void> {
  await read(
    db.from("ai_flow_compile_traces").delete().eq("flow_id", flowId).eq("definition_hash", hash),
    "delete-traces"
  );
}

function executionArgs(
  hash: string,
  args: CompiledExtractArgs | CompiledClassifyArgs
): Parameters<typeof executeCompiledStep>[1] {
  return {
    definitionHash: hash,
    stepId: args.stepId,
    stepType: args.stepType,
    sourceText: args.sourceText,
    phoneCountry: args.phoneCountry,
    ...("fields" in args ? { fields: args.fields } : {}),
    ...("categories" in args ? { categories: args.categories, saveAs: args.saveAs } : {})
  };
}

async function applyCompiled(
  db: CompiledScriptDb,
  cache: Cache,
  args: CompiledExtractArgs | CompiledClassifyArgs
): Promise<{ hit: true; vars: Record<string, string> } | { hit: false }> { // pragma: allowlist secret
  if (!isCompilableStepType(args.stepType) || !args.stepId) return { hit: false };
  const hash = await definitionHash(cache, args.definition);
  if (!hash) return { hit: false };
  const row = await loadRow(db, cache, args.flowId, hash);
  if (!row || row.status !== "active") return { hit: false };
  const started = Date.now();
  const result = executeCompiledStep(row.script, executionArgs(hash, args));
  if (result.outcome === "skip") return { hit: false };
  if (result.outcome === "hit") {
    const latencySavedMs = estimateLatencySavedMs(
      row.llmLatencyMsTotal,
      row.llmLatencySamples,
      Date.now() - started
    );
    const next = applyScriptEvent(row, { type: "hit", tokensSaved: result.estimatedTokensSaved, latencySavedMs });
    await writeState(db, row, next, {}, false, true); // pragma: allowlist secret
    return { hit: true, vars: result.vars }; // pragma: allowlist secret
  }
  const next = applyScriptEvent(row, { type: "fallback", reason: result.reason });
  const extra =
    next.status === "invalidated"
      ? { invalidated_at: new Date().toISOString() }
      : {};
  const wrote = await writeState(db, row, next, extra, next.status === "invalidated", true); // pragma: allowlist secret
  if (wrote && next.status === "invalidated") await deleteTraces(db, args.flowId, hash);
  return { hit: false };
}

export async function applyCompiledExtraction(
  db: CompiledScriptDb,
  cache: CompileCache,
  args: CompiledExtractArgs
): Promise<{ hit: true; values: Record<string, string> } | { hit: false }> { // pragma: allowlist secret
  try {
    const applied = await applyCompiled(db, cache as Cache, args);
    if (!applied.hit) return { hit: false };
    return { hit: true, values: applied.vars }; // pragma: allowlist secret
  } catch (err) {
    console.error("compiled-script extract", err instanceof Error ? err.message : err);
    return { hit: false };
  }
}

export async function applyCompiledClassify(
  db: CompiledScriptDb,
  cache: CompileCache,
  args: CompiledClassifyArgs
): Promise<{ hit: true; category: string } | { hit: false }> { // pragma: allowlist secret
  try {
    const applied = await applyCompiled(db, cache as Cache, args);
    if (!applied.hit) return { hit: false };
    const category = applied.vars[args.saveAs];
    if (typeof category !== "string" || !category) return { hit: false };
    return { hit: true, category }; // pragma: allowlist secret
  } catch (err) {
    console.error("compiled-script classify", err instanceof Error ? err.message : err);
    return { hit: false };
  }
}

function outputStrings(output: Record<string, string>): Record<string, string> | null {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(output)) {
    if (typeof value !== "string") return null;
    clean[key] = value;
  }
  return clean;
}

async function trimTraces(db: CompiledScriptDb, flowId: string, hash: string): Promise<void> {
  // Trim only this definition. A run still holding the previous definition
  // must not erase samples already collected for the edited one. Each hash
  // keeps its own window, so one hash cannot crowd the other out either.
  const rows = await read(
    db
      .from("ai_flow_compile_traces")
      .select("id")
      .eq("flow_id", flowId)
      .eq("definition_hash", hash)
      .order("created_at", { ascending: false })
      .limit(TRACE_KEEP + 10),
    "trim-list"
  );
  if (!rows || rows.length <= TRACE_KEEP) return;
  const extra = rows.slice(TRACE_KEEP).map((row) => row.id).filter((id): id is string => typeof id === "string");
  if (extra.length === 0) return;
  await read(db.from("ai_flow_compile_traces").delete().in("id", extra), "trim-delete");
}

async function maybeCompile(
  db: CompiledScriptDb,
  cache: Cache,
  sample: CompiledSample,
  hash: string
): Promise<void> {
  if (cache.row?.status === "active") return;
  const rows = await read(
    db
      .from("ai_flow_compile_traces")
      .select("step_id, step_type, source_text, output")
      .eq("flow_id", sample.flowId)
      .eq("definition_hash", hash)
      .eq("stale", false)
      .order("created_at", { ascending: false })
      .limit(TRACE_KEEP),
    "compile-list"
  );
  if (!rows) return;
  const traces: CompileTrace[] = [];
  for (const row of rows) {
    if (typeof row.step_id !== "string" || typeof row.step_type !== "string") continue;
    if (typeof row.source_text !== "string" || !row.source_text.trim()) continue;
    if (!row.output || typeof row.output !== "object" || Array.isArray(row.output)) continue;
    const output: Record<string, string> = {};
    let ok = true; // pragma: allowlist secret
    for (const [key, value] of Object.entries(row.output as Record<string, unknown>)) {
      if (typeof value !== "string") ok = false;
      else output[key] = value;
    }
    if (!ok) continue;
    traces.push({
      stepId: row.step_id,
      stepType: row.step_type,
      sourceText: row.source_text,
      output
    });
  }
  const compiled = compileDeterministicScript({
    definition: sample.definition,
    definitionHash: hash,
    phoneCountry: sample.phoneCountry,
    traces
  });
  if (!compiled.ok) return;
  const base: ScriptCounterState = cache.row ?? {
    status: "active",
    hitCount: 0,
    fallbackCount: 0,
    tokensSaved: 0,
    latencySavedMs: 0,
    llmLatencyMsTotal: 0,
    llmLatencySamples: 0,
    lastFallbackReason: null,
    invalidatedReason: null
  };
  const reset: ScriptCounterState = {
    ...base,
    status: "active",
    hitCount: 0,
    fallbackCount: 0,
    tokensSaved: 0,
    latencySavedMs: 0,
    lastFallbackReason: null,
    invalidatedReason: null
  };
  const scriptPatch = {
    ...patchFrom(reset, {}, true), // pragma: allowlist secret
    script: compiled.script,
    invalidated_at: null,
    definition_hash: hash,
    business_id: sample.businessId,
    flow_id: sample.flowId
  };
  if (cache.row) {
    const wrote = await writeState(
      db,
      cache.row,
      reset,
      { script: compiled.script, invalidated_at: null },
      true, // pragma: allowlist secret
      false
    );
    if (wrote) cache.row.script = compiled.script;
    return;
  }
  const inserted = await read(db.from("ai_flow_compiled_scripts").insert(scriptPatch), "insert-script");
  if (inserted === null) return;
  cache.loaded = false;
  await loadRow(db, cache, sample.flowId, hash);
}

export async function recordCompiledSample(
  db: CompiledScriptDb,
  cache: CompileCache,
  sample: CompiledSample
): Promise<void> {
  try {
    if (!isCompilableStepType(sample.stepType)) return;
    const output = outputStrings(sample.output);
    if (!output) return;
    const sourceText = sample.sourceText.slice(0, MAX_STORED_SOURCE_CHARS);
    if (!sourceText.trim()) return;
    const state = cache as Cache;
    const hash = await definitionHash(state, sample.definition);
    if (!hash) return;
    await loadRow(db, state, sample.flowId, hash);
    const inserted = await read(
      db.from("ai_flow_compile_traces").insert({
        business_id: sample.businessId,
        flow_id: sample.flowId,
        run_id: sample.runId,
        definition_hash: hash,
        step_id: sample.stepId,
        step_type: sample.stepType,
        source_text: sourceText,
        output,
        stale: false
      }),
      "insert-trace"
    );
    if (inserted === null) return;
    await trimTraces(db, sample.flowId, hash);
    if (state.row && state.row.status === "active") {
      const next = applyScriptEvent(state.row, { type: "llm_sample", llmMs: sample.llmMs });
      await writeState(db, state.row, next, {}, false, true); // pragma: allowlist secret
    }
    await maybeCompile(db, state, sample, hash);
  } catch (err) {
    console.error("compiled-script sample", err instanceof Error ? err.message : err);
  }
}
