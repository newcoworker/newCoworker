import { describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { switchDemoCallerFollowup } from "../scripts/oneshot/demo-caller-inbound-trigger";

const steps = [{ id: "s1", type: "notify_owner", message: "Thanks for calling" }];

describe("switchDemoCallerFollowup", () => {
  it("swaps the trigger and leaves the steps byte-identical", () => {
    const live = {
      version: 1,
      trigger: {
        channel: "contact_created",
        conditions: [{ type: "contains", value: "Voice Capture" }]
      },
      options: { allowReentry: false, suppressDefaultReply: true },
      steps
    };
    const result = switchDemoCallerFollowup(live);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.changed).toBe(true);
    expect(result.definition.steps).toEqual(steps);
    expect(result.definition.options).toEqual({
      allowReentry: true,
      suppressDefaultReply: true
    });
    const parsed = parseAiFlowDefinition(result.definition);
    expect(parsed.trigger).toEqual({
      channel: "inbound_call_completed",
      conditions: [],
      reenrollAfterDays: 60
    });
    expect(JSON.stringify(result.definition.steps)).toBe(JSON.stringify(live.steps));
  });

  it("is a no-op once the flow is already on the new trigger", () => {
    const live = {
      version: 1,
      trigger: {
        channel: "inbound_call_completed",
        conditions: [{ type: "contains", value: "demo" }],
        reenrollAfterDays: 30
      },
      options: { allowReentry: true },
      steps
    };
    const result = switchDemoCallerFollowup(live);
    expect(result).toEqual({ ok: true, changed: false, definition: live });
  });

  it("opens re-entry without resetting an owner-chosen window", () => {
    const live = {
      version: 1,
      trigger: { channel: "inbound_call_completed", conditions: [], reenrollAfterDays: 30 },
      options: { allowReentry: false },
      steps
    };
    const result = switchDemoCallerFollowup(live);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.changed).toBe(true);
    expect(result.definition.trigger).toEqual(live.trigger);
    expect((result.definition.options as { allowReentry: boolean }).allowReentry).toBe(true);
  });

  it("refuses a definition with no steps", () => {
    expect(switchDemoCallerFollowup(null)).toEqual({ ok: false, reason: "bad_definition" });
    expect(switchDemoCallerFollowup({ trigger: { channel: "manual" } })).toEqual({
      ok: false,
      reason: "bad_definition"
    });
    expect(switchDemoCallerFollowup([])).toEqual({ ok: false, reason: "bad_definition" });
  });
});
