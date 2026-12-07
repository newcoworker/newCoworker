import { describe, expect, it } from "vitest";
import {
  applyFlowStepPatch,
  classifyEditRisk,
  diffFlowDefinitions,
  isNotifyOwnerRemovalOnly,
  type FlowEditDiff
} from "@/lib/ai-flows/edit-diff";
import type { AiFlowDefinition } from "@/lib/ai-flows/schema";

function def(steps: unknown[], trigger: unknown = { channel: "manual" }): AiFlowDefinition {
  return { version: 1, trigger, steps } as unknown as AiFlowDefinition;
}

const BASE = def([
  { id: "s1", type: "notify_owner", message: "original" },
  { id: "s2", type: "send_sms", body: "hi" }
]);

describe("diffFlowDefinitions", () => {
  it("reports a field change with both the old and the new wording", () => {
    const after = def([
      { id: "s1", type: "notify_owner", message: "updated" },
      { id: "s2", type: "send_sms", body: "hi" }
    ]);
    const diff = diffFlowDefinitions(BASE, after);
    expect(diff.stepsChanged).toEqual(["s1"]);
    expect(diff.stepsAdded).toEqual([]);
    expect(diff.stepsRemoved).toEqual([]);
    // Both sides, because "changed the message" is not a confirmable summary.
    expect(diff.summary[0]).toContain('"original"');
    expect(diff.summary[0]).toContain('"updated"');
    // Same ids in the same order, so no parked run can move.
    expect(diff.firstDivergenceIndex).toBeNull();
  });

  it("finds the first index where the two execution orders disagree", () => {
    const after = def([
      { id: "s0", type: "notify_owner", message: "new" },
      { id: "s1", type: "notify_owner", message: "original" },
      { id: "s2", type: "send_sms", body: "hi" }
    ]);
    const diff = diffFlowDefinitions(BASE, after);
    expect(diff.stepsAdded).toEqual(["s0"]);
    expect(diff.firstDivergenceIndex).toBe(0);
  });

  it("appending at the END diverges only past the existing steps", () => {
    const after = def([...(BASE.steps as unknown[]), { id: "s3", type: "sleep", minutes: 5 }]);
    const diff = diffFlowDefinitions(BASE, after);
    expect(diff.stepsAdded).toEqual(["s3"]);
    // The old list is a prefix of the new one, so nothing parked below index
    // 2 can move. This is why appending an arm was safe on Amy's flows.
    expect(diff.firstDivergenceIndex).toBe(2);
  });

  it("reports removals", () => {
    const diff = diffFlowDefinitions(BASE, def([{ id: "s1", type: "notify_owner", message: "original" }]));
    expect(diff.stepsRemoved).toEqual(["s2"]);
    expect(diff.summary.some((line) => line.includes("Removes 1 step"))).toBe(true);
  });

  it("walks nested branch arms, so a change inside an arm is found", () => {
    const nested = def([
      {
        id: "b1",
        type: "branch",
        question: "q",
        branches: [{ id: "arm", label: "l", condition: {}, steps: [{ id: "in", type: "notify_owner", message: "a" }] }],
        else: []
      }
    ]);
    const nestedAfter = def([
      {
        id: "b1",
        type: "branch",
        question: "q",
        branches: [{ id: "arm", label: "l", condition: {}, steps: [{ id: "in", type: "notify_owner", message: "b" }] }],
        else: []
      }
    ]);
    const diff = diffFlowDefinitions(nested, nestedAfter);
    expect(diff.stepsChanged).toEqual(["in"]);
    // The parent branch is NOT reported as changed: its nested children are
    // their own flattened entries, so counting them twice would mark every
    // branch above an edit as modified.
    expect(diff.stepsChanged).not.toContain("b1");
  });

  it("pluralizes added and removed counts", () => {
    const after = def([
      { id: "n1", type: "sleep", minutes: 1 },
      { id: "n2", type: "sleep", minutes: 2 }
    ]);
    const lines = diffFlowDefinitions(BASE, after).summary.join("\n");
    expect(lines).toContain("Removes 2 steps: s1, s2.");
    expect(lines).toContain("Adds 2 steps: n1, n2.");
  });

  it("a duplicate step id resolves to the FIRST occurrence, like the engine", () => {
    const dup = def([
      { id: "s1", type: "notify_owner", message: "first" },
      { id: "s1", type: "notify_owner", message: "second" }
    ]);
    const dupAfter = def([
      { id: "s1", type: "notify_owner", message: "changed" },
      { id: "s1", type: "notify_owner", message: "second" }
    ]);
    const diff = diffFlowDefinitions(dup, dupAfter);
    expect(diff.stepsChanged).toEqual(["s1"]);
    expect(diff.summary[0]).toContain('"first"');
  });

  it("describes an options change, a schedule change, and a dropped flag", () => {
    const withOptions = def(BASE.steps as unknown[], { channel: "manual" });
    (withOptions as { options?: unknown }).options = {
      suppressDefaultReply: true,
      stopOnResponse: true
    };
    (withOptions as { timeWindow?: unknown }).timeWindow = {
      timezone: "America/Phoenix",
      start: "09:00",
      end: "17:00",
      daysOfWeek: [1, 2, 3, 4, 5]
    };
    (withOptions as { drip?: unknown }).drip = { intervalMinutes: 10 };
    (withOptions as { triggers?: unknown }).triggers = [{ channel: "sms", conditions: [] }];

    const optionsOnly = {
      ...withOptions,
      options: { suppressDefaultReply: false, stopOnResponse: true }
    };
    const optionsDiff = diffFlowDefinitions(withOptions, optionsOnly as never);
    expect(optionsDiff.topLevelChange).toBe("options");
    expect(optionsDiff.summary).toContain(
      'Option "suppressDefaultReply" changes from true to false.'
    );
    expect(classifyEditRisk(optionsDiff, 2)).toBe("behavioral");

    const hours = {
      ...withOptions,
      timeWindow: { timezone: "America/Phoenix", start: "08:00", end: "17:00" }
    };
    const hoursDiff = diffFlowDefinitions(withOptions, hours as never);
    expect(hoursDiff.topLevelChange).toBe("schedule");
    expect(hoursDiff.summary).toContain(
      "Hours change from 09:00-17:00 America/Phoenix on days 1, 2, 3, 4, 5 to 08:00-17:00 America/Phoenix."
    );
    const addedHours = diffFlowDefinitions(BASE, {
      ...BASE,
      timeWindow: { timezone: "America/Phoenix", start: "09:00", end: "12:00" }
    } as never);
    expect(addedHours.summary.join("\n")).toContain("Hours change from (none) to 09:00-12:00 America/Phoenix.");
    const oddHours = diffFlowDefinitions(
      { ...BASE, timeWindow: { start: 1, end: "17:00" } } as never,
      { ...BASE, timeWindow: { timezone: 1, end: 2 } } as never
    );
    expect(oddHours.summary.join("\n")).toContain("unknown zone");
    expect(oddHours.summary.join("\n")).toContain("?");
    expect(classifyEditRisk(hoursDiff, 2)).toBe("structural");

    const paced = { ...withOptions, drip: { intervalMinutes: 30 } };
    const pacedDiff = diffFlowDefinitions(withOptions, paced as never);
    expect(pacedDiff.summary).toContain("Changes how far apart bulk runs start.");
    expect(pacedDiff.topLevelChange).toBe("schedule");

    const extraStart = {
      ...withOptions,
      triggers: [
        { channel: "sms", conditions: [] },
        { channel: "manual" }
      ]
    };
    const triggersDiff = diffFlowDefinitions(withOptions, extraStart as never);
    expect(triggersDiff.summary).toContain("Changes the extra ways the automation can start.");
    expect(triggersDiff.topLevelChange).toBe("schedule");

    const added = diffFlowDefinitions(BASE, {
      ...BASE,
      options: { agentInvocable: true }
    } as never);
    expect(added.summary).toContain('Option "agentInvocable" changes from (nothing) to true.');
    expect(added.topLevelChange).toBe("options");

    const cleared = { ...withOptions, options: undefined };
    const clearedDiff = diffFlowDefinitions(withOptions, cleared as never);
    expect(clearedDiff.summary).toContain(
      'Option "stopOnResponse" changes from true to (nothing).'
    );
    expect(clearedDiff.summary).toContain(
      'Option "suppressDefaultReply" changes from true to (nothing).'
    );
  });

  it("flags a trigger change on its own", () => {
    const diff = diffFlowDefinitions(BASE, def(BASE.steps as unknown[], { channel: "sms" }));
    expect(diff.triggerChanged).toBe(true);
    expect(diff.summary.some((l) => l.includes("what STARTS"))).toBe(true);
  });

  it("reports a rename only when the new name actually differs", () => {
    expect(
      diffFlowDefinitions(BASE, BASE, { currentName: "A", newName: "B" }).renamedTo
    ).toBe("B");
    expect(
      diffFlowDefinitions(BASE, BASE, { currentName: "A", newName: "A" }).renamedTo
    ).toBeNull();
    expect(diffFlowDefinitions(BASE, BASE, { currentName: "A" }).renamedTo).toBeNull();
  });

  it("says so plainly when nothing at all would change", () => {
    expect(diffFlowDefinitions(BASE, BASE).summary).toEqual(["Nothing would change."]);
  });

  it("describes values without dumping a whole definition into a text message", () => {
    const long = "x".repeat(400);
    const after = def([
      { id: "s1", type: "notify_owner", message: long },
      { id: "s2", type: "send_sms", body: "hi" }
    ]);
    const line = diffFlowDefinitions(BASE, after).summary[0];
    expect(line).toContain("...");
    expect(line.length).toBeLessThan(300);
  });

  it("describes an added field, an emptied one, and a non-string value", () => {
    const after = def([
      { id: "s1", type: "notify_owner", message: "   ", when: { var: "x", equals: "y" } },
      { id: "s2", type: "send_sms", body: "hi" }
    ]);
    const lines = diffFlowDefinitions(BASE, after).summary.join("\n");
    expect(lines).toContain("(empty)");
    expect(lines).toContain("(nothing)");
    expect(lines).toContain('{"var":"x","equals":"y"}');
  });

  it("truncates a long non-string value too", () => {
    const after = def([
      { id: "s1", type: "notify_owner", message: "original", tags: Array.from({ length: 60 }, (_, i) => `tag-${i}`) },
      { id: "s2", type: "send_sms", body: "hi" }
    ]);
    const lines = diffFlowDefinitions(BASE, after).summary.join("\n");
    expect(lines).toContain("...");
  });
});

