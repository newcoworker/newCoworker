/**
 * What an AiFlow edit would actually do, in plain English, plus how far its
 * blast radius reaches. Pure: no IO, no model call.
 *
 * The confirmation step exists because an edit can still come back as a
 * whole new definition (every surface except dashboard chat, and dashboard
 * chat when a step patch fails validation). "The model said it would reword
 * a message" and "the model rewrote the automation" are not distinguishable
 * from the instruction alone. The owner has to be told what actually came
 * back, which means diffing the compiled definition against the live one.
 *
 * Dashboard chat asks the model for a step patch instead (`applyFlowStepPatch`):
 * only the steps the edit touches are replaced, and everything else is copied
 * from the stored definition. The diff below still describes the result.
 *
 * The risk classification exists because `ai_flow_runs.current_step` is a
 * flat index over the FLATTENED definition (see branching.ts). Adding a step
 * near the top renumbers everything after it and walks every parked run onto
 * the wrong instruction. That is not a thing to confirm over SMS in one line;
 * it is a thing to refuse and hand to the dashboard.
 */
import { flattenSteps } from "../../../supabase/functions/_shared/ai_flows/branching";
import type { AiFlowDefinition } from "@/lib/ai-flows/schema";

/** How much of the automation an edit disturbs. Ordered least to most. */
export type EditRisk = "none" | "wording" | "behavioral" | "structural" | "in_flight";

/**
 * Step types whose fields aim at a page we do not control. A changed selector
 * or marker here is not wording: it changes what the automation DOES on
 * someone else's website, it cannot be judged from the sentence describing
 * it, and when it is wrong the step fails silently on a live lead days later.
 */
const THIRD_PARTY_PAGE_STEPS = new Set(["browse_action", "browse_extract"]);

/**
 * Fields that decide whether a step runs at all, on any step type. Changing
 * one is a change to the automation's behavior even when every message in it
 * is untouched.
 */
const GATING_FIELDS = new Set(["when"]);

export type FlowEditDiff = {
  renamedTo: string | null;
  triggerChanged: boolean;
  stepsAdded: string[];
  stepsRemoved: string[];
  /** Step ids present in both, with at least one field different. */
  stepsChanged: string[];
  /**
   * The subset of `stepsChanged` whose change is not merely wording: a step
   * that acts on a third-party page, or a change to whether a step runs. The
   * text surfaces refuse these, so they reach the dashboard where the owner
   * can see the page and the whole automation.
   */
  stepsChangedBeyondWording: string[];
  /**
   * First flat execution index where the two definitions stop agreeing on
   * which step runs, or null when the flattened id lists are identical.
   * This, not the step count, is what decides whether a parked run moves.
   */
  firstDivergenceIndex: number | null;
  /** Plain-English lines, in the order they should be read out. */
  summary: string[];
  /**
   * Top-level settings outside the step list. `options` changes what a run
   * does (reply suppression, dedupe, and the rest). `schedule` changes when
   * it runs or what else can start it (hours, drip pacing, extra triggers).
   */
  topLevelChange: "none" | "options" | "schedule";
};

/** Longest before/after wording pair we inline; longer values are described. */
const INLINE_VALUE_MAX = 120;

function flatIds(def: AiFlowDefinition): string[] {
  return flattenSteps(def.steps as never).map((entry) => {
    const step = entry.step as unknown as { id: string };
    return step.id;
  });
}

/** Every step in a (possibly nested) definition, keyed by id. */
function stepsById(def: AiFlowDefinition): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const entry of flattenSteps(def.steps as never)) {
    const step = entry.step as unknown as Record<string, unknown>;
    // flattenSteps already drops anything without a string id, so the only
    // case left is a duplicate: first occurrence wins, matching the engine,
    // which executes the first entry it reaches.
    if (!out.has(step.id as string)) out.set(step.id as string, step);
  }
  return out;
}

/**
 * Field names that differ between two versions of the same step. `steps` and
 * `branches` are skipped: nested children are their own entries in the
 * flattened list, so comparing them here would report a parent branch as
 * "changed" for every edit anywhere beneath it.
 */
function changedFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>
): string[] {
  const skip = new Set(["steps", "branches", "else"]);
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  const out: string[] = [];
  for (const name of names) {
    if (skip.has(name)) continue;
    if (JSON.stringify(before[name]) !== JSON.stringify(after[name])) out.push(name);
  }
  return out.sort();
}

function describeValue(value: unknown): string {
  if (value === undefined) return "(nothing)";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return "(empty)";
    return trimmed.length <= INLINE_VALUE_MAX
      ? `"${trimmed}"`
      : `"${trimmed.slice(0, INLINE_VALUE_MAX)}..."`;
  }
  // Definitions come from parsed JSON, and `undefined` is handled above, so
  // stringify always returns a string here.
  const json = JSON.stringify(value);
  return json.length <= INLINE_VALUE_MAX ? json : `${json.slice(0, INLINE_VALUE_MAX)}...`;
}

/** Diff a compiled edit against the definition it would replace. */
export function diffFlowDefinitions(
  before: AiFlowDefinition,
  after: AiFlowDefinition,
  opts: { currentName?: string; newName?: string } = {}
): FlowEditDiff {
  const beforeIds = flatIds(before);
  const afterIds = flatIds(after);
  const beforeSteps = stepsById(before);
  const afterSteps = stepsById(after);

  const stepsAdded = afterIds.filter((id) => !beforeSteps.has(id));
  const stepsRemoved = beforeIds.filter((id) => !afterSteps.has(id));
  const stepsChanged: string[] = [];
  const stepsChangedBeyondWording: string[] = [];
  const fieldLines: string[] = [];
  // Iterate the MAP, not the flat id list: a duplicate id appears twice in
  // the flat list and would otherwise be reported as changed twice.
  for (const id of beforeSteps.keys()) {
    const b = beforeSteps.get(id);
    const a = afterSteps.get(id);
    if (!b || !a) continue;
    const fields = changedFields(b, a);
    if (fields.length === 0) continue;
    stepsChanged.push(id);
    // Read the type off BOTH sides: a step whose type itself changed is a
    // different instruction under the same id, and if either side touches a
    // third-party page the owner needs to see it.
    const touchesThirdPartyPage =
      THIRD_PARTY_PAGE_STEPS.has(String(b.type)) || THIRD_PARTY_PAGE_STEPS.has(String(a.type));
    if (touchesThirdPartyPage || fields.some((f) => GATING_FIELDS.has(f))) {
      stepsChangedBeyondWording.push(id);
    }
    for (const field of fields) {
      fieldLines.push(
        `Step "${id}": ${field} changes from ${describeValue(b[field])} to ${describeValue(a[field])}.`
      );
    }
  }

  let firstDivergenceIndex: number | null = null;
  const longest = Math.max(beforeIds.length, afterIds.length);
  for (let i = 0; i < longest; i += 1) {
    if (beforeIds[i] !== afterIds[i]) {
      firstDivergenceIndex = i;
      break;
    }
  }

  const triggerChanged = !sameJson(before.trigger, after.trigger);
  const optionKeys = changedKeys(before.options, after.options);
  const timeWindowChanged = !sameJson(before.timeWindow, after.timeWindow);
  const dripChanged = !sameJson(before.drip, after.drip);
  const triggersChanged = !sameJson(before.triggers, after.triggers);
  const topLevelChange: FlowEditDiff["topLevelChange"] =
    timeWindowChanged || dripChanged || triggersChanged
      ? "schedule"
      : optionKeys.length > 0
        ? "options"
        : "none";
  const renamedTo =
    opts.newName !== undefined && opts.newName !== opts.currentName ? opts.newName : null;

  const summary: string[] = [];
  if (renamedTo) summary.push(`Renames the automation to "${renamedTo}".`);
  if (triggerChanged) summary.push("Changes what STARTS the automation (its trigger).");
  if (triggersChanged) summary.push("Changes the extra ways the automation can start.");
  if (timeWindowChanged) {
    summary.push(
      `Hours change from ${describeWindow(before.timeWindow)} to ${describeWindow(after.timeWindow)}.`
    );
  }
  if (dripChanged) summary.push("Changes how far apart bulk runs start.");
  for (const key of optionKeys) {
    const beforeOptions = asRecord(before.options);
    const afterOptions = asRecord(after.options);
    summary.push(
      `Option "${key}" changes from ${describeValue(beforeOptions[key])} to ${describeValue(afterOptions[key])}.`
    );
  }
  if (stepsRemoved.length > 0) {
    summary.push(
      `Removes ${stepsRemoved.length} step${stepsRemoved.length === 1 ? "" : "s"}: ${stepsRemoved.join(", ")}.`
    );
  }
  if (stepsAdded.length > 0) {
    summary.push(
      `Adds ${stepsAdded.length} step${stepsAdded.length === 1 ? "" : "s"}: ${stepsAdded.join(", ")}.`
    );
  }
  summary.push(...fieldLines);
  if (summary.length === 0) summary.push("Nothing would change.");

  return {
    renamedTo,
    triggerChanged,
    stepsAdded,
    stepsRemoved,
    stepsChanged,
    stepsChangedBeyondWording,
    firstDivergenceIndex,
    summary,
    topLevelChange
  };
}

