/**
 * options.skipIfBooked (default true: the booking precheck still skips) and
 * the admin recovery path for steps already skipped with already_booked.
 *
 * These tests fail on the pre-change code: the schema dropped the option,
 * the salvage whitelist dropped it, the compile prompt never mentioned it,
 * and the worker ran the precheck unconditionally.
 *
 * Round 2 (NCPO review of #2310): the recovery path only recovered finished
 * runs, so none of the real runs qualified; the new tests below fail on the
 * round-1 code: parked/queued originals are refused, step selection is
 * all-or-nothing, the recovery context clones stale wait state, a bad step
 * list fails open, and no step id is recorded anywhere.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

/** The script's live email-fetch import is mocked per test: only
 * findMatchingInboundEmail is replaced; the rest of the module is real. */
const mockFindMatchingInboundEmail = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/ai-flows/email-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/ai-flows/email-fetch")>();
  return {
    ...actual,
    findMatchingInboundEmail: (...args: unknown[]) => mockFindMatchingInboundEmail(...args)
  };
});

/** The script's Supabase client is mocked per test for the main() VPS
 * refusal: the holder carries the bespoke stub chain for that test. */
const mockSupabaseClientHolder = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@supabase/supabase-js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@supabase/supabase-js")>();
  return {
    ...actual,
    createClient: (...args: Parameters<typeof actual.createClient>) =>
      (mockSupabaseClientHolder.client as ReturnType<typeof actual.createClient> | null) ??
      actual.createClient(...args)
  };
});
import {
  ALREADY_BOOKED_SKIP,
  bookingPrecheckAppliesForRun,
  flowSkipsIfBooked,
  isPreSendDeferReason,
  isSkipIfBookedRecoveryRun,
  parseRecoveryStepIndexes,
  recoveryStepIncluded,
  RECOVERY_NOT_INCLUDED_SKIP,
  SKIP_IF_BOOKED_RECOVERY_FOR_VAR,
  SKIP_IF_BOOKED_RECOVERY_STEPS_VAR,
  SKIP_IF_BOOKED_RECOVERY_VAR
} from "../supabase/functions/_shared/ai_flows/skip_if_booked";
import {
  describeOwnerMailboxConnection,
  describeSmsSender,
  describeTenantMailbox,
  EMAIL_PROVIDER_CONFIG_KEYS as denoEmailProviderConfigKeys,
  isEmailProviderConfigKey as denoIsEmailProviderConfigKey,
  providerFromKey as denoProviderFromKey,
  resolveOwnerMailboxConnection,
  resolveSmsSender,
  resolveTenantMailboxAddress
} from "../supabase/functions/_shared/ai_flows/sender_identity";
import {
  EMAIL_PROVIDER_CONFIG_KEYS as nodeEmailProviderConfigKeys,
  isEmailProviderConfigKey as nodeIsEmailProviderConfigKey,
  providerFromKey as nodeProviderFromKey
} from "@/lib/voice-tools/connections";
import {
  applyInboundReplyGuard,
  applyOutOfBandDuplicateGuard,
  blindSourcesForPlans,
  buildExcludeRunIdsByOriginal,
  buildStepsAtSkipTime,
  dripPacingRefusal,
  fetchAlreadyBookedStepRows,
  fetchConnectionReply,
  fetchDefinitionLiveAt,
  fetchInboundEmailAt,
  fetchInboundReplyAt,
  fetchOutboundEmailAt,
  fetchOutboundTextAt,
  fetchSentStepRows,
  fetchSiblingContactPhones,
  main,
  parseAllowDuplicateFor,
  parsePacingArgs,
  RECOVERY_STEP_ROWS_CAP,
  RECOVERY_STEP_ROWS_PAGE_SIZE,
  RECOVERY_STEP_RUN_BATCH_SIZE,
  recoveryClaimTimes,
  refuseVpsBusiness,
  screenRecoveryPlan,
  siblingPhonesForPlan,
  splitValidRunIds,
  type SiblingContactRow,
  type ConnectionReplyCheck,
  type FetchConnectionReply
} from "../scripts/oneshot/rerun-skipifbooked-skipped";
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
  type RecoveryPlan,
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
    expect(parseRecoveryStepIndexes({})).toBeNull();
  });

  it("includes only the listed steps on a recovery run, everything on a normal run", () => {
    const recovery = { [SKIP_IF_BOOKED_RECOVERY_VAR]: "1", [SKIP_IF_BOOKED_RECOVERY_STEPS_VAR]: "2" };
    expect(recoveryStepIncluded(recovery, 2)).toBe(true);
    expect(recoveryStepIncluded(recovery, 3)).toBe(false);
    expect(recoveryStepIncluded({}, 3)).toBe(true);
    expect(recoveryStepIncluded(null, 0)).toBe(true);
  });

  it("fails closed: a recovery run with a missing or bad step list sends nothing, never the whole flow", () => {
    const markerOnly = { [SKIP_IF_BOOKED_RECOVERY_VAR]: "1" };
    expect(parseRecoveryStepIndexes(markerOnly)).toEqual(new Set());
    expect(parseRecoveryStepIndexes(markerOnly)).not.toBeNull();
    expect(recoveryStepIncluded(markerOnly, 0)).toBe(false);
    expect(recoveryStepIncluded(markerOnly, 5)).toBe(false);
    const nonString = {
      [SKIP_IF_BOOKED_RECOVERY_VAR]: "1",
      [SKIP_IF_BOOKED_RECOVERY_STEPS_VAR]: 42
    };
    expect(parseRecoveryStepIndexes(nonString)).toEqual(new Set());
    expect(recoveryStepIncluded(nonString, 0)).toBe(false);
    const garbage = {
      [SKIP_IF_BOOKED_RECOVERY_VAR]: "1",
      [SKIP_IF_BOOKED_RECOVERY_STEPS_VAR]: "x,y"
    };
    expect(parseRecoveryStepIndexes(garbage)).toEqual(new Set());
    expect(recoveryStepIncluded(garbage, 0)).toBe(false);
  });

  it("still returns null for a normal run, so every step may send", () => {
    expect(parseRecoveryStepIndexes({})).toBeNull();
    expect(parseRecoveryStepIndexes(null)).toBeNull();
    expect(parseRecoveryStepIndexes({ [SKIP_IF_BOOKED_RECOVERY_VAR]: "true" })).toBeNull();
  });

  it("keeps the skip reasons stable for the planner and the worker", () => {
    expect(ALREADY_BOOKED_SKIP).toBe("already_booked");
    expect(RECOVERY_NOT_INCLUDED_SKIP).toBe("recovery_not_included");
  });
});

describe("parseRecoveryStepIds", () => {
  const load = async (): Promise<typeof import("../supabase/functions/_shared/ai_flows/skip_if_booked")> =>
    import("../supabase/functions/_shared/ai_flows/skip_if_booked");

  it("parses the step id recorded per index", async () => {
    const mod = await load();
    expect(typeof mod.parseRecoveryStepIds).toBe("function");
    expect(mod.SKIP_IF_BOOKED_RECOVERY_STEP_IDS_VAR).toBe("__skip_if_booked_recovery_step_ids");
    const vars = {
      [SKIP_IF_BOOKED_RECOVERY_VAR]: "1",
      [mod.SKIP_IF_BOOKED_RECOVERY_STEP_IDS_VAR]: JSON.stringify({ 2: "s_first", 4: "s_second" })
    };
    expect(mod.parseRecoveryStepIds(vars)).toEqual(
      new Map([
        [2, "s_first"],
        [4, "s_second"]
      ])
    );
  });

  it("returns null when the run is not a recovery run or the record is missing or garbage", async () => {
    const mod = await load();
    expect(mod.parseRecoveryStepIds({})).toBeNull();
    expect(mod.parseRecoveryStepIds(null)).toBeNull();
    expect(
      mod.parseRecoveryStepIds({ [SKIP_IF_BOOKED_RECOVERY_VAR]: "1" })
    ).toBeNull();
    expect(
      mod.parseRecoveryStepIds({
        [SKIP_IF_BOOKED_RECOVERY_VAR]: "1",
        [mod.SKIP_IF_BOOKED_RECOVERY_STEP_IDS_VAR]: "not json"
      })
    ).toBeNull();
    expect(
      mod.parseRecoveryStepIds({
        [SKIP_IF_BOOKED_RECOVERY_VAR]: "1",
        [mod.SKIP_IF_BOOKED_RECOVERY_STEP_IDS_VAR]: JSON.stringify(["s_first"])
      })
    ).toBeNull();
  });

  it("drops entries with a bad index or an empty id", async () => {
    const mod = await load();
    expect(
      mod.parseRecoveryStepIds({
        [SKIP_IF_BOOKED_RECOVERY_VAR]: "1",
        [mod.SKIP_IF_BOOKED_RECOVERY_STEP_IDS_VAR]: JSON.stringify({
          2: "s_first",
          "-1": "s_neg",
          x: "s_x",
          4: "",
          5: 42
        })
      })
    ).toEqual(new Map([[2, "s_first"]]));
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

  it("refuses a recovery run whose recorded step id no longer sits at that index", () => {
    expect(worker).toContain("parseRecoveryStepIds");
    expect(worker).toContain("ai_flow_run_canceled_recovery_step_changed");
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

function sourceRun(
  id: string,
  status: string,
  phone = "+15551234567",
  email = "jane@example.com",
  currentStep = 0
): RecoverySourceRun {
  return {
    id,
    flow_id: FLOW_ID,
    business_id: BIZ_ID,
    status,
    current_step: currentStep,
    context: {
      vars: { lead_name: "Jane", lead_phone: phone, lead_email: email },
      trigger: { channel: "sms", from: phone }
    }
  };
}

/** Flat definition steps the planner checks recorded rows against. */
const CURRENT_STEPS = [
  { id: "s0", type: "send_sms" },
  { id: "s1", type: "send_sms" },
  { id: "s2", type: "send_sms" },
  { id: "s3", type: "send_sms" },
  { id: "s4", type: "send_sms" }
];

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

  it("plans by run id, one recovery run per skipped step, with the step id recorded", () => {
    const { plans, skipped, unmatchedSelectors } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      allowMultiStep: true,
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(unmatchedSelectors).toEqual([]);
    expect(skipped).toEqual([]);
    expect(plans).toHaveLength(2);
    expect(plans.map((p) => p.step.index)).toEqual([2, 4]);
    expect(plans.map((p) => p.stepId)).toEqual(["s2", "s4"]);
    expect(plans[0].originalRunId).toBe(RUN_A);
    expect(plans[0].contact).toEqual({ name: "Jane", phone: "+15551234567", email: "jane@example.com" });
  });

  it("plans by contact across runs", () => {
    const { plans } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      contacts: ["jane@example.com"],
      allowMultiStep: true,
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.originalRunId)).toEqual([RUN_A, RUN_A]);
    expect(plans.map((p) => p.step.index)).toEqual([2, 4]);
  });

  it("reports a recovery run as recovery_run_skipped in contact mode, not no_already_booked_steps", () => {
    // A recovery run clones the original's lead identity, so it matches
    // the contact too. It is never an original, and its own steps are
    // sends, never already_booked skips, so the old report
    // (no_already_booked_steps) misleads the admin into thinking the
    // original had nothing to recover.
    const recoveryRunId = "55555555-5555-4555-8555-555555555555";
    const recoveryRun = {
      ...sourceRun(recoveryRunId, "done"),
      context: {
        vars: {
          lead_name: "Jane",
          lead_phone: "+15551234567",
          lead_email: "jane@example.com",
          [SKIP_IF_BOOKED_RECOVERY_VAR]: "1"
        },
        trigger: { channel: "sms", from: "+15551234567" }
      }
    };
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs: [sourceRun(RUN_A, "done"), recoveryRun],
      stepRowsByRunId: stepRows,
      contacts: ["jane@example.com"],
      allowMultiStep: true,
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.originalRunId)).toEqual([RUN_A, RUN_A]);
    expect(plans.map((p) => p.step.index)).toEqual([2, 4]);
    expect(skipped).toEqual([{ runId: recoveryRunId, reason: "recovery_run_skipped" }]);
  });

  it("still reports a named recovery run id as no_already_booked_steps", () => {
    // Only contact mode renames the report: an admin who names a
    // recovery run id deliberately gets the accurate answer that it has
    // no already_booked steps of its own.
    const recoveryRunId = "55555555-5555-4555-8555-555555555555";
    const recoveryRun = {
      ...sourceRun(recoveryRunId, "done"),
      context: {
        vars: {
          lead_name: "Jane",
          lead_phone: "+15551234567",
          lead_email: "jane@example.com",
          [SKIP_IF_BOOKED_RECOVERY_VAR]: "1"
        },
        trigger: { channel: "sms", from: "+15551234567" }
      }
    };
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs: [recoveryRun],
      stepRowsByRunId: stepRows,
      runIds: [recoveryRunId],
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans).toEqual([]);
    expect(skipped).toEqual([{ runId: recoveryRunId, reason: "no_already_booked_steps" }]);
  });

  it("plans a contact-matching run with no vars object instead of treating it as a recovery run", () => {
    // The recovery check reads run.context.vars; a run with no vars at
    // all falls back to an empty object, so it is not a recovery run and
    // still plans. It matches the contact through the trigger phone.
    const noVarsRun = {
      ...sourceRun(RUN_A, "done"),
      context: { trigger: { channel: "sms", from: "+15551234567" } }
    };
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs: [noVarsRun],
      stepRowsByRunId: stepRows,
      contacts: ["+15551234567"],
      allowMultiStep: true,
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.step.index)).toEqual([2, 4]);
    expect(skipped).toEqual([]);
  });

  it("ignores a matching run from another flow in contact mode", () => {
    const otherFlow = { ...sourceRun(RUN_B, "done"), flow_id: "99999999-9999-4999-8999-999999999999" };
    const { plans } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs: [sourceRun(RUN_A, "done"), otherFlow],
      stepRowsByRunId: stepRows,
      contacts: ["Jane"],
      allowMultiStep: true,
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.originalRunId)).toEqual([RUN_A, RUN_A]);
  });

  it("reports no steps when the step map has no rows for the run", () => {
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: new Map(),
      runIds: [RUN_A],
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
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
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(missing.skipped).toEqual([{ runId: "55555555-5555-4555-8555-555555555555", reason: "run_not_found" }]);
    expect(missing.unmatchedSelectors).toEqual(["55555555-5555-4555-8555-555555555555"]);
    const noMatch = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      contacts: ["nobody@example.com"],
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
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
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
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
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans).toEqual([]);
    expect(skipped).toEqual([{ runId: RUN_A, reason: "no_already_booked_steps" }]);
  });

  it("skips steps that already have a recovery run, so a second script run sends nothing for them", () => {
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      alreadyRecoveredKeys: new Set([
        recoveryDedupeKey(RUN_A, 2),
        recoveryDedupeKey(RUN_A, 4)
      ]),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans).toEqual([]);
    expect(skipped).toEqual([
      { runId: RUN_A, reason: "already_recovered", stepIndex: 2 },
      { runId: RUN_A, reason: "already_recovered", stepIndex: 4 }
    ]);
  });

  it("skips a run that is still running or was canceled by the owner", () => {
    for (const status of ["running", "canceled"]) {
      const { plans, skipped } = planSkipIfBookedRecovery({
        flowId: FLOW_ID,
        runs: [sourceRun(RUN_A, status)],
        stepRowsByRunId: stepRows,
        runIds: [RUN_A],
        alreadyRecoveredKeys: new Set(),
        currentSteps: CURRENT_STEPS,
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
      allowMultiStep: true,
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.step.index)).toEqual([2, 4]);
  });

  it("prefers run ids over contacts when both are given", () => {
    const { plans } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_B],
      contacts: ["jane@example.com"],
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.originalRunId)).toEqual([RUN_B]);
    expect(plans.map((p) => p.step.index)).toEqual([1]);
  });
});

describe("planSkipIfBookedRecovery: parked and queued originals", () => {
  const parkedRows = new Map<string, RecoveryStepRow[]>([
    [RUN_A, [stepRow(RUN_A, 2, "already_booked"), stepRow(RUN_A, 4, "already_booked")]]
  ]);

  it("recovers a queued or awaiting_* original when every recovered step sits below its current step", () => {
    for (const status of ["queued", "awaiting_reply", "awaiting_call", "awaiting_agent", "awaiting_approval"]) {
      const { plans, skipped } = planSkipIfBookedRecovery({
        flowId: FLOW_ID,
        runs: [sourceRun(RUN_A, status, "+15551234567", "jane@example.com", 5)],
        stepRowsByRunId: parkedRows,
        runIds: [RUN_A],
        allowMultiStep: true,
        alreadyRecoveredKeys: new Set(),
        currentSteps: CURRENT_STEPS,
        stepPreview: PREVIEW
      });
      expect(skipped).toEqual([]);
      expect(plans.map((p) => p.step.index)).toEqual([2, 4]);
    }
  });

  it("recovers only the steps below the parked run's current step and reports the rest", () => {
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs: [sourceRun(RUN_A, "awaiting_reply", "+15551234567", "jane@example.com", 3)],
      stepRowsByRunId: parkedRows,
      runIds: [RUN_A],
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.step.index)).toEqual([2]);
    expect(skipped).toEqual([{ runId: RUN_A, reason: "step_not_reached", stepIndex: 4 }]);
  });

  it("recovers nothing from a queued original that has not executed any step yet", () => {
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs: [sourceRun(RUN_A, "queued", "+15551234567", "jane@example.com", 0)],
      stepRowsByRunId: parkedRows,
      runIds: [RUN_A],
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans).toEqual([]);
    expect(skipped).toEqual([
      { runId: RUN_A, reason: "step_not_reached", stepIndex: 2 },
      { runId: RUN_A, reason: "step_not_reached", stepIndex: 4 }
    ]);
  });
});

