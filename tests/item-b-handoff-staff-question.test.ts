import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  answeredByFromReachContext,
  callOutcomeAnsweredBy,
  callOutcomeCompanionVars,
  liveHandoffAnsweredBy,
  nameLiveHandoffTeammate,
  waitFinishAnsweredBy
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

  it("names the most recent proven transfer by timestamp, never object order", () => {
    const vars = {
      attempt_1: "transferred",
      attempt_1_answered_by: "Gabrielle Mota",
      attempt_1_answered_by_at: "2026-12-19T10:00:00.000Z",
      attempt_2: "transferred",
      attempt_2_answered_by: "Dave Lane",
      attempt_2_answered_by_at: "2026-12-19T11:00:00.000Z"
    };
    expect(liveHandoffAnsweredBy(vars)).toBe("Dave Lane");
    // The outcome var the alert references wins over recency.
    expect(liveHandoffAnsweredBy(vars, "attempt_1")).toBe("Gabrielle Mota");
    expect(
      nameLiveHandoffTeammate(offer, vars, "Connected to {{vars.attempt_1_answered_by}}")
    ).toContain("connected them LIVE to Gabrielle Mota");
  });

  it("does not name an earlier teammate when the latest transfer answerer is unknown", () => {
    const vars = {
      attempt_1: "transferred",
      attempt_1_answered_by: "Gabrielle Mota",
      attempt_1_answered_by_at: "2026-12-19T10:00:00.000Z",
      attempt_2: "transferred",
      attempt_2_answered_by: "a teammate",
      attempt_2_answered_by_at: "2026-12-19T11:00:00.000Z"
    };
    expect(liveHandoffAnsweredBy(vars)).toBeNull();
    expect(liveHandoffAnsweredBy(vars, "attempt_2")).toBeNull();
    expect(liveHandoffAnsweredBy(vars, "attempt_1")).toBe("Gabrielle Mota");
  });

  it("refuses to guess between proven transfers with no usable timestamp order", () => {
    const base = {
      attempt_1: "transferred",
      attempt_1_answered_by: "Gabrielle Mota",
      attempt_2: "transferred",
      attempt_2_answered_by: "Dave Lane"
    };
    expect(liveHandoffAnsweredBy(base)).toBeNull();
    expect(
      liveHandoffAnsweredBy({
        ...base,
        attempt_1_answered_by_at: "2026-12-19T10:00:00.000Z",
        attempt_2_answered_by_at: "2026-12-19T10:00:00.000Z"
      })
    ).toBeNull();
    expect(
      liveHandoffAnsweredBy({
        ...base,
        attempt_1_answered_by_at: "not a date",
        attempt_2_answered_by_at: "2026-12-19T11:00:00.000Z"
      })
    ).toBeNull();
    // A tie naming the same teammate either way is not ambiguous.
    expect(
      liveHandoffAnsweredBy({
        attempt_1: "transferred",
        attempt_1_answered_by: "Gabrielle Mota",
        attempt_1_answered_by_at: "2026-12-19T10:00:00.000Z",
        attempt_2: "transferred",
        attempt_2_answered_by: "Gabrielle Mota",
        attempt_2_answered_by_at: "2026-12-19T10:00:00.000Z"
      })
    ).toBe("Gabrielle Mota");
    // A referenced var that is not a transferred outcome names nobody.
    expect(liveHandoffAnsweredBy(base, "missing_outcome")).toBeNull();
    expect(
      liveHandoffAnsweredBy(
        { attempt_1: "transferred", attempt_1_answered_by: 42 },
        "attempt_1"
      )
    ).toBeNull();
  });

  it("reads the referenced outcome var from the alert template", () => {
    const vars = {
      lead_name: "Herb Wuesthoff",
      attempt_1: "transferred",
      attempt_1_answered_by: "Gabrielle Mota",
      attempt_1_answered_by_at: "2026-12-19T10:00:00.000Z",
      attempt_2: "transferred",
      attempt_2_answered_by: "Dave Lane",
      attempt_2_answered_by_at: "2026-12-19T11:00:00.000Z"
    };
    // Bare outcome reference, beside an unrelated var reference.
    expect(
      nameLiveHandoffTeammate(
        offer,
        vars,
        "{{vars.lead_name}} via {{vars.attempt_1}}"
      )
    ).toContain("connected them LIVE to Gabrielle Mota");
    // Several referenced outcome vars: recency decides instead.
    expect(
      nameLiveHandoffTeammate(
        offer,
        vars,
        "{{vars.attempt_1_answered_by}} then {{vars.attempt_2_answered_by}}"
      )
    ).toContain("connected them LIVE to Dave Lane");
    // No outcome reference at all: recency decides.
    expect(nameLiveHandoffTeammate(offer, vars, "{{vars.lead_name}}")).toContain(
      "connected them LIVE to Dave Lane"
    );
  });

  it("reads companion and dotted references as pinning that call", () => {
    const vars = {
      attempt_1: "transferred",
      attempt_1_answered_by: "Gabrielle Mota",
      attempt_1_answered_by_at: "2026-12-19T10:00:00.000Z",
      attempt_2: "transferred",
      attempt_2_answered_by: "Dave Lane",
      attempt_2_answered_by_at: "2026-12-19T11:00:00.000Z"
    };
    // Every companion of a call identifies that call, not just the bare
    // outcome and answered_by: recency would name Dave Lane instead.
    for (const ref of [
      "attempt_1_label",
      "attempt_1_reason",
      "attempt_1_continue",
      "attempt_1_answered_by.first",
      "attempt_1_label.first",
      "attempt_1.first"
    ]) {
      expect(
        nameLiveHandoffTeammate(offer, vars, `Call: {{vars.${ref}}}`)
      ).toContain("connected them LIVE to Gabrielle Mota");
    }
    // A longer var that merely starts with a companion name, and a
    // companion of a call that is not in vars, pin nothing.
    expect(
      nameLiveHandoffTeammate(offer, vars, "{{vars.attempt_1_label_extra}}")
    ).toContain("connected them LIVE to Dave Lane");
    expect(
      nameLiveHandoffTeammate(offer, vars, "{{vars.attempt_10_label}}")
    ).toContain("connected them LIVE to Dave Lane");
    expect(nameLiveHandoffTeammate(offer, vars, "{{vars._label}}")).toContain(
      "connected them LIVE to Dave Lane"
    );
    // An outcome var that itself ends in a companion suffix keeps its own
    // answerer when referenced bare.
    const suffixVars = {
      ...vars,
      attempt_1_label: "transferred",
      attempt_1_label_answered_by: "Priya Shah",
      attempt_1_label_answered_by_at: "2026-12-19T09:00:00.000Z"
    };
    expect(
      nameLiveHandoffTeammate(offer, suffixVars, "{{vars.attempt_1_label}}")
    ).toContain("connected them LIVE to Priya Shah");
  });

  it("appends the line when the name is only a substring of the lead name", () => {
    const vars = { call_outcome: "transferred", call_outcome_answered_by: "Gabrielle Mota" };
    const text = "New lead: Gabrielle Motamed. Reply 1 to claim.";
    expect(nameLiveHandoffTeammate(text, vars)).toBe(
      `${text}\nConnected live to Gabrielle Mota.`
    );
    const annVars = { call_outcome: "transferred", call_outcome_answered_by: "Ann Lee" };
    const annText = "New lead: Ann Leech. Reply 1 to claim.";
    expect(nameLiveHandoffTeammate(annText, annVars)).toBe(
      `${annText}\nConnected live to Ann Lee.`
    );
  });

  it("skips the line only for a whole-name mention, case-insensitive", () => {
    const vars = { call_outcome: "transferred", call_outcome_answered_by: "Gabrielle Mota" };
    const lower = "gabrielle mota already spoke with Herb. Reply 1 to claim.";
    expect(nameLiveHandoffTeammate(lower, vars)).toBe(lower);
    const punctVars = {
      call_outcome: "transferred",
      call_outcome_answered_by: "Mary-Jane O'Neil"
    };
    const whole = "Mary-Jane O'Neil has Herb. Reply 1 to claim.";
    expect(nameLiveHandoffTeammate(whole, punctVars)).toBe(whole);
    const substring = "New lead: Mary-Jane O'Neilson. Reply 1 to claim.";
    expect(nameLiveHandoffTeammate(substring, punctVars)).toBe(
      `${substring}\nConnected live to Mary-Jane O'Neil.`
    );
  });

  it("treats hyphen and apostrophe as name characters on both sides", () => {
    // A longer hyphenated or apostrophe name that contains the answerer
    // name is a different person, whichever side the punctuation sits on.
    const cases: Array<[string, string]> = [
      ["Ann", "New lead: Ann-Marie. Reply 1 to claim."],
      ["Marie", "New lead: Ann-Marie. Reply 1 to claim."],
      ["Brien", "New lead: O'Brien. Reply 1 to claim."],
      ["O", "New lead: O'Brien. Reply 1 to claim."]
    ];
    for (const [answerer, text] of cases) {
      const vars = { call_outcome: "transferred", call_outcome_answered_by: answerer };
      expect(nameLiveHandoffTeammate(text, vars)).toBe(
        `${text}\nConnected live to ${answerer}.`
      );
    }
    // A name that itself carries the punctuation still counts as a
    // mention when it appears whole.
    const hyphenVars = {
      call_outcome: "transferred",
      call_outcome_answered_by: "Ann-Marie"
    };
    const hyphenText = "Ann-Marie has Herb. Reply 1 to claim.";
    expect(nameLiveHandoffTeammate(hyphenText, hyphenVars)).toBe(hyphenText);
    const apostropheVars = {
      call_outcome: "transferred",
      call_outcome_answered_by: "O'Brien"
    };
    const apostropheText = "O'Brien has Herb. Reply 1 to claim.";
    expect(nameLiveHandoffTeammate(apostropheText, apostropheVars)).toBe(
      apostropheText
    );
  });
});