/**
 * The narrow Fix 1 exception: the compiled edit's ONLY step-list change is
 * removing one or more notify_owner steps, plus (optionally) dropping a
 * `when`-condition that only fired one of those removed steps. A surviving
 * step keeps every other field, the trigger and top-level settings are
 * untouched, and nothing is added or renamed.
 *
 * The `when` allowance is deliberately tight: the dropped condition must be
 * byte-identical to a `when` on one of the removed notify_owner steps, and
 * it must be REMOVED, not retargeted. A `when` retarget on a surviving step
 * changes when that step runs, which stays refused on a text surface.
 * The survivor must itself be a notify_owner step: a send_sms gated on the
 * same condition would run for every lead once the gate is dropped.
 * Callers still refuse `in_flight` before consulting this: a parked run
 * that would resume on the wrong step is never staged by text.
 */
export function isNotifyOwnerRemovalOnly(
  before: AiFlowDefinition,
  after: AiFlowDefinition,
  diff: FlowEditDiff
): boolean {
  if (diff.stepsRemoved.length === 0) return false;
  if (diff.stepsAdded.length > 0) return false;
  if (diff.triggerChanged || diff.topLevelChange !== "none" || diff.renamedTo !== null) {
    return false;
  }
  const beforeSteps = stepsById(before);
  const afterSteps = stepsById(after);
  const removedWhens = new Set<string>();
  for (const id of diff.stepsRemoved) {
    const step = beforeSteps.get(id);
    if (!step || String(step.type) !== "notify_owner") return false;
    if (step.when !== undefined) removedWhens.add(JSON.stringify(step.when));
  }
  for (const id of diff.stepsChanged) {
    const b = beforeSteps.get(id);
    const a = afterSteps.get(id);
    if (!b || !a) return false;
    if (String(a.type) !== "notify_owner") return false;
    const fields = changedFields(b, a);
    if (fields.length !== 1 || fields[0] !== "when") return false;
    if (a.when !== undefined && a.when !== null) return false;
    if (b.when === undefined || !removedWhens.has(JSON.stringify(b.when))) return false;
  }
  return true;
}

/**
 * How dangerous the edit is, given how far the flow's live runs have already
 * progressed.
 *
 * `highestLiveStep` is the largest `current_step` among this flow's runs in a
 * non-terminal state, or null when nothing is in flight. A divergence at or
 * before that index means at least one parked run would resume on a
 * different instruction than the one it parked on.
 */