describe("classifyEditRisk", () => {
  const wording = diffFlowDefinitions(
    BASE,
    def([
      { id: "s1", type: "notify_owner", message: "updated" },
      { id: "s2", type: "send_sms", body: "hi" }
    ])
  );
  const inserted = diffFlowDefinitions(
    BASE,
    def([
      { id: "s0", type: "notify_owner", message: "new" },
      { id: "s1", type: "notify_owner", message: "original" },
      { id: "s2", type: "send_sms", body: "hi" }
    ])
  );

  it("no change is 'none'", () => {
    expect(classifyEditRisk(diffFlowDefinitions(BASE, BASE), null)).toBe("none");
  });

  it("same steps, different wording is 'wording'", () => {
    expect(classifyEditRisk(wording, null)).toBe("wording");
    // Still only wording even with runs in flight: the ids and their order
    // are identical, so every parked index still points at the same step.
    expect(classifyEditRisk(wording, 5)).toBe("wording");
  });

  it("a rename alone is 'wording'", () => {
    const renamed = diffFlowDefinitions(BASE, BASE, { currentName: "A", newName: "B" });
    expect(classifyEditRisk(renamed, null)).toBe("wording");
  });

  it("an inserted step with nothing in flight is 'structural'", () => {
    expect(classifyEditRisk(inserted, null)).toBe("structural");
  });

  it("an insert AHEAD of a parked run is 'in_flight'", () => {
    expect(classifyEditRisk(inserted, 0)).toBe("in_flight");
    expect(classifyEditRisk(inserted, 3)).toBe("in_flight");
  });

  it("an append PAST every parked run stays 'structural'", () => {
    // The divergence is at index 2 and the furthest run is at 1, so no live
    // run's index changes meaning.
    const appended = diffFlowDefinitions(
      BASE,
      def([...(BASE.steps as unknown[]), { id: "s3", type: "sleep", minutes: 5 }])
    );
    expect(appended.firstDivergenceIndex).toBe(2);
    expect(classifyEditRisk(appended, 1)).toBe("structural");
  });

  it("a trigger-only change is structural even with identical steps", () => {
    const trig = diffFlowDefinitions(BASE, def(BASE.steps as unknown[], { channel: "sms" }));
    expect(classifyEditRisk(trig, null)).toBe("structural");
  });
});

