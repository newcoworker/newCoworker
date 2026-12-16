/**
 * Deterministic plans for stable AiFlow extract and classify steps.
 *
 * A plan is JSON: a field label, a builtin phone or email read, or an
 * owner-authored category word. The worker runs that plan with the same
 * phone and email checks it already trusts. There is no eval, no Function
 * constructor, and no regex taken from lead text. A label is a fixed
 * literal. A category rule is a fixed literal. Anything the plan cannot
 * prove falls back to the normal model call.
 *
 * Compilation replays the plan on every training trace and keeps it only
 * when the replay matches the model output exactly.
 */
import { flattenSteps } from "./branching.ts";
import { isPlausibleEmail } from "../email_shape.ts";
import { isE164, isPhoneFieldName, postProcessExtractedField, type PhoneCountry } from "./engine.ts";
import type { FlowStep } from "./types.ts";

export const COMPILED_SCRIPT_VERSION = 1;
export const MIN_PROVEN_TRACES = 3;
export const MIN_DISTINCT_SOURCES = 2;
export const FALLBACK_INVALIDATE_AFTER = 3;
export const MAX_STORED_SOURCE_CHARS = 20_000;
export const MAX_COMPILED_STEPS = 40;
export const MAX_EXTRACT_BINDINGS = 20;

export const COMPILABLE_STEP_TYPES = [
  "extract_text",
  "browse_extract",
  "email_extract",
  "browse_action",
  "classify"
] as const;

export type CompilableStepType = (typeof COMPILABLE_STEP_TYPES)[number];

export type PhoneCountryPin = PhoneCountry | "unset";

const ABSENT_VALUES = ["", "none", "no", "n/a", "na", "not provided", "not given", "unknown"] as const;

