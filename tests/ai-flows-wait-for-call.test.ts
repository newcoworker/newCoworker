import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AiFlowValidationError,
  parseAiFlowDefinition,
  validateDefinitionSemantics
} from "@/lib/ai-flows/schema";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";
import {
  capturedCallVars,
  capturedSpoken,
  capturedVarSuffix
} from "../supabase/functions/_shared/ai_flows/call_capture";
import {
  waitCallFinishedOwnership,
  waitCallOutcomeFromResume,
  waitCallSessionOwnerRunId,
  waitForCallFinishResult
} from "../supabase/functions/_shared/ai_flows/wait_for_call_resume";
import { suppressedSmsCallControlIdsFromStepResults } from "../supabase/functions/_shared/sms_suppressed_backstop";
import type { FlowStep } from "../supabase/functions/_shared/ai_flows/types";

const PARTNER = "+14155550107";

const waitFlow = (step: Record<string, unknown>, trailing: Record<string, unknown>[] = []) => ({
  version: 1,
  trigger: { channel: "sms", conditions: [{ type: "has_url" }] },
  steps: [
    { id: "wait", type: "wait_for_call", fromE164: PARTNER, ...step },
    ...trailing
  ]
});

describe("wait_for_call: authoring", () => {
  it("accepts the minimal shape", () => {
    const def = parseAiFlowDefinition(waitFlow({}));
    expect(validateDefinitionSemantics(def)).toEqual([]);
  });

  it("requires an E.164 partner line", () => {
    expect(() =>
      parseAiFlowDefinition({
        version: 1,
        trigger: { channel: "sms", conditions: [{ type: "has_url" }] },
        steps: [{ id: "wait", type: "wait_for_call", fromE164: "4155550107" }]
      })
    ).toThrow(AiFlowValidationError);
  });

  it("publishes the captured fields so later steps can template them", () => {
    // The whole point of the step is that the follow-up can USE what the AI got
    // out of the person, so a send referencing them must validate.
    const def = parseAiFlowDefinition(
      waitFlow({}, [
        {
          id: "tell_dave",
          type: "send_sms",
          to: "+16025550121",
          body: "Seller said {{vars.call_phone}} ({{vars.call_name}}) at {{vars.call_address}}"
        }
      ])
    );
    expect(validateDefinitionSemantics(def)).toEqual([]);
  });

  it("honours a custom capturePrefix when publishing them", () => {
    const def = parseAiFlowDefinition(
      waitFlow({ capturePrefix: "spoken_" }, [
        {
          id: "tell_dave",
          type: "send_sms",
          to: "+16025550121",
          body: "Seller said {{vars.spoken_phone}}"
        }
      ])
    );
    expect(validateDefinitionSemantics(def)).toEqual([]);
    // ...and the DEFAULT prefix is no longer in scope, so a copy/paste from
    // another flow fails at save time instead of rendering blank on a live lead.
    expect(() =>
      parseAiFlowDefinition(
        waitFlow({ capturePrefix: "spoken_" }, [
          {
            id: "tell_dave",
            type: "send_sms",
            to: "+16025550121",
            body: "Seller said {{vars.call_phone}}"
          }
        ])
      )
    ).toThrow(AiFlowValidationError);
  });

  it("publishes the outcome's _label and _reason companions, like place_ai_call", () => {
    // The run really does produce them: wait_for_call shares the awaiting_call
    // park and the timeout sweep with place_ai_call, so its "no_call" outcome
    // reaches callOutcomeLabel and lands as {{vars.<saveAs>_label}} ("no call
    // came in"). Amy Laidlaw's live HomeLight run 5ac0ee1b carried
    // hl_call_outcome_label and hl_call_outcome_reason in its context.
    //
    // Only the authoring validator disagreed: it registered the companions for
    // place_ai_call and not here, so a flow that templated the phrase failed to
    // save. That is precisely the failure the neighbouring capture-fields
    // comment warns about, an unregistered var the run genuinely produces.
    const def = parseAiFlowDefinition(
      waitFlow({ saveAs: "hl_call_outcome" }, [
        {
          id: "tell_dave",
          type: "send_sms",
          to: "+16025550121",
          body: "HomeLight claim call: {{vars.hl_call_outcome_label}} ({{vars.hl_call_outcome_reason}}).",
          when: { var: "hl_call_outcome", notEquals: "no_call" }
        }
      ])
    );
    expect(validateDefinitionSemantics(def)).toEqual([]);
  });

  it("scopes the companions to the step's own saveAs", () => {
    // A copy/paste from a flow whose wait step used the default name must
    // still fail, the same way a mismatched capturePrefix does.
    expect(() =>
      parseAiFlowDefinition(
        waitFlow({ saveAs: "hl_call_outcome" }, [
          {
            id: "tell_dave",
            type: "send_sms",
            to: "+16025550121",
            body: "Claim call: {{vars.call_outcome_label}}."
          }
        ])
      )
    ).toThrow(AiFlowValidationError);
  });

  it("publishes the outcome var for a later branch", () => {
    const def = parseAiFlowDefinition(
      waitFlow({ saveAs: "hl_call" }, [
        {
          id: "note",
          type: "notify_owner",
          message: "Call outcome: {{vars.hl_call}}",
          when: { var: "hl_call", equals: "no_call" }
        }
      ])
    );
    expect(validateDefinitionSemantics(def)).toEqual([]);
  });

  it("accepts a backfill mapping and registers its target", () => {
    // The contact record and the customer's intro text need ONE number, and the
    // partner may never supply one, so the spoken value has to be able to fill
    // the flow's canonical var.
    const def = parseAiFlowDefinition(
      waitFlow({ backfill: [{ from: "phone", to: "lead_phone" }] }, [
        {
          id: "save",
          type: "upsert_customer",
          phoneVar: "lead_phone",
          nameVar: "call_name"
        }
      ])
    );
    expect(validateDefinitionSemantics(def)).toEqual([]);
  });

  it("rejects a backfill that names an illegal var", () => {
    expect(() =>
      parseAiFlowDefinition(waitFlow({ backfill: [{ from: "phone", to: "Lead Phone" }] }))
    ).toThrow(AiFlowValidationError);
    expect(() =>
      parseAiFlowDefinition(waitFlow({ backfill: [{ from: "Phone!", to: "lead_phone" }] }))
    ).toThrow(AiFlowValidationError);
  });

  it("is rejected inside a voice flow (it parks the batch worker)", () => {
    expect(() =>
      parseAiFlowDefinition({
        version: 1,
        trigger: { channel: "voice" },
        steps: [{ id: "wait", type: "wait_for_call", fromE164: PARTNER }]
      })
    ).toThrow(AiFlowValidationError);
  });
});

