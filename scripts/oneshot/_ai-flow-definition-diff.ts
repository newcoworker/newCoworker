/**
 * Pure definition diff for one-shot previews.
 *
 * A converge that overwrites a live flow should show, before it writes, what
 * the new definition drops or changes relative to the live one. The live row
 * can carry hand edits the builder does not reproduce (the Weight Loss
 * Champion arm was added directly in HQ on 2026-11-16, and is now folded
 * into the builder), and an update would wipe them silently, so the preview
 * lists every step and branch arm the new definition removes, and every
 * step or arm whose body it changes. Bodies are compared deep, not by id:
 * a step that keeps its id but gets different copy, hours, or wording is a
 * change, and --apply refuses it. There is no force flag.
 *
 * Order counts as a change too: arm order decides which arm wins in a
 * branch (the first match is taken), and step order is execution order, so
 * reordering arms or steps, or moving a step to a different arm, is
 * reported and refuses --apply. So do the top-level fields `trigger`,
 * `options`, and `version`: a hand edit there is invisible to the step/arm
 * comparison, and applying the builder over it would revert it.
 *
 * Attribution is precise so a refusal names the real culprit:
 * - a step body is the step object itself; for a branch step the `branches`
 *   and `else` children are excluded, because those are covered by the arm
 *   and nested-step comparisons instead of flagging the branch step too.
 * - an arm body is the arm object without its `steps`; nested steps are
 *   compared as steps of their own.
 * - a reordered step list reports every id in the list: the order of the
 *   list as a whole is what changed, and the list is identified by its
 *   members. A step that moved to a different list is reported on its own.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isRecord(left) || isRecord(right)) {
    if (!isRecord(left) || !isRecord(right)) return false;
    const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
    const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) && deepEqual(left[key], right[key])
    );
  }
  return false;
}

function stepBodyForComparison(step: Record<string, unknown>): Record<string, unknown> {
  if (step.type !== "branch") return step;
  const { branches: _branches, else: _else, ...rest } = step;
  return rest;
}

function armBodyForComparison(arm: Record<string, unknown>): Record<string, unknown> {
  const { steps: _steps, ...rest } = arm;
  return rest;
}

function collectStepIds(
  steps: unknown,
  stepIds: Set<string>,
  armIds: Set<string>
): void {
  if (!Array.isArray(steps)) return;
  for (const step of steps) {
    if (!isRecord(step)) continue;
    if (typeof step.id === "string" && step.id.length > 0) stepIds.add(step.id);
    if (step.type === "branch") {
      if (Array.isArray(step.branches)) {
        for (const arm of step.branches) {
          if (!isRecord(arm)) continue;
          if (typeof arm.id === "string" && arm.id.length > 0) armIds.add(arm.id);
          collectStepIds(arm.steps, stepIds, armIds);
        }
      }
      collectStepIds(step.else, stepIds, armIds);
    }
  }
}

function collectAiFlowNodeIds(definition: unknown): {
  stepIds: Set<string>;
  armIds: Set<string>;
} {
  const stepIds = new Set<string>();
  const armIds = new Set<string>();
  if (isRecord(definition)) collectStepIds(definition.steps, stepIds, armIds);
  return { stepIds, armIds };
}

function collectNodeBodies(
  steps: unknown,
  stepBodies: Map<string, Record<string, unknown>>,
  armBodies: Map<string, Record<string, unknown>>
): void {
  if (!Array.isArray(steps)) return;
  for (const step of steps) {
    if (!isRecord(step)) continue;
    if (typeof step.id === "string" && step.id.length > 0) {
      stepBodies.set(step.id, stepBodyForComparison(step));
    }
    if (step.type === "branch") {
      if (Array.isArray(step.branches)) {
        for (const arm of step.branches) {
          if (!isRecord(arm)) continue;
          if (typeof arm.id === "string" && arm.id.length > 0) {
            armBodies.set(arm.id, armBodyForComparison(arm));
          }
          collectNodeBodies(arm.steps, stepBodies, armBodies);
        }
      }
      collectNodeBodies(step.else, stepBodies, armBodies);
    }
  }
}

function collectAiFlowNodeBodies(definition: unknown): {
  stepBodies: Map<string, Record<string, unknown>>;
  armBodies: Map<string, Record<string, unknown>>;
} {
  const stepBodies = new Map<string, Record<string, unknown>>();
  const armBodies = new Map<string, Record<string, unknown>>();
  if (isRecord(definition)) collectNodeBodies(definition.steps, stepBodies, armBodies);
  return { stepBodies, armBodies };
}

/**
 * Ordered id lists, keyed by where the list lives: "" for the top-level
 * steps, `branch:<stepId>/arm:<armId>` for an arm's steps, and
 * `branch:<stepId>/else` for a branch's else steps. Lists under a branch
 * or arm without an id are skipped: without an id there is nothing to key
 * the list by, and the id-keyed comparisons above already cover its steps.
 */
