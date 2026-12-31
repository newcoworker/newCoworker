import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  answeredByFromReachContext,
  callOutcomeAnsweredBy,
  callOutcomeCompanionVars,
  liveHandoffAnsweredBy,
  nameLiveHandoffTeammate
} from "../supabase/functions/_shared/ai_flows/call_outcome_meta";
import { resumeFlowRunWithCallOutcome } from "../supabase/functions/_shared/ai_flows/call_outcome";
import { isStaffLeadHandoffQuestion } from "../supabase/functions/_shared/staff_lead_question";

/**
 * Item B (Dec 19): a live transfer connected a lead to Gabrielle Mota, but
 * the team alert only said "a teammate", and the owner's follow-up question
 * got no reply because staff assistant replies were off. Two halves:
 * the alert names who actually answered, and a direct owner/team question
 * about a lead or handoff is answered even with staff replies off, while
 * claim replies and Stop keep behaving exactly as before.
 */

describe("call outcome answered-by companion", () => {
  it("declares the answered_by companion beside reason and label", () => {
    expect(callOutcomeCompanionVars("call_outcome")).toEqual([
      "call_outcome_reason",
      "call_outcome_label",
      "call_outcome_answered_by"
    ]);
  });

  it("names the teammate who answered a transferred call", () => {
    expect(callOutcomeAnsweredBy("transferred", "Gabrielle Mota")).toBe("Gabrielle Mota");
    expect(callOutcomeAnsweredBy("transferred", "  Gabrielle Mota  ")).toBe("Gabrielle Mota");
  });

  it("falls back to exactly 'a teammate' only when the answerer is unknown", () => {
    expect(callOutcomeAnsweredBy("transferred")).toBe("a teammate");
    expect(callOutcomeAnsweredBy("transferred", "")).toBe("a teammate");
    expect(callOutcomeAnsweredBy("transferred", null)).toBe("a teammate");
  });

  it("is empty when nobody was connected live", () => {
    expect(callOutcomeAnsweredBy("answered", "Gabrielle Mota")).toBe("");
    expect(callOutcomeAnsweredBy("no_answer")).toBe("");
    expect(callOutcomeAnsweredBy("not_placed")).toBe("");
  });

  it("reads the answerer from the reach ladder stamps on the session", () => {
    const context = {
      reach_targets: {
        targets: [
          { name: "Dave Lane", e164: "+14805550101" },
          { name: "Gabrielle Mota", e164: "+14805550102" }
        ]
      },
      reach_bridged: { attempt: 1 }
    };
    expect(answeredByFromReachContext(context)).toBe("Gabrielle Mota");
  });

  it("returns null when the reach stamps cannot prove who answered", () => {
    expect(answeredByFromReachContext(null)).toBeNull();
    expect(answeredByFromReachContext({})).toBeNull();
    expect(
      answeredByFromReachContext({ reach_bridged: { attempt: 0 } })
    ).toBeNull();
    expect(
      answeredByFromReachContext({
        reach_targets: { targets: [{ name: "Dave Lane" }] },
        reach_bridged: { attempt: 5 }
      })
    ).toBeNull();
    expect(
      answeredByFromReachContext({
        reach_targets: { targets: [{ name: "  " }] },
        reach_bridged: { attempt: 0 }
      })
    ).toBeNull();
    expect(
      answeredByFromReachContext({
        reach_targets: { targets: "nope" },
        reach_bridged: { attempt: 0 }
      })
    ).toBeNull();
    expect(
      answeredByFromReachContext({
        reach_targets: { targets: [{ name: "Dave Lane" }] },
        reach_bridged: { attempt: "0" }
      })
    ).toBeNull();
    expect(
      answeredByFromReachContext({
        reach_targets: { targets: [{ name: "Dave Lane" }] },
        reach_bridged: { attempt: -1 }
      })
    ).toBeNull();
    expect(
      answeredByFromReachContext({
        reach_targets: { targets: [null] },
        reach_bridged: { attempt: 0 }
      })
    ).toBeNull();
  });
});

describe("naming the teammate in the handoff alert", () => {
  const offer =
    "AI HANDOFF: Herb Wuesthoff\n" +
    "The AI connected them LIVE to a teammate just now, so someone has the full story. " +
    "Claim it so this lead has an owner.\n\nReply 1 to claim or 2 to pass.";

  it("substitutes the actual answerer into the hardcoded offer wording", () => {
    const vars = { call_outcome: "transferred", call_outcome_answered_by: "Gabrielle Mota" };
    expect(liveHandoffAnsweredBy(vars)).toBe("Gabrielle Mota");
    expect(nameLiveHandoffTeammate(offer, vars)).toContain(
      "The AI connected them LIVE to Gabrielle Mota just now"
    );
    expect(nameLiveHandoffTeammate(offer, vars)).not.toContain("a teammate");
  });

  it("keeps 'a teammate' when the answerer is unknown", () => {
    const vars = { call_outcome: "transferred", call_outcome_answered_by: "a teammate" };
    expect(liveHandoffAnsweredBy(vars)).toBeNull();
    expect(nameLiveHandoffTeammate(offer, vars)).toBe(offer);
    expect(nameLiveHandoffTeammate(offer, {})).toBe(offer);
  });

  it("ignores a stale answered_by beside a non-transferred outcome", () => {
    const vars = { call_outcome: "no_answer", call_outcome_answered_by: "Gabrielle Mota" };
    expect(liveHandoffAnsweredBy(vars)).toBeNull();
    expect(nameLiveHandoffTeammate(offer, vars)).toBe(offer);
  });

  it("appends the name when the offer wording has no generic phrase to replace", () => {
    const vars = { attempt_1: "transferred", attempt_1_answered_by: "Gabrielle Mota" };
    expect(nameLiveHandoffTeammate("New lead: Herb. Reply 1 to claim.", vars)).toBe(
      "New lead: Herb. Reply 1 to claim.\nConnected live to Gabrielle Mota."
    );
  });

  it("skips unrelated vars and non-string answered_by values", () => {
    expect(
      liveHandoffAnsweredBy({
        lead_name: "Herb Wuesthoff",
        call_outcome: "transferred",
        call_outcome_answered_by: 42
      })
    ).toBeNull();
    expect(
      liveHandoffAnsweredBy({
        call_outcome: "transferred",
        call_outcome_answered_by: "   "
      })
    ).toBeNull();
  });

  it("does not append twice when the name is already in the text", () => {
    const vars = { call_outcome: "transferred", call_outcome_answered_by: "Gabrielle Mota" };
    const text = "Gabrielle Mota already spoke with Herb. Reply 1 to claim.";
    expect(nameLiveHandoffTeammate(text, vars)).toBe(text);
  });
});