describe("wait_for_call: planning", () => {
  const plan = (step: Record<string, unknown>, vars: Record<string, unknown> = {}) =>
    planStep({ id: "wait", type: "wait_for_call", fromE164: PARTNER, ...step } as FlowStep, {
      vars,
      trigger: {}
    } as never);

  it("defaults the window, timeout, outcome var and prefix", () => {
    const p = plan({});
    expect(p.ok).toBe(true);
    expect(p.ok && p.action).toMatchObject({
      kind: "wait_for_call",
      fromE164: PARTNER,
      withinMinutes: 30,
      timeoutMinutes: 60,
      saveAs: "call_outcome",
      capturePrefix: "call_",
      backfill: [],
      resumed: false,
      // 0 = the historical behavior: attach to a call that is already live, or
      // return "no_call" immediately. Waiting for one to START is opt-in
      // because every minute of it delays every step after this one.
      awaitStartMinutes: 0
    });
  });

  it("passes a backfill mapping through, dropping half-written entries", () => {
    const p = plan({
      backfill: [
        { from: "phone", to: "lead_phone" },
        { from: "", to: "lead_name" }
      ]
    });
    expect(p.ok && (p.action as { backfill: unknown }).backfill).toEqual([
      { from: "phone", to: "lead_phone" }
    ]);
  });

  it("clamps an out-of-range window and timeout rather than refusing", () => {
    const p = plan({ withinMinutes: 9999, timeoutMinutes: 99999 });
    expect(p.ok && p.action).toMatchObject({ withinMinutes: 120, timeoutMinutes: 1440 });
  });

  it("carries awaitStartMinutes through, clamped to 0..60", () => {
    for (const [given, want] of [
      [3, 3],
      [0, 0],
      [-5, 0],
      [9999, 60],
      [2.4, 2]
    ] as Array<[number, number]>) {
      const p = plan({ awaitStartMinutes: given });
      expect(p.ok && p.action).toMatchObject({ awaitStartMinutes: want });
    }
  });

  it("reports the return trip so the worker hydrates instead of parking twice", () => {
    // Unlike place_ai_call the marker does NOT short-circuit the step: coming
    // back from the park is exactly when the captured fields exist to be read.
    const p = plan({}, { __waited_call_wait: "1" });
    expect(p.ok && p.action).toMatchObject({ kind: "wait_for_call", resumed: true });
  });

  it("keys the marker per step, so two waits in one flow are independent", () => {
    const other = planStep(
      { id: "wait2", type: "wait_for_call", fromE164: PARTNER } as FlowStep,
      { vars: { __waited_call_wait: "1" }, trigger: {} } as never
    );
    expect(other.ok && other.action).toMatchObject({ resumed: false });
  });
});