function collectStepLists(
  steps: unknown,
  key: string,
  lists: Map<string, string[]>
): void {
  if (!Array.isArray(steps)) return;
  const ids: string[] = [];
  lists.set(key, ids);
  for (const step of steps) {
    if (!isRecord(step)) continue;
    if (typeof step.id === "string" && step.id.length > 0) ids.push(step.id);
    if (step.type !== "branch") continue;
    if (typeof step.id !== "string" || step.id.length === 0) continue;
    if (Array.isArray(step.branches)) {
      for (const arm of step.branches) {
        if (!isRecord(arm)) continue;
        if (typeof arm.id !== "string" || arm.id.length === 0) continue;
        collectStepLists(arm.steps, `${key}/branch:${step.id}/arm:${arm.id}`, lists);
      }
    }
    collectStepLists(step.else, `${key}/branch:${step.id}/else`, lists);
  }
}

/** Arm id order per branch step, keyed by the branch step's id. */
function collectArmOrders(
  steps: unknown,
  orders: Map<string, string[]>
): void {
  if (!Array.isArray(steps)) return;
  for (const step of steps) {
    if (!isRecord(step)) continue;
    if (step.type !== "branch") continue;
    if (typeof step.id === "string" && step.id.length > 0 && Array.isArray(step.branches)) {
      orders.set(
        step.id,
        step.branches
          .filter((arm): arm is Record<string, unknown> => isRecord(arm))
          .map((arm) => (typeof arm.id === "string" ? arm.id : ""))
          .filter((id) => id.length > 0)
      );
    }
    if (Array.isArray(step.branches)) {
      for (const arm of step.branches) {
        if (isRecord(arm)) collectArmOrders(arm.steps, orders);
      }
    }
    collectArmOrders(step.else, orders);
  }
}

/**
 * Ids whose order changed between two maps of ordered lists: every id of a
 * list whose shared members run in a different order, plus any id that
 * moved to a different list (another arm, another branch, in or out of an
 * else). Additions and removals alone are not reorders: they are already
 * reported by the added/removed fields, and the shared members keep their
 * relative order when only an id is added or removed.
 */
function reorderedIds(
  fromLists: Map<string, string[]>,
  toLists: Map<string, string[]>
): string[] {
  const moved = new Set<string>();
  const fromOwner = new Map<string, string>();
  const toOwner = new Map<string, string>();
  for (const [key, ids] of fromLists) {
    for (const id of ids) fromOwner.set(id, key);
  }
  for (const [key, ids] of toLists) {
    for (const id of ids) toOwner.set(id, key);
  }
  for (const [id, key] of fromOwner) {
    if (toOwner.has(id) && toOwner.get(id) !== key) moved.add(id);
  }
  for (const [key, fromIds] of fromLists) {
    const toIds = toLists.get(key);
    if (!toIds) continue;
    const fromCommon = fromIds.filter((id) => toIds.includes(id));
    const toCommon = toIds.filter((id) => fromIds.includes(id));
    if (fromCommon.length !== toCommon.length) continue;
    if (!fromCommon.every((id, index) => id === toCommon[index])) {
      for (const id of fromCommon) moved.add(id);
    }
  }
  return [...moved].sort();
}

const TOP_LEVEL_FIELDS = ["trigger", "options", "version"] as const;

function changedTopLevelFields(current: unknown, next: unknown): string[] {
  if (!isRecord(current) || !isRecord(next)) return [];
  return TOP_LEVEL_FIELDS.filter((field) => !deepEqual(current[field], next[field]));
}

export type AiFlowDefinitionDiff = {
  removedStepIds: string[];
  addedStepIds: string[];
  removedArmIds: string[];
  addedArmIds: string[];
  changedStepIds: string[];
  changedArmIds: string[];
  reorderedStepIds: string[];
  reorderedArmIds: string[];
  changedTopLevelFields: string[];
};

export function diffAiFlowDefinitions(current: unknown, next: unknown): AiFlowDefinitionDiff {
  const from = collectAiFlowNodeIds(current);
  const to = collectAiFlowNodeIds(next);
  const fromBodies = collectAiFlowNodeBodies(current);
  const toBodies = collectAiFlowNodeBodies(next);
  const fromLists = new Map<string, string[]>();
  const toLists = new Map<string, string[]>();
  const fromArmOrders = new Map<string, string[]>();
  const toArmOrders = new Map<string, string[]>();
  if (isRecord(current)) {
    collectStepLists(current.steps, "", fromLists);
    collectArmOrders(current.steps, fromArmOrders);
  }
  if (isRecord(next)) {
    collectStepLists(next.steps, "", toLists);
    collectArmOrders(next.steps, toArmOrders);
  }
  const sorted = (values: Iterable<string>): string[] => [...values].sort();
  const changed = (
    fromMap: Map<string, Record<string, unknown>>,
    toMap: Map<string, Record<string, unknown>>
  ): string[] =>
    sorted(
      [...fromMap.keys()].filter(
        (id) => toMap.has(id) && !deepEqual(fromMap.get(id), toMap.get(id))
      )
    );
  return {
    removedStepIds: sorted([...from.stepIds].filter((id) => !to.stepIds.has(id))),
    addedStepIds: sorted([...to.stepIds].filter((id) => !from.stepIds.has(id))),
    removedArmIds: sorted([...from.armIds].filter((id) => !to.armIds.has(id))),
    addedArmIds: sorted([...to.armIds].filter((id) => !from.armIds.has(id))),
    changedStepIds: changed(fromBodies.stepBodies, toBodies.stepBodies),
    changedArmIds: changed(fromBodies.armBodies, toBodies.armBodies),
    reorderedStepIds: reorderedIds(fromLists, toLists),
    reorderedArmIds: reorderedIds(fromArmOrders, toArmOrders),
    changedTopLevelFields: changedTopLevelFields(current, next)
  };
}