describe("changes that are not wording", () => {
  const BROWSE = def([
    {
      id: "claim_click",
      type: "browse_action",
      urlVar: "lead_url",
      actions: [{ kind: "click_text", target: "Claim this lead" }]
    },
    { id: "tell_team", type: "notify_owner", message: "claimed" }
  ]);

  it("treats a changed click target as behavioral, not wording", () => {
    // The step list is untouched, so no parked run moves, but what the
    // automation DOES on someone else's website changed. Judged from the
    // sentence alone ("point it at the new button label") this reads like a
    // trivial fix right up until it silently stops claiming leads.
    const after = def([
      {
        id: "claim_click",
        type: "browse_action",
        urlVar: "lead_url",
        actions: [{ kind: "click_text", target: "Accept referral" }]
      },
      { id: "tell_team", type: "notify_owner", message: "claimed" }
    ]);
    const diff = diffFlowDefinitions(BROWSE, after);
    expect(diff.stepsChanged).toEqual(["claim_click"]);
    expect(diff.stepsChangedBeyondWording).toEqual(["claim_click"]);
    expect(diff.firstDivergenceIndex).toBeNull();
    expect(classifyEditRisk(diff, null)).toBe("behavioral");
  });

  it("counts a changed proof marker on a browse step too", () => {
    const after = def([
      {
        id: "claim_click",
        type: "browse_action",
        urlVar: "lead_url",
        actions: [{ kind: "click_text", target: "Claim this lead" }],
        expectText: "We're calling you at"
      },
      { id: "tell_team", type: "notify_owner", message: "claimed" }
    ]);
    expect(classifyEditRisk(diffFlowDefinitions(BROWSE, after), null)).toBe("behavioral");
  });

  it("counts a browse_extract change as well", () => {
    const before = def([
      { id: "read", type: "browse_extract", urlVar: "lead_url", fields: [{ name: "price" }] }
    ]);
    const after = def([
      { id: "read", type: "browse_extract", urlVar: "other_url", fields: [{ name: "price" }] }
    ]);
    expect(classifyEditRisk(diffFlowDefinitions(before, after), null)).toBe("behavioral");
  });

  it("counts a step whose type changed INTO a browse step", () => {
    // Same id, different instruction. Reading the type off both sides means a
    // step turning into a page action cannot slip through as wording.
    const before = def([{ id: "x", type: "notify_owner", message: "hi" }]);
    const after = def([
      { id: "x", type: "browse_action", urlVar: "u", actions: [{ kind: "click_text", target: "Go" }] }
    ]);
    expect(classifyEditRisk(diffFlowDefinitions(before, after), null)).toBe("behavioral");
  });

  it("treats a changed `when` guard as behavioral on ANY step type", () => {
    // Every message is untouched; what changed is whether the step runs.
    const before = def([{ id: "s1", type: "send_sms", body: "hi" }]);
    const after = def([
      { id: "s1", type: "send_sms", body: "hi", when: { var: "stage", equals: "new" } }
    ]);
    const diff = diffFlowDefinitions(before, after);
    expect(diff.stepsChangedBeyondWording).toEqual(["s1"]);
    expect(classifyEditRisk(diff, null)).toBe("behavioral");
  });

  it("still calls a reworded message wording", () => {
    // The class must stay narrow: rewording a text is exactly what the text
    // surfaces exist to allow.
    const before = def([{ id: "s1", type: "send_sms", body: "hi" }]);
    const after = def([{ id: "s1", type: "send_sms", body: "hello there" }]);
    const diff = diffFlowDefinitions(before, after);
    expect(diff.stepsChangedBeyondWording).toEqual([]);
    expect(classifyEditRisk(diff, null)).toBe("wording");
  });

  it("ranks a structural change above a behavioral one", () => {
    // Adding a step renumbers the flat index, which is the more dangerous
    // fact even when a browse step also changed.
    const after = def([
      { id: "s0", type: "sleep", minutes: 5 },
      {
        id: "claim_click",
        type: "browse_action",
        urlVar: "lead_url",
        actions: [{ kind: "click_text", target: "Accept referral" }]
      },
      { id: "tell_team", type: "notify_owner", message: "claimed" }
    ]);
    expect(classifyEditRisk(diffFlowDefinitions(BROWSE, after), null)).toBe("structural");
  });

  it("a behavioral change with runs in flight stays behavioral, not in_flight", () => {
    // in_flight is about a parked run RESUMING on the wrong instruction, which
    // needs the flat index to move. A field change leaves the order intact.
    const after = def([
      {
        id: "claim_click",
        type: "browse_action",
        urlVar: "lead_url",
        actions: [{ kind: "click_text", target: "Accept referral" }]
      },
      { id: "tell_team", type: "notify_owner", message: "claimed" }
    ]);
    expect(classifyEditRisk(diffFlowDefinitions(BROWSE, after), 1)).toBe("behavioral");
  });
});