describe("capturedCallVars", () => {
  const NONE = {
    call_name: "none",
    call_phone: "none",
    call_email: "none",
    call_address: "none",
    call_timeframe: "none",
    call_notes: "none"
  };

  it("namespaces what the AI captured", () => {
    expect(capturedCallVars({ name: "Duane", phone: "+16025550100" }, "call_")).toEqual({
      ...NONE,
      call_name: "Duane",
      call_phone: "+16025550100"
    });
  });

  it('publishes "none" for what the AI did not get, so a label never dangles', () => {
    // A team text reading "Seller said on the call: " is the failure this
    // avoids, and `notEquals: "none"` needs a real value to test against.
    expect(capturedCallVars({ phone: "   ", name: "Duane" }, "call_")).toEqual({
      ...NONE,
      call_name: "Duane"
    });
    expect(capturedCallVars(null, "call_")).toEqual(NONE);
    expect(capturedCallVars(undefined, "call_")).toEqual(NONE);
    expect(capturedCallVars({ phone: 42 } as never, "call_")).toEqual(NONE);
  });

  it("normalizes owner-authored capture-field names into legal vars", () => {
    // captureFields is free text ("reason for calling"), so it cannot be
    // trusted to already be var-shaped.
    expect(capturedCallVars({ "Reason For Calling!": "downsizing" }, "call_")).toEqual({
      ...NONE,
      call_reason_for_calling: "downsizing"
    });
    expect(capturedVarSuffix("  --  ")).toBe("");
    expect(capturedCallVars({ "!!": "x" }, "call_")).toEqual(NONE);
  });

  it("capturedSpoken reads through the none sentinel", () => {
    const vars = capturedCallVars({ phone: "+16025550100" }, "call_");
    expect(capturedSpoken(vars, "call_", "phone")).toBe("+16025550100");
    expect(capturedSpoken(vars, "call_", "email")).toBe("");
    expect(capturedSpoken({}, "call_", "phone")).toBe("");
  });
});

describe("waitCallOutcomeFromResume", () => {
  it("maps a sweep timeout to no_call when no session was linked", () => {
    expect(waitCallOutcomeFromResume({ resumedOutcome: "no_answer" })).toEqual({
      outcome: "no_call",
      timedOut: true
    });
    expect(waitCallOutcomeFromResume({ resumedOutcome: "" })).toEqual({
      outcome: "no_call",
      timedOut: false
    });
  });

  it("keeps a bridge or hangup answered outcome", () => {
    expect(
      waitCallOutcomeFromResume({ resumedOutcome: "answered", sessionStatus: "done" })
    ).toEqual({ outcome: "answered", timedOut: false });
  });

  it("treats a timed-out wait as answered when the inbound session already existed", () => {
    // HomeLight Referral run 61550503: wait parked on the 415 inbound, AI
    // spoke ~10 minutes, hangup did not resume, sweep wrote no_answer.
    expect(
      waitCallOutcomeFromResume({ resumedOutcome: "no_answer", sessionStatus: "done" })
    ).toEqual({ outcome: "answered", timedOut: true });
    expect(
      waitCallOutcomeFromResume({ resumedOutcome: "no_answer", sessionStatus: "ai_intake" })
    ).toEqual({ outcome: "answered", timedOut: true });
  });
});

describe("waitForCallFinishResult", () => {
  it("keeps the call tie when the partner call already finished", () => {
    // The already-finished path never stamps context.flow_run (the link
    // RPC only takes a live ai_intake session), so the completed step
    // result is the owning run's only durable tie to the call. The
    // suppressed-SMS backstop collects exactly this field from step
    // results to count a voice owner summary for the call as handled.
    const result = waitForCallFinishResult({
      detail: { waited: false },
      outcome: "answered",
      captured: ["call_phone"],
      backfilled: [],
      callControlId: "call-finished-1"
    });
    expect(result).toEqual({
      waited: false,
      outcome: "answered",
      captured: ["call_phone"],
      backfilled: [],
      call_control_id: "call-finished-1"
    });
    expect(suppressedSmsCallControlIdsFromStepResults([result])).toEqual([
      "call-finished-1"
    ]);
  });

  it("records no call id when there is no session this run may claim", () => {
    // call_owned_by_another_run and the no-call finishes pass a null
    // session: another referral's call must never be tied to this run.
    for (const callControlId of [null, undefined, ""]) {
      const result = waitForCallFinishResult({
        detail: { waited: false, reason: "call_owned_by_another_run" },
        outcome: "no_call",
        captured: [],
        backfilled: [],
        callControlId
      });
      expect(result).toEqual({
        waited: false,
        reason: "call_owned_by_another_run",
        outcome: "no_call",
        captured: [],
        backfilled: []
      });
      expect(suppressedSmsCallControlIdsFromStepResults([result])).toEqual([]);
    }
  });

  it("worker finish passes the session call id, and null for another run's call", () => {
    const worker = readFileSync(
      new URL("../supabase/functions/ai-flow-worker/index.ts", import.meta.url),
      "utf8"
    );
    expect(worker).toContain(
      "callControlId: opts?.recordCallId === false ? null : from?.call_control_id ?? null"
    );
    // The owned-by-another-run exit hydrates from nothing, so its
    // finish can never record that call against this run.
    expect(worker).toContain(
      'return finish("no_call", { waited: false, reason: "call_owned_by_another_run" }, null);'
    );
    // The already-finished exit finishes from the session it found.
    expect(worker).toContain('return finish("answered", { waited: false }, sess);');
  });
});