export function classifyEditRisk(
  diff: FlowEditDiff,
  highestLiveStep: number | null
): EditRisk {
  const structural =
    diff.firstDivergenceIndex !== null ||
    diff.triggerChanged ||
    diff.topLevelChange === "schedule" ||
    diff.stepsAdded.length > 0 ||
    diff.stepsRemoved.length > 0;
  if (
    diff.firstDivergenceIndex !== null &&
    highestLiveStep !== null &&
    diff.firstDivergenceIndex <= highestLiveStep
  ) {
    return "in_flight";
  }
  if (structural) return "structural";
  // Between wording and structural: the step list is untouched (so no parked
  // run moves) but what a step DOES changed. Ranked above wording because the
  // text surfaces judge on the sentence describing the edit, and "point the
  // claim button at the new label" reads like a trivial fix right up until it
  // silently stops claiming leads.
  if (diff.stepsChangedBeyondWording.length > 0 || diff.topLevelChange === "options") {
    return "behavioral";
  }
  if (diff.stepsChanged.length > 0 || diff.renamedTo !== null) return "wording";
  return "none";
}

/**
 * Keys a step patch may set. Anything else is a failed patch: a model that
 * hides a full definition under an extra key must not look like a no-op.
 */
const PATCH_KEYS = new Set([
  "replace",
  "remove",
  "add",
  "trigger",
  "triggers",
  "options",
  "timeWindow",
  "drip",
  "clear"
]);

/** Top-level fields `clear` is allowed to delete. */
const CLEARABLE = new Set(["options", "timeWindow", "drip", "triggers"]);

type StepRecord = Record<string, unknown>;

type PatchFailure = { ok: false; reason: string };
type PatchSuccess = { ok: true; definition: unknown };