const TREE = {
  version: 1,
  trigger: { channel: "manual" },
  options: { suppressDefaultReply: true },
  timeWindow: { timezone: "America/Phoenix", start: "09:00", end: "17:00" },
  steps: [
    { id: "s1", type: "notify_owner", message: "original" },
    { id: "s2", type: "send_sms", to: "+15551230000", body: "keep" },
    {
      id: "b1",
      type: "branch",
      question: "q",
      branches: [
        {
          id: "arm",
          label: "l",
          condition: { var: "x", equals: "y" },
          steps: [{ id: "in", type: "notify_owner", message: "arm" }]
        },
        null,
        { id: "arm-empty" }
      ],
      else: [{ id: "el", type: "notify_owner", message: "else" }]
    },
    null
  ]
};

describe("applyFlowStepPatch", () => {
  it("replaces only the named steps and clones the rest", () => {
    const applied = applyFlowStepPatch(TREE, {
      replace: {
        s1: { id: "s1", type: "notify_owner", message: "updated" },
        in: { id: "in", type: "notify_owner", message: "arm-2" },
        el: { id: "el", type: "notify_owner", message: "else-2" }
      }
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    const next = applied.definition as typeof TREE;
    expect(next).not.toBe(TREE);
    expect(next.steps[0]).toEqual({ id: "s1", type: "notify_owner", message: "updated" });
    expect(next.steps[1]).toEqual(TREE.steps[1]);
    expect(next.options).toEqual(TREE.options);
    expect(next.trigger).toEqual(TREE.trigger);
    const branch = next.steps[2] as {
      branches: Array<{ steps?: Array<{ message: string }> }>;
      else: Array<{ message: string }>;
    };
    expect(branch.branches[0].steps?.[0].message).toBe("arm-2");
    expect(branch.else[0].message).toBe("else-2");
    // The stored tree is untouched, including the step we replaced.
    expect(TREE.steps[0]).toEqual({ id: "s1", type: "notify_owner", message: "original" });
  });

  it("removes, prepends, appends, and inserts inside a branch arm", () => {
    const applied = applyFlowStepPatch(TREE, {
      remove: ["s2", "s2"],
      add: [
        { afterId: null, step: { id: "pre-a", type: "sleep", minutes: 1 } },
        { afterId: null, step: { id: "pre-b", type: "sleep", minutes: 2 } },
        { step: { id: "post", type: "sleep", minutes: 3 } },
        { afterId: "in", step: { id: "after-in", type: "sleep", minutes: 4 } }
      ],
      trigger: { channel: "sms", conditions: [] },
      triggers: [{ channel: "manual" }],
      options: { suppressDefaultReply: false },
      timeWindow: { timezone: "America/Phoenix", start: "08:00", end: "12:00" },
      drip: { intervalMinutes: 5 }
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    const next = applied.definition as {
      trigger: { channel: string };
      triggers: unknown[];
      drip: { intervalMinutes: number };
      timeWindow?: unknown;
      options: unknown;
      steps: Array<{ id?: string } | null>;
    };
    expect(next.steps.map((step) => (step && "id" in step ? step.id : null))).toEqual([
      "pre-a",
      "pre-b",
      "s1",
      "b1",
      null,
      "post"
    ]);
    const branch = next.steps[3] as {
      branches: Array<{ steps?: Array<{ id: string }> }>;
    };
    expect(branch.branches[0].steps?.map((step) => step.id)).toEqual(["in", "after-in"]);
    expect(next.trigger).toEqual({ channel: "sms", conditions: [] });
    expect(next.triggers).toEqual([{ channel: "manual" }]);
    expect(next.drip).toEqual({ intervalMinutes: 5 });
    expect(next.timeWindow).toEqual({ timezone: "America/Phoenix", start: "08:00", end: "12:00" });
    expect(next.options).toEqual({ suppressDefaultReply: false });

    const cleared = applyFlowStepPatch(TREE, { clear: ["timeWindow"] });
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect((cleared.definition as { timeWindow?: unknown }).timeWindow).toBeUndefined();
      expect((cleared.definition as { options?: unknown }).options).toEqual(TREE.options);
    }
  });

  it("lets an add reuse an id that this same patch removes, and replaces only the first duplicate", () => {
    const duplicated = {
      version: 1,
      trigger: { channel: "manual" },
      steps: [
        { id: "s1", type: "notify_owner", message: "first" },
        { id: "s1", type: "notify_owner", message: "second" }
      ]
    };
    const applied = applyFlowStepPatch(duplicated, {
      remove: ["s2"],
      replace: { s1: { id: "s1", type: "notify_owner", message: "replaced" } },
      add: [{ step: { id: "s2", type: "sleep", minutes: 1 } }]
    });
    // s2 was not in the tree, so the remove fails before the add can reuse it.
    expect(applied).toEqual({ ok: false, reason: "remove_id_missing" });

    const reused = applyFlowStepPatch(
      {
        version: 1,
        trigger: { channel: "manual" },
        steps: [
          { id: "s1", type: "notify_owner", message: "first" },
          { id: "s1", type: "notify_owner", message: "second" },
          { id: "s2", type: "sleep", minutes: 9 }
        ]
      },
      {
        remove: ["s2"],
        replace: { s1: { id: "s1", type: "notify_owner", message: "replaced" } },
        add: [{ afterId: "s1", step: { id: "s2", type: "sleep", minutes: 1 } }]
      }
    );
    expect(reused.ok).toBe(true);
    if (!reused.ok) return;
    const steps = (reused.definition as { steps: Array<{ id: string; message?: string; minutes?: number }> })
      .steps;
    expect(steps.map((step) => step.id)).toEqual(["s1", "s2", "s1"]);
    expect(steps[0].message).toBe("replaced");
    expect(steps[2].message).toBe("second");
    expect(steps[1].minutes).toBe(1);
  });

  it("merges option and window keys, and refuses a triggers list that drops one", () => {
    const current = {
      ...TREE,
      options: { suppressDefaultReply: true, stopOnResponse: true },
      triggers: [{ channel: "sms", conditions: [] }],
      timeWindow: {
        timezone: "America/Phoenix",
        start: "09:00",
        end: "17:00",
        daysOfWeek: [1, 2, 3, 4, 5]
      }
    };
    const merged = applyFlowStepPatch(current, {
      options: { suppressDefaultReply: false, stopOnResponse: null },
      timeWindow: { start: "08:00", end: "17:00" }
    });
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    const next = merged.definition as {
      options: Record<string, unknown>;
      timeWindow: Record<string, unknown>;
    };
    expect(next.options).toEqual({ suppressDefaultReply: false });
    expect(next.timeWindow).toEqual({
      timezone: "America/Phoenix",
      start: "08:00",
      end: "17:00",
      daysOfWeek: [1, 2, 3, 4, 5]
    });

    expect(
      applyFlowStepPatch(current, { triggers: [{ channel: "manual" }] })
    ).toEqual({ ok: false, reason: "triggers_dropped" });

    const kept = applyFlowStepPatch(current, {
      triggers: [
        { channel: "sms", conditions: [] },
        { channel: "manual" }
      ]
    });
    expect(kept.ok).toBe(true);
    if (!kept.ok) return;
    expect((kept.definition as { triggers: unknown[] }).triggers).toEqual([
      { channel: "sms", conditions: [] },
      { channel: "manual" }
    ]);

    expect(
      applyFlowStepPatch(current, { timeWindow: { start: "20:00" } })
    ).toEqual({ ok: false, reason: "time_window_partial_bounds" });
    expect(
      applyFlowStepPatch(current, { timeWindow: { end: "06:00" } })
    ).toEqual({ ok: false, reason: "time_window_partial_bounds" });
    const overnightCurrent = {
      ...current,
      timeWindow: { timezone: "America/Phoenix", start: "21:00", end: "08:30" }
    };
    expect(
      applyFlowStepPatch(overnightCurrent, { timeWindow: { start: "09:00" } })
    ).toEqual({ ok: false, reason: "time_window_partial_bounds" });

    const overnight = applyFlowStepPatch(current, {
      timeWindow: { start: "20:00", end: "06:00" }
    });
    expect(overnight.ok).toBe(true);
    if (!overnight.ok) return;
    expect((overnight.definition as { timeWindow: { start: string; end: string } }).timeWindow).toMatchObject({
      start: "20:00",
      end: "06:00",
      timezone: "America/Phoenix"
    });

    const withoutWindow = { ...TREE };
    delete (withoutWindow as { timeWindow?: unknown }).timeWindow;
    const created = applyFlowStepPatch(withoutWindow, {
      timeWindow: { start: "10:00", end: "11:00", timezone: "America/Phoenix" }
    });
    expect(created.ok).toBe(true);

    const zoneOnly = applyFlowStepPatch(current, {
      timeWindow: { timezone: "America/Denver" }
    });
    expect(zoneOnly.ok).toBe(true);
    if (zoneOnly.ok) {
      expect((zoneOnly.definition as { timeWindow: { timezone: string; start: string } }).timeWindow).toMatchObject({
        timezone: "America/Denver",
        start: "09:00",
        end: "17:00"
      });
    }
  });

  it("keeps several adds at the same place in the order the patch listed them", () => {
    const applied = applyFlowStepPatch(TREE, {
      add: [
        { afterId: "s1", step: { id: "a", type: "sleep", minutes: 1 } },
        { afterId: "s1", step: { id: "b", type: "sleep", minutes: 2 } },
        { step: { id: "tail-a", type: "sleep", minutes: 3 } },
        { step: { id: "tail-b", type: "sleep", minutes: 4 } }
      ]
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    const ids = (applied.definition as { steps: Array<{ id?: string } | null> }).steps.map((step) =>
      step && "id" in step ? step.id : null
    );
    expect(ids).toEqual(["s1", "a", "b", "s2", "b1", null, "tail-a", "tail-b"]);
  });

  it("drops a nested remove that went away with its ancestor, and fails a patch that still needs that step", () => {
    const removed = applyFlowStepPatch(TREE, { remove: ["b1", "in", "el"] });
    expect(removed.ok).toBe(true);
    if (removed.ok) {
      const ids = JSON.stringify(removed.definition);
      expect(ids).not.toContain('"id":"b1"');
      expect(ids).not.toContain('"id":"in"');
      expect(ids).not.toContain('"id":"el"');
    }

    expect(
      applyFlowStepPatch(TREE, {
        remove: ["b1"],
        replace: { in: { id: "in", type: "notify_owner", message: "gone" } }
      })
    ).toEqual({ ok: false, reason: "replace_id_lost" });

    expect(
      applyFlowStepPatch(TREE, {
        replace: {
          b1: { id: "b1", type: "notify_owner", message: "no longer a branch" },
          in: { id: "in", type: "notify_owner", message: "gone" }
        }
      })
    ).toEqual({ ok: false, reason: "replace_id_lost" });

    expect(
      applyFlowStepPatch(TREE, {
        remove: ["b1"],
        add: [{ afterId: "in", step: { id: "new", type: "sleep", minutes: 1 } }]
      })
    ).toEqual({ ok: false, reason: "add_after_id_lost" });
  });

  it("rejects an empty patch object as a no-op clone, and rejects shapes that cannot be applied", () => {
    const noop = applyFlowStepPatch(TREE, {});
    expect(noop.ok).toBe(true);
    if (noop.ok) {
      expect(noop.definition).toEqual(TREE);
      expect(noop.definition).not.toBe(TREE);
    }

    const circular: Record<string, unknown> = { steps: [] };
    circular.self = circular;
    const cases: Array<[unknown, unknown, string]> = [
      [circular, {}, "current_definition_not_json"],
      [[], {}, "current_definition_has_no_steps"],
      [{ version: 1 }, {}, "current_definition_has_no_steps"],
      [TREE, null, "patch_not_object"],
      [TREE, [], "patch_not_object"],
      [TREE, { extra: 1 }, "patch_unknown_key"],
      [TREE, { replace: [] }, "replace_not_object"],
      [TREE, { replace: { s1: { id: "other", type: "sleep", minutes: 1 } } }, "replace_id_mismatch"],
      [TREE, { replace: { missing: { id: "missing", type: "sleep", minutes: 1 } } }, "replace_id_missing"],
      [TREE, { remove: "s1" }, "remove_not_array"],
      [TREE, { remove: [1] }, "remove_id_not_string"],
      [TREE, { remove: [""] }, "remove_id_not_string"],
      [TREE, { remove: ["missing"] }, "remove_id_missing"],
      [TREE, { remove: ["s1"], replace: { s1: { id: "s1", type: "sleep", minutes: 1 } } }, "remove_and_replace_same_id"],
      [TREE, { add: "x" }, "add_not_array"],
      [TREE, { add: ["x"] }, "add_entry_not_object"],
      [TREE, { add: [{ step: "x" }] }, "add_step_not_object"],
      [TREE, { add: [{ step: { type: "sleep", minutes: 1 } }] }, "add_step_missing_id"],
      [TREE, { add: [{ step: { id: "", type: "sleep", minutes: 1 } }] }, "add_step_missing_id"],
      [TREE, { add: [{ step: { id: "s1", type: "sleep", minutes: 1 } }] }, "add_id_already_present"],
      [
        TREE,
        {
          add: [
            { step: { id: "new", type: "sleep", minutes: 1 } },
            { step: { id: "new", type: "sleep", minutes: 2 } }
          ]
        },
        "add_id_already_present"
      ],
      [TREE, { add: [{ afterId: 3, step: { id: "new", type: "sleep", minutes: 1 } }] }, "add_after_id_not_string"],
      [TREE, { add: [{ afterId: "", step: { id: "new", type: "sleep", minutes: 1 } }] }, "add_after_id_not_string"],
      [TREE, { add: [{ afterId: "missing", step: { id: "new", type: "sleep", minutes: 1 } }] }, "add_after_id_missing"],
      [
        TREE,
        {
          remove: ["s2"],
          add: [{ afterId: "s2", step: { id: "new", type: "sleep", minutes: 1 } }]
        },
        "add_after_id_missing"
      ],
      [TREE, { trigger: "sms" }, "trigger_not_object"],
      [TREE, { triggers: {} }, "triggers_not_array"],
      [TREE, { options: [] }, "options_not_object"],
      [TREE, { timeWindow: "9-5" }, "time_window_not_object"],
      [TREE, { drip: [] }, "drip_not_object"],
      [TREE, { clear: "timeWindow" }, "clear_not_array"],
      [TREE, { clear: ["nope"] }, "clear_unknown_name"],
      [TREE, { clear: [1] }, "clear_unknown_name"],
      [TREE, { timeWindow: TREE.timeWindow, clear: ["timeWindow"] }, "clear_conflicts_with_set"],
      [TREE, { options: { suppressDefaultReply: false }, clear: ["options"] }, "clear_conflicts_with_set"]
    ];
    for (const [current, patch, reason] of cases) {
      expect(applyFlowStepPatch(current, patch), reason).toEqual({ ok: false, reason });
    }
  });
});

describe("isNotifyOwnerRemovalOnly", () => {
  const WHEN = { var: "reply3", equals: "no_reply" };
  const withNotify = (when?: unknown) =>
    def([
      { id: "s1", type: "notify_owner", message: "alert", ...(when !== undefined ? { when } : {}) },
      { id: "s2", type: "send_sms", body: "hi" }
    ]);
  const withoutNotify = () => def([{ id: "s2", type: "send_sms", body: "hi" }]);
  const emptyDiff = (overrides: Partial<FlowEditDiff> = {}): FlowEditDiff => ({
    renamedTo: null,
    triggerChanged: false,
    stepsAdded: [],
    stepsRemoved: [],
    stepsChanged: [],
    stepsChangedBeyondWording: [],
    firstDivergenceIndex: null,
    summary: [],
    topLevelChange: "none",
    ...overrides
  });

  it("allows removing only a notify_owner step", () => {
    const before = withNotify(WHEN);
    const diff = diffFlowDefinitions(before, withoutNotify());
    expect(diff.stepsRemoved).toEqual(["s1"]);
    expect(isNotifyOwnerRemovalOnly(before, withoutNotify(), diff)).toBe(true);
  });

  it("allows removing a notify_owner step and dropping its when from a survivor", () => {
    const before = def([
      { id: "s1", type: "notify_owner", message: "alert", when: WHEN },
      { id: "s2", type: "notify_owner", message: "other alert", when: WHEN }
    ]);
    const after = def([{ id: "s2", type: "notify_owner", message: "other alert" }]);
    const diff = diffFlowDefinitions(before, after);
    expect(diff.stepsRemoved).toEqual(["s1"]);
    expect(diff.stepsChanged).toEqual(["s2"]);
    expect(isNotifyOwnerRemovalOnly(before, after, diff)).toBe(true);
  });

  it("refuses when a send_sms survivor would drop the removed step's when", () => {
    const before = def([
      { id: "s1", type: "notify_owner", message: "alert", when: WHEN },
      { id: "s2", type: "send_sms", body: "hi", when: WHEN }
    ]);
    const after = withoutNotify();
    const diff = diffFlowDefinitions(before, after);
    expect(diff.stepsRemoved).toEqual(["s1"]);
    expect(diff.stepsChanged).toEqual(["s2"]);
    expect(isNotifyOwnerRemovalOnly(before, after, diff)).toBe(false);
  });

  it("refuses when a notify_owner survivor changes more than its when", () => {
    const before = def([
      { id: "s1", type: "notify_owner", message: "alert", when: WHEN },
      { id: "s2", type: "notify_owner", message: "other alert", when: WHEN }
    ]);
    const after = def([{ id: "s2", type: "notify_owner", message: "rewritten", when: null }]);
    const diff = diffFlowDefinitions(before, after);
    expect(diff.stepsRemoved).toEqual(["s1"]);
    expect(diff.stepsChanged).toEqual(["s2"]);
    expect(isNotifyOwnerRemovalOnly(before, after, diff)).toBe(false);
  });

  it("refuses when a notify_owner survivor retargets its when instead of dropping it", () => {
    const otherWhen = { var: "reply2", equals: "no_reply" };
    const before = def([
      { id: "s1", type: "notify_owner", message: "alert", when: WHEN },
      { id: "s2", type: "notify_owner", message: "other alert", when: WHEN }
    ]);
    const after = def([{ id: "s2", type: "notify_owner", message: "other alert", when: otherWhen }]);
    const diff = diffFlowDefinitions(before, after);
    expect(diff.stepsRemoved).toEqual(["s1"]);
    expect(diff.stepsChanged).toEqual(["s2"]);
    expect(isNotifyOwnerRemovalOnly(before, after, diff)).toBe(false);
  });

  it("refuses when a notify_owner survivor drops a when the removed steps never carried", () => {
    const otherWhen = { var: "reply2", equals: "no_reply" };
    const before = def([
      { id: "s1", type: "notify_owner", message: "alert", when: WHEN },
      { id: "s2", type: "notify_owner", message: "other alert", when: otherWhen }
    ]);
    const after = def([{ id: "s2", type: "notify_owner", message: "other alert" }]);
    const diff = diffFlowDefinitions(before, after);
    expect(diff.stepsRemoved).toEqual(["s1"]);
    expect(diff.stepsChanged).toEqual(["s2"]);
    expect(isNotifyOwnerRemovalOnly(before, after, diff)).toBe(false);
  });

  it("refuses when the trigger also changed", () => {
    const before = withNotify(WHEN);
    const after = def([{ id: "s2", type: "send_sms", body: "hi" }], { channel: "sms" });
    const diff = diffFlowDefinitions(before, after);
    expect(diff.triggerChanged).toBe(true);
    expect(isNotifyOwnerRemovalOnly(before, after, diff)).toBe(false);
  });

  it("refuses when a top-level option also changed", () => {
    const before = withNotify(WHEN);
    const after = { ...withoutNotify(), options: { agentInvocable: true } } as unknown as AiFlowDefinition;
    const diff = diffFlowDefinitions(before, after);
    expect(diff.topLevelChange).toBe("options");
    expect(isNotifyOwnerRemovalOnly(before, after, diff)).toBe(false);
  });

  it("refuses when the flow was also renamed", () => {
    const before = withNotify(WHEN);
    const after = withoutNotify();
    const diff = diffFlowDefinitions(before, after, { currentName: "A", newName: "B" });
    expect(diff.renamedTo).toBe("B");
    expect(isNotifyOwnerRemovalOnly(before, after, diff)).toBe(false);
  });

  it("refuses when the removed step is not a notify_owner step", () => {
    const before = withNotify(WHEN);
    const after = def([{ id: "s1", type: "notify_owner", message: "alert", when: WHEN }]);
    const diff = diffFlowDefinitions(before, after);
    expect(diff.stepsRemoved).toEqual(["s2"]);
    expect(isNotifyOwnerRemovalOnly(before, after, diff)).toBe(false);
  });

  it("refuses a removed id with no step behind it", () => {
    const before = withNotify(WHEN);
    const after = withoutNotify();
    const diff = emptyDiff({ stepsRemoved: ["ghost"] });
    expect(isNotifyOwnerRemovalOnly(before, after, diff)).toBe(false);
  });

  it("refuses a changed id with no step on either side", () => {
    const before = withNotify(WHEN);
    const after = withoutNotify();
    const diff = emptyDiff({ stepsRemoved: ["s1"], stepsChanged: ["ghost"] });
    expect(isNotifyOwnerRemovalOnly(before, after, diff)).toBe(false);
  });

  it("refuses when a survivor drops a when the removed steps never carried", () => {
    const otherWhen = { var: "reply2", equals: "no_reply" };
    const before = def([
      { id: "s1", type: "notify_owner", message: "alert", when: WHEN },
      { id: "s2", type: "send_sms", body: "hi", when: otherWhen }
    ]);
    const after = withoutNotify();
    const diff = diffFlowDefinitions(before, after);
    expect(diff.stepsChanged).toEqual(["s2"]);
    expect(isNotifyOwnerRemovalOnly(before, after, diff)).toBe(false);
  });

  it("refuses when a survivor gains a null when the removed steps never carried", () => {
    const before = withNotify();
    const after = def([{ id: "s2", type: "send_sms", body: "hi", when: null }]);
    const diff = diffFlowDefinitions(before, after);
    expect(diff.stepsRemoved).toEqual(["s1"]);
    expect(diff.stepsChanged).toEqual(["s2"]);
    expect(isNotifyOwnerRemovalOnly(before, after, diff)).toBe(false);
  });
});