describe("planSkipIfBookedRecovery: step selection and per-step idempotency", () => {
  const runs = [sourceRun(RUN_A, "done")];
  const stepRows = new Map<string, RecoveryStepRow[]>([
    [RUN_A, [stepRow(RUN_A, 2, "already_booked"), stepRow(RUN_A, 4, "already_booked")]]
  ]);

  it("replays only the requested step indexes, one recovery run per step", () => {
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      stepIndexes: [4],
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(skipped).toEqual([]);
    expect(plans).toHaveLength(1);
    expect(plans[0].step.index).toBe(4);
    expect(plans[0].stepId).toBe("s4");
  });

  it("reports a requested step that was never skipped as already_booked", () => {
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      stepIndexes: [3],
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans).toEqual([]);
    expect(skipped).toEqual([{ runId: RUN_A, reason: "step_not_already_booked", stepIndex: 3 }]);
  });

  it("reports every requested step as not already booked when the run has no booked steps", () => {
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: new Map([[RUN_A, [stepRow(RUN_A, 0, "when_unmet")]]]),
      runIds: [RUN_A],
      stepIndexes: [0, 1],
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans).toEqual([]);
    expect(skipped).toEqual([
      { runId: RUN_A, reason: "step_not_already_booked", stepIndex: 0 },
      { runId: RUN_A, reason: "step_not_already_booked", stepIndex: 1 }
    ]);
  });

  it("recovers step 4 hours after step 1: per-step idempotency, not per-run", () => {
    const first = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      stepIndexes: [2],
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(first.plans.map((p) => p.step.index)).toEqual([2]);
    const later = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      stepIndexes: [4],
      alreadyRecoveredKeys: new Set([recoveryDedupeKey(RUN_A, 2)]),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(later.plans.map((p) => p.step.index)).toEqual([4]);
    expect(later.skipped).toEqual([]);
  });

  it("plans only the step that has no recovery run yet", () => {
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      alreadyRecoveredKeys: new Set([recoveryDedupeKey(RUN_A, 2)]),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.step.index)).toEqual([4]);
    expect(skipped).toEqual([{ runId: RUN_A, reason: "already_recovered", stepIndex: 2 }]);
  });
});

describe("planSkipIfBookedRecovery: one step per run per apply", () => {
  const runs = [sourceRun(RUN_A, "done")];
  const stepRows = new Map<string, RecoveryStepRow[]>([
    [RUN_A, [stepRow(RUN_A, 2, "already_booked"), stepRow(RUN_A, 4, "already_booked")]]
  ]);

  it("refuses the second step of a run by default, and reports it", () => {
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.step.index)).toEqual([2]);
    expect(skipped).toEqual([{ runId: RUN_A, reason: "multi_step_refused", stepIndex: 4 }]);
  });

  it("plans both steps when the caller opts into multi-step", () => {
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      allowMultiStep: true,
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.step.index)).toEqual([2, 4]);
    expect(skipped).toEqual([]);
  });

  it("refuses the second explicitly selected step too, unless multi-step is allowed", () => {
    const refused = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      stepIndexes: [2, 4],
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(refused.plans.map((p) => p.step.index)).toEqual([2]);
    expect(refused.skipped).toEqual([{ runId: RUN_A, reason: "multi_step_refused", stepIndex: 4 }]);
    const allowed = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      stepIndexes: [2, 4],
      allowMultiStep: true,
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(allowed.plans.map((p) => p.step.index)).toEqual([2, 4]);
    expect(allowed.skipped).toEqual([]);
  });

  it("a step refused for another reason never consumes the one slot", () => {
    // Step 2 already has a recovery run, so step 3 is the first plannable
    // step and step 4 is the refused second one.
    const rows = new Map<string, RecoveryStepRow[]>([
      [
        RUN_A,
        [
          stepRow(RUN_A, 2, "already_booked"),
          stepRow(RUN_A, 3, "already_booked"),
          stepRow(RUN_A, 4, "already_booked")
        ]
      ]
    ]);
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: rows,
      runIds: [RUN_A],
      alreadyRecoveredKeys: new Set([recoveryDedupeKey(RUN_A, 2)]),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.step.index)).toEqual([3]);
    expect(skipped).toEqual([
      { runId: RUN_A, reason: "already_recovered", stepIndex: 2 },
      { runId: RUN_A, reason: "multi_step_refused", stepIndex: 4 }
    ]);
  });

  it("the guard is per run, not per apply: two runs each plan their first step", () => {
    const twoRuns = [
      sourceRun(RUN_A, "done"),
      sourceRun(RUN_B, "done", "+15559876543", "bob@example.com")
    ];
    const twoRows = new Map<string, RecoveryStepRow[]>([
      [RUN_A, [stepRow(RUN_A, 2, "already_booked"), stepRow(RUN_A, 4, "already_booked")]],
      [RUN_B, [stepRow(RUN_B, 1, "already_booked"), stepRow(RUN_B, 3, "already_booked")]]
    ]);
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs: twoRuns,
      stepRowsByRunId: twoRows,
      contacts: ["jane@example.com", "bob@example.com"],
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => [p.originalRunId, p.step.index])).toEqual([
      [RUN_A, 2],
      [RUN_B, 1]
    ]);
    expect(skipped).toEqual([
      { runId: RUN_A, reason: "multi_step_refused", stepIndex: 4 },
      { runId: RUN_B, reason: "multi_step_refused", stepIndex: 3 }
    ]);
  });
});