function isPlainObject(value: unknown): value is StepRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function describeWindow(value: unknown): string {
  if (!isPlainObject(value)) return "(none)";
  const start = typeof value.start === "string" ? value.start : "?";
  const end = typeof value.end === "string" ? value.end : "?";
  const zone = typeof value.timezone === "string" ? value.timezone : "unknown zone";
  const days = Array.isArray(value.daysOfWeek) ? ` on days ${value.daysOfWeek.join(", ")}` : "";
  return `${start}-${end} ${zone}${days}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** Keys whose values differ. A missing object counts as no keys. */
function changedKeys(before: unknown, after: unknown): string[] {
  const left = isPlainObject(before) ? before : {};
  const right = isPlainObject(after) ? after : {};
  const names = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...names]
    .filter((name) => !sameJson(left[name], right[name]))
    .sort();
}

/**
 * Copy current keys, then overlay the patch. A null value removes that key
 * so one flag can be cleared without restating the others.
 */
function mergePlainObject(current: unknown, patchValue: StepRecord): StepRecord {
  const merged: StepRecord = isPlainObject(current) ? { ...current } : {};
  for (const [key, value] of Object.entries(patchValue)) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

type LocatedStep = { list: StepRecord[]; index: number };

/** Nested step lists under a branch: each arm, then else. Other types have none. */
function childLists(step: StepRecord): StepRecord[][] {
  const out: StepRecord[][] = [];
  if (Array.isArray(step.branches)) {
    for (const arm of step.branches) {
      if (isPlainObject(arm) && Array.isArray(arm.steps)) out.push(arm.steps as StepRecord[]);
    }
  }
  if (Array.isArray(step.else)) out.push(step.else as StepRecord[]);
  return out;
}

function eachList(steps: StepRecord[], visit: (list: StepRecord[]) => void): void {
  visit(steps);
  for (const step of steps) {
    if (!isPlainObject(step)) continue;
    for (const child of childLists(step)) eachList(child, visit);
  }
}

/** First step with this id. A duplicate id later in the tree is left alone. */
function locateStep(steps: StepRecord[], id: string): LocatedStep | null {
  let found: LocatedStep | null = null;
  eachList(steps, (list) => {
    if (found) return;
    for (let index = 0; index < list.length; index += 1) {
      const step = list[index];
      if (isPlainObject(step) && step.id === id) {
        found = { list, index };
        return;
      }
    }
  });
  return found;
}

type ParsedAdd = { afterId: string | null | undefined; step: StepRecord };

/**
 * Apply a dashboard step patch onto a stored definition.
 *
 * Untouched steps stay byte-for-byte (the clone copies them, and this
 * function never rewrites a step that is not named). A shape problem returns
 * a reason instead of a half-applied tree; the compile service treats any
 * failure as "rebuild the whole definition".
 */
export function applyFlowStepPatch(current: unknown, patch: unknown): PatchSuccess | PatchFailure {
  let cloned: unknown;
  try {
    cloned = JSON.parse(JSON.stringify(current));
  } catch {
    return { ok: false, reason: "current_definition_not_json" };
  }
  if (!isPlainObject(cloned) || !Array.isArray(cloned.steps)) {
    return { ok: false, reason: "current_definition_has_no_steps" };
  }
  if (!isPlainObject(patch)) return { ok: false, reason: "patch_not_object" };
  for (const key of Object.keys(patch)) {
    if (!PATCH_KEYS.has(key)) return { ok: false, reason: "patch_unknown_key" };
  }

  const definition = cloned;
  const steps = definition.steps as StepRecord[];

  const replacements: Array<{ id: string; step: StepRecord }> = [];
  if ("replace" in patch) {
    if (!isPlainObject(patch.replace)) return { ok: false, reason: "replace_not_object" };
    for (const [id, step] of Object.entries(patch.replace)) {
      if (!isPlainObject(step) || step.id !== id) {
        return { ok: false, reason: "replace_id_mismatch" };
      }
      if (!locateStep(steps, id)) return { ok: false, reason: "replace_id_missing" };
      replacements.push({ id, step });
    }
  }

  const removeIds: string[] = [];
  const removeSet = new Set<string>();
  if ("remove" in patch) {
    if (!Array.isArray(patch.remove)) return { ok: false, reason: "remove_not_array" };
    for (const id of patch.remove) {
      if (typeof id !== "string" || id.length === 0) {
        return { ok: false, reason: "remove_id_not_string" };
      }
      if (removeSet.has(id)) continue;
      if (!locateStep(steps, id)) return { ok: false, reason: "remove_id_missing" };
      removeSet.add(id);
      removeIds.push(id);
    }
  }
  for (const id of removeIds) {
    if (replacements.some((entry) => entry.id === id)) {
      return { ok: false, reason: "remove_and_replace_same_id" };
    }
  }

  const adds: ParsedAdd[] = [];
  const addedIds = new Set<string>();
  if ("add" in patch) {
    if (!Array.isArray(patch.add)) return { ok: false, reason: "add_not_array" };
    for (const entry of patch.add) {
      if (!isPlainObject(entry)) return { ok: false, reason: "add_entry_not_object" };
      if (!isPlainObject(entry.step)) return { ok: false, reason: "add_step_not_object" };
      if (typeof entry.step.id !== "string" || entry.step.id.length === 0) {
        return { ok: false, reason: "add_step_missing_id" };
      }
      const id = entry.step.id;
      const survives = locateStep(steps, id) !== null && !removeSet.has(id);
      if (survives || addedIds.has(id)) return { ok: false, reason: "add_id_already_present" };
      let afterId: string | null | undefined;
      if (!("afterId" in entry) || entry.afterId === undefined) {
        afterId = undefined;
      } else if (entry.afterId === null) {
        afterId = null;
      } else if (typeof entry.afterId !== "string" || entry.afterId.length === 0) {
        return { ok: false, reason: "add_after_id_not_string" };
      } else {
        afterId = entry.afterId;
        if (!locateStep(steps, afterId) || removeSet.has(afterId)) {
          return { ok: false, reason: "add_after_id_missing" };
        }
      }
      addedIds.add(id);
      adds.push({ afterId, step: entry.step });
    }
  }

  const setKeys = new Set<string>();
  if ("trigger" in patch) {
    if (!isPlainObject(patch.trigger)) return { ok: false, reason: "trigger_not_object" };
  }
  if ("triggers" in patch) {
    if (!Array.isArray(patch.triggers)) return { ok: false, reason: "triggers_not_array" };
    // A shorter list is not a merge: an omitted trigger would be deleted
    // with nothing in the confirmation to say so. Reject it and rebuild.
    if (Array.isArray(definition.triggers)) {
      const next = patch.triggers;
      const dropped = definition.triggers.some(
        (existing) => !next.some((item) => sameJson(item, existing))
      );
      if (dropped) return { ok: false, reason: "triggers_dropped" };
    }
    setKeys.add("triggers");
  }
  if ("options" in patch) {
    if (!isPlainObject(patch.options)) return { ok: false, reason: "options_not_object" };
    setKeys.add("options");
  }
  if ("timeWindow" in patch) {
    if (!isPlainObject(patch.timeWindow)) return { ok: false, reason: "time_window_not_object" };
    setKeys.add("timeWindow");
  }
  if ("drip" in patch) {
    if (!isPlainObject(patch.drip)) return { ok: false, reason: "drip_not_object" };
    setKeys.add("drip");
  }

  const clearNames: string[] = [];
  if ("clear" in patch) {
    if (!Array.isArray(patch.clear)) return { ok: false, reason: "clear_not_array" };
    for (const name of patch.clear) {
      if (typeof name !== "string" || !CLEARABLE.has(name)) {
        return { ok: false, reason: "clear_unknown_name" };
      }
      if (setKeys.has(name)) return { ok: false, reason: "clear_conflicts_with_set" };
      clearNames.push(name);
    }
  }

  for (const id of removeIds) {
    // A nested id whose ancestor this same patch already removed is gone.
    // That is a redundant remove, not a half-applied tree.
    const at = locateStep(steps, id);
    if (!at) continue;
    at.list.splice(at.index, 1);
  }
  for (const replacement of replacements) {
    const at = locateStep(steps, replacement.id);
    // The id was inside a step this patch already removed or replaced.
    if (!at) return { ok: false, reason: "replace_id_lost" };
    at.list[at.index] = replacement.step;
  }
  // Group adds so two inserts at the same place stay in patch order.
  // Unshifting one by one would reverse the prepends.
  const prepends: StepRecord[] = [];
  const appends: StepRecord[] = [];
  const afterGroups = new Map<string, StepRecord[]>();
  for (const add of adds) {
    if (add.afterId === undefined) {
      appends.push(add.step);
    } else if (add.afterId === null) {
      prepends.push(add.step);
    } else {
      const group = afterGroups.get(add.afterId);
      if (group) group.push(add.step);
      else afterGroups.set(add.afterId, [add.step]);
    }
  }
  if (prepends.length > 0) steps.unshift(...prepends);
  for (const [afterId, group] of afterGroups) {
    const at = locateStep(steps, afterId);
    // The anchor was inside a step this patch already removed or replaced.
    if (!at) return { ok: false, reason: "add_after_id_lost" };
    at.list.splice(at.index + 1, 0, ...group);
  }
  if (appends.length > 0) steps.push(...appends);
  if ("trigger" in patch) definition.trigger = patch.trigger;
  if ("triggers" in patch) definition.triggers = patch.triggers;
  if ("options" in patch) definition.options = mergePlainObject(definition.options, patch.options as StepRecord);
  if ("timeWindow" in patch) {
    const patchWindow = patch.timeWindow as StepRecord;
    // One bound at a time can stretch a window across midnight, or turn a
    // short overnight window into a near-24-hour one, and the schema allows
    // both. Timezone and days can merge alone. Start and end have to arrive
    // together.
    const setsStart = "start" in patchWindow;
    const setsEnd = "end" in patchWindow;
    if (setsStart !== setsEnd) return { ok: false, reason: "time_window_partial_bounds" };
    definition.timeWindow = mergePlainObject(definition.timeWindow, patchWindow);
  }
  if ("drip" in patch) definition.drip = mergePlainObject(definition.drip, patch.drip as StepRecord);
  for (const name of clearNames) delete definition[name];

  return { ok: true, definition };
}
