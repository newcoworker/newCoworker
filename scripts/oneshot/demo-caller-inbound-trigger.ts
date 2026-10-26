/**
 * Pure transform for the HQ demo-caller follow-up.
 *
 * The live definition is the source of truth. This only swaps the trigger
 * and opens re-entry so the 60 day window is the gate. Steps are copied
 * through untouched. A later owner edit of the day window is left alone
 * once the flow is already on inbound_call_completed.
 */

export const DEMO_CALLER_FOLLOWUP_NAME = "Demo caller follow-up (HQ)";

export type SwitchDemoCallerResult =
  | { ok: true; changed: boolean; definition: Record<string, unknown> }
  | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function switchDemoCallerFollowup(definition: unknown): SwitchDemoCallerResult {
  if (!isRecord(definition) || !Array.isArray(definition.steps)) {
    return { ok: false, reason: "bad_definition" };
  }
  const beforeSteps = JSON.stringify(definition.steps);
  const trigger = isRecord(definition.trigger) ? definition.trigger : null;
  const options = isRecord(definition.options) ? definition.options : {};
  const onNewChannel =
    trigger?.channel === "inbound_call_completed" && Array.isArray(trigger.conditions);
  const reentryOpen = options.allowReentry !== false;

  if (onNewChannel && reentryOpen) {
    return { ok: true, changed: false, definition };
  }

  const next: Record<string, unknown> = {
    ...definition,
    options: { ...options, allowReentry: true }
  };
  if (!onNewChannel) {
    next.trigger = {
      channel: "inbound_call_completed",
      conditions: [],
      reenrollAfterDays: 60
    };
  }
  if (JSON.stringify(next.steps) !== beforeSteps) {
    return { ok: false, reason: "steps_changed" };
  }
  return { ok: true, changed: true, definition: next };
}