describe("resume stamps who answered", () => {
  function makeDb() {
    const calls: Array<{ name: string; args: unknown[] }> = [];
    const results = [
      {
        data: {
          id: "run-1",
          status: "awaiting_call",
          context: {
            vars: { lead_name: "Herb Wuesthoff", call_outcome_answered_by: "Stale Name" },
            waiting_call: { step_index: 2 }
          },
          revision: 3
        },
        error: null
      },
      { data: [{ id: "run-1" }], error: null }
    ];
    let idx = 0;
    const next = () => results[idx++] ?? { data: null, error: null };
    const from = () => {
      const builder: Record<string, unknown> = {};
      for (const m of ["select", "update", "eq"]) {
        builder[m] = (...args: unknown[]) => {
          calls.push({ name: m, args });
          return builder;
        };
      }
      builder["maybeSingle"] = async () => next();
      builder["then"] = (resolve: (v: unknown) => unknown) =>
        Promise.resolve(next()).then(resolve);
      return builder;
    };
    return { db: { from }, calls };
  }

  const link = { run_id: "run-1", save_as: "call_outcome", marker: "__called_c1", step_index: 2 };

  it("writes the answerer name on a transferred resume", async () => {
    const { db, calls } = makeDb();
    await resumeFlowRunWithCallOutcome(db, link, "transferred", undefined, "Gabrielle Mota");
    const update = calls.find((c) => c.name === "update")!.args[0] as {
      context: { vars: Record<string, unknown> };
    };
    expect(update.context.vars.call_outcome_answered_by).toBe("Gabrielle Mota");
  });

  it("overwrites a stale answerer with the fallback when unknown", async () => {
    const { db, calls } = makeDb();
    await resumeFlowRunWithCallOutcome(db, link, "transferred");
    const update = calls.find((c) => c.name === "update")!.args[0] as {
      context: { vars: Record<string, unknown> };
    };
    expect(update.context.vars.call_outcome_answered_by).toBe("a teammate");
  });
});

describe("staff lead/handoff question classifier", () => {
  it.each([
    "Which teammate did you connect the lead to?",
    "Who did you connect Herb to?",
    "Who answered the handoff?",
    "Did anyone claim the Herb lead?",
    "Who has this lead?",
    "Tell me who claimed the lead",
    "What happened with that transfer?",
    "Is the lead assigned to anyone yet?",
    "Who got her?"
  ])("answers the direct question: %s", (text) => {
    expect(isStaffLeadHandoffQuestion(text)).toBe(true);
  });

  it.each([
    "1",
    "2",
    "1, Gabrielle",
    "1, 20 min",
    "86",
    "STOP",
    "stop",
    "Please stop texting me",
    "Thanks!",
    "Sounds good, see you at the office",
    "Who is on call tomorrow?",
    "What is the weather today?",
    "Text the lead please",
    "Did you send the email?",
    ""
  ])("leaves claim, Stop, and chatter alone: %s", (text) => {
    expect(isStaffLeadHandoffQuestion(text)).toBe(false);
  });
});

describe("wiring", () => {
  const read = (path: string) => readFileSync(path, "utf8");

  it("the SMS inbound gate queues a staff lead question even with replies off", () => {
    const src = read("supabase/functions/telnyx-sms-inbound/index.ts");
    expect(src).toContain("isStaffLeadHandoffQuestion");
    expect(src).toContain("staffReplyEnabled ||");
  });

  it("the worker names the answerer in route offers", () => {
    const src = read("supabase/functions/ai-flow-worker/index.ts");
    expect(src).toContain("nameLiveHandoffTeammate");
  });

  it("the voice bridge passes the reach answerer into the resume", () => {
    const src = read("vps/voice-bridge/src/index.ts");
    expect(src).toContain("result.connectedName");
    expect(src).toContain("_answered_by");
  });

  it("call-end derives the answerer from the reach stamps", () => {
    const src = read("supabase/functions/telnyx-voice-call-end/index.ts");
    expect(src).toContain("answeredByFromReachContext");
  });
});