describe("finished-call ownership", () => {
  const RUN = "00000000-0000-4000-8000-0000000000aa";
  const OTHER_RUN = "00000000-0000-4000-8000-0000000000cc";

  it("reads the flow_run owner stamp, treating junk as unlinked", () => {
    expect(waitCallSessionOwnerRunId({ flow_run: { run_id: RUN } })).toBe(RUN);
    expect(waitCallSessionOwnerRunId({ flow_run: { run_id: ` ${RUN} ` } })).toBe(RUN);
    for (const context of [
      null,
      undefined,
      "junk",
      {},
      { flow_run: null },
      { flow_run: "junk" },
      { flow_run: {} },
      { flow_run: { run_id: 42 } },
      { flow_run: { run_id: "  " } }
    ]) {
      expect(waitCallSessionOwnerRunId(context)).toBeNull();
    }
  });

  it("refuses a finished session linked to another run", () => {
    // The other referral's call: no hydration, no call id recorded,
    // whatever the step-claim lookup would have said.
    for (const otherRunClaim of ["claimed", "unclaimed", "unknown", "not_checked"] as const) {
      expect(
        waitCallFinishedOwnership({ ownerRunId: OTHER_RUN, runId: RUN, otherRunClaim })
      ).toBe("refuse_owned_by_another_run");
    }
  });

  it("records the id for a finished session linked to this run", () => {
    expect(
      waitCallFinishedOwnership({ ownerRunId: RUN, runId: RUN, otherRunClaim: "not_checked" })
    ).toBe("finish_record_call_id");
  });

  it("refuses an unlinked finished call another run already claimed", () => {
    expect(
      waitCallFinishedOwnership({ ownerRunId: null, runId: RUN, otherRunClaim: "claimed" })
    ).toBe("refuse_owned_by_another_run");
  });

  it("finishes without the id when the claim lookup errored", () => {
    // Fail closed on the tie only: captured details still hydrate,
    // but the backstop sees no call id and alerts past grace.
    expect(
      waitCallFinishedOwnership({ ownerRunId: null, runId: RUN, otherRunClaim: "unknown" })
    ).toBe("finish_without_call_id");
  });

  it("still records an unlinked finished call nobody else claimed", () => {
    // The already-finished unowned partner call keeps its tie, so
    // its voice owner summary counts as this lead's team notice.
    for (const otherRunClaim of ["unclaimed", "not_checked"] as const) {
      expect(
        waitCallFinishedOwnership({ ownerRunId: null, runId: RUN, otherRunClaim })
      ).toBe("finish_record_call_id");
    }
  });

  it("worker guards finished and resumed exits before hydrating", () => {
    const worker = readFileSync(
      new URL("../supabase/functions/ai-flow-worker/index.ts", import.meta.url),
      "utf8"
    );
    // Resumed: a session flow_run-linked to a different run refuses
    // before finish can hydrate from it.
    expect(worker).toContain("const resumedOwnerRunId = waitCallSessionOwnerRunId(sess?.context);");
    expect(worker).toContain(
      "if (resumedOwnerRunId !== null && resumedOwnerRunId !== run.id) {"
    );
    // Finished unlinked: the step-claim lookup is scoped to this
    // business and excludes this run, and an error fails closed on
    // recording the id rather than refusing the finish.
    expect(worker).toContain('.eq("result->>call_control_id", sess.call_control_id)');
    expect(worker).toContain('.neq("run_id", run.id)');
    expect(worker).toContain('otherRunClaim = "unknown";');
    expect(worker).toContain("recordCallId: false");
    // No raw session-context write anywhere in the guard.
    expect(worker).not.toContain('.from("voice_handoff_sessions")\n      .update(');
  });
});