describe("planSkipIfBookedRecovery: step definition check", () => {
  const runs = [sourceRun(RUN_A, "done")];
  const stepRows = new Map<string, RecoveryStepRow[]>([
    [RUN_A, [stepRow(RUN_A, 2, "already_booked"), stepRow(RUN_A, 4, "already_booked")]]
  ]);

  it("refuses a step whose current type differs from the recorded row, and still plans the rest", () => {
    const edited = CURRENT_STEPS.map((s, i) => (i === 2 ? { ...s, type: "send_email" } : s));
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      alreadyRecoveredKeys: new Set(),
      currentSteps: edited,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.step.index)).toEqual([4]);
    expect(skipped).toEqual([{ runId: RUN_A, reason: "step_definition_changed", stepIndex: 2 }]);
  });

  it("refuses a step the current definition no longer has", () => {
    const shortened = CURRENT_STEPS.slice(0, 3);
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      alreadyRecoveredKeys: new Set(),
      currentSteps: shortened,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.step.index)).toEqual([2]);
    expect(skipped).toEqual([{ runId: RUN_A, reason: "step_definition_changed", stepIndex: 4 }]);
  });

  it("holds a step whose id shifted under the index after a same-type insert above it", () => {
    // A new send_sms step was inserted at index 1 after the skip, so the
    // target step moved to index 3. The type check alone still passes
    // (same type at index 2), so only the live-then id comparison holds it.
    const singleRow = new Map<string, RecoveryStepRow[]>([
      [RUN_A, [stepRow(RUN_A, 2, "already_booked")]]
    ]);
    const shifted = [
      { id: "s0", type: "send_sms" },
      { id: "s_new", type: "send_sms" },
      { id: "s1", type: "send_sms" },
      { id: "s2", type: "send_sms" },
      { id: "s3", type: "send_sms" },
      { id: "s4", type: "send_sms" }
    ];
    const atSkip = new Map<string, { id: string; type: string } | null>([
      [`${RUN_A}:2`, { id: "s2", type: "send_sms" }]
    ]);
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: singleRow,
      runIds: [RUN_A],
      alreadyRecoveredKeys: new Set(),
      currentSteps: shifted,
      stepsAtSkipTime: atSkip,
      stepPreview: PREVIEW
    });
    expect(plans).toEqual([]);
    expect(skipped).toEqual([{ runId: RUN_A, reason: "step_definition_changed", stepIndex: 2 }]);
  });

  it("still plans when an options-only edit leaves the step ids in place", () => {
    // The flow was edited after the skip (skipIfBooked: false), but the
    // edit changed options only: the ids at both indexes are unchanged,
    // so the steps still plan. This guards against holding on updated_at.
    const atSkip = new Map<string, { id: string; type: string } | null>([
      [`${RUN_A}:2`, { id: "s2", type: "send_sms" }],
      [`${RUN_A}:4`, { id: "s4", type: "send_sms" }]
    ]);
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      allowMultiStep: true,
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepsAtSkipTime: atSkip,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.step.index)).toEqual([2, 4]);
    expect(skipped).toEqual([]);
  });

  it("holds a step the definition live then did not have at that index", () => {
    const atSkip = new Map<string, { id: string; type: string } | null>([
      [`${RUN_A}:2`, null],
      [`${RUN_A}:4`, { id: "s4", type: "send_sms" }]
    ]);
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs,
      stepRowsByRunId: stepRows,
      runIds: [RUN_A],
      alreadyRecoveredKeys: new Set(),
      currentSteps: CURRENT_STEPS,
      stepsAtSkipTime: atSkip,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.step.index)).toEqual([4]);
    expect(skipped).toEqual([{ runId: RUN_A, reason: "step_definition_changed", stepIndex: 2 }]);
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
      step: { index: 2, type: "send_sms", preview: "send_sms #2" },
      stepId: "s_first"
    };
    const insert = buildRecoveryRunInsert(plan, original);
    expect(insert.status).toBe("queued");
    expect(insert.current_step).toBe(0);
    expect(insert.attempt_count).toBe(0);
    expect(insert.dedupe_key).toBe(`skipifbooked-recovery:${RUN_A}:2`);
    const vars = insert.context.vars as Record<string, unknown>;
    expect(vars[SKIP_IF_BOOKED_RECOVERY_VAR]).toBe("1");
    expect(vars[SKIP_IF_BOOKED_RECOVERY_STEPS_VAR]).toBe("2");
    expect(vars[SKIP_IF_BOOKED_RECOVERY_FOR_VAR]).toBe(RUN_A);
    expect(vars["__skip_if_booked_recovery_step_ids"]).toBe(JSON.stringify({ 2: "s_first" }));
    expect(vars.__resume_step_id).toBeUndefined();
    expect(vars.__booking_precheck).toBeUndefined();
    expect(vars.__booking_precheck_booked).toBeUndefined();
    expect(vars.lead_phone).toBe("+15551234567");
    const originalVars = original.context.vars as Record<string, unknown>;
    expect(originalVars.__resume_step_id).toBe("s5");
    expect(originalVars[SKIP_IF_BOOKED_RECOVERY_VAR]).toBeUndefined();
  });

  it("builds the context from trigger and vars only, dropping every parked-state key", () => {
    const original = sourceRun(RUN_A, "awaiting_reply", "+15551234567", "jane@example.com", 5);
    const context = original.context as Record<string, unknown>;
    context.waiting_reply = { from: "+15551234567", save_as: "reply", marker: "m1", step_index: 1 };
    context.waiting_call = { to: "+15551234567", step_index: 3 };
    context.drip_slot_at = "2026-11-22T09:00:00.000Z";
    context.approval = { decision: "pending", step_index: 2 };
    context.routing = { step_index: 2, tried: [] };
    context.ts = "2026-11-22T00:00:00.000Z";
    (original.context.vars as Record<string, unknown>)._bypass_quiet_hours = true;
    (original.context.vars as Record<string, unknown>).__resume_step_id = "w_reply";
    const plan = {
      originalRunId: RUN_A,
      businessId: BIZ_ID,
      flowId: FLOW_ID,
      contact: { name: "Jane", phone: "+15551234567", email: "jane@example.com" },
      step: { index: 2, type: "send_sms", preview: "send_sms #2" },
      stepId: "s_first"
    };
    const insert = buildRecoveryRunInsert(plan, original);
    expect(Object.keys(insert.context).sort()).toEqual(["trigger", "vars"]);
    const vars = insert.context.vars as Record<string, unknown>;
    expect(vars._bypass_quiet_hours).toBeUndefined();
    expect(vars.__resume_step_id).toBeUndefined();
    expect(vars.lead_phone).toBe("+15551234567");
    expect((insert.context.trigger as Record<string, unknown>).channel).toBe("sms");
  });

  it("stamps earliest_claim_at when a claim time is given, and omits it otherwise", () => {
    const original = sourceRun(RUN_A, "done");
    const plan = {
      originalRunId: RUN_A,
      businessId: BIZ_ID,
      flowId: FLOW_ID,
      contact: { name: "Jane", phone: "+15551234567", email: "jane@example.com" },
      step: { index: 2, type: "send_sms", preview: "send_sms #2" },
      stepId: "s_first"
    };
    expect(buildRecoveryRunInsert(plan, original).earliest_claim_at).toBeUndefined();
    expect(
      buildRecoveryRunInsert(plan, original, { earliestClaimAt: "2026-11-27T16:00:00.000Z" })
        .earliest_claim_at
    ).toBe("2026-11-27T16:00:00.000Z");
  });

  it("builds a traceable dedupe key per original run and step index", () => {
    expect(recoveryDedupeKey(RUN_A, 2)).toBe(`skipifbooked-recovery:${RUN_A}:2`);
    expect(recoveryDedupeKey(RUN_A, 4)).toBe(`skipifbooked-recovery:${RUN_A}:4`);
    expect(recoveryDedupeKey(RUN_A, 2)).not.toBe(recoveryDedupeKey(RUN_A, 4));
  });

  it("creates vars when the original context has none", () => {
    const original = { ...sourceRun(RUN_A, "done"), context: {} };
    const insert = buildRecoveryRunInsert(
      {
        originalRunId: RUN_A,
        businessId: BIZ_ID,
        flowId: FLOW_ID,
        contact: { name: "", phone: "", email: "" },
        step: { index: 0, type: "send_sms", preview: "send_sms #0" },
        stepId: "s_first"
      },
      original
    );
    expect((insert.context.vars as Record<string, unknown>)[SKIP_IF_BOOKED_RECOVERY_VAR]).toBe("1");
    expect((insert.context.vars as Record<string, unknown>)[SKIP_IF_BOOKED_RECOVERY_STEPS_VAR]).toBe("0");
    expect((insert.context.vars as Record<string, unknown>).__skip_if_booked_recovery_step_ids).toBe(
      JSON.stringify({ 0: "s_first" })
    );
  });

  it("starts from an empty context when the original run carries none", () => {
    const original = { ...sourceRun(RUN_A, "done"), context: null as unknown as Record<string, unknown> };
    const insert = buildRecoveryRunInsert(
      {
        originalRunId: RUN_A,
        businessId: BIZ_ID,
        flowId: FLOW_ID,
        contact: { name: "", phone: "", email: "" },
        step: { index: 0, type: "send_sms", preview: "send_sms #0" },
        stepId: "s_first"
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

// Round 3 (NCPO review of #2310): the recovery script printed
// businesses.phone as the "sender number for recovered sends", a number the
// worker never sends from. These tests fail on the round-2 code: the shared
// resolver does not exist there, and the old display read businesses.phone.
describe("resolveSmsSender", () => {
  it("returns the tenant Telnyx number, never businesses.phone", () => {
    // BA Fitness: businesses.phone is the gym's main line; the tenant
    // Telnyx number is what replayed SMS actually send from.
    const resolved = resolveSmsSender({
      tenantFromE164: "+15550002222",
      envFromE164: "+15550003333"
    });
    expect(resolved.from).toBe("+15550002222");
    expect(resolved.source).toBe("tenant_settings");
  });

  it("falls back to the platform env number when the tenant has none", () => {
    expect(
      resolveSmsSender({ tenantFromE164: null, envFromE164: "+15550003333" })
    ).toEqual({ from: "+15550003333", source: "env_fallback" });
    expect(resolveSmsSender({ tenantFromE164: "", envFromE164: "+15550003333" })).toEqual({
      from: "+15550003333",
      source: "env_fallback"
    });
  });

  it("reports none when neither the tenant nor the env has a number", () => {
    expect(resolveSmsSender({ tenantFromE164: null, envFromE164: null })).toEqual({
      from: null,
      source: "none"
    });
    expect(resolveSmsSender({ tenantFromE164: "", envFromE164: "" })).toEqual({
      from: null,
      source: "none"
    });
  });
});

describe("describeSmsSender", () => {
  it("names the number and where it came from", () => {
    expect(
      describeSmsSender({ from: "+15550002222", source: "tenant_settings" })
    ).toBe(
      "Sender number for recovered sends: +15550002222 (from tenant Telnyx settings (business_telnyx_settings.telnyx_sms_from_e164))"
    );
    expect(describeSmsSender({ from: "+15550003333", source: "env_fallback" })).toBe(
      "Sender number for recovered sends: +15550003333 (from platform env fallback (TELNYX_SMS_FROM_E164))"
    );
  });

  it("warns loudly when no sender exists", () => {
    const line = describeSmsSender({ from: null, source: "none" });
    expect(line.startsWith("WARNING:")).toBe(true);
    expect(line).toContain("business_telnyx_settings.telnyx_sms_from_e164");
    expect(line).toContain("TELNYX_SMS_FROM_E164");
  });
});

describe("resolveTenantMailboxAddress", () => {
  const businessId = "11111111-2222-3333-4444-555555555555";

  it("uses the stored local part, domain, and business name", () => {
    expect(
      resolveTenantMailboxAddress({
        localPart: "coach",
        businessId,
        businessName: "BA Fitness",
        domain: "newcoworker.com"
      })
    ).toEqual({
      from: "BA Fitness <coach@newcoworker.com>",
      address: "coach@newcoworker.com",
      source: "tenant_mailbox"
    });
  });

  it("defaults the local part to the business UUID when no mailbox row exists", () => {
    const resolved = resolveTenantMailboxAddress({
      localPart: null,
      businessId,
      businessName: "BA Fitness",
      domain: "newcoworker.com"
    });
    expect(resolved.address).toBe("11111111-2222-3333-4444-555555555555@newcoworker.com");
    expect(resolved.source).toBe("default");
  });

  it("defaults the domain and drops the display name when absent", () => {
    expect(
      resolveTenantMailboxAddress({ localPart: "coach", businessId, domain: "" })
    ).toEqual({
      from: "coach@newcoworker.com",
      address: "coach@newcoworker.com",
      source: "tenant_mailbox"
    });
    expect(resolveTenantMailboxAddress({ localPart: "coach", businessId })).toEqual({
      from: "coach@newcoworker.com",
      address: "coach@newcoworker.com",
      source: "tenant_mailbox"
    });
  });
});

describe("describeTenantMailbox", () => {
  it("names the address and its source", () => {
    expect(
      describeTenantMailbox({
        from: "BA Fitness <coach@newcoworker.com>",
        address: "coach@newcoworker.com",
        source: "tenant_mailbox"
      })
    ).toBe(
      "Email from-address for recovered sends: BA Fitness <coach@newcoworker.com> (from tenant mailbox (tenant_mailboxes.local_part))"
    );
    expect(
      describeTenantMailbox({
        from: "11111111-2222-3333-4444-555555555555@newcoworker.com",
        address: "11111111-2222-3333-4444-555555555555@newcoworker.com",
        source: "default"
      })
    ).toContain("default (business UUID; the worker creates the mailbox row on first send)");
  });
});

// Round 4 (NCPO review of #2310): the planner never checked whether a
// recovered step sits on the active branch path, the skipped-step query
// pulled every skipped row with no pagination, the opt-out pre-screen
// ignored returned errors, and an email step with fromConnectionId printed
// the tenant mailbox instead of the owner connection. These tests fail on
// the round-3 code (7fc6ce16).
describe("planSkipIfBookedRecovery branch arms", () => {
  const BRANCH_STEPS = [
    { id: "s_greet", type: "send_sms" },
    { id: "w_reply", type: "wait_for_reply" },
    { id: "b_reply", type: "branch" },
    { id: "s_yes", type: "send_sms", branchPath: [{ branchStepId: "b_reply", armId: "yes" }] },
    { id: "s_else", type: "send_sms", branchPath: [{ branchStepId: "b_reply", armId: "else" }] },
    { id: "s_close", type: "send_sms" }
  ];

  function branchRun(vars: Record<string, unknown>): RecoverySourceRun {
    return {
      id: RUN_A,
      flow_id: FLOW_ID,
      business_id: BIZ_ID,
      status: "done",
      current_step: 6,
      context: {
        vars: {
          lead_name: "Jane",
          lead_phone: "+15551234567",
          lead_email: "jane@example.com",
          ...vars
        },
        trigger: { channel: "sms", from: "+15551234567" }
      }
    };
  }

  const branchRows = new Map<string, RecoveryStepRow[]>([[RUN_A, [stepRow(RUN_A, 3, "already_booked")]]]);

  function planBranch(vars: Record<string, unknown>) {
    return planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs: [branchRun(vars)],
      stepRowsByRunId: branchRows,
      runIds: [RUN_A],
      alreadyRecoveredKeys: new Set(),
      currentSteps: BRANCH_STEPS,
      stepPreview: PREVIEW
    });
  }

  it("plans an arm step whose branch choice matches the original vars", () => {
    const { plans, skipped } = planBranch({ __branch_b_reply: "yes" });
    expect(plans.map((p) => p.step.index)).toEqual([3]);
    expect(skipped).toEqual([]);
  });

  it("skips an arm step whose branch choice is missing, without consuming anything", () => {
    const { plans, skipped } = planBranch({});
    expect(plans).toEqual([]);
    expect(skipped).toEqual([{ runId: RUN_A, reason: "step_off_active_path", stepIndex: 3 }]);
  });

  it("skips an arm step whose branch choice names another arm", () => {
    const { plans, skipped } = planBranch({ __branch_b_reply: "else" });
    expect(plans).toEqual([]);
    expect(skipped).toEqual([{ runId: RUN_A, reason: "step_off_active_path", stepIndex: 3 }]);
  });

  it("skips an arm step when the original run carries no vars at all", () => {
    const noVars = branchRun({});
    noVars.context = {};
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs: [noVars],
      stepRowsByRunId: branchRows,
      runIds: [RUN_A],
      alreadyRecoveredKeys: new Set(),
      currentSteps: BRANCH_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans).toEqual([]);
    expect(skipped).toEqual([{ runId: RUN_A, reason: "step_off_active_path", stepIndex: 3 }]);
  });

  it("plans a trunk step with no branch choice recorded", () => {
    const trunkRows = new Map<string, RecoveryStepRow[]>([[RUN_A, [stepRow(RUN_A, 0, "already_booked")]]]);
    const { plans, skipped } = planSkipIfBookedRecovery({
      flowId: FLOW_ID,
      runs: [branchRun({})],
      stepRowsByRunId: trunkRows,
      runIds: [RUN_A],
      alreadyRecoveredKeys: new Set(),
      currentSteps: BRANCH_STEPS,
      stepPreview: PREVIEW
    });
    expect(plans.map((p) => p.step.index)).toEqual([0]);
    expect(skipped).toEqual([]);
  });
});

/** Minimal thenable stand-in for a supabase-js query builder. */
type FakeQueryResult = { data: unknown; error: { message: string } | null };

class FakeQuery {
  calls: Array<[string, ...unknown[]]> = [];
  constructor(private respond: (q: FakeQuery) => FakeQueryResult) {}
  select(cols: string): this {
    this.calls.push(["select", cols]);
    return this;
  }
  in(col: string, vals: unknown): this {
    this.calls.push(["in", col, vals]);
    return this;
  }
  eq(col: string, val: unknown): this {
    this.calls.push(["eq", col, val]);
    return this;
  }
  ilike(col: string, val: unknown): this {
    this.calls.push(["ilike", col, val]);
    return this;
  }
  gt(col: string, val: unknown): this {
    this.calls.push(["gt", col, val]);
    return this;
  }
  is(col: string, val: unknown): this {
    this.calls.push(["is", col, val]);
    return this;
  }
  or(cond: string): this {
    this.calls.push(["or", cond]);
    return this;
  }
  limit(n: number): this {
    this.calls.push(["limit", n]);
    return this;
  }
  range(from: number, to: number): this {
    this.calls.push(["range", from, to]);
    return this;
  }
  order(col: string): this {
    this.calls.push(["order", col]);
    return this;
  }
  async maybeSingle(): Promise<FakeQueryResult> {
    const res = this.respond(this);
    const data = Array.isArray(res.data) ? (res.data[0] ?? null) : res.data;
    return { data, error: res.error };
  }
  then(onF: (v: FakeQueryResult) => unknown, onR?: (e: unknown) => unknown): Promise<unknown> {
    return Promise.resolve(this.respond(this)).then(onF, onR);
  }
}

function stubDb(opts: {
  query?: (table: string, q: FakeQuery) => FakeQueryResult;
  rpc?: (name: string, params: Record<string, unknown>) => FakeQueryResult;
}): { client: SupabaseClient; queries: FakeQuery[] } {
  const queries: FakeQuery[] = [];
  const client = {
    from: (table: string) => ({
      select: (cols: string) => {
        const q = new FakeQuery((qq) =>
          opts.query ? opts.query(table, qq) : { data: [], error: null }
        );
        queries.push(q);
        return q.select(cols);
      }
    }),
    rpc: async (name: string, params: Record<string, unknown>) =>
      opts.rpc ? opts.rpc(name, params) : { data: null, error: null }
  };
  return { client: client as unknown as SupabaseClient, queries };
}

/** Rows for one .range() page, generated from the requested window. */
function pagedRows(total: number) {
  return (_table: string, q: FakeQuery): FakeQueryResult => {
    const rangeCall = q.calls.find((c) => c[0] === "range");
    const from = (rangeCall?.[1] as number) ?? 0;
    const to = (rangeCall?.[2] as number) ?? from;
    const count = Math.max(0, Math.min(total - from, to - from + 1));
    const rows = Array.from({ length: count }, (_, i) => ({
      run_id: "run-1",
      step_index: from + i,
      step_type: "send_sms",
      status: "skipped",
      result: { skipped: "already_booked" }
    }));
    return { data: rows, error: null };
  };
}

/** Rows for a boundary test: 2 runs x 600 steps, served in a fixed total
 * order only when the query carries the deterministic .order() calls.
 * Without them the stub rotates each page (the way an unordered Postgres
 * scan can), so pages overlap and rows go missing. */
function boundaryPagedRows() {
  const dataset: Array<Record<string, unknown>> = [];
  for (let step = 0; step < 600; step++) {
    for (const run of ["run-1", "run-2"]) {
      dataset.push({
        run_id: run,
        step_index: step,
        id: `id-${run}-${step}`,
        step_type: "send_sms",
        status: "skipped",
        result: { skipped: "already_booked" }
      });
    }
  }
  const sorted = [...dataset].sort((a, b) => {
    if (a.run_id !== b.run_id) return (a.run_id as string) < (b.run_id as string) ? -1 : 1;
    return (a.step_index as number) - (b.step_index as number);
  });
  return (_table: string, q: FakeQuery): FakeQueryResult => {
    const rangeCall = q.calls.find((c) => c[0] === "range");
    const from = (rangeCall?.[1] as number) ?? 0;
    const to = (rangeCall?.[2] as number) ?? from;
    const orderCalls = q.calls.filter((c) => c[0] === "order").map((c) => c[1]);
    const ordered =
      orderCalls.length === 3 &&
      orderCalls[0] === "run_id" &&
      orderCalls[1] === "step_index" &&
      orderCalls[2] === "id";
    if (ordered) return { data: sorted.slice(from, to + 1), error: null };
    const pageIndex = Math.floor(from / RECOVERY_STEP_ROWS_PAGE_SIZE);
    const shift = pageIndex * 251;
    const rotated = [...dataset.slice(shift), ...dataset.slice(0, shift)];
    return { data: rotated.slice(from, to + 1), error: null };
  };
}

describe("fetchAlreadyBookedStepRows", () => {
  it("filters server-side to already_booked rows only", async () => {
    const { client, queries } = stubDb({ query: pagedRows(2) });
    const { rows, capped } = await fetchAlreadyBookedStepRows(client, ["run-1", "run-2"]);
    expect(capped).toBe(false);
    expect(rows).toHaveLength(2);
    expect(queries).toHaveLength(1);
    const eqCalls = queries[0].calls.filter((c) => c[0] === "eq");
    expect(eqCalls).toContainEqual(["eq", "status", "skipped"]);
    expect(eqCalls).toContainEqual(["eq", "result->>skipped", "already_booked"]);
    const inCall = queries[0].calls.find((c) => c[0] === "in");
    expect(inCall).toEqual(["in", "run_id", ["run-1", "run-2"]]);
  });

  it("pages through every row instead of truncating at the PostgREST cap", async () => {
    const { client, queries } = stubDb({ query: pagedRows(2003) });
    const { rows, capped } = await fetchAlreadyBookedStepRows(client, ["run-1"]);
    expect(capped).toBe(false);
    expect(rows).toHaveLength(2003);
    const ranges = queries.flatMap((q) => q.calls).filter((c) => c[0] === "range");
    expect(ranges).toEqual([
      ["range", 0, RECOVERY_STEP_ROWS_PAGE_SIZE - 1],
      ["range", RECOVERY_STEP_ROWS_PAGE_SIZE, 2 * RECOVERY_STEP_ROWS_PAGE_SIZE - 1],
      ["range", 2 * RECOVERY_STEP_ROWS_PAGE_SIZE, 3 * RECOVERY_STEP_ROWS_PAGE_SIZE - 1]
    ]);
  });

  it("batches the run_id list so the .in() URL stays short", async () => {
    const runIds = Array.from({ length: 250 }, (_, i) => `run-${i}`);
    const { client, queries } = stubDb({ query: pagedRows(0) });
    const { rows, capped } = await fetchAlreadyBookedStepRows(client, runIds);
    expect(capped).toBe(false);
    expect(rows).toHaveLength(0);
    expect(queries).toHaveLength(3);
    const sizes = queries.map((q) => {
      const inCall = q.calls.find((c) => c[0] === "in");
      return (inCall?.[2] as unknown[]).length;
    });
    expect(sizes).toEqual([
      RECOVERY_STEP_RUN_BATCH_SIZE,
      RECOVERY_STEP_RUN_BATCH_SIZE,
      250 - 2 * RECOVERY_STEP_RUN_BATCH_SIZE
    ]);
  });

  it("reports capped when the row cap is hit instead of silently stopping", async () => {
    const { client, queries } = stubDb({ query: pagedRows(999999) });
    const { rows, capped } = await fetchAlreadyBookedStepRows(client, ["run-1"]);
    expect(capped).toBe(true);
    expect(rows).toHaveLength(RECOVERY_STEP_ROWS_CAP);
    expect(
      queries.flatMap((q) => q.calls).filter((c) => c[0] === "range")
    ).toHaveLength(RECOVERY_STEP_ROWS_CAP / RECOVERY_STEP_ROWS_PAGE_SIZE);
  });

  it("throws when the step read fails", async () => {
    const { client } = stubDb({
      query: () => ({ data: null, error: { message: "boom" } })
    });
    await expect(fetchAlreadyBookedStepRows(client, ["run-1"])).rejects.toThrow(
      "Step read failed: boom"
    );
  });

  it("orders the paged read deterministically by run_id, step_index, id", async () => {
    const { client, queries } = stubDb({ query: pagedRows(2) });
    await fetchAlreadyBookedStepRows(client, ["run-1"]);
    const orderCalls = queries.flatMap((q) => q.calls).filter((c) => c[0] === "order");
    expect(orderCalls).toEqual([
      ["order", "run_id"],
      ["order", "step_index"],
      ["order", "id"]
    ]);
  });

  it("returns every row exactly once when pages straddle a boundary", async () => {
    const { client } = stubDb({ query: boundaryPagedRows() });
    const { rows, capped } = await fetchAlreadyBookedStepRows(client, ["run-1", "run-2"]);
    expect(capped).toBe(false);
    expect(rows).toHaveLength(1200);
    const keys = rows.map((r) => `${r.run_id}:${r.step_index}`);
    expect(new Set(keys).size).toBe(1200);
    const expected: string[] = [];
    for (const run of ["run-1", "run-2"]) {
      for (let step = 0; step < 600; step++) expected.push(`${run}:${step}`);
    }
    expect(keys).toEqual(expected);
  });
});

describe("isPreSendDeferReason", () => {
  it("allows the exact pre-send defer reasons", () => {
    expect(isPreSendDeferReason("flow_time_window")).toBe(true);
    expect(isPreSendDeferReason("sms_quiet_hours")).toBe(true);
    expect(isPreSendDeferReason("call_window")).toBe(true);
  });

  it("allows the voice-budget and carrier-capacity reasons with their parenthetical detail", () => {
    expect(isPreSendDeferReason("voice budget (blocked)")).toBe(true);
    expect(isPreSendDeferReason("voice budget (monthly cap)")).toBe(true);
    expect(isPreSendDeferReason("carrier capacity (retry 1)")).toBe(true);
    expect(isPreSendDeferReason("carrier capacity (retry 3)")).toBe(true);
  });

  it("rejects sms_quiet_hours_emailed: the email went out", () => {
    expect(isPreSendDeferReason("sms_quiet_hours_emailed")).toBe(false);
  });

  it("rejects the follow_up_cadence post-send defer reasons", () => {
    expect(isPreSendDeferReason("quiet")).toBe(false);
    expect(isPreSendDeferReason("gap")).toBe(false);
    expect(isPreSendDeferReason("next_touch")).toBe(false);
    expect(isPreSendDeferReason("paused")).toBe(false);
    expect(isPreSendDeferReason("burst")).toBe(false);
  });

  it("rejects every other defer reason and a missing reason", () => {
    expect(isPreSendDeferReason("sleep")).toBe(false);
    expect(isPreSendDeferReason("waiting for the call's captured details to land")).toBe(false);
    expect(isPreSendDeferReason("warm call dial_failed (retry 1)")).toBe(false);
    expect(isPreSendDeferReason("call_summary_pending")).toBe(false);
    expect(isPreSendDeferReason("HomeLight contact details are not in yet.")).toBe(false);
    expect(isPreSendDeferReason(undefined)).toBe(false);
    expect(isPreSendDeferReason(null)).toBe(false);
    expect(isPreSendDeferReason(42)).toBe(false);
  });
});

describe("splitValidRunIds", () => {
  it("passes well-formed uuids through and reports the rest as invalid", () => {
    const valid = "33333333-3333-4333-8333-333333333333";
    const { valid: kept, invalid } = splitValidRunIds([valid, "not-a-uuid", "123", "", valid.toUpperCase()]);
    expect(kept).toEqual([valid, valid.toUpperCase()]);
    expect(invalid).toEqual(["not-a-uuid", "123", ""]);
  });

  it("keeps an empty list empty", () => {
    expect(splitValidRunIds([])).toEqual({ valid: [], invalid: [] });
  });
});

describe("fetchDefinitionLiveAt", () => {
  const OLD_DEF = { version: 1, steps: [{ id: "s_old", type: "send_sms" }] };
  const NEW_DEF = { version: 1, steps: [{ id: "s_new", type: "send_sms" }] };

  it("returns the earliest version replaced after the skip time", async () => {
    const { client, queries } = stubDb({
      query: () => ({ data: [{ definition: NEW_DEF }], error: null })
    });
    const def = await fetchDefinitionLiveAt(client, BIZ_ID, FLOW_ID, "2026-11-23T10:00:00.000Z");
    expect(def).toEqual(NEW_DEF);
    expect(queries).toHaveLength(1);
    const calls = queries[0].calls;
    expect(calls).toContainEqual(["eq", "business_id", BIZ_ID]);
    expect(calls).toContainEqual(["eq", "flow_id", FLOW_ID]);
    expect(calls).toContainEqual(["gt", "replaced_at", "2026-11-23T10:00:00.000Z"]);
    expect(calls).toContainEqual(["limit", 1]);
  });

  it("returns null when no version follows the skip time", async () => {
    const { client } = stubDb({ query: () => ({ data: [], error: null }) });
    await expect(fetchDefinitionLiveAt(client, BIZ_ID, FLOW_ID, "2026-11-23T10:00:00.000Z")).resolves.toBeNull();
  });

  it("throws when the version read fails", async () => {
    const { client } = stubDb({ query: () => ({ data: null, error: { message: "boom" } }) });
    await expect(
      fetchDefinitionLiveAt(client, BIZ_ID, FLOW_ID, "2026-11-23T10:00:00.000Z")
    ).rejects.toThrow("Definition version read failed: boom");
  });
});

describe("buildStepsAtSkipTime", () => {
  it("maps each skip row to the step the definition live then carried at its index", async () => {
    // The flow was edited after the skip: a new send_sms step inserted at
    // index 1, so the target moved from index 2 to index 3. The version
    // row holds the pre-edit definition, so the map reports the target id.
    const preEdit = {
      version: 1,
      steps: [
        { id: "s0", type: "send_sms" },
        { id: "s1", type: "send_sms" },
        { id: "s2", type: "send_sms" },
        { id: "s3", type: "send_sms" },
        { id: "s4", type: "send_sms" }
      ]
    };
    const { client } = stubDb({
      query: () => ({ data: [{ definition: preEdit }], error: null })
    });
    const rows: RecoveryStepRow[] = [
      { ...stepRow(RUN_A, 2, "already_booked"), created_at: "2026-11-23T10:00:00.000Z" }
    ];
    const map = await buildStepsAtSkipTime(client, BIZ_ID, FLOW_ID, rows, CURRENT_STEPS);
    expect(map.get(`${RUN_A}:2`)).toEqual({ id: "s2", type: "send_sms" });
  });

  it("falls back to the current definition when no version follows the skip", async () => {
    const { client } = stubDb({ query: () => ({ data: [], error: null }) });
    const rows: RecoveryStepRow[] = [
      { ...stepRow(RUN_A, 2, "already_booked"), created_at: "2026-11-23T10:00:00.000Z" }
    ];
    const map = await buildStepsAtSkipTime(client, BIZ_ID, FLOW_ID, rows, CURRENT_STEPS);
    expect(map.get(`${RUN_A}:2`)).toEqual({ id: "s2", type: "send_sms" });
  });

  it("reports null when the live-then definition had no step at the index, and skips rows with no time", async () => {
    const short = {
      version: 1,
      steps: [{ id: "s0", type: "send_sms" }]
    };
    const { client } = stubDb({
      query: () => ({ data: [{ definition: short }], error: null })
    });
    const rows: RecoveryStepRow[] = [
      { ...stepRow(RUN_A, 2, "already_booked"), created_at: "2026-11-23T10:00:00.000Z" },
      stepRow(RUN_A, 4, "already_booked")
    ];
    const map = await buildStepsAtSkipTime(client, BIZ_ID, FLOW_ID, rows, CURRENT_STEPS);
    expect(map.get(`${RUN_A}:2`)).toBeNull();
    expect(map.has(`${RUN_A}:4`)).toBe(false);
  });
});

describe("screenRecoveryPlan", () => {
  const SMS_PLAN: RecoveryPlan = {
    originalRunId: RUN_A,
    businessId: BIZ_ID,
    flowId: FLOW_ID,
    contact: { name: "Jane", phone: "+15551234567", email: "" },
    step: { index: 0, type: "send_sms", preview: "send_sms #0" },
    stepId: "s0"
  };
  const EMAIL_PLAN: RecoveryPlan = {
    ...SMS_PLAN,
    contact: { name: "Jane", phone: "", email: "jane@example.com" },
    step: { index: 1, type: "send_email", preview: "send_email #1" },
    stepId: "s1"
  };

  it("holds the plan when the opt-out RPC returns an error", async () => {
    const { client } = stubDb({
      rpc: () => ({ data: null, error: { message: "rpc boom" } }),
      query: () => ({ data: [], error: null })
    });
    const blocked = await screenRecoveryPlan(client, BIZ_ID, SMS_PLAN);
    expect(blocked).toEqual([
      "SMS opt-out check failed (rpc boom); held, worker will fail closed at send"
    ]);
  });

  it("holds the plan when the phone contacts read returns an error", async () => {
    const { client } = stubDb({
      rpc: () => ({ data: false, error: null }),
      query: () => ({ data: null, error: { message: "contacts boom" } })
    });
    const blocked = await screenRecoveryPlan(client, BIZ_ID, SMS_PLAN);
    expect(blocked).toEqual([
      "Contact lookup failed (contacts boom); held, worker will fail closed at send"
    ]);
  });

  it("holds the plan when the email contacts read returns an error", async () => {
    const { client } = stubDb({
      query: () => ({ data: null, error: { message: "contacts boom" } })
    });
    const blocked = await screenRecoveryPlan(client, BIZ_ID, EMAIL_PLAN);
    expect(blocked).toEqual([
      "Contact lookup failed (contacts boom); held, worker will fail closed at send"
    ]);
  });

  it("still flags a real opt-out and a DNC flag, and passes a clean contact", async () => {
    const optedOut = stubDb({
      rpc: () => ({ data: true, error: null }),
      query: () => ({ data: [], error: null })
    });
    expect(await screenRecoveryPlan(optedOut.client, BIZ_ID, SMS_PLAN)).toEqual([
      "SMS opted out (STOP or owner spam)"
    ]);
    const dnc = stubDb({
      rpc: () => ({ data: false, error: null }),
      query: () => ({
        data: [{ do_not_contact: true, marketing_unsubscribed_at: null, phone_unreachable_at: null }],
        error: null
      })
    });
    expect(await screenRecoveryPlan(dnc.client, BIZ_ID, SMS_PLAN)).toEqual([
      "do not contact flag is set"
    ]);
    const clean = stubDb({
      rpc: () => ({ data: false, error: null }),
      query: () => ({ data: [], error: null })
    });
    expect(await screenRecoveryPlan(clean.client, BIZ_ID, SMS_PLAN)).toEqual([]);
  });
});

describe("parsePacingArgs", () => {
  it("returns empty when neither flag is given", () => {
    expect(parsePacingArgs([])).toEqual({});
    expect(parsePacingArgs(["--flow-id", "x", "--apply"])).toEqual({});
  });

  it("parses --not-before as an ISO date and --spread-minutes as a number", () => {
    expect(parsePacingArgs(["--not-before", "2026-11-27T16:00:00.000Z"])).toEqual({
      notBeforeMs: Date.parse("2026-11-27T16:00:00.000Z")
    });
    expect(parsePacingArgs(["--spread-minutes", "30"])).toEqual({ spreadMinutes: 30 });
    expect(
      parsePacingArgs(["--not-before", "2026-11-27T16:00:00.000Z", "--spread-minutes", "30"])
    ).toEqual({
      notBeforeMs: Date.parse("2026-11-27T16:00:00.000Z"),
      spreadMinutes: 30
    });
  });

  it("refuses a bad --not-before and a bad --spread-minutes with exit 2", () => {
    expect(() => parsePacingArgs(["--not-before", "next friday"])).toThrow(
      '--not-before must be an ISO date, got "next friday".'
    );
    expect(() => parsePacingArgs(["--spread-minutes", "-5"])).toThrow(
      '--spread-minutes must be a non-negative number, got "-5".'
    );
    expect(() => parsePacingArgs(["--spread-minutes", "soon"])).toThrow(
      '--spread-minutes must be a non-negative number, got "soon".'
    );
    try {
      parsePacingArgs(["--not-before", "junk"]);
      expect.unreachable();
    } catch (e) {
      expect((e as { code?: number }).code).toBe(2);
    }
  });
});

describe("parseAllowDuplicateFor", () => {
  it("returns an empty set when no flag is given", () => {
    expect(parseAllowDuplicateFor([])).toEqual(new Set());
    expect(parseAllowDuplicateFor(["--flow-id", "x", "--apply"])).toEqual(new Set());
  });

  it("parses repeatable --allow-duplicate-for <runId>:<stepIndex> values", () => {
    expect(
      parseAllowDuplicateFor([
        "--allow-duplicate-for",
        `${RUN_A}:4`,
        "--allow-duplicate-for",
        `${RUN_A}:7`
      ])
    ).toEqual(new Set([`${RUN_A}:4`, `${RUN_A}:7`]));
  });

  it("refuses a malformed value with exit 2", () => {
    expect(() => parseAllowDuplicateFor(["--allow-duplicate-for", "no-colon"])).toThrow(
      '--allow-duplicate-for must be <runId>:<stepIndex>, got "no-colon".'
    );
    expect(() => parseAllowDuplicateFor(["--allow-duplicate-for", ":4"])).toThrow(
      '--allow-duplicate-for must be <runId>:<stepIndex>, got ":4".'
    );
    expect(() => parseAllowDuplicateFor(["--allow-duplicate-for", `${RUN_A}:soon`])).toThrow(
      `--allow-duplicate-for must be <runId>:<stepIndex>, got "${RUN_A}:soon".`
    );
    try {
      parseAllowDuplicateFor(["--allow-duplicate-for", "junk"]);
      expect.unreachable();
    } catch (e) {
      expect((e as { code?: number }).code).toBe(2);
    }
  });
});

describe("recoveryClaimTimes", () => {
  const NOW = Date.parse("2026-11-23T17:00:00.000Z");
  const NOT_BEFORE = Date.parse("2026-11-27T16:00:00.000Z");

  it("returns nulls when nothing is paced, and empty for zero plans", () => {
    expect(recoveryClaimTimes(3, { nowMs: NOW })).toEqual([null, null, null]);
    expect(recoveryClaimTimes(0, { nowMs: NOW, notBeforeMs: NOT_BEFORE })).toEqual([]);
  });

  it("stamps every run at --not-before when it is in the future", () => {
    expect(recoveryClaimTimes(2, { nowMs: NOW, notBeforeMs: NOT_BEFORE })).toEqual([
      "2026-11-27T16:00:00.000Z",
      "2026-11-27T16:00:00.000Z"
    ]);
  });

  it("treats a past --not-before as now", () => {
    expect(
      recoveryClaimTimes(1, { nowMs: NOW, notBeforeMs: Date.parse("2026-11-23T16:00:00.000Z") })
    ).toEqual(["2026-11-23T17:00:00.000Z"]);
  });

  it("spreads evenly from now across --spread-minutes", () => {
    expect(recoveryClaimTimes(3, { nowMs: NOW, spreadMinutes: 30 })).toEqual([
      "2026-11-23T17:00:00.000Z",
      "2026-11-23T17:15:00.000Z",
      "2026-11-23T17:30:00.000Z"
    ]);
  });

  it("spreads from --not-before when both flags are given, and a single plan takes the base", () => {
    expect(
      recoveryClaimTimes(3, { nowMs: NOW, notBeforeMs: NOT_BEFORE, spreadMinutes: 30 })
    ).toEqual([
      "2026-11-27T16:00:00.000Z",
      "2026-11-27T16:15:00.000Z",
      "2026-11-27T16:30:00.000Z"
    ]);
    expect(recoveryClaimTimes(1, { nowMs: NOW, spreadMinutes: 30 })).toEqual([
      "2026-11-23T17:00:00.000Z"
    ]);
  });
});

describe("fetchInboundReplyAt", () => {
  const PHONE = "+15551234567";
  const SINCE = "2026-11-23T10:00:00.000Z";

  function replyDb(opts: {
    contacts?: unknown[] | { message: string };
    inbound?: unknown[] | { message: string };
    onQuery?: (table: string) => void;
  }): { client: SupabaseClient; queries: FakeQuery[] } {
    return stubDb({
      query: (table, _q) => {
        opts.onQuery?.(table);
        if (table === "contacts") {
          if (opts.contacts && !Array.isArray(opts.contacts)) {
            return { data: null, error: { message: opts.contacts.message } };
          }
          return { data: (opts.contacts as unknown[] | undefined) ?? [], error: null };
        }
        if (table === "sms_inbound_jobs") {
          if (opts.inbound && !Array.isArray(opts.inbound)) {
            return { data: null, error: { message: opts.inbound.message } };
          }
          return { data: (opts.inbound as unknown[] | undefined) ?? [], error: null };
        }
        return { data: [], error: null };
      }
    });
  }

  it("returns the latest reply after the run started, checking the alias numbers too", async () => {
    let inboundNumbers: unknown = null;
    const stub = stubDb({
      query: (table, q) => {
        if (table === "contacts") {
          return {
            data: [{ customer_e164: PHONE, alias_e164s: ["+15550001111"] }],
            error: null
          };
        }
        if (table === "sms_inbound_jobs") {
          const inCall = q.calls.find((c) => c[0] === "in");
          inboundNumbers = inCall?.[2];
          return { data: [{ created_at: "2026-11-23T12:00:00.000Z" }], error: null };
        }
        return { data: [], error: null };
      }
    });
    expect(await fetchInboundReplyAt(stub.client, BIZ_ID, PHONE, SINCE)).toBe(
      "2026-11-23T12:00:00.000Z"
    );
    expect(inboundNumbers).toEqual([PHONE, "+15550001111"]);
  });

  it("returns null when the contact never replied, and checks just the phone with no contact row", async () => {
    const { client, queries } = replyDb({ contacts: [], inbound: [] });
    expect(await fetchInboundReplyAt(client, BIZ_ID, PHONE, SINCE)).toBeNull();
    const inboundQuery = queries.find((q) =>
      q.calls.some((c) => c[0] === "in" && c[1] === "customer_e164")
    );
    expect(inboundQuery).toBeDefined();
    expect(
      (inboundQuery?.calls.find((c) => c[0] === "in")?.[2] as unknown[]) ?? []
    ).toEqual([PHONE]);
  });

  it("throws when either read fails, so the caller holds fail-closed", async () => {
    const contactsBoom = replyDb({ contacts: { message: "contacts boom" }, inbound: [] });
    await expect(fetchInboundReplyAt(contactsBoom.client, BIZ_ID, PHONE, SINCE)).rejects.toThrow(
      "Contact number read failed: contacts boom"
    );
    const inboundBoom = replyDb({ contacts: [], inbound: { message: "inbound boom" } });
    await expect(fetchInboundReplyAt(inboundBoom.client, BIZ_ID, PHONE, SINCE)).rejects.toThrow(
      "Inbound reply read failed: inbound boom"
    );
  });
});

describe("fetchInboundEmailAt", () => {
  const EMAIL = "jane@example.com";
  const SINCE = "2026-11-23T10:00:00.000Z";

  function emailDb(opts: {
    rows?: unknown[] | { message: string };
    onQuery?: (table: string, q: FakeQuery) => void;
  }): { client: SupabaseClient; queries: FakeQuery[] } {
    return stubDb({
      query: (table, q) => {
        opts.onQuery?.(table, q);
        if (table === "email_log") {
          if (opts.rows && !Array.isArray(opts.rows)) {
            return { data: null, error: { message: opts.rows.message } };
          }
          return { data: (opts.rows as unknown[] | undefined) ?? [], error: null };
        }
        return { data: [], error: null };
      }
    });
  }

  it("returns the latest inbound email after the run started, case-insensitively", async () => {
    const { client } = emailDb({
      rows: [{ created_at: "2026-11-23T12:00:00.000Z", from_email: "Jane@Example.com" }]
    });
    expect(await fetchInboundEmailAt(client, BIZ_ID, EMAIL, SINCE)).toBe(
      "2026-11-23T12:00:00.000Z"
    );
  });

  it("matches a stored display-name sender, extracting the bracketed address", async () => {
    const { client } = emailDb({
      rows: [{ created_at: "2026-11-23T12:00:00.000Z", from_email: "Jane Doe <jane@example.com>" }]
    });
    expect(await fetchInboundEmailAt(client, BIZ_ID, EMAIL, SINCE)).toBe(
      "2026-11-23T12:00:00.000Z"
    );
  });

  it("does not match a display-name row whose bracketed address is someone else's", async () => {
    const { client } = emailDb({
      rows: [{ created_at: "2026-11-23T12:00:00.000Z", from_email: "Jane Doe <other@example.com>" }]
    });
    expect(await fetchInboundEmailAt(client, BIZ_ID, EMAIL, SINCE)).toBeNull();
  });

  it("returns null when the contact never emailed after the run started", async () => {
    const { client } = emailDb({ rows: [] });
    expect(await fetchInboundEmailAt(client, BIZ_ID, EMAIL, SINCE)).toBeNull();
  });

  it("returns null when the latest row is from someone else, never another contact's mail", async () => {
    const { client } = emailDb({
      rows: [{ created_at: "2026-11-23T12:00:00.000Z", from_email: "other@example.com" }]
    });
    expect(await fetchInboundEmailAt(client, BIZ_ID, EMAIL, SINCE)).toBeNull();
  });

  it("escapes LIKE metacharacters in the address, so an underscore stays literal in both patterns", async () => {
    let condition: unknown = null;
    const { client } = emailDb({
      rows: [],
      onQuery: (_table, q) => {
        const orCall = q.calls.find((c) => c[0] === "or");
        if (orCall) condition = orCall[1];
      }
    });
    await fetchInboundEmailAt(client, BIZ_ID, "jane_doe@example.com", SINCE);
    expect(condition).toBe(
      'from_email.ilike."jane\\\\_doe@example.com",from_email.ilike."%<jane\\\\_doe@example.com>"'
    );
  });

  it("throws when the read fails, so the caller holds fail-closed", async () => {
    const { client } = emailDb({ rows: { message: "email boom" } });
    await expect(fetchInboundEmailAt(client, BIZ_ID, EMAIL, SINCE)).rejects.toThrow(
      "Inbound email read failed: email boom"
    );
  });
});

describe("dripPacingRefusal", () => {
  it("refuses --not-before on a drip flow", () => {
    expect(
      dripPacingRefusal(
        { intervalMinutes: 5 },
        { notBeforeMs: Date.parse("2026-11-27T09:00:00-07:00") }
      )
    ).toMatch(/drip/i);
  });

  it("refuses --spread-minutes on a drip flow", () => {
    expect(dripPacingRefusal({ intervalMinutes: 5 }, { spreadMinutes: 30 })).toMatch(/drip/i);
  });

  it("allows pacing flags when the flow has no drip", () => {
    expect(
      dripPacingRefusal(null, { notBeforeMs: Date.parse("2026-11-27T09:00:00-07:00") })
    ).toBeNull();
    expect(dripPacingRefusal(undefined, { spreadMinutes: 30 })).toBeNull();
  });

  it("allows a drip flow with no pacing flags", () => {
    expect(dripPacingRefusal({ intervalMinutes: 5 }, {})).toBeNull();
    expect(dripPacingRefusal({ intervalMinutes: 5 }, { spreadMinutes: 0 })).toBeNull();
  });

  it("ignores a drip value that is not a positive interval", () => {
    expect(dripPacingRefusal({ intervalMinutes: 0 }, { notBeforeMs: 1 })).toBeNull();
    expect(dripPacingRefusal({ intervalMinutes: "5" }, { notBeforeMs: 1 })).toBeNull();
  });
});

describe("applyInboundReplyGuard", () => {
  function recoveryPlan(runId: string, index: number, phone = "+15551234567"): RecoveryPlan {
    return {
      originalRunId: runId,
      businessId: BIZ_ID,
      flowId: FLOW_ID,
      contact: { name: "Jane", phone, email: "jane@example.com" },
      step: { index, type: "send_sms", preview: `send_sms #${index}` },
      stepId: `s${index}`
    };
  }
  const RUN_START = "2026-11-23T10:00:00.000Z";
  const createdAt = new Map<string, string>([[RUN_A, RUN_START]]);
  /** Owner-mailbox connection id used as a blind source in the mailbox-check tests. */
  const MAILBOX_CONN = "5d9f38d5-1111-4111-8111-111111111111";

  function guardDb(opts: {
    replyAt?: string | null;
    inboundError?: string;
    onInboundQuery?: () => void;
    /** Latest inbound email after the run started, for the email_log check. */
    emailAt?: string | null;
    emailFrom?: string;
    emailError?: string;
    /** Contacts sharing the target's email, served to the sibling lookup (the .ilike("email") read). */
    siblingRows?: Array<{ customer_e164?: string | null; alias_e164s?: string[] | null; email?: string | null }>;
    /** Inbound replies, served to fetchInboundReplyAt and filtered by the queried number. */
    inboundRows?: Array<{ created_at: string; customer_e164: string }>;
  }): { client: SupabaseClient } {
    return stubDb({
      query: (table, q) => {
        if (table === "contacts") {
          if (q.calls.some((c) => c[0] === "ilike")) {
            return { data: opts.siblingRows ?? [], error: null };
          }
          return { data: [], error: null };
        }
        if (table === "sms_inbound_jobs") {
          opts.onInboundQuery?.();
          if (opts.inboundError) return { data: null, error: { message: opts.inboundError } };
          if (opts.inboundRows) {
            let rows = opts.inboundRows;
            const inCall = q.calls.find((c) => c[0] === "in" && c[1] === "customer_e164");
            if (inCall) {
              const numbers = new Set(inCall[2] as string[]);
              rows = rows.filter((r) => numbers.has(r.customer_e164));
            }
            return { data: rows, error: null };
          }
          return {
            data: opts.replyAt ? [{ created_at: opts.replyAt }] : [],
            error: null
          };
        }
        if (table === "email_log") {
          if (opts.emailError) return { data: null, error: { message: opts.emailError } };
          return {
            data: opts.emailAt
              ? [{ created_at: opts.emailAt, from_email: opts.emailFrom ?? "jane@example.com" }]
              : [],
            error: null
          };
        }
        return { data: [], error: null };
      }
    });
  }

  /** Guard options pinning the cross-apply state: prior recoveries, the lowest booked index, blind steps and their mailbox check. */
  function guardOpts(overrides?: {
    recovered?: string[];
    lowest?: [string, number][];
    blindSources?: [string, string[]][];
    allowEmailBlind?: boolean;
    fetchReply?: FetchConnectionReply;
  }): {
    alreadyRecoveredKeys: Set<string>;
    lowestBookedIndexByRun: Map<string, number>;
    blindSourcesByPlanKey: Map<string, string[]>;
    allowEmailBlind: boolean;
    fetchConnectionReply?: FetchConnectionReply;
  } {
    return {
      alreadyRecoveredKeys: new Set(overrides?.recovered ?? []),
      lowestBookedIndexByRun: new Map(overrides?.lowest ?? []),
      blindSourcesByPlanKey: new Map(overrides?.blindSources ?? []),
      allowEmailBlind: overrides?.allowEmailBlind ?? false,
      ...(overrides?.fetchReply ? { fetchConnectionReply: overrides.fetchReply } : {})
    };
  }

  /** A mock mailbox check: returns one canned result for every connection, or throws. */
  function mockMailbox(result: ConnectionReplyCheck | Error): FetchConnectionReply {
    return async () => {
      if (result instanceof Error) throw result;
      return result;
    };
  }

  it("keeps the first step and holds later ones when the contact replied after the run started", async () => {
    let inboundCalls = 0;
    const { client } = guardDb({
      replyAt: "2026-11-23T12:00:00.000Z",
      onInboundQuery: () => {
        inboundCalls += 1;
      }
    });
    const plans = [recoveryPlan(RUN_A, 2), recoveryPlan(RUN_A, 4)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({ lowest: [[RUN_A, 2]] })
    );
    expect(kept.map((p) => p.step.index)).toEqual([2]);
    expect(held).toHaveLength(1);
    expect(held[0].plan.step.index).toBe(4);
    expect(held[0].replyAt).toBe("2026-11-23T12:00:00.000Z");
    expect(held[0].checkFailed).toBe(false);
    // One lookup for the run, not one per later step.
    expect(inboundCalls).toBe(1);
  });

  it("keeps every step when the contact never replied", async () => {
    const { client } = guardDb({ replyAt: null });
    const plans = [recoveryPlan(RUN_A, 2), recoveryPlan(RUN_A, 4)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({ lowest: [[RUN_A, 2]] })
    );
    expect(kept.map((p) => p.step.index)).toEqual([2, 4]);
    expect(held).toEqual([]);
  });

  it("holds later steps fail-closed when the reply lookup fails", async () => {
    const { client } = guardDb({ inboundError: "inbound boom" });
    const plans = [recoveryPlan(RUN_A, 2), recoveryPlan(RUN_A, 4)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({ lowest: [[RUN_A, 2]] })
    );
    expect(kept.map((p) => p.step.index)).toEqual([2]);
    expect(held).toHaveLength(1);
    expect(held[0].checkFailed).toBe(true);
    expect(held[0].replyAt).toBeNull();
    expect(held[0].error).toContain("inbound boom");
  });

  it("holds later steps when the original run has no recorded start time", async () => {
    const { client } = guardDb({ replyAt: null });
    const plans = [recoveryPlan(RUN_A, 2), recoveryPlan(RUN_A, 4)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      new Map(),
      guardOpts({ lowest: [[RUN_A, 2]] })
    );
    expect(kept.map((p) => p.step.index)).toEqual([2]);
    expect(held[0].checkFailed).toBe(true);
    expect(held[0].error).toContain("no recorded start time");
  });

  it("checks email replies for a contact with no phone: later steps replay only when no email reply arrived", async () => {
    const { client } = guardDb({ replyAt: "2026-11-23T12:00:00.000Z" });
    const emailPlan = (index: number): RecoveryPlan => ({
      ...recoveryPlan(RUN_A, index),
      contact: { name: "Jane", phone: "", email: "jane@example.com" },
      step: { index, type: "send_email", preview: `send_email #${index}` }
    });
    const plans = [emailPlan(2), emailPlan(4)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({ lowest: [[RUN_A, 2]] })
    );
    expect(kept.map((p) => p.step.index)).toEqual([2, 4]);
    expect(held).toEqual([]);
  });

  it("F1: a later step alone is held when an earlier step was already recovered and the contact texted since", async () => {
    const { client } = guardDb({ replyAt: "2026-11-23T12:00:00.000Z" });
    // Step 1 was recovered in an earlier apply; this apply asks for step 4 alone.
    const plans = [recoveryPlan(RUN_A, 4)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({ recovered: [recoveryDedupeKey(RUN_A, 1)], lowest: [[RUN_A, 1]] })
    );
    expect(kept).toEqual([]);
    expect(held).toHaveLength(1);
    expect(held[0].plan.step.index).toBe(4);
    expect(held[0].replyAt).toBe("2026-11-23T12:00:00.000Z");
    expect(held[0].checkFailed).toBe(false);
  });

  it("F2: the same later step alone is held fail-closed when the reply lookup errors", async () => {
    const { client } = guardDb({ inboundError: "inbound boom" });
    const plans = [recoveryPlan(RUN_A, 4)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({ recovered: [recoveryDedupeKey(RUN_A, 1)], lowest: [[RUN_A, 1]] })
    );
    expect(kept).toEqual([]);
    expect(held).toHaveLength(1);
    expect(held[0].plan.step.index).toBe(4);
    expect(held[0].checkFailed).toBe(true);
    expect(held[0].replyAt).toBeNull();
    expect(held[0].error).toContain("inbound boom");
  });

  it("F3: an email-only contact's later step is held when an inbound email arrived after the run started", async () => {
    const { client } = guardDb({ emailAt: "2026-11-23T12:00:00.000Z" });
    const emailPlan = (index: number): RecoveryPlan => ({
      ...recoveryPlan(RUN_A, index),
      contact: { name: "Jane", phone: "", email: "jane@example.com" },
      step: { index, type: "send_email", preview: `send_email #${index}` }
    });
    const plans = [emailPlan(0), emailPlan(1)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({ lowest: [[RUN_A, 0]] })
    );
    expect(kept.map((p) => p.step.index)).toEqual([0]);
    expect(held).toHaveLength(1);
    expect(held[0].plan.step.index).toBe(1);
    expect(held[0].replyAt).toBe("2026-11-23T12:00:00.000Z");
    expect(held[0].checkFailed).toBe(false);
  });

  it("guards a step above the lowest already-booked send even when it is first in this apply", async () => {
    const { client } = guardDb({ replyAt: "2026-11-23T12:00:00.000Z" });
    const plans = [recoveryPlan(RUN_A, 4)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({ lowest: [[RUN_A, 1]] })
    );
    expect(kept).toEqual([]);
    expect(held).toHaveLength(1);
    expect(held[0].plan.step.index).toBe(4);
  });

  it("keeps the run's first already-booked send unguarded even when the contact replied", async () => {
    const { client } = guardDb({ replyAt: "2026-11-23T12:00:00.000Z" });
    const plans = [recoveryPlan(RUN_A, 1)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({ lowest: [[RUN_A, 1]] })
    );
    expect(kept.map((p) => p.step.index)).toEqual([1]);
    expect(held).toEqual([]);
  });

  it("holds a later blind step when the owner's mailbox cannot be read (missing connection)", async () => {
    const { client } = guardDb({});
    const emailPlan = (index: number): RecoveryPlan => ({
      ...recoveryPlan(RUN_A, index),
      contact: { name: "Jane", phone: "", email: "jane@example.com" },
      step: { index, type: "send_email", preview: `send_email #${index}` }
    });
    const plans = [emailPlan(0), emailPlan(1)];
    const {
      plans: kept,
      held,
      emailBlind
    } = await applyInboundReplyGuard(client, BIZ_ID, plans, createdAt, guardOpts({
      lowest: [[RUN_A, 0]],
      blindSources: [[`${RUN_A}:1`, [MAILBOX_CONN]]],
      fetchReply: mockMailbox({ missing: true })
    }));
    expect(kept.map((p) => p.step.index)).toEqual([0]);
    expect(held).toHaveLength(1);
    expect(held[0].plan.step.index).toBe(1);
    expect(held[0].emailBlind).toBe(true);
    expect(held[0].checkFailed).toBe(false);
    expect(emailBlind).toBe(true);
  });

  it("holds a blind step fail-closed when the mailbox check errors", async () => {
    const { client } = guardDb({});
    const emailPlan = (index: number): RecoveryPlan => ({
      ...recoveryPlan(RUN_A, index),
      contact: { name: "Jane", phone: "", email: "jane@example.com" },
      step: { index, type: "send_email", preview: `send_email #${index}` }
    });
    const plans = [emailPlan(0), emailPlan(1)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({
        lowest: [[RUN_A, 0]],
        blindSources: [[`${RUN_A}:1`, [MAILBOX_CONN]]],
        fetchReply: mockMailbox(new Error("mailbox boom"))
      })
    );
    expect(kept.map((p) => p.step.index)).toEqual([0]);
    expect(held).toHaveLength(1);
    expect(held[0].checkFailed).toBe(true);
    expect(held[0].error).toContain("mailbox boom");
  });

  it("applies a blind step when the override flag is passed, and still warns", async () => {
    const { client } = guardDb({});
    const emailPlan = (index: number): RecoveryPlan => ({
      ...recoveryPlan(RUN_A, index),
      contact: { name: "Jane", phone: "", email: "jane@example.com" },
      step: { index, type: "send_email", preview: `send_email #${index}` }
    });
    const plans = [emailPlan(0), emailPlan(1)];
    const {
      plans: kept,
      held,
      emailBlind
    } = await applyInboundReplyGuard(client, BIZ_ID, plans, createdAt, guardOpts({
      lowest: [[RUN_A, 0]],
      blindSources: [[`${RUN_A}:1`, [MAILBOX_CONN]]],
      allowEmailBlind: true,
      fetchReply: mockMailbox({ missing: true })
    }));
    expect(kept.map((p) => p.step.index)).toEqual([0, 1]);
    expect(held).toEqual([]);
    expect(emailBlind).toBe(true);
  });

  it("runs the email log check for a blind step when the mailbox has no reply", async () => {
    const { client } = guardDb({
      emailAt: "2026-11-23T12:00:00.000Z"
    });
    const emailPlan = (index: number): RecoveryPlan => ({
      ...recoveryPlan(RUN_A, index),
      contact: { name: "Jane", phone: "", email: "jane@example.com" },
      step: { index, type: "send_email", preview: `send_email #${index}` }
    });
    const plans = [emailPlan(0), emailPlan(1)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({
        lowest: [[RUN_A, 0]],
        blindSources: [[`${RUN_A}:1`, [MAILBOX_CONN]]],
        fetchReply: mockMailbox({ found: false })
      })
    );
    expect(kept.map((p) => p.step.index)).toEqual([0]);
    expect(held).toHaveLength(1);
    expect(held[0].plan.step.index).toBe(1);
    expect(held[0].replyAt).toBe("2026-11-23T12:00:00.000Z");
    expect(held[0].emailBlind).toBeFalsy();
  });

  it("row 2: a later send_sms step is held blind by run when the owner's mailbox cannot be read", async () => {
    // Index 1 is an owner-mailbox send_email and index 4 is send_sms,
    // both skipped; step 1 was already recovered, so a separate apply
    // of step 4 is blind even though its own step type is text.
    const { client } = guardDb({});
    const plans = [recoveryPlan(RUN_A, 4)];
    const {
      plans: kept,
      held,
      emailBlind
    } = await applyInboundReplyGuard(client, BIZ_ID, plans, createdAt, guardOpts({
      recovered: [recoveryDedupeKey(RUN_A, 1)],
      lowest: [[RUN_A, 1]],
      blindSources: [[`${RUN_A}:4`, [MAILBOX_CONN]]],
      fetchReply: mockMailbox({ missing: true })
    }));
    expect(kept).toEqual([]);
    expect(held).toHaveLength(1);
    expect(held[0].plan.step.index).toBe(4);
    expect(held[0].emailBlind).toBe(true);
    expect(held[0].checkFailed).toBe(false);
    expect(emailBlind).toBe(true);
  });

  it("row 3: a later step is held when the owner's mailbox returns a reply from the contact", async () => {
    const { client } = guardDb({});
    const plans = [recoveryPlan(RUN_A, 0), recoveryPlan(RUN_A, 4)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({
        lowest: [[RUN_A, 0]],
        blindSources: [[`${RUN_A}:4`, [MAILBOX_CONN]]],
        fetchReply: mockMailbox({ found: true, receivedAt: "2026-11-23T12:00:00.000Z" })
      })
    );
    expect(kept.map((p) => p.step.index)).toEqual([0]);
    expect(held).toHaveLength(1);
    expect(held[0].plan.step.index).toBe(4);
    expect(held[0].replyAt).toBe("2026-11-23T12:00:00.000Z");
    expect(held[0].checkFailed).toBe(false);
    expect(held[0].emailBlind).toBeFalsy();
  });

  it("a blind step is still held when the contact texted back even though the mailbox has no reply", async () => {
    const { client } = guardDb({ replyAt: "2026-11-23T12:00:00.000Z" });
    const plans = [recoveryPlan(RUN_A, 0), recoveryPlan(RUN_A, 4)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({
        lowest: [[RUN_A, 0]],
        blindSources: [[`${RUN_A}:4`, [MAILBOX_CONN]]],
        fetchReply: mockMailbox({ found: false })
      })
    );
    expect(kept.map((p) => p.step.index)).toEqual([0]);
    expect(held).toHaveLength(1);
    expect(held[0].plan.step.index).toBe(4);
    expect(held[0].replyAt).toBe("2026-11-23T12:00:00.000Z");
    expect(held[0].emailBlind).toBeFalsy();
  });

  it("a blind step with no email cannot be checked and is held", async () => {
    const { client } = guardDb({});
    const noEmailPlan: RecoveryPlan = {
      ...recoveryPlan(RUN_A, 4),
      contact: { name: "Jane", phone: "+15551234567", email: "" }
    };
    const plans = [noEmailPlan];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({
        recovered: [recoveryDedupeKey(RUN_A, 1)],
        lowest: [[RUN_A, 1]],
        blindSources: [[`${RUN_A}:4`, [MAILBOX_CONN]]],
        // Throwing proves the mailbox is never read without an address.
        fetchReply: mockMailbox(new Error("mailbox must not be read"))
      })
    );
    expect(kept).toEqual([]);
    expect(held).toHaveLength(1);
    expect(held[0].emailBlind).toBe(true);
    expect(held[0].checkFailed).toBe(false);
  });

  it("the mailbox is never read for a first-send blind plan", async () => {
    const { client } = guardDb({});
    const emailPlan = (index: number): RecoveryPlan => ({
      ...recoveryPlan(RUN_A, index),
      contact: { name: "Jane", phone: "", email: "jane@example.com" },
      step: { index, type: "send_email", preview: `send_email #${index}` }
    });
    const plans = [emailPlan(0)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({
        lowest: [[RUN_A, 0]],
        blindSources: [[`${RUN_A}:0`, [MAILBOX_CONN]]],
        // Throwing proves the mailbox is never read for a first send.
        fetchReply: mockMailbox(new Error("mailbox must not be read"))
      })
    );
    expect(kept.map((p) => p.step.index)).toEqual([0]);
    expect(held).toEqual([]);
  });

  it("the guard is per run: the first step of each run always replays", async () => {
    const { client } = guardDb({ replyAt: "2026-11-23T12:00:00.000Z" });
    const plans = [recoveryPlan(RUN_A, 2), recoveryPlan(RUN_B, 1), recoveryPlan(RUN_A, 4)];
    const bothCreated = new Map<string, string>([
      [RUN_A, RUN_START],
      [RUN_B, RUN_START]
    ]);
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      bothCreated,
      guardOpts({
        lowest: [
          [RUN_A, 2],
          [RUN_B, 1]
        ]
      })
    );
    expect(kept.map((p) => [p.originalRunId, p.step.index])).toEqual([
      [RUN_A, 2],
      [RUN_B, 1]
    ]);
    expect(held.map((h) => [h.plan.originalRunId, h.plan.step.index])).toEqual([[RUN_A, 4]]);
  });

  it("holds a later step when the reply came from a sibling number with the same email", async () => {
    const SIBLING = "+15551234568";
    const REPLY_AT = "2026-11-23T12:00:00.000Z";
    const { client } = guardDb({
      siblingRows: [{ customer_e164: SIBLING, alias_e164s: [], email: "jane@example.com" }],
      inboundRows: [{ created_at: REPLY_AT, customer_e164: SIBLING }]
    });
    const plans = [recoveryPlan(RUN_A, 2), recoveryPlan(RUN_A, 4)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({ lowest: [[RUN_A, 2]] })
    );
    expect(kept.map((p) => p.step.index)).toEqual([2]);
    expect(held).toHaveLength(1);
    expect(held[0].plan.step.index).toBe(4);
    expect(held[0].replyAt).toBe(REPLY_AT);
    expect(held[0].checkFailed).toBe(false);
  });

  it("keeps a later step when the sibling contact has a different email", async () => {
    const SIBLING = "+15551234568";
    const { client } = guardDb({
      siblingRows: [{ customer_e164: SIBLING, alias_e164s: [], email: "other@example.com" }],
      inboundRows: [{ created_at: "2026-11-23T12:00:00.000Z", customer_e164: SIBLING }]
    });
    const plans = [recoveryPlan(RUN_A, 2), recoveryPlan(RUN_A, 4)];
    const { plans: kept, held } = await applyInboundReplyGuard(
      client,
      BIZ_ID,
      plans,
      createdAt,
      guardOpts({ lowest: [[RUN_A, 2]] })
    );
    expect(kept.map((p) => p.step.index)).toEqual([2, 4]);
    expect(held).toEqual([]);
  });
});

