/**
 * options.skipIfBooked (default true: the booking precheck still skips) and
 * the admin recovery path for steps already skipped with already_booked.
 *
 * These tests fail on the pre-change code: the schema dropped the option,
 * the salvage whitelist dropped it, the compile prompt never mentioned it,
 * and the worker ran the precheck unconditionally.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ALREADY_BOOKED_SKIP,
  bookingPrecheckAppliesForRun,
  flowSkipsIfBooked,
  isSkipIfBookedRecoveryRun,
  parseRecoveryStepIndexes,
  recoveryStepIncluded,
  RECOVERY_NOT_INCLUDED_SKIP,
  SKIP_IF_BOOKED_RECOVERY_FOR_VAR,
  SKIP_IF_BOOKED_RECOVERY_STEPS_VAR,
  SKIP_IF_BOOKED_RECOVERY_VAR
} from "../supabase/functions/_shared/ai_flows/skip_if_booked";
import {
  aiFlowDefinitionSchema,
  salvageFlowDefinition
} from "@/lib/ai-flows/schema";
import { FLOW_COMPILE_SYSTEM_PROMPT } from "@/lib/ai-flows/compile";
import {
  alreadyBookedStepIndexes,
  buildRecoveryRunInsert,
  describeRecoveryContact,
  describeRecoveryStep,
  leadIdentityFromRunContext,
  normalizeRecoveryContactKey,
  planSkipIfBookedRecovery,
  recoveryDedupeKey,
  runMatchesContacts,
  type RecoverySourceRun,
  type RecoveryStepRow
} from "@/lib/ai-flows/skip-if-booked-recovery";

const MINIMAL_DEF = {
  version: 1,
  trigger: { channel: "manual" },
  steps: [{ id: "s1", type: "notify_owner", message: "hi" }]
};

describe("flowSkipsIfBooked", () => {
  it("defaults to true when the option is absent", () => {
    expect(flowSkipsIfBooked({})).toBe(true);
    expect(flowSkipsIfBooked({ options: {} })).toBe(true);
    expect(flowSkipsIfBooked({ options: null })).toBe(true);
    expect(flowSkipsIfBooked(null)).toBe(true);
    expect(flowSkipsIfBooked(undefined)).toBe(true);
  });

  it("stays true when explicitly true", () => {
    expect(flowSkipsIfBooked({ options: { skipIfBooked: true } })).toBe(true);
  });

  it("is false only when explicitly false", () => {
    expect(flowSkipsIfBooked({ options: { skipIfBooked: false } })).toBe(false);
  });

  it("treats a non-boolean value as the default, never as an opt-out", () => {
    expect(flowSkipsIfBooked({ options: { skipIfBooked: "no" } })).toBe(true);
    expect(flowSkipsIfBooked({ options: { skipIfBooked: 0 } })).toBe(true);
  });
});

describe("bookingPrecheckAppliesForRun", () => {
  it("applies by default, so a booked lead still skips", () => {
    expect(bookingPrecheckAppliesForRun({}, {})).toBe(true);
    expect(bookingPrecheckAppliesForRun({ options: { skipIfBooked: true } }, {})).toBe(true);
  });

  it("does not apply when the flow opts out, so the send goes out", () => {
    expect(bookingPrecheckAppliesForRun({ options: { skipIfBooked: false } }, {})).toBe(false);
  });

  it("does not apply to a recovery run even when the flow still skips", () => {
    const vars = { [SKIP_IF_BOOKED_RECOVERY_VAR]: "1", [SKIP_IF_BOOKED_RECOVERY_STEPS_VAR]: "2" };
    expect(bookingPrecheckAppliesForRun({}, vars)).toBe(false);
    expect(bookingPrecheckAppliesForRun({ options: { skipIfBooked: true } }, vars)).toBe(false);
  });
});

describe("recovery marker vars", () => {
  it("detects a recovery run only on the exact marker value", () => {
    expect(isSkipIfBookedRecoveryRun({ [SKIP_IF_BOOKED_RECOVERY_VAR]: "1" })).toBe(true);
    expect(isSkipIfBookedRecoveryRun({ [SKIP_IF_BOOKED_RECOVERY_VAR]: "true" })).toBe(false);
    expect(isSkipIfBookedRecoveryRun({})).toBe(false);
    expect(isSkipIfBookedRecoveryRun(null)).toBe(false);
  });

  it("parses the listed step indexes and ignores garbage", () => {
    expect(parseRecoveryStepIndexes({ [SKIP_IF_BOOKED_RECOVERY_VAR]: "1", [SKIP_IF_BOOKED_RECOVERY_STEPS_VAR]: "2, 4" })).toEqual(
      new Set([2, 4])
    );
    expect(
      parseRecoveryStepIndexes({ [SKIP_IF_BOOKED_RECOVERY_VAR]: "1", [SKIP_IF_BOOKED_RECOVERY_STEPS_VAR]: "2,,x,-1,2" })
    ).toEqual(new Set([2]));
    expect(parseRecoveryStepIndexes({ [SKIP_IF_BOOKED_RECOVERY_VAR]: "1" })).toBeNull();
    expect(parseRecoveryStepIndexes({})).toBeNull();
  });

  it("includes only the listed steps on a recovery run, everything on a normal run", () => {
    const recovery = { [SKIP_IF_BOOKED_RECOVERY_VAR]: "1", [SKIP_IF_BOOKED_RECOVERY_STEPS_VAR]: "2" };
    expect(recoveryStepIncluded(recovery, 2)).toBe(true);
    expect(recoveryStepIncluded(recovery, 3)).toBe(false);
    expect(recoveryStepIncluded({}, 3)).toBe(true);
    expect(recoveryStepIncluded(null, 0)).toBe(true);
  });

  it("keeps the skip reasons stable for the planner and the worker", () => {
    expect(ALREADY_BOOKED_SKIP).toBe("already_booked");
    expect(RECOVERY_NOT_INCLUDED_SKIP).toBe("recovery_not_included");
  });
});

describe("schema: options.skipIfBooked", () => {
  it("parses false and keeps it on the definition", () => {
    const parsed = aiFlowDefinitionSchema.parse({
      ...MINIMAL_DEF,
      options: { skipIfBooked: false }
    });
    expect(parsed.options?.skipIfBooked).toBe(false);
  });

  it("parses true and absent without changing the default", () => {
    const withTrue = aiFlowDefinitionSchema.parse({ ...MINIMAL_DEF, options: { skipIfBooked: true } });
    expect(withTrue.options?.skipIfBooked).toBe(true);
    const absent = aiFlowDefinitionSchema.parse(MINIMAL_DEF);
    expect(absent.options?.skipIfBooked).toBeUndefined();
    expect(flowSkipsIfBooked(absent)).toBe(true);
  });

  it("salvage keeps an explicit false so a repair cannot re-enable skipping", () => {
    const salvaged = salvageFlowDefinition({
      ...MINIMAL_DEF,
      options: { skipIfBooked: false }
    });
    expect(salvaged?.definition.options?.skipIfBooked).toBe(false);
  });

  it("salvage drops true back to absent, the default", () => {
    const salvaged = salvageFlowDefinition({
      ...MINIMAL_DEF,
      options: { skipIfBooked: true }
    });
    expect(salvaged?.definition.options?.skipIfBooked).toBeUndefined();
  });
});

describe("flow-builder prompt and tool surfaces", () => {
  it("tells the builder about skipIfBooked, false only on an explicit ask", () => {
    const prompt = FLOW_COMPILE_SYSTEM_PROMPT;
    expect(prompt).toContain("skipIfBooked");
    expect(prompt).toContain("Black Friday");
  });

  it("names the option in the MCP flow notes and the dashboard edit_aiflow description", () => {
    expect(readFileSync("src/lib/mcp/tools/flows.ts", "utf8")).toContain("options.skipIfBooked");
    expect(readFileSync("src/lib/dashboard-chat/action-tools.ts", "utf8")).toContain(
      "still message people who already have an appointment booked"
    );
  });
});

describe("worker wiring", () => {
  const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");

  it("gates both precheck blocks on the option and the recovery exemption", () => {
    expect(worker).toContain("bookingPrecheckAppliesForRun(def, scope.vars)");
    const gatedBlocks = worker.split("bookingPrecheckApplies &&").length - 1;
    expect(gatedBlocks).toBeGreaterThanOrEqual(2);
  });

  it("records non-listed steps as recovery_not_included instead of running them", () => {
    expect(worker).toContain("RECOVERY_NOT_INCLUDED_SKIP");
    expect(worker).toContain("recoverySteps !== null && !recoverySteps.has(index)");
  });

  it("exempts recovery runs from the lead-dedupe gate", () => {
    expect(worker).toContain("recoverySteps === null &&");
  });
});

describe("normalizeRecoveryContactKey", () => {
  it("normalizes phones to digits without a leading 1", () => {
    expect(normalizeRecoveryContactKey("+1 (555) 123-4567")).toBe("5551234567");
    expect(normalizeRecoveryContactKey("5551234567")).toBe("5551234567");
  });

  it("lowercases emails and names", () => {
    expect(normalizeRecoveryContactKey("  Jane@Example.com ")).toBe("jane@example.com");
    expect(normalizeRecoveryContactKey("Jane Doe")).toBe("jane doe");
  });

  it("leaves short digit strings and non-NANP 11-digit numbers alone", () => {
    expect(normalizeRecoveryContactKey("123")).toBe("123");
    expect(normalizeRecoveryContactKey("25551234567")).toBe("25551234567");
  });
});

describe("leadIdentityFromRunContext", () => {
  it("reads vars first, then trigger fallbacks", () => {
    expect(
      leadIdentityFromRunContext({
        vars: { lead_name: "Jane", lead_phone: "+15551234567", lead_email: "jane@example.com" },
        trigger: { from: "+1999", contact_email: "other@example.com" }
      })
    ).toEqual({ name: "Jane", phone: "+15551234567", email: "jane@example.com" });
    expect(
      leadIdentityFromRunContext({ vars: {}, trigger: { from: "+15551234567", contact_email: "jane@example.com" } })
    ).toEqual({ name: "", phone: "+15551234567", email: "jane@example.com" });
    expect(leadIdentityFromRunContext(null)).toEqual({ name: "", phone: "", email: "" });
    expect(leadIdentityFromRunContext({ vars: "not-an-object", trigger: "not-an-object" })).toEqual({
      name: "",
      phone: "",
      email: ""
    });
  });
});

const FLOW_ID = "11111111-1111-4111-8111-111111111111";
const BIZ_ID = "22222222-2222-4222-8222-222222222222";
const RUN_A = "33333333-3333-4333-8333-333333333333";
const RUN_B = "44444444-4444-4334-8444-444444444444";

function sourceRun(id: string, status: string, phone = "+15551234567", email = "jane@example.com"): RecoverySourceRun {
  return {
    id,
    flow_id: FLOW_ID,
    business_id: BIZ_ID,
    status,
    context: {
      vars: { lead_name: "Jane", lead_phone: phone, lead_email: email },
      trigger: { channel: "sms", from: phone }
    }
  };
}

function stepRow(runId: string, index: number, skipped: string | null, status = "skipped"): RecoveryStepRow {
  return {
    run_id: runId,
    step_index: index,
    step_type: "send_sms",
    status,
    result: skipped ? { skipped } : null
  };
}

const PREVIEW = (_flowId: string, index: number, type: string): string => `${type} #${index}`;

describe("alreadyBookedStepIndexes", () => {
  it("keeps only skipped already_booked steps, unique and ascending", () => {
    expect(
      alreadyBookedStepIndexes([
        stepRow(RUN_A, 4, "already_booked"),
        stepRow(RUN_A, 2, "already_booked"),
        stepRow(RUN_A, 2, "already_booked"),
        stepRow(RUN_A, 3, "when_unmet"),
        stepRow(RUN_A, 5, "already_booked", "done"),
        stepRow(RUN_A, 1, null),
        { ...stepRow(RUN_A, -1, "already_booked") },
        { ...stepRow(RUN_A, 2.5, "already_booked") }
      ])
    ).toEqual([2, 4]);
  });
});

describe("runMatchesContacts", () => {
  it("matches phone, email, or name across formats", () => {
    const run = sourceRun(RUN_A, "done");
    expect(runMatchesContacts(run, ["5551234567"])).toBe(true);
    expect(runMatchesContacts(run, ["+1-555-123-4567"])).toBe(true);
    expect(runMatchesContacts(run, ["JANE@example.com"])).toBe(true);
    expect(runMatchesContacts(run, ["janet"])).toBe(false);
    expect(runMatchesContacts(run, ["Jane"])).toBe(true);
    expect(runMatchesContacts(run, ["+15559876543"])).toBe(false);
    expect(runMatchesContacts(run, [])).toBe(false);
  });
});

describe("planSkipIfBookedRecovery", () => {
  const runs = [sourceRun(RUN_A, "done"), sourceRun(RUN_B, "done", "+15559876543", "bob@example.com")];
  const stepRows = new Map<string, RecoveryStepRow[]>([
    [RUN_A, [stepRow(RUN_A, 2, "already_booked"), stepRow(RUN_A, 4, "already_booked")]],
    [RUN_B, [stepRow(RUN_B, 1, "already_booked")]]
  ]);

  it("plans by run id, with the skipped steps listed", () => {
    const { plans, skipped, unmatchedSelectors } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      alreadyRecoveredRunIds: new Set(),
      stepPreview: PREVIEW
    });
    expect(unmatchedSelectors).toEqual([]);
    expect(skipped).toEqual([]);
    expect(plans).toHaveLength(1);
    expect(plans[0].originalRunId).toBe(RUN_A);
    expect(plans[0].steps.map((s) => s.index)).toEqual([2, 4]);
    expect(plans[0].contact).toEqual({ name: "Jane", phone: "+15551234567", email: "jane@example.com" });
  });

  it("plans by contact across runs", () => {
    const { plans } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      contacts: ["jane@example.com"],
      alreadyRecoveredRunIds: new Set(),
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.originalRunId)).toEqual([RUN_A]);
  });

  it("ignores a matching run from another flow in contact mode", () => {
    const otherFlow = { ...sourceRun(RUN_B, "done"), flow_id: "99999999-9999-4999-8999-999999999999" };
    const { plans } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs: [sourceRun(RUN_A, "done"), otherFlow],
      stepRowsByRunId: stepRows,
      contacts: ["Jane"],
      alreadyRecoveredRunIds: new Set(),
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.originalRunId)).toEqual([RUN_A]);
  });

  it("reports no steps when the step map has no rows for the run", () => {
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: new Map(),
      runIds: [RUN_A],
      alreadyRecoveredRunIds: new Set(),
      stepPreview: PREVIEW
    });
    expect(plans).toEqual([]);
    expect(skipped).toEqual([{ runId: RUN_A, reason: "no_already_booked_steps" }]);
  });

  it("reports a named run id that does not exist, and a contact that matches nothing", () => {
    const missing = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: ["55555555-5555-4555-8555-555555555555"],
      alreadyRecoveredRunIds: new Set(),
      stepPreview: PREVIEW
    });
    expect(missing.skipped).toEqual([{ runId: "55555555-5555-4555-8555-555555555555", reason: "run_not_found" }]);
    expect(missing.unmatchedSelectors).toEqual(["55555555-5555-4555-8555-555555555555"]);
    const noMatch = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      contacts: ["nobody@example.com"],
      alreadyRecoveredRunIds: new Set(),
      stepPreview: PREVIEW
    });
    expect(noMatch.plans).toEqual([]);
    expect(noMatch.unmatchedSelectors).toEqual(["nobody@example.com"]);
  });

  it("refuses a run from another flow", () => {
    const other = { ...sourceRun(RUN_A, "done"), flow_id: "99999999-9999-4999-8999-999999999999" };
    const { skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs: [other],
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      alreadyRecoveredRunIds: new Set(),
      stepPreview: PREVIEW
    });
    expect(skipped).toEqual([{ runId: RUN_A, reason: "not_in_flow" }]);
  });

  it("skips a run with no already_booked steps left", () => {
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: new Map([[RUN_A, [stepRow(RUN_A, 2, "when_unmet")]]]),
      runIds: [RUN_A],
      alreadyRecoveredRunIds: new Set(),
      stepPreview: PREVIEW
    });
    expect(plans).toEqual([]);
    expect(skipped).toEqual([{ runId: RUN_A, reason: "no_already_booked_steps" }]);
  });

  it("skips a run that already has a recovery run, so a second script run sends nothing", () => {
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      alreadyRecoveredRunIds: new Set([RUN_A]),
      stepPreview: PREVIEW
    });
    expect(plans).toEqual([]);
    expect(skipped).toEqual([{ runId: RUN_A, reason: "already_recovered" }]);
  });

  it("skips a run that is still queued or was canceled by the owner", () => {
    for (const status of ["queued", "running", "canceled"]) {
      const { plans, skipped } = planSkipIfBookedRecovery({
        flowId: FLOW_ID,
        runs: [sourceRun(RUN_A, status)],
        stepRowsByRunId: stepRows,
        runIds: [RUN_A],
        alreadyRecoveredRunIds: new Set(),
        stepPreview: PREVIEW
      });
      expect(plans).toEqual([]);
      expect(skipped).toEqual([{ runId: RUN_A, reason: "run_not_recoverable" }]);
    }
  });

  it("recovers a failed run, its skipped steps are still owed", () => {
    const { plans } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs: [sourceRun(RUN_A, "failed")],
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      alreadyRecoveredRunIds: new Set(),
      stepPreview: PREVIEW
    });
    expect(plans).toHaveLength(1);
  });

  it("prefers run ids over contacts when both are given", () => {
    const { plans } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_B],
      contacts: ["jane@example.com"],
      alreadyRecoveredRunIds: new Set(),
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.originalRunId)).toEqual([RUN_B]);
  });
});

describe("buildRecoveryRunInsert", () => {
  it("stamps the markers, clears stale booking vars and the resume anchor, and never mutates the original", () => {
    const original = sourceRun(RUN_A, "done");
    (original.context.vars as Record<string, unknown>).__resume_step_id = "s5";
    (original.context.vars as Record<string, unknown>).__booking_precheck = "2026-11-22T00:00:00.000Z";
    (original.context.vars as Record<string, unknown>).__booking_precheck_booked = "1";
    const plan = {
      originalRunId: RUN_A,
      businessId: BIZ_ID,
      flowId: FLOW_ID,
      contact: { name: "Jane", phone: "+15551234567", email: "jane@example.com" },
      steps: [
        { index: 2, type: "send_sms", preview: "send_sms #2" },
        { index: 4, type: "send_sms", preview: "send_sms #4" }
      ]
    };
    const insert = buildRecoveryRunInsert(plan, original);
    expect(insert.status).toBe("queued");
    expect(insert.current_step).toBe(0);
    expect(insert.attempt_count).toBe(0);
    expect(insert.dedupe_key).toBe(`skipifbooked-recovery:${RUN_A}`);
    const vars = insert.context.vars as Record<string, unknown>;
    expect(vars[SKIP_IF_BOOKED_RECOVERY_VAR]).toBe("1");
    expect(vars[SKIP_IF_BOOKED_RECOVERY_STEPS_VAR]).toBe("2,4");
    expect(vars[SKIP_IF_BOOKED_RECOVERY_FOR_VAR]).toBe(RUN_A);
    expect(vars.__resume_step_id).toBeUndefined();
    expect(vars.__booking_precheck).toBeUndefined();
    expect(vars.__booking_precheck_booked).toBeUndefined();
    expect(vars.lead_phone).toBe("+15551234567");
    const originalVars = original.context.vars as Record<string, unknown>;
    expect(originalVars.__resume_step_id).toBe("s5");
    expect(originalVars[SKIP_IF_BOOKED_RECOVERY_VAR]).toBeUndefined();
  });

  it("builds a traceable dedupe key per original run", () => {
    expect(recoveryDedupeKey(RUN_A)).toBe(`skipifbooked-recovery:${RUN_A}`);
  });

  it("creates vars when the original context has none", () => {
    const original = { ...sourceRun(RUN_A, "done"), context: {} };
    const insert = buildRecoveryRunInsert(
      {
        originalRunId: RUN_A,
        businessId: BIZ_ID,
        flowId: FLOW_ID,
        contact: { name: "", phone: "", email: "" },
        steps: [{ index: 0, type: "send_sms", preview: "send_sms #0" }]
      },
      original
    );
    expect((insert.context.vars as Record<string, unknown>)[SKIP_IF_BOOKED_RECOVERY_VAR]).toBe("1");
  });

  it("starts from an empty context when the original run carries none", () => {
    const original = { ...sourceRun(RUN_A, "done"), context: null as unknown as Record<string, unknown> };
    const insert = buildRecoveryRunInsert(
      {
        originalRunId: RUN_A,
        businessId: BIZ_ID,
        flowId: FLOW_ID,
        contact: { name: "", phone: "", email: "" },
        steps: [{ index: 0, type: "send_sms", preview: "send_sms #0" }]
      },
      original
    );
    expect((insert.context.vars as Record<string, unknown>)[SKIP_IF_BOOKED_RECOVERY_STEPS_VAR]).toBe("0");
  });
});

describe("describeRecoveryStep", () => {
  it("previews each sendable step type", () => {
    expect(
      describeRecoveryStep({ type: "send_sms", to: "{{vars.lead_phone}}", body: "Black Friday deal ends tonight!" })
    ).toBe('send_sms to {{vars.lead_phone}}: "Black Friday deal ends tonight!"');
    expect(
      describeRecoveryStep({ type: "send_email", to: "jane@example.com", subject: "Black Friday" })
    ).toBe('send_email to jane@example.com: "Black Friday"');
    expect(
      describeRecoveryStep({ type: "place_ai_call", personaTemplate: "Hi Jane, quick call about Friday" })
    ).toBe('place_ai_call: "Hi Jane, quick call about Friday"');
    expect(describeRecoveryStep({ type: "reply_to_comment", body: "Thanks for asking!" })).toBe(
      'reply_to_comment: "Thanks for asking!"'
    );
  });

  it("clips long bodies to one line and handles a missing step", () => {
    expect(describeRecoveryStep({ type: "send_sms", body: `word `.repeat(40) })).toContain("...");
    expect(describeRecoveryStep(null)).toContain("not found in the current flow definition");
  });

  it("handles missing recipients and step types outside the sendable set", () => {
    expect(describeRecoveryStep({ type: "send_sms", body: "No recipient" })).toBe('send_sms: "No recipient"');
    expect(describeRecoveryStep({ type: "send_whatsapp", to: "+15551234567", body: "Hi" })).toBe(
      'send_whatsapp to +15551234567: "Hi"'
    );
    expect(describeRecoveryStep({ type: "send_email", subject: "No recipient" })).toBe(
      'send_email: "No recipient"'
    );
    expect(describeRecoveryStep({ type: "notify_owner", message: "done" })).toBe('notify_owner: ""');
    expect(describeRecoveryStep({ type: "custom_step", body: "hello" })).toBe('custom_step: "hello"');
    expect(describeRecoveryStep({})).toBe('unknown: ""');
  });
});

describe("describeRecoveryContact", () => {
  it("joins the identity parts it has", () => {
    expect(describeRecoveryContact({ name: "Jane", phone: "+15551234567", email: "" })).toBe("Jane +15551234567");
    expect(describeRecoveryContact({ name: "", phone: "", email: "" })).toBe("(unnamed contact)");
  });
});