/**
 * True when applying `next` over `current` would drop or rewrite live
 * behaviour: any removed step or arm, any changed step or arm body, any
 * reordered step or arm, or any changed top-level field (trigger, options,
 * version). Additions alone never block: a new arm or step cannot wipe
 * live work. The converge script refuses to write when this is true, with
 * no override.
 */
export function applyBlockedByDiff(diff: AiFlowDefinitionDiff): boolean {
  return (
    diff.removedStepIds.length > 0 ||
    diff.removedArmIds.length > 0 ||
    diff.changedStepIds.length > 0 ||
    diff.changedArmIds.length > 0 ||
    diff.reorderedStepIds.length > 0 ||
    diff.reorderedArmIds.length > 0 ||
    diff.changedTopLevelFields.length > 0
  );
}

/**
 * True when the two definitions agree on every step and arm id and body,
 * every step and arm order, and the trigger, options, and version:
 * applying `next` over `current` would change nothing. The converge
 * script treats this as already-converged and skips the definition write
 * entirely, instead of rewriting an identical definition and touching
 * updated_at. (Additions count as a change here: a new step is a write,
 * even though it never blocks an apply.)
 */
export function diffIsEmpty(diff: AiFlowDefinitionDiff): boolean {
  return (
    diff.removedStepIds.length === 0 &&
    diff.addedStepIds.length === 0 &&
    diff.removedArmIds.length === 0 &&
    diff.addedArmIds.length === 0 &&
    diff.changedStepIds.length === 0 &&
    diff.changedArmIds.length === 0 &&
    diff.reorderedStepIds.length === 0 &&
    diff.reorderedArmIds.length === 0 &&
    diff.changedTopLevelFields.length === 0
  );
}

export function formatAiFlowDefinitionDiff(diff: AiFlowDefinitionDiff): string {
  const lines = [
    `[oneshot] definition diff: ${diff.addedStepIds.length} step(s) added, ${diff.removedStepIds.length} step(s) removed, ${diff.changedStepIds.length} step(s) changed, ${diff.reorderedStepIds.length} step(s) reordered, ${diff.addedArmIds.length} arm(s) added, ${diff.removedArmIds.length} arm(s) removed, ${diff.changedArmIds.length} arm(s) changed, ${diff.reorderedArmIds.length} arm(s) reordered, ${diff.changedTopLevelFields.length} top-level field(s) changed`
  ];
  if (diff.removedStepIds.length > 0) {
    lines.push(`[oneshot] steps removed by the new definition: ${diff.removedStepIds.join(", ")}`);
  }
  if (diff.addedStepIds.length > 0) {
    lines.push(`[oneshot] steps added by the new definition: ${diff.addedStepIds.join(", ")}`);
  }
  if (diff.changedStepIds.length > 0) {
    lines.push(`[oneshot] steps changed by the new definition: ${diff.changedStepIds.join(", ")}`);
  }
  if (diff.reorderedStepIds.length > 0) {
    lines.push(
      `[oneshot] steps reordered by the new definition: ${diff.reorderedStepIds.join(", ")}`
    );
  }
  if (diff.removedArmIds.length > 0) {
    lines.push(
      `[oneshot] branch arms removed by the new definition: ${diff.removedArmIds.join(", ")}`
    );
  }
  if (diff.addedArmIds.length > 0) {
    lines.push(`[oneshot] branch arms added by the new definition: ${diff.addedArmIds.join(", ")}`);
  }
  if (diff.changedArmIds.length > 0) {
    lines.push(
      `[oneshot] branch arms changed by the new definition: ${diff.changedArmIds.join(", ")}`
    );
  }
  if (diff.reorderedArmIds.length > 0) {
    lines.push(
      `[oneshot] branch arms reordered by the new definition: ${diff.reorderedArmIds.join(", ")}`
    );
  }
  if (diff.changedTopLevelFields.length > 0) {
    lines.push(
      `[oneshot] top-level fields changed by the new definition: ${diff.changedTopLevelFields.join(", ")}`
    );
  }
  return lines.join("\n");
}