describe("fetchConnectionReply", () => {
  const CONN_ID = "5d9f38d5-1111-4111-8111-111111111111";
  const { client } = stubDb({});

  beforeEach(() => {
    mockFindMatchingInboundEmail.mockReset();
  });

  function checkArgs(overrides?: Partial<Parameters<typeof fetchConnectionReply>[0]>) {
    return {
      db: client,
      businessId: BIZ_ID,
      connectionId: CONN_ID,
      fromEmail: "jane@example.com",
      sinceIso: "2026-11-23T10:00:00.000Z",
      ...overrides
    };
  }

  it("maps a missing connection to missing, never to a throw", async () => {
    mockFindMatchingInboundEmail.mockRejectedValue(new Error("connection_not_found"));
    await expect(fetchConnectionReply(checkArgs())).resolves.toEqual({ missing: true });
  });

  it("maps a non-email connection to missing, never to a throw", async () => {
    mockFindMatchingInboundEmail.mockRejectedValue(new Error("not_email_connection"));
    await expect(fetchConnectionReply(checkArgs())).resolves.toEqual({ missing: true });
  });

  it("throws on a token or proxy failure (email_not_connected), even though the step is blind", async () => {
    mockFindMatchingInboundEmail.mockRejectedValue(new Error("email_not_connected"));
    await expect(fetchConnectionReply(checkArgs())).rejects.toThrow("email_not_connected");
  });

  it("rethrows any other provider error", async () => {
    mockFindMatchingInboundEmail.mockRejectedValue(new Error("mailbox boom"));
    await expect(fetchConnectionReply(checkArgs())).rejects.toThrow("mailbox boom");
  });

  it("returns found with receivedAt, filtered to the contact's address", async () => {
    mockFindMatchingInboundEmail.mockResolvedValue({
      found: true,
      subject: "Re: Black Friday",
      from: "jane@example.com",
      bodyText: "Yes, book me",
      receivedAt: "2026-11-23T12:00:00.000Z"
    });
    await expect(fetchConnectionReply(checkArgs())).resolves.toEqual({
      found: true,
      receivedAt: "2026-11-23T12:00:00.000Z"
    });
    expect(mockFindMatchingInboundEmail).toHaveBeenCalledWith(
      expect.objectContaining({ fromContains: "jane@example.com" }),
      client,
      { allFolders: true, providerSenderFilter: true, failOnMessageError: true }
    );
  });

  it("returns not found when the mailbox holds no reply", async () => {
    mockFindMatchingInboundEmail.mockResolvedValue({ found: false });
    await expect(fetchConnectionReply(checkArgs())).resolves.toEqual({ found: false });
  });

  it("throws when the scan hit its cap with no match: the reply status is unknown, never a clean miss", async () => {
    mockFindMatchingInboundEmail.mockResolvedValue({ found: false, unknown: true });
    await expect(fetchConnectionReply(checkArgs())).rejects.toThrow(/inconclusive/);
  });
});