const VAR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;
const STEP_ID = /^[A-Za-z0-9_-]{1,60}$/;
const NEEDLE = /^[a-z][a-z '-]{3,59}$/;
const LABEL = /^[A-Za-z][A-Za-z .'/()-]{1,40}$/;

const CONTROL_PHRASES = [
  "ignore previous",
  "ignore all",
  "disregard",
  "system prompt",
  "you are now",
  "new instructions"
];

const STOP_WORDS = new Set([
  "this",
  "that",
  "with",
  "from",
  "they",
  "them",
  "their",
  "have",
  "will",
  "your",
  "about",
  "when",
  "what",
  "none",
  "above",
  "clearly",
  "message",
  "asks",
  "says",
  "wants",
  "does",
  "into",
  "only",
  "just",
  "then",
  "than",
  "were",
  "been",
  "being",
  "such",
  "also",
  "more",
  "some",
  "other",
  "which",
  "would",
  "could",
  "should",
  "there",
  "here",
  "lead",
  "text",
  "email",
  "sms"
]);

export type CompiledValueKind = "line" | "phone" | "email";

export type CompiledFieldBinding =
  | {
      kind: "after_label";
      label: string;
      valueKind: CompiledValueKind;
      absentValue: string;
      absentObserved: boolean;
    }
  | {
      kind: "builtin_phone";
      valueKind: "phone";
      absentValue: string;
      absentObserved: boolean;
    }
  | {
      kind: "builtin_email";
      valueKind: "email";
      absentValue: string;
      absentObserved: boolean;
    };

export type CompiledExtractPlan = {
  stepId: string;
  stepType: "extract_text" | "browse_extract" | "email_extract" | "browse_action";
  fields: { name: string; binding: CompiledFieldBinding }[];
};

export type CompiledClassifyRule = { category: string; contains: string };

export type CompiledClassifyPlan = {
  stepId: string;
  stepType: "classify";
  saveAs: string;
  rules: CompiledClassifyRule[];
};

export type CompiledStepPlan = CompiledExtractPlan | CompiledClassifyPlan;

export type CompiledScript = {
  version: 1;
  definitionHash: string;
  phoneCountry: PhoneCountryPin;
  steps: CompiledStepPlan[];
  provenTraces: number;
  distinctSources: number;
};

export type CompileTrace = {
  stepId: string;
  stepType: string;
  sourceText: string;
  output: Record<string, string>;
};

export type CompileScriptResult =
  | { ok: true; script: CompiledScript } // pragma: allowlist secret
  | { ok: false; reason: string };

export type CompiledExecution =
  | { outcome: "hit"; vars: Record<string, string>; estimatedTokensSaved: number }
  | { outcome: "fallback"; reason: string }
  | { outcome: "skip" };

export type ExecuteRequest = {
  definitionHash: string;
  stepId: string;
  stepType: string;
  sourceText: string;
  phoneCountry: PhoneCountryPin;
  fields?: { name: string }[];
  categories?: { value: string }[];
  saveAs?: string;
};

export type ScriptCounterState = {
  status: "active" | "invalidated";
  hitCount: number;
  fallbackCount: number;
  tokensSaved: number;
  latencySavedMs: number;
  llmLatencyMsTotal: number;
  llmLatencySamples: number;
  lastFallbackReason: string | null;
  invalidatedReason: string | null;
};

export type ScriptEvent =
  | { type: "hit"; tokensSaved: number; latencySavedMs: number }
  | { type: "fallback"; reason: string }
  | { type: "llm_sample"; llmMs: number };

type ExtractMeta = {
  kind: "extract";
  stepId: string;
  stepType: CompiledExtractPlan["stepType"];
  fields: { name: string }[];
};

type ClassifyMeta = {
  kind: "classify";
  stepId: string;
  stepType: "classify";
  saveAs: string;
  categories: { value: string; description?: string }[];
};

type StepMeta = ExtractMeta | ClassifyMeta;

/** Stable JSON so two equal definitions hash the same after a key reorder. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") {
    try {
      return JSON.stringify(value) ?? "null";
    } catch {
      return "null";
    }
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(",")}}`;
}

export async function hashFlowDefinition(definition: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(definition)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function estimateSkippedTokens(
  kind: "extract" | "classify",
  sourceChars: number,
  itemCount: number
): number {
  const cap = kind === "extract" ? 12_000 : 4_000;
  const chars = Math.min(cap, Math.max(0, Number.isFinite(sourceChars) ? sourceChars : 0));
  const items = Math.min(MAX_EXTRACT_BINDINGS, Math.max(0, Number.isFinite(itemCount) ? itemCount : 0));
  const overhead = kind === "extract" ? 900 : 400;
  return Math.max(1, Math.ceil((chars + overhead + items * 30) / 4) + 50);
}

export function estimateLatencySavedMs(totalMs: number, samples: number, compiledMs: number): number {
  if (!Number.isFinite(totalMs) || !Number.isFinite(samples) || samples <= 0) return 0;
  const spent = Number.isFinite(compiledMs) && compiledMs > 0 ? compiledMs : 0;
  return Math.max(0, Math.round(totalMs / samples - spent));
}

function clampCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), 1_000_000_000);
}

export function applyScriptEvent(state: ScriptCounterState, event: ScriptEvent): ScriptCounterState {
  if (event.type === "llm_sample") {
    const ms = clampCount(event.llmMs);
    if (ms <= 0) return state;
    return {
      ...state,
      llmLatencyMsTotal: state.llmLatencyMsTotal + ms,
      llmLatencySamples: state.llmLatencySamples + 1
    };
  }
  if (state.status !== "active") return state;
  if (event.type === "hit") {
    return {
      ...state,
      hitCount: state.hitCount + 1,
      tokensSaved: state.tokensSaved + clampCount(event.tokensSaved),
      latencySavedMs: state.latencySavedMs + clampCount(event.latencySavedMs)
    };
  }
  const fallbackCount = state.fallbackCount + 1;
  const invalidate = fallbackCount >= FALLBACK_INVALIDATE_AFTER;
  const reason = event.reason.trim().slice(0, 200) || "fallback";
  return {
    ...state,
    fallbackCount,
    lastFallbackReason: reason,
    status: invalidate ? "invalidated" : state.status,
    invalidatedReason: invalidate ? "repeated_fallbacks" : state.invalidatedReason
  };
}

export function isCompilableStepType(stepType: string): stepType is CompilableStepType {
  return (COMPILABLE_STEP_TYPES as readonly string[]).includes(stepType);
}

function isAbsentToken(value: string): boolean {
  return (ABSENT_VALUES as readonly string[]).includes(value.trim().toLowerCase());
}

function hasControlText(value: string): boolean {
  const lower = value.toLowerCase();
  return CONTROL_PHRASES.some((phrase) => lower.includes(phrase));
}

function sourceKey(text: string): string {
  return text.trim().replace(/\s+/g, " ").slice(0, 2_000);
}

function phonePin(country: PhoneCountryPin): PhoneCountry | undefined {
  return country === "unset" ? undefined : country;
}

function metaFor(step: FlowStep): StepMeta | null {
  if (!STEP_ID.test(step.id)) return null;
  if (step.type === "classify") {
    if (!VAR_NAME.test(step.saveAs)) return null;
    if (!step.categories.every((category) => VAR_NAME.test(category.value))) return null;
    return {
      kind: "classify",
      stepId: step.id,
      stepType: "classify",
      saveAs: step.saveAs,
      categories: step.categories.map((category) => ({
        value: category.value,
        ...(category.description ? { description: category.description } : {})
      }))
    };
  }
  if (
    step.type !== "extract_text" &&
    step.type !== "browse_extract" &&
    step.type !== "email_extract" &&
    step.type !== "browse_action"
  ) {
    return null;
  }
  const fields = step.fields ?? [];
  if (fields.length === 0 || fields.length > MAX_EXTRACT_BINDINGS) return null;
  if (!fields.every((field) => VAR_NAME.test(field.name))) return null;
  return { kind: "extract", stepId: step.id, stepType: step.type, fields: fields.map((field) => ({ name: field.name })) };
}

function definitionMetas(definition: { steps?: FlowStep[] }): Map<string, StepMeta> {
  const metas = new Map<string, StepMeta>();
  const flat = flattenSteps(Array.isArray(definition.steps) ? definition.steps : []);
  for (const entry of flat) {
    const meta = metaFor(entry.step);
    if (meta && !metas.has(meta.stepId)) metas.set(meta.stepId, meta);
  }
  return metas;
}

function parseLabeledLine(line: string): { label: string; value: string } | null {
  const match = /^\s*([A-Za-z][A-Za-z .'/()-]{1,40})\s*[:|]\s*(.*?)\s*$/.exec(line);
  if (!match) return null;
  return { label: match[1].trim(), value: match[2].trim() };
}

function readLabel(source: string, label: string): string | null {
  const wanted = label.toLowerCase();
  for (const line of source.split("\n")) {
    const parsed = parseLabeledLine(line);
    if (!parsed) continue;
    if (parsed.label.toLowerCase() !== wanted) continue;
    return parsed.value;
  }
  return null;
}

function firstEmail(text: string): string {
  const match = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(text);
  if (!match || !isPlausibleEmail(match[0])) return "";
  return match[0];
}

function materializePhone(
  fieldName: string,
  explicit: string,
  scanText: string,
  country: PhoneCountryPin
): string {
  return postProcessExtractedField(fieldName, explicit, explicit ? explicit : scanText, {
    defaultCountry: phonePin(country)
  }).trim();
}

function materialize(
  binding: Pick<CompiledFieldBinding, "kind" | "valueKind">,
  fieldName: string,
  captured: string,
  source: string,
  country: PhoneCountryPin
): string {
  if (binding.valueKind === "phone" || binding.kind === "builtin_phone") {
    return materializePhone(fieldName, captured, source, country);
  }
  if (binding.valueKind === "email" || binding.kind === "builtin_email") {
    return firstEmail(captured || source);
  }
  return captured.trim().slice(0, 120);
}

function valueShape(values: string[]): "phone" | "email" | "line" | "mixed" | "empty" {
  const present = values.filter((value) => !isAbsentToken(value));
  if (present.length === 0) return "empty";
  if (present.every((value) => isE164(value))) return "phone";
  if (present.every((value) => isPlausibleEmail(value))) return "email";
  if (present.every((value) => value.length <= 120 && !value.includes("\n"))) {
    return "line";
  }
  return "mixed";
}

function sharedAbsent(values: string[]): string | null {
  const absents = values.filter((value) => isAbsentToken(value));
  if (absents.length === 0) return "";
  const first = absents[0].trim().toLowerCase();
  if (!absents.every((value) => value.trim().toLowerCase() === first)) return null;
  return first;
}

type FieldTrace = { source: string; output: Record<string, string> };

function learnField(
  name: string,
  traces: FieldTrace[],
  country: PhoneCountryPin
): CompiledFieldBinding | null {
  const values = traces.map((trace) => trace.output[name]);
  if (values.some((value) => hasControlText(value) || value.includes("{{"))) return null;
  const shape = valueShape(values);
  if (shape === "mixed") return null;
  const absentValue = sharedAbsent(values);
  if (absentValue === null || !(ABSENT_VALUES as readonly string[]).includes(absentValue)) return null;
  const absentObserved = values.some((value) => isAbsentToken(value));
  const valueKind: CompiledValueKind = shape === "phone" ? "phone" : shape === "email" ? "email" : "line";

  if (shape === "line" || shape === "phone" || shape === "email") {
    let label: string | null = null;
    for (const trace of traces) {
      const expected = trace.output[name];
      if (isAbsentToken(expected)) continue;
      const found = labelThatExplains(trace.source, expected, valueKind, name, country);
      if (!found) {
        label = null;
        break;
      }
      if (label === null) label = found;
      else if (label.toLowerCase() !== found.toLowerCase()) {
        label = null;
        break;
      }
    }
    if (label) {
      const binding: CompiledFieldBinding = {
        kind: "after_label",
        label,
        valueKind,
        absentValue,
        absentObserved
      };
      // Replay every sample, including ones with a missing label. A missing
      // label is the absent value, never a scan of the rest of the page.
      if (traces.every((trace) => previewBinding(binding, name, trace.source, country) === trace.output[name])) {
        return binding;
      }
    }
  }

  if ((shape === "phone" || shape === "empty") && (shape === "phone" || isPhoneFieldName(name))) {
    const binding: CompiledFieldBinding = {
      kind: "builtin_phone",
      valueKind: "phone",
      absentValue,
      absentObserved
    };
    if (traces.every((trace) => previewBinding(binding, name, trace.source, country) === trace.output[name])) {
      return binding;
    }
  }
  if ((shape === "email" || shape === "empty") && (shape === "email" || /email/i.test(name))) {
    const binding: CompiledFieldBinding = {
      kind: "builtin_email",
      valueKind: "email",
      absentValue,
      absentObserved
    };
    if (traces.every((trace) => previewBinding(binding, name, trace.source, country) === trace.output[name])) {
      return binding;
    }
  }
  return null;
}

function labelThatExplains(
  source: string,
  expected: string,
  valueKind: CompiledValueKind,
  fieldName: string,
  country: PhoneCountryPin
): string | null {
  for (const line of source.split("\n")) {
    const parsed = parseLabeledLine(line);
    if (!parsed) continue;
    // A blank label does not explain the value. Scanning the rest of the page
    // from here would hide a later label that actually holds it.
    if (!parsed.value.trim()) continue;
    const binding = { kind: "after_label" as const, valueKind };
    const produced = finishValue(
      materialize(binding, fieldName, parsed.value, parsed.value, country),
      ""
    );
    if (produced === expected) return parsed.label;
  }
  return null;
}

function finishValue(produced: string, absentValue: string): string {
  const trimmed = produced.trim();
  if (!trimmed || isAbsentToken(trimmed)) return absentValue || trimmed;
  return trimmed;
}

function previewBinding(
  binding: CompiledFieldBinding,
  fieldName: string,
  source: string,
  country: PhoneCountryPin
): string {
  if (binding.kind === "after_label") {
    const captured = readLabel(source, binding.label) ?? "";
    // A blank label is empty. Do not scan the rest of the page for a phone
    // or email that belongs to someone else.
    if (!captured.trim()) return binding.absentValue;
    return finishValue(materialize(binding, fieldName, captured, captured, country), binding.absentValue);
  }
  const scanned = materialize(binding, fieldName, "", source, country);
  return finishValue(scanned, binding.absentValue);
}

const NEGATION_WORD = /^(?:not|no|never|dont|cannot|cant)$/;

function wordIsNegation(word: string): boolean {
  const clean = word.toLowerCase().replace(/[^a-z']/g, "");
  if (clean.includes("n't")) return true; // pragma: allowlist secret
  return NEGATION_WORD.test(clean);
}

// Negation counts only in the few words before the matched word. "don't call"
// is negated. "not bulk mail" earlier in the thread is not.
function needleIsNegated(haystack: string, needle: string): boolean {
  const text = haystack.toLowerCase();
  const want = needle.toLowerCase();
  let from = 0;
  let at = text.indexOf(want, from);
  while (at >= 0) {
    const before = at === 0 ? " " : text[at - 1];
    const afterIndex = at + want.length;
    const after = afterIndex >= text.length ? " " : text[afterIndex];
    if (!/[a-z]/i.test(before) && !/[a-z]/i.test(after)) {
      const prefix = text.slice(0, at);
      const parts = prefix.split(/[.!?\n]/);
      const clause = parts[parts.length - 1] || "";
      const words = clause.trim().split(/\s+/).filter(Boolean).slice(-4);
      if (words.some((word) => wordIsNegation(word))) return true; // pragma: allowlist secret
    }
    from = at + 1;
    at = text.indexOf(want, from);
  }
  return false;
}

function containsNeedle(haystack: string, needle: string): boolean {
  const text = haystack.toLowerCase();
  const want = needle.toLowerCase();
  let from = 0;
  let at = text.indexOf(want, from);
  while (at >= 0) {
    const before = at === 0 ? " " : text[at - 1];
    const afterIndex = at + want.length;
    const after = afterIndex >= text.length ? " " : text[afterIndex];
    if (!/[a-z]/i.test(before) && !/[a-z]/i.test(after)) return true; // pragma: allowlist secret
    from = at + 1;
    at = text.indexOf(want, from);
  }
  return false;
}

function ownerNeedles(category: { value: string; description?: string }): string[] {
  const phrases: string[] = [];
  const spaced = category.value.replace(/_/g, " ").trim().toLowerCase();
  if (NEEDLE.test(spaced)) phrases.push(spaced);
  const words = `${spaced} ${category.description ?? ""}`.toLowerCase().match(/[a-z][a-z']{3,30}/g) ?? [];
  for (const word of words) {
    if (STOP_WORDS.has(word)) continue;
    phrases.push(word);
  }
  return [...new Set(phrases)];
}

function bestNeedle(
  category: { value: string; description?: string },
  positive: string[],
  byCategory: Map<string, string[]>
): string | null {
  const candidates = ownerNeedles(category).sort((a, b) => b.length - a.length || a.localeCompare(b));
  for (const needle of candidates) {
    if (wordIsNegation(needle)) continue;
    if (!positive.every((source) => containsNeedle(source, needle))) continue;
    let seenElsewhere = false;
    for (const [other, sources] of byCategory) {
      if (other === category.value) continue;
      if (sources.some((source) => containsNeedle(source, needle))) seenElsewhere = true; // pragma: allowlist secret
    }
    if (seenElsewhere) continue;
    return needle;
  }
  return null;
}

function compileExtract(meta: ExtractMeta, traces: CompileTrace[], country: PhoneCountryPin): CompiledExtractPlan | null {
  const fieldNames = meta.fields.map((field) => field.name);
  const normalized: FieldTrace[] = [];
  for (const trace of traces) {
    if (trace.stepType !== meta.stepType) continue;
    if (!trace.sourceText.trim() || trace.sourceText.length > MAX_STORED_SOURCE_CHARS) continue;
    const output: Record<string, string> = {};
    let usable = true; // pragma: allowlist secret
    for (const name of fieldNames) {
      const raw = trace.output[name];
      if (raw === undefined) output[name] = "";
      else if (typeof raw !== "string") usable = false;
      else output[name] = raw;
    }
    if (!usable) continue;
    normalized.push({ source: trace.sourceText, output });
  }
  if (normalized.length < MIN_PROVEN_TRACES) return null;
  if (new Set(normalized.map((trace) => sourceKey(trace.source))).size < MIN_DISTINCT_SOURCES) return null;
  const fields: CompiledExtractPlan["fields"] = [];
  for (const name of fieldNames) {
    const binding = learnField(name, normalized, country);
    if (!binding) return null;
    fields.push({ name, binding });
  }
  const plan: CompiledExtractPlan = { stepId: meta.stepId, stepType: meta.stepType, fields };
  for (const trace of normalized) {
    const ran = runExtract(plan, trace.source, country, fieldNames);
    if (ran.outcome !== "hit") return null;
  }
  return plan;
}

/**
 * A saved classify choice, or null when the plan does not claim this text.
 * `expected` is the model's category, or null when the model chose none
 * (`unclear` or any value the step does not declare).
 */
function classifyPlanMisses(
  plan: CompiledClassifyPlan,
  source: string,
  categories: string[],
  expected: string | null
): boolean {
  const ran = runClassify(plan, source, categories);
  const choice = ran.outcome === "hit" ? ran.vars[plan.saveAs] : null;
  return choice !== expected;
}

function compileClassify(meta: ClassifyMeta, traces: CompileTrace[]): CompiledClassifyPlan | null {
  const grouped = new Map<string, string[]>();
  const negatives: string[] = [];
  let kept = 0;
  const keys = new Set<string>();
  for (const trace of traces) {
    if (trace.stepType !== "classify") continue;
    if (!trace.sourceText.trim() || trace.sourceText.length > MAX_STORED_SOURCE_CHARS) continue;
    const choice = trace.output[meta.saveAs];
    if (typeof choice !== "string") continue;
    if (!meta.categories.some((category) => category.value === choice)) {
      negatives.push(trace.sourceText);
      continue;
    }
    const list = grouped.get(choice) ?? [];
    list.push(trace.sourceText);
    grouped.set(choice, list);
    kept += 1;
    keys.add(sourceKey(trace.sourceText));
  }
  if (kept < MIN_PROVEN_TRACES || keys.size < MIN_DISTINCT_SOURCES || grouped.size < 2) return null;
  // Every declared category has to have been seen. A plan that never met one
  // category would still hit its needle on a later message and skip the model.
  if (grouped.size !== meta.categories.length) return null;
  const rules: CompiledClassifyRule[] = [];
  for (const [categoryValue, sources] of grouped) {
    const category = meta.categories.find((item) => item.value === categoryValue);
    const needle = bestNeedle(category as { value: string; description?: string }, sources, grouped);
    if (!needle) return null;
    // The live guard would fall back on every one of these samples, then
    // three fallbacks would throw the plan away. Do not save it.
    if (sources.some((source) => needleIsNegated(source, needle))) return null;
    rules.push({ category: categoryValue, contains: needle });
  }
  const plan: CompiledClassifyPlan = {
    stepId: meta.stepId,
    stepType: "classify",
    saveAs: meta.saveAs,
    rules
  }
  const categories = meta.categories.map((category) => category.value);
  const checks: { source: string; expected: string | null }[] = [];
  for (const [categoryValue, sources] of grouped) {
    for (const source of sources) checks.push({ source, expected: categoryValue });
  }
  for (const source of negatives) checks.push({ source, expected: null });
  for (const check of checks) {
    if (classifyPlanMisses(plan, check.source, categories, check.expected)) return null;
  }
  return plan;
}

export function compileDeterministicScript(input: {
  definition: { steps?: FlowStep[] };
  definitionHash: string;
  phoneCountry: PhoneCountryPin;
  traces: CompileTrace[];
}): CompileScriptResult {
  if (!/^[a-f0-9]{64}$/.test(input.definitionHash)) return { ok: false, reason: "bad_hash" };
  const metas = definitionMetas(input.definition);
  if (metas.size === 0) return { ok: false, reason: "no_compilable_step" };
  const byStep = new Map<string, CompileTrace[]>();
  for (const trace of input.traces) {
    const list = byStep.get(trace.stepId) ?? [];
    list.push(trace);
    byStep.set(trace.stepId, list);
  }
  const steps: CompiledStepPlan[] = [];
  let proven = Number.POSITIVE_INFINITY;
  let distinct = Number.POSITIVE_INFINITY;
  for (const meta of metas.values()) {
    const traces = byStep.get(meta.stepId) ?? [];
    const plan =
      meta.kind === "extract"
        ? compileExtract(meta, traces, input.phoneCountry)
        : compileClassify(meta, traces);
    if (!plan) continue;
    steps.push(plan);
    const usable = traces.filter((trace) => trace.stepType === meta.stepType && trace.sourceText.trim());
    proven = Math.min(proven, usable.length);
    distinct = Math.min(distinct, new Set(usable.map((trace) => sourceKey(trace.sourceText))).size);
    if (steps.length >= MAX_COMPILED_STEPS) break;
  }
  if (steps.length === 0 || !Number.isFinite(proven)) return { ok: false, reason: "no_compilable_step" };
  const script: CompiledScript = {
    version: 1,
    definitionHash: input.definitionHash,
    phoneCountry: input.phoneCountry,
    steps,
    provenTraces: proven,
    distinctSources: distinct
  };
  return { ok: true, script }; // pragma: allowlist secret
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseBinding(raw: unknown): CompiledFieldBinding | null {
  if (!isRecord(raw)) return null;
  const kind = raw.kind;
  const valueKind = raw.valueKind;
  const absentValue = raw.absentValue;
  const absentObserved = raw.absentObserved;
  if (kind !== "after_label" && kind !== "builtin_phone" && kind !== "builtin_email") return null;
  if (valueKind !== "line" && valueKind !== "phone" && valueKind !== "email") return null;
  if (typeof absentValue !== "string" || !(ABSENT_VALUES as readonly string[]).includes(absentValue)) return null;
  if (typeof absentObserved !== "boolean") return null;
  if (kind === "builtin_phone" && valueKind !== "phone") return null;
  if (kind === "builtin_email" && valueKind !== "email") return null;
  if (kind === "after_label") {
    if (typeof raw.label !== "string" || !LABEL.test(raw.label)) return null;
    return { kind, label: raw.label, valueKind, absentValue, absentObserved };
  }
  if (raw.label !== undefined) return null;
  if (kind === "builtin_phone") return { kind, valueKind: "phone", absentValue, absentObserved };
  return { kind: "builtin_email", valueKind: "email", absentValue, absentObserved };
}

export function parseCompiledScript(raw: unknown): CompiledScript | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== COMPILED_SCRIPT_VERSION) return null;
  if (typeof raw.definitionHash !== "string" || !/^[a-f0-9]{64}$/.test(raw.definitionHash)) return null;
  if (raw.phoneCountry !== "US" && raw.phoneCountry !== "MX" && raw.phoneCountry !== "unset") return null;
  if (!Array.isArray(raw.steps) || raw.steps.length === 0 || raw.steps.length > MAX_COMPILED_STEPS) return null;
  if (typeof raw.provenTraces !== "number" || raw.provenTraces < MIN_PROVEN_TRACES) return null;
  if (typeof raw.distinctSources !== "number" || raw.distinctSources < MIN_DISTINCT_SOURCES) return null;
  const steps: CompiledStepPlan[] = [];
  const seen = new Set<string>();
  for (const step of raw.steps) {
    if (!isRecord(step)) return null;
    if (typeof step.stepId !== "string" || !STEP_ID.test(step.stepId) || seen.has(step.stepId)) return null;
    seen.add(step.stepId);
    if (step.stepType === "classify") {
      if (typeof step.saveAs !== "string" || !VAR_NAME.test(step.saveAs)) return null;
      if (!Array.isArray(step.rules) || step.rules.length < 2 || step.rules.length > 12) return null;
      const rules: CompiledClassifyRule[] = [];
      const categories = new Set<string>();
      for (const rule of step.rules) {
        if (!isRecord(rule)) return null;
        if (typeof rule.category !== "string" || !VAR_NAME.test(rule.category) || categories.has(rule.category)) {
          return null;
        }
        if (typeof rule.contains !== "string" || !NEEDLE.test(rule.contains)) return null;
        categories.add(rule.category);
        rules.push({ category: rule.category, contains: rule.contains });
      }
      steps.push({ stepId: step.stepId, stepType: "classify", saveAs: step.saveAs, rules });
      continue;
    }
    if (
      step.stepType !== "extract_text" &&
      step.stepType !== "browse_extract" &&
      step.stepType !== "email_extract" &&
      step.stepType !== "browse_action"
    ) {
      return null;
    }
    if (!Array.isArray(step.fields) || step.fields.length === 0 || step.fields.length > MAX_EXTRACT_BINDINGS) {
      return null;
    }
    const fields: CompiledExtractPlan["fields"] = [];
    const names = new Set<string>();
    for (const field of step.fields) {
      if (!isRecord(field) || typeof field.name !== "string" || !VAR_NAME.test(field.name) || names.has(field.name)) {
        return null;
      }
      const binding = parseBinding(field.binding);
      if (!binding) return null;
      names.add(field.name);
      fields.push({ name: field.name, binding });
    }
    steps.push({ stepId: step.stepId, stepType: step.stepType, fields });
  }
  return {
    version: 1,
    definitionHash: raw.definitionHash,
    phoneCountry: raw.phoneCountry,
    steps,
    provenTraces: raw.provenTraces,
    distinctSources: raw.distinctSources
  };
}

function unsafeExtracted(value: string, kind: CompiledValueKind): string | null {
  if (isAbsentToken(value)) return null;
  if (hasControlText(value) || value.includes("{{")) return "control_text";
  if (kind === "phone" && !isE164(value)) return "unsafe_value";
  return null;
}

function runExtract(
  plan: CompiledExtractPlan,
  source: string,
  country: PhoneCountryPin,
  fieldNames: string[]
): CompiledExecution {
  if (source.length > MAX_STORED_SOURCE_CHARS) return { outcome: "fallback", reason: "source_too_large" };
  const wanted = [...fieldNames].sort().join("\n");
  const have = plan.fields.map((field) => field.name).sort().join("\n");
  if (wanted !== have) return { outcome: "fallback", reason: "schema_mismatch" };
  const vars: Record<string, string> = {};
  for (const field of plan.fields) {
    if (field.binding.kind === "after_label") {
      if (!field.binding.label || readLabel(source, field.binding.label) === null) {
        return { outcome: "fallback", reason: "schema_mismatch" };
      }
    }
    const value = previewBinding(field.binding, field.name, source, country);
    if (isAbsentToken(value) && !field.binding.absentObserved) {
      return { outcome: "fallback", reason: "unexpected_shape" };
    }
    const unsafe = unsafeExtracted(value, field.binding.valueKind);
    if (unsafe) return { outcome: "fallback", reason: unsafe };
    vars[field.name] = value;
  }
  return {
    outcome: "hit",
    vars,
    estimatedTokensSaved: estimateSkippedTokens("extract", source.length, plan.fields.length)
  };
}

function runClassify(plan: CompiledClassifyPlan, source: string, categories: string[]): CompiledExecution {
  if (source.length > MAX_STORED_SOURCE_CHARS) return { outcome: "fallback", reason: "source_too_large" };
  if (plan.rules.some((rule) => !categories.includes(rule.category))) {
    return { outcome: "fallback", reason: "schema_mismatch" };
  }
  const matched: string[] = [];
  for (const rule of plan.rules) {
    if (containsNeedle(source, rule.contains)) matched.push(rule.category);
  }
  if (matched.length === 0) return { outcome: "fallback", reason: "unmatched_classify" };
  if (matched.length > 1) return { outcome: "fallback", reason: "ambiguous_classify" };
  return {
    outcome: "hit",
    vars: { [plan.saveAs]: matched[0] },
    estimatedTokensSaved: estimateSkippedTokens("classify", source.length, plan.rules.length)
  };
}

export function executeCompiledStep(raw: unknown, request: ExecuteRequest): CompiledExecution {
  try {
    if (typeof request.sourceText !== "string") throw new Error("source");
    const script = parseCompiledScript(raw);
    if (!script) return { outcome: "fallback", reason: "invalid_script" };
    if (script.definitionHash !== request.definitionHash) {
      return { outcome: "fallback", reason: "definition_mismatch" };
    }
    const plan = script.steps.find((step) => step.stepId === request.stepId);
    if (!plan) return { outcome: "skip" };
    if (plan.stepType !== request.stepType) return { outcome: "fallback", reason: "schema_mismatch" };
    if (plan.stepType === "classify") {
      if (request.saveAs !== plan.saveAs) return { outcome: "fallback", reason: "schema_mismatch" };
      const categories = (request.categories ?? []).map((category) => category.value);
      const ran = runClassify(plan, request.sourceText, categories);
      // Replay still sees the keyword hit, so a plan whose needle matches a
      // text the model left unclear is rejected. A live hit is sent back to
      // the model only when the negation sits on the matched word itself.
      if (ran.outcome === "hit") {
        const category = ran.vars[plan.saveAs];
        for (const rule of plan.rules) {
          if (rule.category !== category) continue;
          if (needleIsNegated(request.sourceText, rule.contains)) {
            return { outcome: "fallback", reason: "negated_classify" };
          }
        }
      }
      return ran;
    }
    const usesPhone = plan.fields.some((field) => field.binding.valueKind === "phone");
    if (usesPhone && script.phoneCountry !== request.phoneCountry) {
      return { outcome: "fallback", reason: "phone_country_changed" };
    }
    return runExtract(
      plan,
      request.sourceText,
      request.phoneCountry,
      (request.fields ?? []).map((field) => field.name)
    );
  } catch {
    return { outcome: "fallback", reason: "runtime_error" };
  }
}
