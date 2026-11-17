/**
 * Pure definition diff for one-shot previews.
 *
 * A converge that overwrites a live flow should show, before it writes, what
 * the new definition drops relative to the live one. The live row can carry
 * hand edits the builder does not reproduce (the Weight Loss Champion arm was
 * added directly in HQ on 2026-11-16), and an update would wipe them
 * silently, so the preview lists every step and branch arm the new
 * definition removes.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

export function diffAiFlowDefinitions(current: unknown, next: unknown): {
  removedStepIds: string[];
  addedStepIds: string[];
  removedArmIds: string[];
  addedArmIds: string[];
} {
  const from = collectAiFlowNodeIds(current);
  const to = collectAiFlowNodeIds(next);
  const sorted = (values: Iterable<string>): string[] => [...values].sort();
  return {
    removedStepIds: sorted([...from.stepIds].filter((id) => !to.stepIds.has(id))),
    addedStepIds: sorted([...to.stepIds].filter((id) => !from.stepIds.has(id))),
    removedArmIds: sorted([...from.armIds].filter((id) => !to.armIds.has(id))),
    addedArmIds: sorted([...to.armIds].filter((id) => !from.armIds.has(id)))
  };
}

export function formatAiFlowDefinitionDiff(
  diff: ReturnType<typeof diffAiFlowDefinitions>
): string {
  const lines = [
    `[oneshot] definition diff: ${diff.addedStepIds.length} step(s) added, ${diff.removedStepIds.length} step(s) removed, ${diff.addedArmIds.length} arm(s) added, ${diff.removedArmIds.length} arm(s) removed`
  ];
  if (diff.removedStepIds.length > 0) {
    lines.push(`[oneshot] steps removed by the new definition: ${diff.removedStepIds.join(", ")}`);
  }
  if (diff.addedStepIds.length > 0) {
    lines.push(`[oneshot] steps added by the new definition: ${diff.addedStepIds.join(", ")}`);
  }
  if (diff.removedArmIds.length > 0) {
    lines.push(
      `[oneshot] branch arms removed by the new definition: ${diff.removedArmIds.join(", ")}`
    );
  }
  if (diff.addedArmIds.length > 0) {
    lines.push(`[oneshot] branch arms added by the new definition: ${diff.addedArmIds.join(", ")}`);
  }
  return lines.join("\n");
}