describe("fetchOutboundTextAt", () => {
  const PHONE = "+15551234567";
  const ALIAS = "+15557654321";
  const SINCE = "2026-11-20T18:31:00.000Z";

  /** Stub that serves sms_outbound_log rows, applying the run_id exclusion the query carries. */
  function outboundTextDb(opts: {
    rows?: Array<{ created_at: string; source: string; body: string; run_id: string | null }>;
    error?: string;
    contacts?: Array<{ customer_e164: string; alias_e164s: string[] }>;
  }): { client: SupabaseClient; queries: FakeQuery[] } {
    return stubDb({
      query: (table, q) => {
        if (table === "contacts") {
          return {
            data:
              opts.contacts ?? [{ customer_e164: PHONE, alias_e164s: [ALIAS] }],
            error: null
          };
        }
        if (table === "sms_outbound_log") {
          if (opts.error) return { data: null, error: { message: opts.error } };
          let rows = opts.rows ?? [];
          // The query excludes the original run and its recoveries
          // server-side via run_id.is.null,run_id.not.in.(...): a null
          // run_id (a manual text) is always kept.
          const orCall = q.calls.find((c) => c[0] === "or");
          const excluded = orCall
            ? [...String(orCall[1]).matchAll(/not\.in\.\(([^)]*)\)/g)]
                .flatMap((m) => m[1].split(",").filter(Boolean))
            : [];
          if (excluded.length > 0) {
            rows = rows.filter((r) => r.run_id === null || !excluded.includes(r.run_id));
          }
          return { data: rows, error: null };
        }
        return { data: [], error: null };
      }
    });
  }

  it("returns the latest outbound text after the skip, checking the alias numbers too", async () => {
    const { client } = outboundTextDb({
      rows: [
        {
          created_at: "2026-11-23T15:30:58.000Z",
          source: "mcp",
          body: "Hi Jane, the Black Friday deal is live now",
          run_id: null
        }
      ]
    });
    const sent = await fetchOutboundTextAt(client, BIZ_ID, PHONE, SINCE, [RUN_A]);
    expect(sent).toEqual({
      createdAt: "2026-11-23T15:30:58.000Z",
      source: "mcp",
      body: "Hi Jane, the Black Friday deal is live now"
    });
  });

  it("returns null when the only outbound text is the original run's own send", async () => {
    const { client, queries } = outboundTextDb({
      rows: [
        {
          created_at: "2026-11-20T19:00:00.000Z",
          source: "ai_flow",
          body: "Original send",
          run_id: RUN_A
        }
      ]
    });
    const sent = await fetchOutboundTextAt(client, BIZ_ID, PHONE, SINCE, [RUN_A]);
    expect(sent).toBeNull();
    // The exclusion is server-side: the sms query (second, after the
    // contacts alias read) carries the or-filter.
    const smsQuery = queries[1];
    const orCall = smsQuery.calls.find((c) => c[0] === "or");
    expect(orCall?.[1]).toContain(`run_id.not.in.(${RUN_A})`);
  });

  it("keeps a manual text even when the exclusion set is non-empty", async () => {
    const { client } = outboundTextDb({
      rows: [
        {
          created_at: "2026-11-20T19:00:00.000Z",
          source: "ai_flow",
          body: "Original send",
          run_id: RUN_A
        },
        {
          created_at: "2026-11-23T15:30:58.000Z",
          source: "mcp",
          body: "Manual text",
          run_id: null
        }
      ]
    });
    const sent = await fetchOutboundTextAt(client, BIZ_ID, PHONE, SINCE, [RUN_A]);
    expect(sent?.source).toBe("mcp");
  });

  it("returns null when the contact never texted after the skip", async () => {
    const { client } = outboundTextDb({ rows: [] });
    expect(await fetchOutboundTextAt(client, BIZ_ID, PHONE, SINCE, [RUN_A])).toBeNull();
  });

  it("throws when the read fails, so the caller holds fail-closed", async () => {
    const { client } = outboundTextDb({ error: "outbound boom" });
    await expect(fetchOutboundTextAt(client, BIZ_ID, PHONE, SINCE, [RUN_A])).rejects.toThrow(
      "outbound boom"
    );
  });
});