describe("wait_for_call finish keeps the proven answerer", () => {
  const now = "2026-12-19T12:00:00.000Z";

  it("keeps the proven name and its timestamp on a transferred finish", () => {
    expect(
      waitFinishAnsweredBy("transferred", "Gabrielle Mota", "2026-12-19T11:00:00.000Z", now)
    ).toEqual({ answeredBy: "Gabrielle Mota", answeredByAt: "2026-12-19T11:00:00.000Z" });
  });

  it("stamps now when a proven name has no usable timestamp", () => {
    expect(waitFinishAnsweredBy("transferred", "Gabrielle Mota", undefined, now)).toEqual({
      answeredBy: "Gabrielle Mota",
      answeredByAt: now
    });
    expect(waitFinishAnsweredBy("transferred", "Gabrielle Mota", "junk", now)).toEqual({
      answeredBy: "Gabrielle Mota",
      answeredByAt: now
    });
  });

  it("only falls back or blanks when no proven answerer exists", () => {
    expect(waitFinishAnsweredBy("transferred", "a teammate", "2026-12-19T11:00:00.000Z", now)).toEqual(
      { answeredBy: "a teammate", answeredByAt: "2026-12-19T11:00:00.000Z" }
    );
    expect(waitFinishAnsweredBy("transferred", "", undefined, now)).toEqual({
      answeredBy: "a teammate",
      answeredByAt: now
    });
    expect(waitFinishAnsweredBy("transferred", 42, undefined, now)).toEqual({
      answeredBy: "a teammate",
      answeredByAt: now
    });
    expect(waitFinishAnsweredBy("answered", "Gabrielle Mota", "2026-12-19T11:00:00.000Z", now)).toEqual(
      { answeredBy: "", answeredByAt: "" }
    );
    expect(waitFinishAnsweredBy("no_call", undefined, undefined, now)).toEqual({
      answeredBy: "",
      answeredByAt: ""
    });
  });

  it("the worker finish routes through the preserving helper", () => {
    const src = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
    expect(src).toContain("waitFinishAnsweredBy(");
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
            vars: {
              lead_name: "Herb Wuesthoff",
              call_outcome_answered_by: "Stale Name",
              call_outcome_answered_by_at: "2026-12-18T10:00:00.000Z"
            },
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
    const stampedAt = update.context.vars.call_outcome_answered_by_at as string;
    expect(Number.isFinite(Date.parse(stampedAt))).toBe(true);
    expect(stampedAt).not.toBe("2026-12-18T10:00:00.000Z");
  });

  it("blanks the answerer and its stamp on a non-transferred resume", async () => {
    const { db, calls } = makeDb();
    await resumeFlowRunWithCallOutcome(db, link, "answered");
    const update = calls.find((c) => c.name === "update")!.args[0] as {
      context: { vars: Record<string, unknown> };
    };
    expect(update.context.vars.call_outcome_answered_by).toBe("");
    expect(update.context.vars.call_outcome_answered_by_at).toBe("");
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

  it("the reminder passes its authored details template for pinning", () => {
    const src = read("supabase/functions/ai-flow-worker/index.ts");
    const start = src.indexOf("reminder = nameLiveHandoffTeammate(");
    expect(start).toBeGreaterThan(-1);
    // The authored detailsTemplate is rendered into the reminder, so it
    // must ride along as the template argument: a details line that
    // references one call pins that teammate instead of recency picking.
    expect(src.slice(start, start + 500)).toContain("config.detailsTemplate");
  });

  it("the voice bridge passes the reach answerer into the resume", () => {
    const src = read("vps/voice-bridge/src/index.ts");
    expect(src).toContain("result.connectedName");
    expect(src).toContain("_answered_by");
    expect(src).toContain("_answered_by_at");
  });

  it("call-end derives the answerer from the reach stamps", () => {
    const src = read("supabase/functions/telnyx-voice-call-end/index.ts");
    expect(src).toContain("answeredByFromReachContext");
  });
});