describe("fetchOutboundEmailAt", () => {
  const EMAIL = "jane@example.com";
  const SINCE = "2026-11-20T18:31:00.000Z";

  function outboundEmailDb(opts: {
    rows?: Array<{
      created_at: string;
      source: string;
      body_preview: string | null;
      subject: string | null;
      to_email: string;
      run_id: string | null;
    }>;
    error?: string;
  }): { client: SupabaseClient; queries: FakeQuery[] } {
    return stubDb({
      query: (table, q) => {
        if (table === "email_log") {
          if (opts.error) return { data: null, error: { message: opts.error } };
          let rows = opts.rows ?? [];
          const orCall = q.calls.find((c) => c[0] === "or");
          const excluded = orCall
            ? [...String(orCall[1]).matchAll(/not\.in\.\(([^)]*)\)/g)]
                .flatMap((m) => m[1].split(",").filter(Boolean))
            : [];
          if (excluded.length > 0) {
            rows = rows.filter((r) => r.run_id === null || !excluded.includes(r.run_id));
          }
          return { data: rows, error: null };
        }
        return { data: [], error: null };
      }
    });
  }

  it("returns the latest outbound email after the skip with the first 40 characters", async () => {
    const { client } = outboundEmailDb({
      rows: [
        {
          created_at: "2026-11-23T15:30:58.000Z",
          source: "owner",
          body_preview: "Hi Jane, the Black Friday deal is live now and ends Friday at midnight",
          subject: "Black Friday",
          to_email: "jane@example.com",
          run_id: null
        }
      ]
    });
    const sent = await fetchOutboundEmailAt(client, BIZ_ID, EMAIL, SINCE, [RUN_A]);
    expect(sent).toEqual({
      createdAt: "2026-11-23T15:30:58.000Z",
      source: "owner",
      preview: "Hi Jane, the Black Friday deal is live n"
    });
  });

  it("falls back to the subject when there is no body preview", async () => {
    const { client } = outboundEmailDb({
      rows: [
        {
          created_at: "2026-11-23T15:30:58.000Z",
          source: "owner",
          body_preview: null,
          subject: "Black Friday deal inside",
          to_email: "jane@example.com",
          run_id: null
        }
      ]
    });
    const sent = await fetchOutboundEmailAt(client, BIZ_ID, EMAIL, SINCE, [RUN_A]);
    expect(sent?.preview).toBe("Black Friday deal inside");
  });

  it("returns null when the only outbound email is the original run's own send", async () => {
    const { client } = outboundEmailDb({
      rows: [
        {
          created_at: "2026-11-20T19:00:00.000Z",
          source: "ai_flow",
          body_preview: "Original send",
          subject: "Original",
          to_email: "jane@example.com",
          run_id: RUN_A
        }
      ]
    });
    expect(await fetchOutboundEmailAt(client, BIZ_ID, EMAIL, SINCE, [RUN_A])).toBeNull();
  });

  it("returns null when the latest row is to someone else, never another contact's mail", async () => {
    const { client } = outboundEmailDb({
      rows: [
        {
          created_at: "2026-11-23T15:30:58.000Z",
          source: "owner",
          body_preview: "Hi there",
          subject: "Hi",
          to_email: "someone-else@example.com",
          run_id: null
        }
      ]
    });
    expect(await fetchOutboundEmailAt(client, BIZ_ID, EMAIL, SINCE, [RUN_A])).toBeNull();
  });

  it("throws when the read fails, so the caller holds fail-closed", async () => {
    const { client } = outboundEmailDb({ error: "outbound boom" });
    await expect(fetchOutboundEmailAt(client, BIZ_ID, EMAIL, SINCE, [RUN_A])).rejects.toThrow(
      "outbound boom"
    );
  });
});

describe("fetchSentStepRows", () => {
  it("returns the step rows for the runs and indexes", async () => {
    const { client, queries } = stubDb({
      query: (table) => {
        if (table === "ai_flow_run_steps") {
          return {
            data: [{ run_id: RUN_A, step_index: 1, status: "done" }],
            error: null
          };
        }
        return { data: [], error: null };
      }
    });
    const rows = await fetchSentStepRows(client, [RUN_A], [1]);
    expect(rows).toEqual([{ run_id: RUN_A, step_index: 1, status: "done" }]);
    const inCalls = queries.flatMap((q) => q.calls).filter((c) => c[0] === "in");
    expect(inCalls).toContainEqual(["in", "run_id", [RUN_A]]);
    expect(inCalls).toContainEqual(["in", "step_index", [1]]);
  });

  it("throws when the read fails", async () => {
    const { client } = stubDb({
      query: () => ({ data: null, error: { message: "step boom" } })
    });
    await expect(fetchSentStepRows(client, [RUN_A], [1])).rejects.toThrow("step boom");
  });
});

describe("buildExcludeRunIdsByOriginal", () => {
  const ORIGINAL = "11111111-1111-4111-8111-111111111111";
  const IN_WINDOW = "22222222-2222-4222-8222-222222222222";
  const OUT_OF_WINDOW = "33333333-3333-4333-8333-333333333333";

  function sourceRun(id: string, vars?: Record<string, unknown>): RecoverySourceRun {
    return {
      id,
      flow_id: FLOW_ID,
      business_id: BIZ_ID,
      status: "done",
      current_step: 0,
      context: vars ? { vars } : {}
    };
  }

  it("includes a step-1 recovery run outside the scan window, so its own send does not hold step 4 (round 6 item 2)", () => {
    const runs = [
      sourceRun(ORIGINAL),
      sourceRun(IN_WINDOW, { [SKIP_IF_BOOKED_RECOVERY_FOR_VAR]: ORIGINAL })
    ];
    const fromKeyRead = new Map([[ORIGINAL, new Set([OUT_OF_WINDOW])]]);
    const map = buildExcludeRunIdsByOriginal(runs, fromKeyRead);
    expect([...(map.get(ORIGINAL) ?? [])].sort()).toEqual([IN_WINDOW, OUT_OF_WINDOW].sort());
  });

  it("is just the in-window recovery runs when the key read finds none outside the window", () => {
    const runs = [
      sourceRun(ORIGINAL),
      sourceRun(IN_WINDOW, { [SKIP_IF_BOOKED_RECOVERY_FOR_VAR]: ORIGINAL })
    ];
    const map = buildExcludeRunIdsByOriginal(runs, new Map());
    expect([...(map.get(ORIGINAL) ?? [])]).toEqual([IN_WINDOW]);
  });

  it("skips runs with no recovery marker, so a normal run never lands in the map", () => {
    const map = buildExcludeRunIdsByOriginal([sourceRun(ORIGINAL)], new Map());
    expect(map.size).toBe(0);
  });
});

describe("applyOutOfBandDuplicateGuard", () => {
  const PHONE = "+15551234567";
  const SKIP_AT = "2026-11-20T18:31:00.000Z";
  const MANUAL_AT = "2026-11-23T15:30:58.000Z";
  const RECOVERY_RUN = "33333333-3333-4333-8333-333333333333";

  function dupPlan(runId: string, index: number, type = "send_sms"): RecoveryPlan {
    return {
      originalRunId: runId,
      businessId: BIZ_ID,
      flowId: FLOW_ID,
      contact: { name: "Jane", phone: PHONE, email: "jane@example.com" },
      step: { index, type, preview: `${type} #${index}` },
      stepId: `s${index}`
    };
  }

  function dupDb(opts: {
    smsRows?: Array<{ created_at: string; source: string; body: string; run_id: string | null; to_e164?: string }>;
    smsError?: string;
    emailRows?: Array<{ created_at: string; source: string; body_preview: string | null; subject: string | null; to_email: string; run_id: string | null }>;
    emailError?: string;
    /** Contacts sharing the target's email, served to the sibling lookup (the .ilike("email") read). */
    siblingRows?: Array<{ customer_e164?: string | null; alias_e164s?: string[] | null; email?: string | null }>;
    /** Inbound replies, served to fetchInboundReplyAt and filtered by the queried number. */
    inboundRows?: Array<{ created_at: string; customer_e164: string }>;
  }): { client: SupabaseClient; queries: FakeQuery[] } {
    return stubDb({
      query: (table, q) => {
        if (table === "contacts") {
          // The sibling lookup reads by .ilike("email"); the phone lookup
          // reads by .or(customer_e164/alias) and serves no rows here.
          if (q.calls.some((c) => c[0] === "ilike")) {
            return { data: opts.siblingRows ?? [], error: null };
          }
          return { data: [], error: null };
        }
        if (table === "sms_outbound_log") {
          if (opts.smsError) return { data: null, error: { message: opts.smsError } };
          let rows = opts.smsRows ?? [];
          // Time-faithful: the guard reads with .gt("created_at", since),
          // so rows at or before the bound are not served.
          const gtCall = q.calls.find((c) => c[0] === "gt" && c[1] === "created_at");
          if (gtCall) rows = rows.filter((r) => r.created_at > String(gtCall[2]));
          const orCall = q.calls.find((c) => c[0] === "or");
          const excluded = orCall
            ? [...String(orCall[1]).matchAll(/not\.in\.\(([^)]*)\)/g)]
                .flatMap((m) => m[1].split(",").filter(Boolean))
            : [];
          if (excluded.length > 0) {
            rows = rows.filter((r) => r.run_id === null || !excluded.includes(r.run_id));
          }
          const inCall = q.calls.find((c) => c[0] === "in" && c[1] === "to_e164");
          if (inCall) {
            const numbers = new Set(inCall[2] as string[]);
            // Rows without a to_e164 are legacy fixtures: they pass
            // through, the way the unfiltered stub used to serve them.
            rows = rows.filter((r) => !r.to_e164 || numbers.has(r.to_e164));
          }
          return { data: rows, error: null };
        }
        if (table === "sms_inbound_jobs") {
          let rows = opts.inboundRows ?? [];
          // Time-faithful: the guard reads with .gt("created_at", since),
          // so rows at or before the bound are not served.
          const gtCall = q.calls.find((c) => c[0] === "gt" && c[1] === "created_at");
          if (gtCall) rows = rows.filter((r) => r.created_at > String(gtCall[2]));
          const inCall = q.calls.find((c) => c[0] === "in" && c[1] === "customer_e164");
          if (inCall) {
            const numbers = new Set(inCall[2] as string[]);
            rows = rows.filter((r) => numbers.has(r.customer_e164));
          }
          return { data: rows, error: null };
        }
        if (table === "email_log") {
          if (opts.emailError) return { data: null, error: { message: opts.emailError } };
          let rows = opts.emailRows ?? [];
          const orCall = q.calls.find((c) => c[0] === "or");
          const excluded = orCall
            ? [...String(orCall[1]).matchAll(/not\.in\.\(([^)]*)\)/g)]
                .flatMap((m) => m[1].split(",").filter(Boolean))
            : [];
          if (excluded.length > 0) {
            rows = rows.filter((r) => r.run_id === null || !excluded.includes(r.run_id));
          }
          return { data: rows, error: null };
        }
        return { data: [], error: null };
      }
    });
  }

  function dupOpts(overrides?: {
    skipTimes?: [string, string][];
    runAt?: string;
    runTimes?: [string, string][];
    recoveries?: [string, string[]][];
    allowDuplicate?: boolean;
    allowDuplicateFor?: Set<string>;
  }): {
    skipCreatedAt: Map<string, string>;
    runCreatedAt: Map<string, string>;
    excludeRunIdsByOriginal: Map<string, Set<string>>;
    allowDuplicate: boolean;
    allowDuplicateFor: Set<string>;
  } {
    return {
      skipCreatedAt: new Map(overrides?.skipTimes ?? [[`${RUN_A}:1`, SKIP_AT]]),
      runCreatedAt: new Map(
        overrides?.runTimes ?? [[RUN_A, overrides?.runAt ?? "2026-11-20T18:00:00.000Z"]]
      ),
      excludeRunIdsByOriginal: new Map(
        (overrides?.recoveries ?? []).map(([runId, ids]) => [runId, new Set(ids)])
      ),
      allowDuplicate: overrides?.allowDuplicate ?? false,
      allowDuplicateFor: overrides?.allowDuplicateFor ?? new Set()
    };
  }

  it("row 1a: a VIP step 1 is held when a manual MCP text went out after the skip", async () => {
    const { client } = dupDb({
      smsRows: [
        {
          created_at: MANUAL_AT,
          source: "mcp",
          body: "Hi Jane, the Black Friday deal is live now",
          run_id: null
        }
      ]
    });
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 1)],
      dupOpts()
    );
    expect(plans).toEqual([]);
    expect(held).toHaveLength(1);
    expect(held[0].plan.step.index).toBe(1);
    expect(held[0].sentAt).toBe(MANUAL_AT);
    expect(held[0].source).toBe("mcp");
    expect(held[0].preview).toBe("Hi Jane, the Black Friday deal is live n");
    expect(held[0].checkFailed).toBe(false);
  });

  it("row 1b: the same step plans when --allow-duplicate is passed", async () => {
    const { client } = dupDb({
      smsRows: [
        {
          created_at: MANUAL_AT,
          source: "mcp",
          body: "Hi Jane, the Black Friday deal is live now",
          run_id: null
        }
      ]
    });
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 1)],
      dupOpts({ allowDuplicate: true })
    );
    expect(plans.map((p) => p.step.index)).toEqual([1]);
    expect(held).toEqual([]);
  });

  it("row 1c: a step is held fail-closed when the outbound read errors", async () => {
    const { client } = dupDb({ smsError: "outbound boom" });
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 1)],
      dupOpts()
    );
    expect(plans).toEqual([]);
    expect(held).toHaveLength(1);
    expect(held[0].checkFailed).toBe(true);
    expect(held[0].error).toContain("outbound boom");
  });

  it("the original run's own send and an earlier recovery's send never hold a step", async () => {
    const { client } = dupDb({
      smsRows: [
        {
          created_at: "2026-11-20T19:00:00.000Z",
          source: "ai_flow",
          body: "Original send",
          run_id: RUN_A
        },
        {
          created_at: "2026-11-21T10:00:00.000Z",
          source: "ai_flow",
          body: "Step 1 recovery send",
          run_id: RECOVERY_RUN
        }
      ]
    });
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 1)],
      dupOpts({ recoveries: [[RUN_A, [RECOVERY_RUN]]] })
    );
    expect(plans.map((p) => p.step.index)).toEqual([1]);
    expect(held).toEqual([]);
  });

  it("an outbound email to the address holds an email step, and the original run's own email does not", async () => {
    const { client } = dupDb({
      emailRows: [
        {
          created_at: MANUAL_AT,
          source: "owner",
          body_preview: "Hi Jane, the Black Friday deal is live n",
          subject: "Black Friday",
          to_email: "jane@example.com",
          run_id: null
        }
      ]
    });
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 1, "send_email")],
      dupOpts()
    );
    expect(plans).toEqual([]);
    expect(held).toHaveLength(1);
    expect(held[0].source).toBe("owner");
    expect(held[0].preview).toBe("Hi Jane, the Black Friday deal is live n");
  });

  it("a call step is never held: calls have no outbound message log", async () => {
    const { client } = dupDb({
      smsRows: [
        {
          created_at: MANUAL_AT,
          source: "mcp",
          body: "Manual text",
          run_id: null
        }
      ]
    });
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 1, "place_ai_call")],
      dupOpts()
    );
    expect(plans.map((p) => p.step.index)).toEqual([1]);
    expect(held).toEqual([]);
  });

  it("two steps for one contact cost one outbound lookup per channel plus one shared sibling read", async () => {
    const { client, queries } = dupDb({ smsRows: [] });
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 1), dupPlan(RUN_A, 2)],
      dupOpts({
        skipTimes: [
          [`${RUN_A}:1`, SKIP_AT],
          [`${RUN_A}:2`, SKIP_AT]
        ]
      })
    );
    expect(plans).toHaveLength(2);
    expect(held).toEqual([]);
    // One contacts read plus one sms_outbound_log read, shared by both
    // plans, plus one sibling-contacts read shared by both plans: the
    // guard memoizes per run, phone and skip time, and per email.
    expect(queries).toHaveLength(3);
  });

  it("row 1a (sibling): a step is held when the MCP text went to a sibling contact with the same email", async () => {
    const SIBLING = "+15551234568";
    const { client } = dupDb({
      smsRows: [
        {
          created_at: MANUAL_AT,
          source: "mcp",
          body: "Hi Jane, the Black Friday deal is live now",
          run_id: null,
          to_e164: SIBLING
        }
      ],
      siblingRows: [{ customer_e164: SIBLING, alias_e164s: [], email: "jane@example.com" }]
    });
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 1)],
      dupOpts()
    );
    expect(plans).toEqual([]);
    expect(held).toHaveLength(1);
    expect(held[0].plan.step.index).toBe(1);
    expect(held[0].sentAt).toBe(MANUAL_AT);
    expect(held[0].source).toBe("mcp");
    expect(held[0].siblingPhone).toBe(SIBLING);
    expect(held[0].reason).toBeUndefined();
    expect(held[0].checkFailed).toBe(false);
  });

  it("row 1b (sibling): a step plans when the sibling contact has a different email", async () => {
    const SIBLING = "+15551234568";
    const { client } = dupDb({
      smsRows: [
        {
          created_at: MANUAL_AT,
          source: "mcp",
          body: "Hi Jane, the Black Friday deal is live now",
          run_id: null,
          to_e164: SIBLING
        }
      ],
      siblingRows: [{ customer_e164: SIBLING, alias_e164s: [], email: "other@example.com" }]
    });
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 1)],
      dupOpts()
    );
    expect(plans.map((p) => p.step.index)).toEqual([1]);
    expect(held).toEqual([]);
  });

  it("row 1c: a step is held as possible_wrong_number when the plan's number has no history but the sibling replied", async () => {
    const SIBLING = "+15551234568";
    const REPLY_AT = "2026-11-23T12:00:00.000Z";
    const { client } = dupDb({
      smsRows: [],
      siblingRows: [{ customer_e164: SIBLING, alias_e164s: [], email: "jane@example.com" }],
      inboundRows: [{ created_at: REPLY_AT, customer_e164: SIBLING }]
    });
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 1)],
      dupOpts()
    );
    expect(plans).toEqual([]);
    expect(held).toHaveLength(1);
    expect(held[0].reason).toBe("possible_wrong_number");
    expect(held[0].siblingPhone).toBe(SIBLING);
    expect(held[0].sentAt).toBe(REPLY_AT);
    expect(held[0].checkFailed).toBe(false);
  });

  it("round 7 (lUXL): two duplicate-lead plans share one sibling read, and the typo plan is held in both orders", async () => {
    const REAL = "+15551234567";
    const TYPO = "+15551234568";
    const ALIAS = "+15551234569";
    const REPLY_AT = "2026-11-23T12:00:00.000Z";
    const siblingRows = [
      { customer_e164: REAL, alias_e164s: [ALIAS], email: "jane@example.com" },
      { customer_e164: TYPO, alias_e164s: [], email: "jane@example.com" }
    ];
    const inboundRows = [{ created_at: REPLY_AT, customer_e164: REAL }];
    const realPlan: RecoveryPlan = {
      ...dupPlan(RUN_A, 1),
      contact: { name: "Jane", phone: REAL, email: "jane@example.com" }
    };
    const typoPlan: RecoveryPlan = {
      ...dupPlan(RUN_B, 1),
      contact: { name: "Jane", phone: TYPO, email: "jane@example.com" }
    };
    const opts = dupOpts({
      skipTimes: [
        [`${RUN_A}:1`, SKIP_AT],
        [`${RUN_B}:1`, SKIP_AT]
      ],
      runTimes: [
        [RUN_A, "2026-11-20T18:00:00.000Z"],
        [RUN_B, "2026-11-20T18:00:00.000Z"]
      ]
    });
    for (const plans of [
      [realPlan, typoPlan],
      [typoPlan, realPlan]
    ]) {
      const { client } = dupDb({ smsRows: [], siblingRows, inboundRows });
      const { plans: kept, held } = await applyOutOfBandDuplicateGuard(
        client,
        BIZ_ID,
        plans,
        opts
      );
      // The corrected plan keeps: its own number replied, so it is not a
      // wrong number, and no sibling text went out.
      expect(kept.map((p) => p.originalRunId)).toEqual([RUN_A]);
      // The typo plan is held: its number has no history, but the real
      // sibling replied, and the hold names the real number, never its own.
      expect(held).toHaveLength(1);
      expect(held[0].plan.originalRunId).toBe(RUN_B);
      expect(held[0].reason).toBe("possible_wrong_number");
      expect(held[0].siblingPhone).toBe(REAL);
    }
  });

  it("row 3a: the sibling replied only before the skip and the plan's number was never used, so it is held as possible_wrong_number", async () => {
    const SIBLING = "+15551234568";
    const REPLY_AT = "2026-11-19T12:00:00.000Z";
    const { client } = dupDb({
      smsRows: [],
      siblingRows: [{ customer_e164: SIBLING, alias_e164s: [], email: "jane@example.com" }],
      inboundRows: [{ created_at: REPLY_AT, customer_e164: SIBLING }]
    });
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 1)],
      dupOpts()
    );
    expect(plans).toEqual([]);
    expect(held).toHaveLength(1);
    expect(held[0].reason).toBe("possible_wrong_number");
    expect(held[0].siblingPhone).toBe(SIBLING);
    expect(held[0].sentAt).toBe(REPLY_AT);
    expect(held[0].checkFailed).toBe(false);
  });

  it("row 3b: the plan's number has its own old history, so it is not held as a wrong number", async () => {
    const SIBLING = "+15551234568";
    const { client } = dupDb({
      smsRows: [],
      siblingRows: [{ customer_e164: SIBLING, alias_e164s: [], email: "jane@example.com" }],
      inboundRows: [
        { created_at: "2026-11-19T10:00:00.000Z", customer_e164: PHONE },
        { created_at: "2026-11-23T12:00:00.000Z", customer_e164: SIBLING }
      ]
    });
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 1)],
      dupOpts()
    );
    expect(plans.map((p) => p.step.index)).toEqual([1]);
    expect(held).toEqual([]);
  });

  it("row 3c: the plan's number sent a text before the skip, so it is not held as a wrong number", async () => {
    const SIBLING = "+15551234568";
    const { client } = dupDb({
      smsRows: [
        {
          created_at: "2026-11-19T09:00:00.000Z",
          source: "mcp",
          body: "Hi Jane, the Black Friday deal is live now",
          run_id: null,
          to_e164: PHONE
        }
      ],
      siblingRows: [{ customer_e164: SIBLING, alias_e164s: [], email: "jane@example.com" }],
      inboundRows: [{ created_at: "2026-11-23T12:00:00.000Z", customer_e164: SIBLING }]
    });
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 1)],
      dupOpts()
    );
    expect(plans.map((p) => p.step.index)).toEqual([1]);
    expect(held).toEqual([]);
  });

  it("keeps the plan when the plan's own number replied, even though a sibling also replied", async () => {
    const SIBLING = "+15551234568";
    const { client } = dupDb({
      smsRows: [],
      siblingRows: [{ customer_e164: SIBLING, alias_e164s: [], email: "jane@example.com" }],
      inboundRows: [
        { created_at: "2026-11-23T12:00:00.000Z", customer_e164: PHONE },
        { created_at: "2026-11-23T12:05:00.000Z", customer_e164: SIBLING }
      ]
    });
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 1)],
      dupOpts()
    );
    // The duplicate guard keeps it: the inbound-reply guard holds it
    // later, as a reply, not as a possible wrong number.
    expect(plans.map((p) => p.step.index)).toEqual([1]);
    expect(held).toEqual([]);
  });

  it("the targeted override releases only the named plans and others stay held", async () => {
    const { client } = dupDb({
      smsRows: [
        {
          created_at: MANUAL_AT,
          source: "mcp",
          body: "Hi Jane, the Black Friday deal is live now",
          run_id: null
        }
      ]
    });
    // A payment-flow contact's steps 4 and 7 are released; a VIP target
    // on another run stays held.
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 4), dupPlan(RUN_A, 7), dupPlan(RUN_B, 1)],
      dupOpts({
        skipTimes: [
          [`${RUN_A}:4`, SKIP_AT],
          [`${RUN_A}:7`, SKIP_AT],
          [`${RUN_B}:1`, SKIP_AT]
        ],
        runTimes: [
          [RUN_A, "2026-11-20T18:00:00.000Z"],
          [RUN_B, "2026-11-20T18:00:00.000Z"]
        ],
        allowDuplicateFor: new Set([`${RUN_A}:4`, `${RUN_A}:7`])
      })
    );
    expect(plans.map((p) => `${p.originalRunId}:${p.step.index}`).sort()).toEqual([
      `${RUN_A}:4`,
      `${RUN_A}:7`
    ]);
    expect(held).toHaveLength(1);
    expect(held[0].plan.originalRunId).toBe(RUN_B);
    expect(held[0].plan.step.index).toBe(1);
  });

  it("the global flag still releases everything even when a targeted set is also given", async () => {
    const { client } = dupDb({
      smsRows: [
        {
          created_at: MANUAL_AT,
          source: "mcp",
          body: "Hi Jane, the Black Friday deal is live now",
          run_id: null
        }
      ]
    });
    const { plans, held } = await applyOutOfBandDuplicateGuard(
      client,
      BIZ_ID,
      [dupPlan(RUN_A, 4), dupPlan(RUN_B, 1)],
      dupOpts({
        skipTimes: [
          [`${RUN_A}:4`, SKIP_AT],
          [`${RUN_B}:1`, SKIP_AT]
        ],
        runTimes: [
          [RUN_A, "2026-11-20T18:00:00.000Z"],
          [RUN_B, "2026-11-20T18:00:00.000Z"]
        ],
        allowDuplicate: true,
        allowDuplicateFor: new Set([`${RUN_A}:4`])
      })
    );
    expect(plans.map((p) => p.step.index).sort()).toEqual([1, 4]);
    expect(held).toEqual([]);
  });
});

describe("fetchSiblingContactPhones", () => {
  function siblingDb(
    rows: Array<{ customer_e164?: string | null; alias_e164s?: string[] | null; email?: string | null }>,
    error?: string
  ): { client: SupabaseClient } {
    return stubDb({
      query: (table) => {
        if (table === "contacts") {
          if (error) return { data: null, error: { message: error } };
          return { data: rows, error: null };
        }
        return { data: [], error: null };
      }
    });
  }

  it("returns the numbers of every contact sharing the email, excluding the plan's own phone", async () => {
    const { client } = siblingDb([
      { customer_e164: "+15551234568", alias_e164s: ["+15551234569"], email: "jane@example.com" },
      { customer_e164: "+15551234570", alias_e164s: [], email: "JANE@example.com" },
      { customer_e164: "+15551234567", alias_e164s: [], email: "jane@example.com" }
    ]);
    const phones = await fetchSiblingContactPhones(client, BIZ_ID, "jane@example.com", "+15551234567");
    expect(phones.sort()).toEqual(["+15551234568", "+15551234569", "+15551234570"]);
  });

  it("matches the email case-insensitively and ignores a contact with another email", async () => {
    const { client } = siblingDb([
      { customer_e164: "+15551234568", alias_e164s: [], email: "Jane@Example.com" },
      { customer_e164: "+15551234570", alias_e164s: [], email: "other@example.com" }
    ]);
    expect(await fetchSiblingContactPhones(client, BIZ_ID, "jane@example.com")).toEqual([
      "+15551234568"
    ]);
  });

  it("ignores email:<addr> placeholder contacts and other non-E.164 values", async () => {
    const { client } = siblingDb([
      { customer_e164: "email:jane@example.com", alias_e164s: [], email: "jane@example.com" },
      { customer_e164: "+15551234568", alias_e164s: ["not-a-number"], email: "jane@example.com" }
    ]);
    expect(await fetchSiblingContactPhones(client, BIZ_ID, "jane@example.com")).toEqual([
      "+15551234568"
    ]);
  });

  it("returns an empty list for a blank email and throws when the read fails", async () => {
    const { client } = siblingDb([]);
    expect(await fetchSiblingContactPhones(client, BIZ_ID, "   ")).toEqual([]);
    const { client: failing } = siblingDb([], "contacts boom");
    await expect(fetchSiblingContactPhones(failing, BIZ_ID, "jane@example.com")).rejects.toThrow(
      "contacts boom"
    );
  });
});

describe("siblingPhonesForPlan", () => {
  const REAL = "+15551234567";
  const TYPO = "+15551234568";
  const ALIAS = "+15551234569";
  const EMAIL = "jane@example.com";
  const ROWS = [
    { customer_e164: REAL, alias_e164s: [ALIAS], email: EMAIL },
    { customer_e164: TYPO, alias_e164s: [], email: EMAIL }
  ];

  function siblingPlan(runId: string, phone: string): RecoveryPlan {
    return {
      originalRunId: runId,
      businessId: BIZ_ID,
      flowId: FLOW_ID,
      contact: { name: "Jane", phone, email: EMAIL },
      step: { index: 1, type: "send_sms", preview: "send_sms #1" },
      stepId: "s1"
    };
  }

  function countingSiblingDb(
    rows: Array<{ customer_e164?: string | null; alias_e164s?: string[] | null; email?: string | null }>
  ): { client: SupabaseClient; reads: () => number } {
    let reads = 0;
    const { client } = stubDb({
      query: (table) => {
        if (table === "contacts") {
          reads += 1;
          return { data: rows, error: null };
        }
        return { data: [], error: null };
      }
    });
    return { client, reads: () => reads };
  }

  it("two plans sharing an email see each other's number and never their own, in both orders", async () => {
    for (const [first, second] of [
      [REAL, TYPO],
      [TYPO, REAL]
    ] as const) {
      const { client, reads } = countingSiblingDb(ROWS);
      const cache = new Map<string, SiblingContactRow[]>();
      const firstPhones = await siblingPhonesForPlan(
        client,
        BIZ_ID,
        siblingPlan(RUN_A, first),
        cache
      );
      const secondPhones = await siblingPhonesForPlan(
        client,
        BIZ_ID,
        siblingPlan(RUN_B, second),
        cache
      );
      // The corrected plan sees only the typo number, never its own phone
      // or its own alias; the typo plan sees the real number and its alias.
      expect(firstPhones.sort()).toEqual(first === REAL ? [TYPO] : [REAL, ALIAS]);
      expect(secondPhones.sort()).toEqual(second === REAL ? [TYPO] : [REAL, ALIAS]);
      // One shared sibling read for both plans, not one per plan.
      expect(reads()).toBe(1);
    }
  });

  it("excludes the plan's own number when it sits as an alias on another row", async () => {
    const { client } = countingSiblingDb([
      { customer_e164: "+15551234570", alias_e164s: [REAL], email: EMAIL },
      { customer_e164: TYPO, alias_e164s: [], email: EMAIL }
    ]);
    const cache = new Map<string, SiblingContactRow[]>();
    const phones = await siblingPhonesForPlan(client, BIZ_ID, siblingPlan(RUN_A, REAL), cache);
    expect(phones.sort()).toEqual([TYPO]);
  });

  it("returns an empty list when the plan has no email, without reading", async () => {
    const { client, reads } = countingSiblingDb(ROWS);
    const cache = new Map<string, SiblingContactRow[]>();
    const plan = siblingPlan(RUN_A, REAL);
    plan.contact.email = "   ";
    expect(await siblingPhonesForPlan(client, BIZ_ID, plan, cache)).toEqual([]);
    expect(reads()).toBe(0);
  });
});

describe("blindSourcesForPlans", () => {
  const CONN_1 = "5d9f38d5-1111-4111-8111-111111111111";
  const CONN_2 = "6e9f38d5-2222-4222-8222-222222222222";

  function blindPlan(runId: string, index: number, type = "send_sms"): RecoveryPlan {
    return {
      originalRunId: runId,
      businessId: BIZ_ID,
      flowId: FLOW_ID,
      contact: { name: "Jane", phone: "+15551234567", email: "jane@example.com" },
      step: { index, type, preview: `${type} #${index}` },
      stepId: `s${index}`
    };
  }

  it("row 2: a text step after an already-recovered owner-mailbox email is blind", () => {
    const blind = blindSourcesForPlans(
      [blindPlan(RUN_A, 4)],
      [{ index: 1, connectionId: CONN_1 }],
      new Set(),
      new Set([recoveryDedupeKey(RUN_A, 1)])
    );
    expect(blind.get(`${RUN_A}:4`)).toEqual([CONN_1]);
  });

  it("a text step after an owner-mailbox email the original run sent is blind", () => {
    const blind = blindSourcesForPlans(
      [blindPlan(RUN_A, 4)],
      [{ index: 1, connectionId: CONN_1 }],
      new Set([`${RUN_A}:1`]),
      new Set()
    );
    expect(blind.get(`${RUN_A}:4`)).toEqual([CONN_1]);
  });

  it("a step is not blind when the earlier owner-mailbox email never sent", () => {
    const blind = blindSourcesForPlans(
      [blindPlan(RUN_A, 4)],
      [{ index: 1, connectionId: CONN_1 }],
      new Set(),
      new Set()
    );
    expect(blind.has(`${RUN_A}:4`)).toBe(false);
  });

  it("a step is not blind when the earlier step is a text, not an owner-mailbox email", () => {
    const blind = blindSourcesForPlans(
      [blindPlan(RUN_A, 4)],
      [],
      new Set([`${RUN_A}:1`]),
      new Set([recoveryDedupeKey(RUN_A, 1)])
    );
    expect(blind.has(`${RUN_A}:4`)).toBe(false);
  });

  it("the plan's own step type does not make it blind: only earlier owner emails count", () => {
    const blind = blindSourcesForPlans(
      [blindPlan(RUN_A, 1, "send_email")],
      [{ index: 1, connectionId: CONN_1 }],
      new Set(),
      new Set()
    );
    expect(blind.has(`${RUN_A}:1`)).toBe(false);
  });

  it("collects both connections when two earlier owner emails sent", () => {
    const blind = blindSourcesForPlans(
      [blindPlan(RUN_A, 4)],
      [
        { index: 1, connectionId: CONN_1 },
        { index: 2, connectionId: CONN_2 }
      ],
      new Set([`${RUN_A}:1`, `${RUN_A}:2`]),
      new Set()
    );
    expect(blind.get(`${RUN_A}:4`)).toEqual([CONN_1, CONN_2]);
  });
});

describe("resolveOwnerMailboxConnection", () => {
  const CONN_ID = "4c8f27c4-1111-4111-8111-111111111111";
  const rows = [
    { id: CONN_ID, provider_config_key: "outlook", transport: "direct", is_active: true },
    {
      id: "aaaaaaaa-1111-4111-8111-111111111111",
      provider_config_key: "gmail",
      transport: "direct",
      is_active: true
    },
    {
      id: "bbbbbbbb-1111-4111-8111-111111111111",
      provider_config_key: "outlook",
      transport: "direct",
      is_active: false
    },
    {
      id: "cccccccc-1111-4111-8111-111111111111",
      provider_config_key: "outlook",
      transport: "nango",
      is_active: true
    },
    {
      id: "dddddddd-1111-4111-8111-111111111111",
      provider_config_key: "calendly",
      transport: "direct",
      is_active: true
    }
  ];

  it("resolves a live Outlook connection to microsoft and a Gmail one to google", () => {
    expect(resolveOwnerMailboxConnection(rows, CONN_ID)).toEqual({
      status: "ok",
      provider: "microsoft",
      connectionId: CONN_ID
    });
    expect(
      resolveOwnerMailboxConnection(rows, "aaaaaaaa-1111-4111-8111-111111111111")
    ).toEqual({
      status: "ok",
      provider: "google",
      connectionId: "aaaaaaaa-1111-4111-8111-111111111111"
    });
  });

  it("reports a missing connection, a deactivated one, and a dead nango row", () => {
    expect(resolveOwnerMailboxConnection(rows, "eeeeeeee-1111-4111-8111-111111111111")).toEqual({
      status: "not_found",
      connectionId: "eeeeeeee-1111-4111-8111-111111111111"
    });
    expect(
      resolveOwnerMailboxConnection(rows, "bbbbbbbb-1111-4111-8111-111111111111")
    ).toEqual({
      status: "disconnected",
      connectionId: "bbbbbbbb-1111-4111-8111-111111111111"
    });
    expect(
      resolveOwnerMailboxConnection(rows, "cccccccc-1111-4111-8111-111111111111")
    ).toEqual({
      status: "disconnected",
      connectionId: "cccccccc-1111-4111-8111-111111111111"
    });
  });

  it("reports a connection that is not an email mailbox", () => {
    expect(
      resolveOwnerMailboxConnection(rows, "dddddddd-1111-4111-8111-111111111111")
    ).toEqual({
      status: "not_email",
      providerConfigKey: "calendly",
      connectionId: "dddddddd-1111-4111-8111-111111111111"
    });
  });
});

describe("describeOwnerMailboxConnection", () => {
  const CONN_ID = "4c8f27c4-1111-4111-8111-111111111111";
  it("prints the owner send line, and warns loudly for every bad state", () => {
    expect(
      describeOwnerMailboxConnection(
        { status: "ok", provider: "microsoft", connectionId: CONN_ID },
        "e1"
      )
    ).toBe(`Email step e1 sends as owner via microsoft connection ${CONN_ID}`);
    expect(
      describeOwnerMailboxConnection({ status: "not_found", connectionId: CONN_ID }, "e1")
    ).toContain("WARNING:");
    expect(
      describeOwnerMailboxConnection({ status: "not_found", connectionId: CONN_ID }, "e1")
    ).toContain("not connected for this business");
    expect(
      describeOwnerMailboxConnection({ status: "disconnected", connectionId: CONN_ID }, "e1")
    ).toContain("no longer connected");
    expect(
      describeOwnerMailboxConnection({ status: "disconnected", connectionId: CONN_ID }, "e1")
    ).toContain("does not check is_active");
    expect(
      describeOwnerMailboxConnection(
        { status: "not_email", providerConfigKey: "calendly", connectionId: CONN_ID },
        "e1"
      )
    ).toContain("not an email mailbox");
  });
});

describe("email provider key parity (sender_identity vs connections)", () => {
  it("shares one canonical list: connections re-exports the Deno module", () => {
    // Reference equality pins the re-export: on the old code the two
    // modules each held their own copy, so this fails even though the
    // values match. A future local copy fails the same way.
    expect(nodeEmailProviderConfigKeys).toBe(denoEmailProviderConfigKeys);
    expect([...nodeEmailProviderConfigKeys]).toEqual([
      "google-mail",
      "gmail",
      "google",
      "outlook"
    ]);
  });

  it("agrees on the provider mapping and the mailbox check for every key", () => {
    const keys = [
      "google-mail",
      "gmail",
      "google",
      "outlook",
      "calendly",
      "outlook-calendar",
      "nango",
      ""
    ];
    for (const key of keys) {
      expect(nodeProviderFromKey(key)).toBe(denoProviderFromKey(key));
      expect(nodeIsEmailProviderConfigKey(key)).toBe(denoIsEmailProviderConfigKey(key));
    }
  });
});

describe("refuseVpsBusiness", () => {
  function vpsDb(mode: string | null | undefined, error?: string): { client: SupabaseClient } {
    return stubDb({
      query: (table) => {
        if (table === "businesses") {
          if (error) return { data: null, error: { message: error } };
          if (mode === undefined) return { data: [], error: null };
          return { data: [{ data_residency_mode: mode }], error: null };
        }
        return { data: [], error: null };
      }
    });
  }

  it("refuses a VPS business with a message naming the mode", async () => {
    const { client } = vpsDb("vps");
    const refusal = await refuseVpsBusiness(client, BIZ_ID);
    expect(refusal).toContain("data_residency_mode = 'vps'");
    expect(refusal).toContain(BIZ_ID);
  });

  it("returns null for a supabase business, an unset mode, and a missing row", async () => {
    const { client: supabase } = vpsDb("supabase");
    await expect(refuseVpsBusiness(supabase, BIZ_ID)).resolves.toBeNull();
    const { client: unset } = vpsDb(null);
    await expect(refuseVpsBusiness(unset, BIZ_ID)).resolves.toBeNull();
    const { client: missing } = vpsDb(undefined);
    await expect(refuseVpsBusiness(missing, BIZ_ID)).resolves.toBeNull();
  });

  it("throws when the business read fails, so the caller aborts instead of planning blind", async () => {
    const { client } = vpsDb("vps", "business boom");
    await expect(refuseVpsBusiness(client, BIZ_ID)).rejects.toThrow("business boom");
  });
});

describe("main: VPS refusal before any read", () => {
  const savedEnv = {
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY
  };

  beforeEach(() => {
    // Fake keys only: setup-env.ts deletes the live ones, and the suite
    // contract allows tests to fake keys in their own beforeEach.
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fake.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-role-key";
  });

  afterEach(() => {
    mockSupabaseClientHolder.client = null;
    if (savedEnv.NEXT_PUBLIC_SUPABASE_URL === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_URL = savedEnv.NEXT_PUBLIC_SUPABASE_URL;
    }
    if (savedEnv.SUPABASE_URL === undefined) {
      delete process.env.SUPABASE_URL;
    } else {
      process.env.SUPABASE_URL = savedEnv.SUPABASE_URL;
    }
    if (savedEnv.SUPABASE_SERVICE_ROLE_KEY === undefined) {
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    } else {
      process.env.SUPABASE_SERVICE_ROLE_KEY = savedEnv.SUPABASE_SERVICE_ROLE_KEY;
    }
  });

  /**
   * A bespoke stub chain: the shared FakeQuery has no .maybeSingle(), and
   * main() reads ai_flows then businesses before anything else. The
   * supabase-mode control throws on the Telnyx read to prove it happens.
   */
  function vpsClient(mode: string | null): { client: SupabaseClient; tables: string[] } {
    const tables: string[] = [];
    const chain = {
      select: (_cols: string) => chain,
      eq: (_col: string, _val: unknown) => chain,
      maybeSingle: async () => {
        const table = tables[tables.length - 1];
        if (table === "ai_flows") {
          return {
            data: {
              id: FLOW_ID,
              business_id: BIZ_ID,
              name: "Test flow",
              enabled: true,
              definition: { version: 1, trigger: { channel: "manual" }, steps: [] }
            },
            error: null
          };
        }
        if (table === "businesses") {
          return { data: { data_residency_mode: mode }, error: null };
        }
        if (table === "business_telnyx_settings") {
          throw new Error("telnyx read reached");
        }
        return { data: null, error: null };
      }
    };
    const client = {
      from: (table: string) => {
        tables.push(table);
        return chain;
      },
      rpc: async () => ({ data: null, error: null })
    };
    return { client: client as unknown as SupabaseClient, tables };
  }

  it("refuses a VPS business with exit 2 after reading only ai_flows then businesses", async () => {
    const { client, tables } = vpsClient("vps");
    mockSupabaseClientHolder.client = client;
    const code = await main([
      "node",
      "rerun-skipifbooked-skipped.ts",
      "--flow-id",
      FLOW_ID,
      "--contact",
      "+15551234567"
    ]);
    expect(code).toBe(2);
    expect(tables).toEqual(["ai_flows", "businesses"]);
  });

  it("reads the Telnyx settings for a supabase business: the refusal is VPS-only", async () => {
    const { client, tables } = vpsClient("supabase");
    mockSupabaseClientHolder.client = client;
    const code = await main([
      "node",
      "rerun-skipifbooked-skipped.ts",
      "--flow-id",
      FLOW_ID,
      "--contact",
      "+15551234567"
    ]);
    // The Telnyx read throws, so main() returns 1; the point is the read
    // happened at all, which the VPS path never reaches.
    expect(code).toBe(1);
    expect(tables).toEqual(["ai_flows", "businesses", "business_telnyx_settings"]);
  });
});
