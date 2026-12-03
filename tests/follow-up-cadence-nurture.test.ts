import { describe, expect, it } from "vitest";
import {
  AiFlowValidationError,
  aiFlowDefinitionSchema,
  parseAiFlowDefinition,
  validateDefinitionSemantics,
  type AiFlowDefinition,
  type FlowStep
} from "@/lib/ai-flows/schema";
import {
  cadenceIdempotencySuffix,
  cadenceProblems,
  classifyCadenceReply,
  continueAfterCadenceSend,
  decideFollowUp,
  emptyCadenceState,
  matchedNurtureStopTag,
  nurtureEnteredOnSend,
  nurturePauseDays,
  orderNurtureContactRows,
  parseLeadFollowUpCadence,
  readCadenceState,
  topReplyText,
  writeCadenceState,
  type CadenceFacts,
  type CadenceRuntimeState,
  type LeadFollowUpCadence,
  type NurtureConfig
} from "../supabase/functions/_shared/follow_up_cadence";

const ANCHOR = Date.parse("2026-06-15T22:00:00.000Z");

const QUIET = { timezone: "America/Phoenix", resumeAt: "08:00", noSendAfter: "20:00" };

function messages() {
  return [
    {
      channel: "sms" as const,
      smsBody: "Hi {{vars.lead_first_name}}, still thinking about selling? Reply here any time.",
      emailSubject: "Still thinking it over?",
      emailBody:
        "Hi {{vars.lead_first_name}},\n\nStill thinking about selling? Reply to this email and say stop, and I will not contact you again."
    },
    {
      channel: "email" as const,
      smsBody: "Hi {{vars.lead_first_name}}, a quick note from Amy about your home.",
      emailSubject: "A quick note about your home",
      emailBody:
        "Hi {{vars.lead_first_name}},\n\nA quick note from Amy about your home. Reply to this email and say stop, and I will not contact you again."
    },
    {
      channel: "sms" as const,
      smsBody:
        "Hi {{vars.lead_first_name}}, homes like yours are moving fast. Want an updated value?",
      emailSubject: "Your updated home value",
      emailBody:
        "Hi {{vars.lead_first_name}},\n\nWant an updated value for your home? Reply to this email and say stop, and I will not contact you again."
    }
  ];
}

function nurtureCadence(
  over: Partial<LeadFollowUpCadence> = {},
  nurtureOver: Partial<NurtureConfig> = {}
): LeadFollowUpCadence {
  return {
    version: 1,
    preset: "decay_until_stop",
    quietHours: QUIET,
    smsAtAnchor: true,
    openingEmail: null,
    touches: [],
    mode: "nurture",
    nurture: {
      intervalDays: 14,
      messages: messages(),
      ...nurtureOver
    },
    ...over
  };
}

function facts(over: Partial<CadenceFacts> = {}): CadenceFacts {
  return {
    nowMs: ANCHOR,
    hasPhone: true,
    hasEmail: true,
    connected: false,
    humanReplied: false,
    optedOut: false,
    leadName: "Sam",
    pausedUntilMs: 0,
    booked: false,
    contactTags: [],
    contactOwner: "",
    neverAutoFollowUp: false,
    notInterested: false,
    pauseDays: 5,
    ...over
  };
}

function state(over: Partial<CadenceRuntimeState> = {}): CadenceRuntimeState {
  return { ...emptyCadenceState(), ...over };
}

/** Drive the series forward, returning each sent body in order. */
function sendBodies(
  cadence: LeadFollowUpCadence,
  count: number,
  start: CadenceRuntimeState = state({ anchorMs: ANCHOR })
): { bodies: string[]; end: CadenceRuntimeState } {
  const bodies: string[] = [];
  let current = start;
  let nowMs = ANCHOR;
  for (let i = 0; i < count; i += 1) {
    const decision = decideFollowUp({ cadence, state: current, facts: facts({ nowMs }) });
    if (decision.action === "defer") {
      nowMs = decision.resumeAtMs;
      i -= 1;
      continue;
    }
    if (decision.action !== "send_sms" && decision.action !== "send_email") {
      throw new Error(`expected a send, got ${decision.action}`);
    }
    bodies.push(decision.body);
    current = decision.state;
    nowMs =
      Math.max(current.lastSmsMs ?? 0, current.lastEmailMs ?? 0) +
      (cadence.nurture?.intervalDays ?? 14) * 24 * 60 * 60_000;
  }
  return { bodies, end: current };
}

describe("nurture validation", () => {
  it("accepts a 7 to 90 day interval with a rotating pool", () => {
    expect(cadenceProblems(nurtureCadence())).toEqual([]);
    expect(cadenceProblems(nurtureCadence({}, { intervalDays: 7 }))).toEqual([]);
    expect(cadenceProblems(nurtureCadence({}, { intervalDays: 90 }))).toEqual([]);
    expect(parseLeadFollowUpCadence(nurtureCadence())).not.toBeNull();
  });

  it("rejects a bad interval, a pool that cannot rotate, and bad options", () => {
    const problems = (c: LeadFollowUpCadence) => cadenceProblems(c).join(" ");
    expect(problems(nurtureCadence({}, { intervalDays: 6 }))).toMatch(/7 to 90/);
    expect(problems(nurtureCadence({}, { intervalDays: 91 }))).toMatch(/7 to 90/);
    expect(problems(nurtureCadence({}, { intervalDays: 7.5 }))).toMatch(/7 to 90/);
    expect(problems(nurtureCadence({}, { messages: messages().slice(0, 1) }))).toMatch(
      /at least 2/
    );
    expect(
      problems(nurtureCadence({}, { messages: Array.from({ length: 31 }, (_, i) => ({ ...messages()[0], smsBody: `Pool text ${i}` })) }))
    ).toMatch(/more than 30/);
    expect(problems(nurtureCadence({}, { pauseDays: 0 }))).toMatch(/1 to 30/);
    expect(problems(nurtureCadence({}, { pauseDays: 31 }))).toMatch(/1 to 30/);
    expect(problems(nurtureCadence({}, { stopTags: [""] }))).toMatch(/tag names/);
    expect(cadenceProblems(nurtureCadence({}, { stopTags: ["Booked"] }))).toEqual([]);
    expect(problems(nurtureCadence({}, { nurtureTag: "  " }))).toMatch(/tag name/);
    expect(problems(nurtureCadence({ nurture: undefined }))).toMatch(/interval and message pool/);
  });

  it("rejects a malformed pool message, an empty email subject, and bad stop tags", () => {
    const problems = (c: LeadFollowUpCadence) => cadenceProblems(c).join(" ");
    const badChannel = messages();
    badChannel[0] = { ...badChannel[0], channel: "call" } as never;
    expect(problems(nurtureCadence({}, { messages: badChannel }))).toMatch(
      /missing a channel or copy/
    );
    const nullMessage = [null as never, ...messages().slice(1)];
    expect(problems(nurtureCadence({}, { messages: nullMessage }))).toMatch(
      /missing a channel or copy/
    );
    const noSmsBody = messages();
    noSmsBody[1] = { ...noSmsBody[1], smsBody: undefined } as never;
    expect(problems(nurtureCadence({}, { messages: noSmsBody }))).toMatch(
      /missing a channel or copy/
    );
    const noEmailSubject = messages();
    noEmailSubject[2] = { ...noEmailSubject[2], emailSubject: undefined } as never;
    expect(problems(nurtureCadence({}, { messages: noEmailSubject }))).toMatch(
      /missing a channel or copy/
    );
    const noEmailBody = messages();
    noEmailBody[0] = { ...noEmailBody[0], emailBody: undefined } as never;
    expect(problems(nurtureCadence({}, { messages: noEmailBody }))).toMatch(
      /missing a channel or copy/
    );
    const blankSubject = messages();
    blankSubject[0] = { ...blankSubject[0], emailSubject: "   " };
    expect(problems(nurtureCadence({}, { messages: blankSubject }))).toMatch(/needs a subject/);
    expect(problems(nurtureCadence({}, { stopTags: ["Booked", 42] as never }))).toMatch(
      /tag names/
    );
    expect(
      problems(
        nurtureCadence({}, { stopTags: Array.from({ length: 31 }, (_, i) => `Tag${i}`) })
      )
    ).toMatch(/cannot exceed 30/);
    expect(problems(nurtureCadence({}, { nurtureTag: 42 as never }))).toMatch(/tag name/);
  });

  it("rejects an unknown mode, and a nurture schedule with no touch list", () => {
    expect(cadenceProblems(nurtureCadence({ mode: "repeat" as never })).join(" ")).toMatch(
      /must be nurture/
    );
    expect(cadenceProblems(nurtureCadence({ touches: undefined })).join(" ")).toMatch(
      /needs a touch list/
    );
  });

  it("rejects a repeated text and a dash in the pool copy", () => {
    const dup = messages();
    dup[2] = { ...dup[2], smsBody: dup[0].smsBody };
    expect(cadenceProblems(nurtureCadence({}, { messages: dup })).join(" ")).toMatch(
      /must not repeat/
    );
    const dashed = messages();
    dashed[1] = { ...dashed[1], emailBody: dashed[1].emailBody.replace("Amy", "Amy \u2014") };
    expect(cadenceProblems(nurtureCadence({}, { messages: dashed })).join(" ")).toMatch(/dash/);
  });

  it("rejects fixed touches on a nurture schedule, and keeps the caps on a finite one", () => {
    expect(
      cadenceProblems(nurtureCadence({ touches: [{ delayMinutes: 180, channel: "sms", smsBody: "x", emailSubject: "s", emailBody: "e" }] })).join(" ")
    ).toMatch(/no fixed touches/);
    const finite = nurtureCadence({ mode: undefined, nurture: undefined });
    expect(cadenceProblems({ ...finite, touches: [] }).join(" ")).toMatch(/at least one touch/);
  });

  it("lifts the 14-day gap cap only in nurture mode", () => {
    const finite = {
      version: 1 as const,
      preset: "decay_until_stop" as const,
      quietHours: QUIET,
      smsAtAnchor: true,
      openingEmail: null,
      touches: [
        { delayMinutes: 180, channel: "sms" as const, smsBody: "First.", emailSubject: "First", emailBody: "First. Reply to this email and say stop." },
        { delayMinutes: 180 + 30 * 24 * 60, channel: "email" as const, smsBody: "Second.", emailSubject: "Second", emailBody: "Second. Reply to this email and say stop." }
      ]
    };
    expect(cadenceProblems(finite).join(" ")).toMatch(/14 days/);
    expect(cadenceProblems(nurtureCadence({}, { intervalDays: 90 }))).toEqual([]);
  });
});

describe("nurture rotation", () => {
  const cadence = nurtureCadence();

  it("rotates the pool and never repeats the previous body", () => {
    const { bodies, end } = sendBodies(cadence, 7);
    expect(bodies).toHaveLength(7);
    for (let i = 1; i < bodies.length; i += 1) {
      expect(bodies[i]).not.toBe(bodies[i - 1]);
    }
    expect(bodies[0]).toContain("still thinking about selling");
    expect(bodies[1]).toContain("A quick note from Amy");
    expect(bodies[2]).toContain("moving fast");
    expect(bodies[3]).toBe(bodies[0]);
    expect(end.rotation).toBe(7);
    expect(end.index).toBe(0);
  });

  it("skips the last sent message when a shrink shifts rotation onto it", () => {
    // Round 18, item 6: send A then B from the 3-message pool, then drop
    // A. Rotation 2 would land on B again (pool [B, C], 2 % 2 = 0), so
    // the next send must be C, not a repeat of B.
    const { end } = sendBodies(cadence, 2);
    const shrunk = nurtureCadence({}, { messages: [messages()[1], messages()[2]] });
    const next = decideFollowUp({
      cadence: shrunk,
      state: end,
      facts: facts({ nowMs: (end.lastEmailMs ?? 0) + 14 * 24 * 60 * 60_000 })
    });
    expect(next.action).toBe("send_sms");
    if (next.action !== "send_sms") return;
    expect(next.body).toContain("moving fast");
    expect(next.state.rotation).toBe(3);
  });

  it("skips the last sent message when a reorder shifts rotation onto it", () => {
    // Round 18, item 6: send A then B, then reorder the pool to
    // [C, A, B]. Rotation 2 would land on B again (2 % 3 = 2), so the
    // next send must step forward to C.
    const { end } = sendBodies(cadence, 2);
    const reordered = nurtureCadence(
      {},
      { messages: [messages()[2], messages()[0], messages()[1]] }
    );
    const next = decideFollowUp({
      cadence: reordered,
      state: end,
      facts: facts({ nowMs: (end.lastEmailMs ?? 0) + 14 * 24 * 60 * 60_000 })
    });
    expect(next.action).toBe("send_sms");
    if (next.action !== "send_sms") return;
    expect(next.body).toContain("moving fast");
    expect(next.state.rotation).toBe(3);
  });

  it("still sends a one-message pool, with nothing to skip to", () => {
    // Round 18, item 6: a pool of one has no other message to step to,
    // so the same text repeats rather than stalling.
    const single = nurtureCadence({}, { messages: [messages()[0]] });
    const { bodies } = sendBodies(single, 2);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toBe(bodies[1]);
    expect(bodies[0]).toContain("still thinking about selling");
  });

  it("repeats when every message in the pool is the same text", () => {
    // Round 18, item 6: the skip only helps when another message differs;
    // a pool of identical texts has nothing to step to, so it repeats.
    const identical = nurtureCadence({}, { messages: [messages()[0], messages()[0]] });
    const { bodies } = sendBodies(identical, 2);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toBe(bodies[1]);
  });

  it("keys each send off its rotation, so retries reuse a key no other send uses", () => {
    const { end } = sendBodies(cadence, 3);
    expect(end.rotation).toBe(3);
    const first = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR }),
      facts: facts({ nowMs: ANCHOR + 180 * 60_000 })
    });
    if (first.action !== "send_sms") throw new Error("expected the first send");
    expect(cadenceIdempotencySuffix(state({ anchorMs: ANCHOR }), first)).toBe("n0");
    const second = decideFollowUp({
      cadence,
      state: first.state,
      facts: facts({ nowMs: ANCHOR + 180 * 60_000 + 14 * 24 * 60 * 60_000 })
    });
    if (second.action !== "send_email") throw new Error("expected the second send");
    expect(cadenceIdempotencySuffix(first.state, second)).toBe("n1");
  });

  it("sends the first message three hours after the anchor, then one interval later", () => {
    const early = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR }),
      facts: facts({ nowMs: ANCHOR + 60 * 60_000 })
    });
    expect(early).toMatchObject({ action: "defer", reason: "next_touch" });
    const first = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR }),
      facts: facts({ nowMs: ANCHOR + 180 * 60_000 })
    });
    expect(first.action).toBe("send_sms");
    if (first.action !== "send_sms") return;
    const tooSoon = decideFollowUp({
      cadence,
      state: first.state,
      facts: facts({ nowMs: ANCHOR + 180 * 60_000 + 60_000 })
    });
    expect(tooSoon).toMatchObject({
      action: "defer",
      reason: "next_touch",
      resumeAtMs: ANCHOR + 180 * 60_000 + 14 * 24 * 60 * 60_000
    });
  });

  it("falls back to the other channel when the lead has only one", () => {
    const first = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR }),
      facts: facts({ hasPhone: false, nowMs: ANCHOR + 180 * 60_000 })
    });
    expect(first.action).toBe("send_email");
    if (first.action !== "send_email") return;
    expect(first.body).toContain("Still thinking about selling");
    expect(first.state.rotation).toBe(1);
  });

  it("emails an email-only lead the opening email first, without advancing the pool", () => {
    const opening = {
      subject: "A note from Amy",
      body: "Hi {{vars.lead_first_name}},\n\nA note from Amy. Reply to this email and say stop, and I will not contact you again."
    };
    const withOpening = nurtureCadence({ openingEmail: opening });
    const first = decideFollowUp({
      cadence: withOpening,
      state: state(),
      facts: facts({ hasPhone: false })
    });
    expect(first.action).toBe("send_email");
    if (first.action !== "send_email") return;
    expect(first.body).toContain("A note from Amy");
    expect(first.state.openingEmailSent).toBe(true);
    expect(first.state.rotation).toBe(0);
  });

  it("defers a due touch out of quiet hours", () => {
    const anchor = Date.parse("2026-06-16T02:00:00.000Z");
    const decision = decideFollowUp({
      cadence,
      state: state({ anchorMs: anchor }),
      facts: facts({ nowMs: anchor })
    });
    expect(decision).toMatchObject({
      action: "defer",
      reason: "next_touch",
      resumeAtMs: Date.parse("2026-06-16T15:00:00.000Z")
    });
  });

  it("defers the first message when a recent text is inside the 20 hour gap", () => {
    // A run that texted under an earlier schedule and was edited to nurture
    // still owes the 20 hour SMS gap, even though the pool has not sent yet.
    // The last text landed an hour before the window end, so the day-0
    // window cap does not move the resume past the gap end.
    const lastSmsMs = ANCHOR + 24 * 60 * 60_000 - 60 * 60_000;
    const decision = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR, rotation: 0, smsCount: 2, lastSmsMs }),
      facts: facts({ hasEmail: false, nowMs: ANCHOR + 24 * 60 * 60_000 })
    });
    expect(decision).toMatchObject({
      action: "defer",
      reason: "gap",
      resumeAtMs: lastSmsMs + 20 * 60 * 60_000
    });
  });

  it("finishes when nurture mode carries no pool", () => {
    const atDue = { nowMs: ANCHOR + 180 * 60_000 };
    const emptyPool = decideFollowUp({
      cadence: nurtureCadence({}, { messages: [] }),
      state: state({ anchorMs: ANCHOR }),
      facts: facts(atDue)
    });
    expect(emptyPool).toMatchObject({ action: "done", reason: "complete" });
    const missingPool = decideFollowUp({
      cadence: nurtureCadence({ nurture: { intervalDays: 14 } as never }),
      state: state({ anchorMs: ANCHOR }),
      facts: facts(atDue)
    });
    expect(missingPool).toMatchObject({ action: "done", reason: "complete" });
  });

  it("falls back to the 7 day minimum interval when none is configured", () => {
    const noInterval: LeadFollowUpCadence = {
      ...nurtureCadence(),
      nurture: { messages: messages() } as unknown as NurtureConfig
    };
    const lastSmsMs = ANCHOR + 180 * 60_000;
    const decision = decideFollowUp({
      cadence: noInterval,
      state: state({ anchorMs: ANCHOR, rotation: 1, lastSmsMs }),
      facts: facts({ nowMs: lastSmsMs + 7 * 24 * 60 * 60_000 })
    });
    expect(decision.action).toBe("send_email");
    if (decision.action !== "send_email") return;
    expect(decision.body).toContain("A quick note from Amy");
    expect(decision.state.rotation).toBe(2);
  });

  it("keeps the pool rotating after a flow edit, by step id", () => {
    const { bodies, end } = sendBodies(cadence, 5);
    expect(bodies[4]).toContain("A quick note from Amy");
    const edited = nurtureCadence(
      {},
      {
        intervalDays: 7,
        messages: [
          {
            channel: "sms",
            smsBody: "Hi {{vars.lead_first_name}}, new month, new check-in on your home.",
            emailSubject: "Monthly check-in",
            emailBody:
              "Hi {{vars.lead_first_name}},\n\nMonthly check-in. Reply to this email and say stop, and I will not contact you again."
          },
          {
            channel: "sms",
            smsBody: "Hi {{vars.lead_first_name}}, still here when you are ready to talk.",
            emailSubject: "Still here",
            emailBody:
              "Hi {{vars.lead_first_name}},\n\nStill here. Reply to this email and say stop, and I will not contact you again."
          }
        ]
      }
    );
    const lastTouchMs = Math.max(end.lastSmsMs ?? 0, end.lastEmailMs ?? 0);
    const resumed = decideFollowUp({
      cadence: edited,
      state: end,
      facts: facts({ nowMs: lastTouchMs + 7 * 24 * 60 * 60_000 })
    });
    expect(resumed.action).toBe("send_sms");
    if (resumed.action !== "send_sms") return;
    expect(resumed.body).toContain("still here when you are ready");
    expect(resumed.body).not.toBe(bodies[4]);
    expect(resumed.state.rotation).toBe(6);
  });
});

describe("nurture stop conditions", () => {
  const cadence = nurtureCadence({}, { nurtureTag: "Nurture" });
  const sent = state({
    anchorMs: ANCHOR,
    rotation: 2,
    smsCount: 1,
    lastSmsMs: ANCHOR + 180 * 60_000,
    lastEmailMs: ANCHOR + 180 * 60_000 + 14 * 24 * 60 * 60_000,
    nurtureOwner: "",
    nurtureTagPresent: true
  });

  it("ends as converted on a booking, a stop tag, or a claim after entry", () => {
    expect(
      decideFollowUp({ cadence, state: sent, facts: facts({ booked: true }) })
    ).toMatchObject({ action: "done", reason: "converted" });
    expect(
      decideFollowUp({ cadence, state: sent, facts: facts({ contactTags: ["Booked"] }) })
    ).toMatchObject({ action: "done", reason: "converted" });
    expect(
      decideFollowUp({ cadence, state: sent, facts: facts({ contactTags: ["listed"] }) })
    ).toMatchObject({ action: "done", reason: "converted" });
    expect(
      decideFollowUp({
        cadence,
        state: sent,
        facts: facts({ contactTags: ["Nurture"], contactOwner: "member-1" })
      })
    ).toMatchObject({ action: "done", reason: "converted" });
    expect(
      decideFollowUp({
        cadence: nurtureCadence({}, { stopTags: ["Sold"] }),
        state: sent,
        facts: facts({ contactTags: ["Sold"] })
      })
    ).toMatchObject({ action: "done", reason: "converted" });
  });

  it("drops blank stop tags and falls back to the defaults, and skips a non-string contact tag", () => {
    expect(
      decideFollowUp({
        cadence: nurtureCadence({}, { stopTags: [""] }),
        state: sent,
        facts: facts({ contactTags: ["Booked"] })
      })
    ).toMatchObject({ action: "done", reason: "converted" });
    expect(
      decideFollowUp({
        cadence,
        state: sent,
        facts: facts({ contactTags: [42, "Booked"] as never })
      })
    ).toMatchObject({ action: "done", reason: "converted" });
  });

  it("does not end on a tag or an owner that was already there at entry", () => {
    expect(
      decideFollowUp({
        cadence,
        state: sent,
        facts: facts({ contactTags: ["Nurture"], contactOwner: "" })
      }).action
    ).not.toBe("done");
    expect(
      decideFollowUp({
        cadence,
        state: { ...sent, nurtureOwner: "member-1" },
        facts: facts({ contactTags: ["Nurture"], contactOwner: "member-1" })
      }).action
    ).not.toBe("done");
    expect(
      decideFollowUp({
        cadence: nurtureCadence({}, { stopTags: ["Sold"] }),
        state: sent,
        facts: facts({ contactTags: ["Booked"] })
      }).action
    ).not.toBe("done");
  });

  it("counts an owner change only when the entry owner left the current owners", () => {
    // Round 17, mS0x: the entry owner is still among the current owners
    // (a duplicate row still carries them), so the series keeps going
    // even though the preferred row's owner changed.
    expect(
      decideFollowUp({
        cadence,
        state: { ...sent, nurtureOwner: "member-1" },
        facts: facts({
          contactTags: ["Nurture"],
          contactOwner: "member-2",
          contactOwners: ["member-2", "member-1"]
        })
      }).action
    ).not.toBe("done");
    // The entry owner is gone from every current row: converted.
    expect(
      decideFollowUp({
        cadence,
        state: { ...sent, nurtureOwner: "member-1" },
        facts: facts({
          contactTags: ["Nurture"],
          contactOwner: "member-2",
          contactOwners: ["member-2"]
        })
      })
    ).toMatchObject({ action: "done", reason: "converted" });
    // An owner appearing after entry still counts as a change.
    expect(
      decideFollowUp({
        cadence,
        state: sent,
        facts: facts({
          contactTags: ["Nurture"],
          contactOwner: "member-2",
          contactOwners: ["member-2"]
        })
      })
    ).toMatchObject({ action: "done", reason: "converted" });
    // No owner on any current row is not a change.
    expect(
      decideFollowUp({
        cadence,
        state: { ...sent, nurtureOwner: "member-1" },
        facts: facts({ contactTags: ["Nurture"], contactOwner: "", contactOwners: [] })
      }).action
    ).not.toBe("done");
  });

  it("ends when the owner removes the nurture tag, and only then", () => {
    expect(
      decideFollowUp({ cadence, state: sent, facts: facts({ contactTags: [] }) })
    ).toMatchObject({ action: "done", reason: "nurture_tag_removed" });
    const neverHadIt = { ...sent, nurtureTagPresent: false };
    expect(
      decideFollowUp({ cadence, state: neverHadIt, facts: facts({ contactTags: [] }) }).action
    ).not.toBe("done");
    const unknown = { ...sent, nurtureTagPresent: null, nurtureOwner: null };
    expect(
      decideFollowUp({
        cadence,
        state: unknown,
        facts: facts({ contactTags: null, contactOwner: null })
      }).action
    ).not.toBe("done");
  });

  it("ends on never_auto_follow_up, a not-interested reply, or an opt-out mid-series", () => {
    expect(
      decideFollowUp({ cadence, state: sent, facts: facts({ neverAutoFollowUp: true }) })
    ).toMatchObject({ action: "done", reason: "never_auto_follow_up" });
    expect(
      decideFollowUp({ cadence, state: sent, facts: facts({ notInterested: true }) })
    ).toMatchObject({ action: "done", reason: "not_interested" });
    expect(
      decideFollowUp({ cadence, state: sent, facts: facts({ optedOut: true }) })
    ).toMatchObject({ action: "done", reason: "opted_out" });
  });

  it("ends on not-interested even while a reply pause is active", () => {
    const paused = facts({
      nowMs: ANCHOR + 2 * 24 * 60 * 60_000,
      pausedUntilMs: ANCHOR + 5 * 24 * 60 * 60_000,
      notInterested: true
    });
    expect(decideFollowUp({ cadence, state: sent, facts: paused })).toMatchObject({
      action: "done",
      reason: "not_interested"
    });
  });
});

describe("nurture contact row preference", () => {
  // Round 17, mS0x: the row whose customer_e164 equals the dial number
  // comes first, then the rest by id ascending.
  it("prefers the exact-e164 row even when its id is larger", () => {
    const rows = [
      { id: 3, customer_e164: "+15550001111" },
      { id: 9, customer_e164: "+15551234567" },
      { id: 5, customer_e164: "+15550002222" }
    ];
    expect(orderNurtureContactRows(rows, "+15551234567").map((r) => r.id)).toEqual([9, 3, 5]);
  });

  it("orders by id when nothing matches the dial number", () => {
    const rows = [
      { id: 7, customer_e164: "+15550001111" },
      { id: 2, customer_e164: "+15550002222" },
      { id: 4, customer_e164: null }
    ];
    expect(orderNurtureContactRows(rows, "+15551234567").map((r) => r.id)).toEqual([2, 4, 7]);
  });

  it("orders by id on an email-only lookup with no dial number", () => {
    const rows = [
      { id: "b", customer_e164: "+15550001111" },
      { id: "a", customer_e164: "+15551234567" }
    ];
    expect(orderNurtureContactRows(rows, null).map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("orders string ids both ways, not just larger first", () => {
    // Round 18, item 2: the string-id comparison needs the smaller-first
    // path too, or its -1 branch stays uncovered.
    const rows = [
      { id: "c", customer_e164: "+15550003333" },
      { id: "a", customer_e164: "+15550001111" },
      { id: "b", customer_e164: "+15550002222" }
    ];
    expect(orderNurtureContactRows(rows, null).map((r) => r.id)).toEqual(["a", "b", "c"]);
  });
});

describe("matchedNurtureStopTag", () => {
  it("returns the configured stop tag a contact carries, in configured spelling", () => {
    const custom = nurtureCadence({}, { stopTags: ["Sold", "Under Contract"] });
    expect(matchedNurtureStopTag(custom, ["Seller", "sold"])).toBe("Sold");
    expect(matchedNurtureStopTag(custom, ["Under Contract"])).toBe("Under Contract");
    expect(matchedNurtureStopTag(nurtureCadence(), ["listed"])).toBe("Listed");
    expect(matchedNurtureStopTag(nurtureCadence(), ["Booked"])).toBe("Booked");
  });

  it("returns null when no stop tag matches, or the tags were never read", () => {
    const custom = nurtureCadence({}, { stopTags: ["Sold"] });
    expect(matchedNurtureStopTag(custom, ["Seller"])).toBeNull();
    expect(matchedNurtureStopTag(custom, [])).toBeNull();
    expect(matchedNurtureStopTag(custom, null)).toBeNull();
    expect(matchedNurtureStopTag(custom, undefined)).toBeNull();
    expect(matchedNurtureStopTag(nurtureCadence(), ["Nurture"])).toBeNull();
  });
});

describe("nurture pause on reply", () => {
  const cadence = nurtureCadence();

  it("pauses five days on a reply, then resumes at the next pool message", () => {
    const first = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR }),
      facts: facts({ nowMs: ANCHOR + 180 * 60_000 })
    });
    expect(first.action).toBe("send_sms");
    if (first.action !== "send_sms") return;
    const replied = decideFollowUp({
      cadence,
      state: first.state,
      facts: facts({ nowMs: ANCHOR + 2 * 60 * 60_000, humanReplied: true })
    });
    expect(replied).toMatchObject({
      action: "defer",
      reason: "paused",
      resumeAtMs: ANCHOR + 2 * 60 * 60_000 + 5 * 24 * 60 * 60_000
    });
    if (replied.action !== "defer") return;
    expect(replied.state.rotation).toBe(1);

    const pauseEnd = ANCHOR + 2 * 60 * 60_000 + 5 * 24 * 60 * 60_000;
    const during = decideFollowUp({
      cadence,
      state: replied.state,
      facts: facts({ nowMs: pauseEnd - 60_000, pausedUntilMs: pauseEnd })
    });
    expect(during).toMatchObject({ action: "defer", reason: "paused", resumeAtMs: pauseEnd });

    const resumed = decideFollowUp({
      cadence,
      state: replied.state,
      facts: facts({ nowMs: pauseEnd + 14 * 24 * 60 * 60_000, pausedUntilMs: pauseEnd })
    });
    expect(resumed.action).toBe("send_email");
    if (resumed.action !== "send_email") return;
    expect(resumed.body).toContain("A quick note from Amy");
    expect(resumed.state.rotation).toBe(2);
  });

  it("a late wake after the reply-anchored pause ended goes ahead and sends", () => {
    const first = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR }),
      facts: facts({ nowMs: ANCHOR + 180 * 60_000 })
    });
    expect(first.action).toBe("send_sms");
    if (first.action !== "send_sms") return;
    // Reply one day after the anchor; the worker stamps the pause from
    // the reply itself, so it ends five days later. The next pool
    // message is due one interval after the first send, and the wake
    // lands on it, eight days after the pause already ended.
    const replyAtMs = ANCHOR + 24 * 60 * 60_000;
    const pauseEnd = replyAtMs + 5 * 24 * 60 * 60_000;
    const wakeMs = ANCHOR + 180 * 60_000 + 14 * 24 * 60 * 60_000;
    const late = decideFollowUp({
      cadence,
      state: first.state,
      facts: facts({
        nowMs: wakeMs,
        humanReplied: true,
        humanReplyAtMs: replyAtMs,
        pausedUntilMs: pauseEnd
      })
    });
    expect(late.action).toBe("send_email");
    if (late.action !== "send_email") return;
    expect(late.body).toContain("A quick note from Amy");
    expect(late.state.rotation).toBe(2);
  });

  it("measures a nurture reply pause from the reply, not from the wake", () => {
    const replyAtMs = ANCHOR + 24 * 60 * 60_000;
    const decision = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR, rotation: 1 }),
      facts: facts({
        nowMs: ANCHOR + 3 * 24 * 60 * 60_000,
        humanReplied: true,
        humanReplyAtMs: replyAtMs,
        pausedUntilMs: 0
      })
    });
    expect(decision).toMatchObject({
      action: "defer",
      reason: "paused",
      resumeAtMs: replyAtMs + 5 * 24 * 60 * 60_000
    });
  });

  it("extends the pause when a reply lands during it", () => {
    const pauseEnd = ANCHOR + 5 * 24 * 60 * 60_000;
    const extended = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR, rotation: 1 }),
      facts: facts({ nowMs: pauseEnd - 60_000, pausedUntilMs: pauseEnd + 5 * 24 * 60 * 60_000 })
    });
    expect(extended).toMatchObject({
      action: "defer",
      reason: "paused",
      resumeAtMs: pauseEnd + 5 * 24 * 60 * 60_000
    });
  });

  it("uses the flow pause days when one is set, and the nurture pause days otherwise", () => {
    const withFlowPause = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR }),
      facts: facts({ nowMs: ANCHOR + 60_000, humanReplied: true, pauseDays: 2 })
    });
    expect(withFlowPause).toMatchObject({
      action: "defer",
      reason: "paused",
      resumeAtMs: ANCHOR + 60_000 + 2 * 24 * 60 * 60_000
    });
    const withNurturePause = decideFollowUp({
      cadence: nurtureCadence({}, { pauseDays: 10 }),
      state: state({ anchorMs: ANCHOR }),
      facts: facts({ nowMs: ANCHOR + 60_000, humanReplied: true, pauseDays: null })
    });
    expect(withNurturePause).toMatchObject({
      action: "defer",
      reason: "paused",
      resumeAtMs: ANCHOR + 60_000 + 10 * 24 * 60 * 60_000
    });
  });

  it("falls back to 5 days when neither the flow nor the nurture config sets pause days", () => {
    const decision = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR }),
      facts: facts({ nowMs: ANCHOR + 60_000, humanReplied: true, pauseDays: undefined })
    });
    expect(decision).toMatchObject({
      action: "defer",
      reason: "paused",
      resumeAtMs: ANCHOR + 60_000 + 5 * 24 * 60 * 60_000
    });
  });

  it("defers a nurture reply 10 days from the cadence pauseDays when the flow sets none", () => {
    const decision = decideFollowUp({
      cadence: nurtureCadence({}, { pauseDays: 10 }),
      state: state({ anchorMs: ANCHOR }),
      facts: facts({ nowMs: ANCHOR + 60_000, humanReplied: true, pauseDays: null })
    });
    expect(decision).toMatchObject({
      action: "defer",
      reason: "paused",
      resumeAtMs: ANCHOR + 60_000 + 10 * 24 * 60 * 60_000
    });
  });
});

describe("classifyCadenceReply", () => {
  // One table-driven corpus, English plus Spanish: each future case is
  // one row. The classifier is ordered: (1) opt-out, (2) permanent
  // refusal, (3) time-qualified refusal, which keeps going, (4) plain
  // refusal, (5) everything else.
  const CORPUS: Array<[string, "not_interested" | "other"]> = [
    ["not interested", "not_interested"],
    ["Not interested.", "not_interested"],
    ["Hi, not interested", "not_interested"],
    ["not interested in selling", "not_interested"],
    ["No thanks", "not_interested"],
    ["no thank you!", "not_interested"],
    ["please remove me", "not_interested"],
    ["STOP", "not_interested"],
    ["leave me alone", "not_interested"],
    ["do not contact me", "not_interested"],
    ["not interested, remove me", "not_interested"],
    ["I'm not interested", "not_interested"],
    ["Don't contact me", "not_interested"],
    ["Don’t contact me", "not_interested"],
    ["Remove me from your list, maybe someday", "not_interested"],
    ["Unsubscribe until further notice", "not_interested"],
    ["Please stop texting me, I'm not selling yet", "not_interested"],
    ["stop texting me", "not_interested"],
    ["stop contacting me", "not_interested"],
    ["stop messaging us", "not_interested"],
    ["stop texting this number", "not_interested"],
    ["stop emailing me", "not_interested"],
    ["stop calling me", "not_interested"],
    ["do not text me", "not_interested"],
    ["dont call us", "not_interested"],
    ["remove me from your list", "not_interested"],
    ["take me off your list", "not_interested"],
    ["take me off the list", "not_interested"],
    ["take me off this list", "not_interested"],
    ["Can you remove me from your list?", "not_interested"],
    ["Why do you keep texting? Stop texting me", "not_interested"],
    ["no me interesa", "not_interested"],
    ["No me contacten", "not_interested"],
    ["no me escriban", "not_interested"],
    ["Déjenme en paz", "not_interested"],
    ["dejenme en paz", "not_interested"],
    ["no me llamen", "not_interested"],
    ["saquenme de la lista", "not_interested"],
    ["pass", "not_interested"],
    ["Pass", "not_interested"],
    ["nope", "not_interested"],
    ["nah", "not_interested"],
    ["nah.", "not_interested"],
    // Opt-outs that use "never": the negation check cannot cancel these.
    ["never text me again", "not_interested"],
    ["Never contact me again", "not_interested"],
    ["never call me again", "not_interested"],
    ["Do not ever contact me", "not_interested"],
    ["Nunca me llamen", "not_interested"],
    // An opt-out wins over a time word: the opt-out check runs first.
    ["stop texting me now", "not_interested"],
    ["remove me now", "not_interested"],
    // An imperative unsubscribe from our list is an opt-out too.
    ["Unsubscribe from your list", "not_interested"],
    ["Unsubscribe from this list", "not_interested"],
    // Negation counts only directly before the stop verb.
    ["I dont care, stop texting me", "not_interested"],
    ["Never, ever, do not contact me", "not_interested"],
    // Round 6: bare "stop" counts when the rest is only polite/closing
    // words, or a refusal; the opt-out list covers the verb forms.
    ["Stop please", "not_interested"],
    ["please stop", "not_interested"],
    ["Stop it", "not_interested"],
    ["Stop, not interested", "not_interested"],
    ["stop sending me texts", "not_interested"],
    ["Stop calling and texting me", "not_interested"],
    ["stop texting and calling me", "not_interested"],
    ["quit texting me", "not_interested"],
    ["stop txting me", "not_interested"],
    ["opt out", "not_interested"],
    ["No more texts", "not_interested"],
    ["never ever text me again", "not_interested"],
    ["Lose my number", "not_interested"],
    ["remove my number", "not_interested"],
    ["delete my number", "not_interested"],
    ["Deja de escribirme", "not_interested"],
    // Round 7: bare "stop" moves ahead of the keep-going check, so a
    // time word after it ("stop now") no longer rescues it. Leading
    // ok / enough / "im done" / just, and "stop all (messages|texts)".
    ["stop now", "not_interested"],
    ["STOP NOW", "not_interested"],
    ["stop all messages", "not_interested"],
    ["stop all texts", "not_interested"],
    ["ok stop", "not_interested"],
    ["just stop", "not_interested"],
    ["enough stop", "not_interested"],
    ["I'm done, stop", "not_interested"],
    // Round 7: with a greeting in front ("Hi, stop please") the bare
    // "stop" is caught by findRefusal on the greeting-stripped body,
    // not by hasOptOut, so these rows pin that path and its line.
    ["Hi, stop please", "not_interested"],
    ["Hi, stop it", "not_interested"],
    // Round 7: "stop <verb>" with no object is an opt-out. With
    // someone else's object it is not about us ("stop texting my
    // wife" stays other), so the rest after the verb must be empty
    // or polite words.
    ["stop texting", "not_interested"],
    ["please stop texting", "not_interested"],
    ["stop messaging", "not_interested"],
    ["stop contacting", "not_interested"],
    ["enough, stop texting", "not_interested"],
    ["Don't message me again", "not_interested"],
    ["Dont email me", "not_interested"],
    // Round 7: "opt out" counts only bare, polite, "opt me out", or
    // "opt out of" our own list / texts / messages / emails.
    ["Opt me out", "not_interested"],
    ["opt out of your texts", "not_interested"],
    ["opt out of these messages", "not_interested"],
    ["opt out of this list", "not_interested"],
    ["opt out of the emails", "not_interested"],
    // Round 7: "no more" counts only whole, polite, or "from you".
    ["No more texts from you", "not_interested"],
    // Round 7: "remove my number" counts only whole, polite, or
    // "from your list" / "from your contacts".
    ["remove my number from your list", "not_interested"],
    ["remove my number from your contacts", "not_interested"],
    ["remove my number please", "not_interested"],
    // Round 7: Spanish list removals and "no quiero mensajes".
    ["quitame de la lista", "not_interested"],
    ["borrame de tu lista", "not_interested"],
    ["sacame de la lista", "not_interested"],
    ["borrenme de la lista", "not_interested"],
    ["no quiero mensajes", "not_interested"],
    ["no quiero mas mensajes", "not_interested"],
    ["No quiero más mensajes", "not_interested"],
    // First-match bug: a negated first opt-out does not hide a later
    // real one.
    ["dont ever stop texting me, actually stop texting me", "not_interested"],
    // A permanent word anywhere in a refusal ends the series, and is
    // checked before the keep-going time phrases.
    ["not now or ever", "not_interested"],
    ["Not interested now or ever", "not_interested"],
    ["not interested, not now not ever", "not_interested"],
    // "in the future" is permanent too: "not interested now or in the
    // future" ends the series even though "now" alone keeps it going.
    ["Not interested now or in the future", "not_interested"],
    ["not interested in the future", "not_interested"],
    ["not interested in the 2-bed but tell me about the 3-bed", "other"],
    ["not interested?", "other"],
    ["Not interested, when can we talk?", "other"],
    ["not interested, call me in 6 months", "other"],
    // Round 17, mS0t: REFUSAL_CONTINUATIONS match whole words only.
    // "how" inside "showings" is not a continuation, so the refusal
    // stands; a real whole-word "how" still continues.
    ["Not interested in showings", "not_interested"],
    ["Not interested in how it works", "other"],
    ["stop by the office tomorrow", "other"],
    ["stop in the office tomorrow", "other"],
    ["Sounds good, when can we talk?", "other"],
    ["Yes, I am interested", "other"],
    ["What is the price?", "other"],
    ["!!!", "other"],
    ["", "other"],
    ["   ", "other"],
    ["Not looking, thanks", "other"],
    ["not looking", "other"],
    ["not right now", "other"],
    ["not at this time", "other"],
    ["not right now, call me in 6 months", "other"],
    ["pass for now", "other"],
    ["pass on this one", "other"],
    ["nope, not today", "other"],
    ["nah, call me later", "other"],
    ["not interested until spring", "other"],
    ["not interested yet", "other"],
    ["not interested, maybe", "other"],
    ["not interested, maybe in the fall", "other"],
    ["nope, maybe in the summer", "other"],
    ["nah, call me in the winter", "other"],
    ["not interested in listing right now", "other"],
    // "never" and "ever" only make a refusal permanent; on their own
    // they do not create one. A statement about never selling is about
    // the property, not a refusal of contact, so the series keeps going.
    ["I will never sell", "other"],
    ["Not selling. Ever.", "other"],
    // Deliberate: a refusal with a time qualifier is a timing objection,
    // so it keeps nurturing instead of ending the series.
    ["not interested right now", "other"],
    // Keep-going time phrases, English and Spanish.
    ["not interested at the moment", "other"],
    ["not interested at this time", "other"],
    ["not interested this year", "other"],
    ["not interested for now", "other"],
    ["not interested today", "other"],
    ["not interested currently", "other"],
    ["not interested maybe later", "other"],
    ["not interested not yet", "other"],
    ["No me interesa ahora", "other"],
    // Deliberate: "no me interesa" moved from opt-out to refusal, so a
    // time qualifier keeps it going instead of ending the series.
    ["No me interesa por ahora", "other"],
    ["No me interesan por ahora", "other"],
    ["No me interesa todavia", "other"],
    ["No me interesa despues", "other"],
    ["No me interesa quizas", "other"],
    ["No me interesa tal vez", "other"],
    ["Please dont stop texting me, this is helpful", "other"],
    ["Stop texting my wife, text me instead", "other"],
    ["Do not contact my tenant, contact me directly", "other"],
    ["Don't contact the seller yet", "other"],
    ["remove meeting from calendar", "other"],
    ["Take me off the waitlist for the open house", "other"],
    ["stop by Saturday", "other"],
    ["please don't stop", "other"],
    ["remove the old listing", "other"],
    ["not interested in that house but show me others", "other"],
    ["Please don't remove me from your list", "other"],
    ["Do not stop texting me", "other"],
    ["Never stop texting me, I love the updates", "other"],
    // "dont ever stop" asks us to continue: "ever" between the negator
    // and the stop verb does not break the negation.
    ["dont ever stop texting me lol", "other"],
    ["sí, me interesa", "other"],
    ["me interesa, cuéntame más", "other"],
    // "remove me from" counts only when its object is our list, texts,
    // contacts or mailing, or "this". "unsubscribe" counts only bare or
    // as "unsubscribe me". A question about how to unsubscribe, or a
    // past-tense mention of it, is not an instruction to stop. Neither
    // is a negated unsubscribe: "don't unsubscribe me" asks to stay.
    ["remove me from the showing on Saturday", "other"],
    ["unsubscribe from Zillow alerts", "other"],
    ["how do I unsubscribe?", "other"],
    ["How do I unsubscribe from your list?", "other"],
    // The "how do I" question guard is about the phrasing, not the
    // punctuation: a bare "how do i unsubscribe" asks how, with or
    // without the question mark.
    ["how do i unsubscribe", "other"],
    ["I didn't unsubscribe", "other"],
    ["I did not unsubscribe", "other"],
    ["Please don't unsubscribe me", "other"],
    // "opt out" mirrors unsubscribe: a negated, how-, or past-tense
    // mention is not an instruction to stop. These rows pin the three
    // guards in hasOptOutOptOut, which the 100% coverage pin requires.
    ["dont opt out", "other"],
    ["how do I opt out?", "other"],
    ["how to opt out?", "other"],
    ["I didn't opt out", "other"],
    ["I did not opt out", "other"],
    // Round 7: "remove my number" is about the listing, flyer, MLS
    // or sign, not us.
    ["Please remove my number from the listing", "other"],
    ["delete my number from the flyer", "other"],
    ["remove my number from the MLS", "other"],
    ["remove my number from the sign", "other"],
    // Round 7: "opt out of" someone else's thing is not about us.
    ["opt out of the HOA", "other"],
    ["opt out of the inspection contingency", "other"],
    ["opt out of the home warranty?", "other"],
    // Round 7: "no more" with a time word or "from <someone else>".
    ["No more texts today, I'm at a funeral, text me next week", "other"],
    ["No more messages from the other agent please", "other"],
    ["No more texts tonight", "other"],
    ["No more texts this week", "other"],
    // Round 7: redirects (another channel, time, topic or person)
    // pause the series instead of ending it.
    ["Please stop calling me, text me instead", "other"],
    ["Stop emailing me, text is better", "other"],
    ["stop texting me at work, call after 5", "other"],
    ["Stop sending me texts about condos, I want houses", "other"],
    ["No me llames, mejor escríbeme", "other"],
    ["nunca me llamen antes de las 9", "other"],
    ["Deja de escribirme tan tarde, mejor en la mañana", "other"],
    // Round 7: these two pin the "escribeme" and "tan tarde" cues
    // without "mejor", which would return first and shadow them.
    ["No me llames, escríbeme", "other"],
    ["Deja de escribirme tan tarde", "other"],
    // Round 7: negated opt-outs ask us to continue, so they pin the
    // negation branch in the new bare-verb and remove-number handlers.
    ["dont stop texting", "other"],
    ["dont remove my number", "other"],
    // Round 7 guards: these stay other.
    ["don't stop", "other"],
    ["I can't stop thinking about the house", "other"],
    ["never mind, call me", "other"],
    // Round 8, item 1: an opt-out wins over a bare cue word. Bare
    // "about" / "better" / "antes" no longer redirect, so a stop next
    // to one ends the series instead of pausing it.
    ["Stop texting me about houses", "not_interested"],
    ["STOP TEXTING ME ABOUT LISTINGS", "not_interested"],
    ["Quit texting me about homes", "not_interested"],
    ["Stop texting me about this, not interested", "not_interested"],
    ["Stop texting me about selling, never contact me again", "not_interested"],
    ["Never text me again, I feel better already", "not_interested"],
    ["Stop texting me! Better yet lose my number", "not_interested"],
    ["Deja de escribirme, ya te dije antes", "not_interested"],
    ["No me contacten antes ni despues", "not_interested"],
    // Round 8, item 1: "about <topic>" still redirects when the reply
    // then asks for more, and "not interested in" is a refusal, not a
    // redirect cue, so it does not rescue the opt-out.
    ["Stop texting me about houses, I'm not interested in selling", "not_interested"],
    // Round 8, item 2: a negated channel plus a different requested
    // channel is a redirect, not an opt-out. A negated channel with a
    // time or place qualifier is one too.
    ["Don't email me, text me", "other"],
    ["dont text me, email me", "other"],
    ["Do not text me after 8pm", "other"],
    ["dont call me at work", "other"],
    // Round 8, item 2: refusing both channels, with no positive
    // request, is still an opt-out.
    ["dont text me, dont email me", "not_interested"],
    // Round 8, item 3: a greeting in front of a bare stop still ends
    // the series, and bare "STOP ALL" counts.
    ["Hello, stop now", "not_interested"],
    ["Hi, stop all messages", "not_interested"],
    ["STOP ALL", "not_interested"],
    // Round 8, item 4: "stop <verb> and <verb>" is the same refusal as
    // "stop <verb>", and "stop (sending) these/the texts/messages" with
    // only polite words after it is an opt-out.
    ["stop texting and calling", "not_interested"],
    ["stop these texts", "not_interested"],
    ["stop the messages", "not_interested"],
    ["stop sending these texts", "not_interested"],
    ["stop sending the messages please", "not_interested"],
    // Round 8, item 4: "stop the messages from <someone else>" is
    // about them, not us, and a negated "stop these texts" asks us to
    // continue.
    ["stop the messages from John", "other"],
    ["dont stop these texts", "other"],
    // Round 8, item 4: "(do not|dont) send ..." with an optional
    // object and an optional "anymore / any more / no more".
    ["dont send no more texts", "not_interested"],
    ["do not send me any more texts", "not_interested"],
    ["dont send us emails", "not_interested"],
    ["do not send anymore messages", "not_interested"],
    // Round 8, item 4: Spanish "no me (manden|mandes|envien|envies)
    // (mas )?mensajes", "ya no quiero recibir mensajes", and "no
    // quiero que me (contacten|escriban|llamen)". The base "no me
    // manden mensajes" (no "mas") still counts too.
    ["no me manden mensajes", "not_interested"],
    ["no me manden mas mensajes", "not_interested"],
    ["no me envien mas mensajes", "not_interested"],
    ["ya no quiero recibir mensajes", "not_interested"],
    ["no quiero que me contacten", "not_interested"],
    ["no quiero que me escriban", "not_interested"],
    ["no quiero que me llamen", "not_interested"],
    // Round 8, item 1 pins: the new positive-ask redirect forms still
    // pause the series.
    ["Stop texting me, better to call me", "other"],
    ["No me llames, mejor manana", "other"],
    ["No me llames, escribeme un mensaje", "other"],
    ["Call me after 8pm", "other"],
    // Round 9, item 1: a joined list of channels is one negation.
    // "Don't email me, text me" stays other (round 8 pin above).
    ["Never call me or text me again", "not_interested"],
    ["Don't text me or call me", "not_interested"],
    ["never email me or text me", "not_interested"],
    ["Do not call, text or email me", "not_interested"],
    ["dont call or text me", "not_interested"],
    // Round 9, item 2: only a clock time counts after after/before,
    // never a number followed by a count noun.
    ["Stop texting me after 10 messages already", "not_interested"],
    ["Stop texting me, I've said this before 3 times", "not_interested"],
    // Round 9, item 3: "at work" counts only right after a channel
    // verb, so a bare "I'm at work" does not redirect.
    ["Stop texting me, I'm at work and I don't want this", "not_interested"],
    // Round 9, item 4: an ask about stopping or being left alone does
    // not count, and bare "only" does not count.
    ["Stop texting me about this, I want you to stop", "not_interested"],
    ["Stop texting me about selling, I only rent", "not_interested"],
    ["Stop texting me about this, I only want to be left alone", "not_interested"],
    // Round 9, item 5: "instead of" is not a redirect.
    ["Stop texting me instead of listening", "not_interested"],
    // Round 9, item 6: greetings, with an optional name, strip before
    // the bare-stop check. "Hi, not interested" still reads through
    // the greeting-only strip (round 7 pin above).
    ["Hi Brian, STOP", "not_interested"],
    ["Good morning, please stop", "not_interested"],
    ["Hola, stop", "not_interested"],
    ["Hi, stop", "not_interested"],
    ["Buenos dias, stop", "not_interested"],
    ["Buenas noches, stop", "not_interested"],
    ["Good evening, stop", "not_interested"],
    // Round 9, item 7: missed patterns.
    ["stop sending these", "not_interested"],
    ["stop sending these please", "not_interested"],
    ["stop these", "not_interested"],
    ["dont stop sending these", "other"],
    ["stop sending these to John", "other"],
    ["no me vuelvas a escribir", "not_interested"],
    ["no vuelvas a llamarme", "not_interested"],
    ["no vuelvan a contactarme", "not_interested"],
    ["llamame nunca", "not_interested"],
    ["No me escribas, mejor por favor", "not_interested"],
    // Round 9, item 8: lower-risk redirect adds.
    ["Do not text me until January", "other"],
    ["stop texting me until after the holidays", "other"],
    ["Don't contact me till spring", "other"],
    ["Don't text me til tomorrow", "other"],
    ["Dont call me, just text", "other"],
    ["Dont call me, text only", "other"],
    ["Stop emailing me, I prefer texts", "other"],
    ["Stop texting this number, use 602-555-1234", "other"],
    ["Stop texting me, call me Monday", "other"],
    ["Stop emailing me, text me later today", "other"],
    ["Don't call me, text me this evening", "other"],
    // Round 10, item 1: a channel request inside a negated span does
    // not count, and a permanent word ("ever", "any day", "again",
    // ...) makes the weekday, today, until and after-time forms part
    // of the refusal instead of a redirect.
    ["Never text me on Monday or any other day", "not_interested"],
    ["Don't text me on Sunday or ever", "not_interested"],
    ["Never call me today or any day", "not_interested"],
    // Round 10, item 1: the negated-span rule on its own, with no
    // permanent word: the requested channel is the refused one.
    ["Never text me on Monday", "not_interested"],
    ["Never call me today", "not_interested"],
    // Round 10, item 1: the forms still pause when the channel is not
    // refused and no permanent word is present.
    ["Text me on Saturday instead", "other"],
    ["Don't text me until after 5pm", "other"],
    // Round 10, item 2: "just / only / i prefer" count only with a
    // redirect-only tail (nothing, "me", polite words, "instead").
    ["Stop texting me, just text my wife", "not_interested"],
    ["Stop texting me, my email only is for work", "not_interested"],
    ["Stop texting me, I prefer texts from humans", "not_interested"],
    ["No calls, text only please", "other"],
    // Round 10, item 3: "use" plus a number counts only for 7 or
    // more digits. The spaced 602 number still redirects.
    ["Stop texting me, use 911 if you need help lol", "not_interested"],
    ["Stop texting me, use 602 555 1234", "other"],
    // Round 10, item 4: the clock-time allowlist replaces the
    // count-noun denylist. A bare number, "o clock", or a non-noun
    // after it is still a clock time.
    ["Stop texting me, I asked after 3 requests", "not_interested"],
    ["Stop texting me after 9 calls", "not_interested"],
    ["Never text me again after 2 warnings", "not_interested"],
    ["call after 5", "other"],
    ["call after 5 o clock", "other"],
    ["call after 5 today", "other"],
    // Round 10, item 4: the allowlist branches only run when a hard
    // opt-out is present (hasRedirect runs after hasHardOptOut), so
    // these two pin the "o clock" and non-noun branches through one.
    ["Stop texting me, call after 5 o clock", "other"],
    ["Stop texting me, call after 5 today", "other"],
    // Round 10, item 5: "mejor por" counts only with a channel,
    // "mejor en" only with "la (manana|tarde|noche)" or "otro
    // momento".
    ["No me escribas mas, mejor por mi salud", "not_interested"],
    ["Ya no me manden mensajes, mejor en otra vida", "not_interested"],
    ["mejor por whatsapp", "other"],
    ["mejor en la manana", "other"],
    // Round 10, item 5: the "mejor por" channel branch only runs
    // when a hard opt-out is present, so this pins it through one.
    ["No me llames, mejor por whatsapp", "other"],
    // Round 10, item 6: when "contact" or "message" is refused,
    // every channel is refused.
    ["Dont text me. Email me if you must, but honestly never contact me again", "not_interested"],
    // Round 10, item 7: a verb list is one refusal.
    ["stop calling, texting and emailing me", "not_interested"],
    // Round 10, item 8: "no mas (mensajes|textos|llamadas)" with
    // only polite words after it. About someone else, it is not
    // about us.
    ["no mas mensajes", "not_interested"],
    ["no mas mensajes por favor", "not_interested"],
    ["no mas mensajes de Juan", "other"],
    // Round 10, item 9 (optional): "hasta" plus a month is a pause.
    ["No me escribas hasta enero", "other"],
    // Round 11, item 1: "antes de las" and "hasta" are gated by a
    // widener ("nunca mas", "jamas", "para siempre", "ni hasta", ...),
    // not by bare "nunca": an open-ended refusal ends the series,
    // a bare timing limit still pauses.
    ["nunca mas me escribas hasta enero", "not_interested"],
    ["no me escribas nunca mas, ni hasta enero", "not_interested"],
    ["nunca me escribas hasta enero", "other"],
    // Round 11, item 2: "after/before <number> or/to <number>" skips
    // the joiner and the next number, then checks what follows: a
    // count noun is not a clock time, nothing after it still is.
    ["stop texting me after 2 or 3 times", "not_interested"],
    ["call after 5 or 6", "other"],
    // Round 11, item 2: the joiner branches only run when a hard
    // opt-out is present (hasRedirect runs after hasHardOptOut), so
    // these three pin them through one: an empty rest, a non-noun
    // rest, and a trailing joiner with no second number.
    ["stop texting me, call after 5 or 6", "other"],
    ["stop texting me, call after 5 or 6 today", "other"],
    ["stop texting me, call after 5 or", "other"],
    // Round 11, item 3: a positive channel verdict after a
    // comma-stripped verb list is a redirect, not a refusal.
    ["Stop calling, texting me is fine", "other"],
    ["stop emailing, texting me works", "other"],
    // Round 11, item 4 (optional): "gracias" is a polite word, and
    // "message me on whatsapp" is a requested channel.
    ["no mas textos gracias", "not_interested"],
    ["Don't text me, message me on whatsapp", "other"],
    // Round 12, item 1: "jamas" joins "nunca" in the never opt-out
    // pattern, and "(no|nunca|jamas) (me )?vuelva[ns]? a ..." covers
    // "jamas me vuelvas a escribir". Bare "jamas" is not a widener
    // (like bare "nunca"), so "jamas ... hasta enero" still pauses.
    ["Jamás me escribas", "not_interested"],
    ["jamas me llames", "not_interested"],
    ["Jamás me vuelvas a escribir", "not_interested"],
    ["Jamás me escribas hasta enero", "other"],
    // Round 12, item 2: "thanks for everything", "thank you for
    // everything" and "gracias por todo" are polite sign-offs.
    ["No mas mensajes, gracias por todo", "not_interested"],
    ["No more texts, thanks for everything", "not_interested"],
    // Round 12, item 3: a "despues de las <time>" redirect gated by
    // the widener, mirroring "antes de las".
    ["nunca me llames despues de las 8", "other"],
    ["nunca mas me llames despues de las 8", "not_interested"],
    // Round 12, item 4: the joiner skip handles two-word joiners
    // ("and or", "or to") before the second number, not just one.
    ["stop texting me after 2 and or 3 times", "not_interested"],
    ["stop texting me after 2 or to 3 times", "not_interested"],
    // Round 13: one precedence rule for time redirects. A never/ever
    // token outside a leading negator widens the refusal (see
    // hasRedirectWidener), and a number followed by a count noun is
    // not a clock time (see isClockTimeAfter). The three r12
    // regressions and three more fail-first rows become opt-outs.
    ["no me escribas jamas, ni tan tarde ni temprano", "not_interested"],
    ["no me escriban despues de las 8 ni nunca", "not_interested"],
    ["Ya no me escribas, despues de las 3 semanas que llevo diciendolo", "not_interested"],
    ["Stop, thanks for everything", "not_interested"],
    ["no me llames nunca, ni antes de las 9", "not_interested"],
    ["No mas mensajes gracias por todo, bendiciones", "not_interested"],
    // Round 13 pins: a leading "nunca"/"jamas" is just the negator
    // of the verb, so the redirect still fires; a plain clock time
    // with no widener still pauses.
    ["No me escribas despues de las 9", "other"],
    ["call after 5 and or 6", "other"],
    ["Thanks for everything, we found a house", "other"],
    // Round 13: the shared clock-time guard covers "de la
    // manana/tarde/noche", "y media" and ":MM" (which reads as a
    // bare number after cleanup).
    ["No me escribas despues de las 8 de la manana", "other"],
    ["No me escribas despues de las 8 y media", "other"],
    ["Stop texting me, call after 5:30", "other"],
    // Round 14, item 1: a refusal limited to a time is a time
    // window, so it pauses. The sign-off is detected as a phrase
    // before the clock-time guard (see isClockTimeAfter), so every
    // goodbye spelling pauses: "thanks for everything", "thank you",
    // "gracias", "thanks so much", and the matrix sign-offs
    // "gracias por todo" and "bye" / "goodbye" / "adios".
    ["Please don't text me after 5, thanks for everything", "other"],
    ["Please don't text me after 5, thank you", "other"],
    ["Please don't text me after 5, gracias", "other"],
    ["Please don't text me after 5, thanks so much", "other"],
    ["Please don't text me after 5, bye", "other"],
    ["Please don't text me after 5, goodbye", "other"],
    ["Please don't text me after 5, adios", "other"],
    ["No me escribas despues de las 8, gracias por todo", "other"],
    ["Thanks for everything, maybe in March", "other"],
    // Round 14, item 2: a leading greeting and please / por favor
    // are stripped before the leading never / nunca check in
    // hasRedirectWidener, so the negator of the verb does not widen.
    // Without a time clause the refusal still ends the series, and
    // "again" still widens.
    ["Please never text me after 8pm", "other"],
    ["Por favor nunca me llamen antes de las 9", "other"],
    ["Hi please never text me after 8pm", "other"],
    ["Please never text me", "not_interested"],
    ["Please never text me again", "not_interested"],
    // Round 14, item 3: "bye", "goodbye" and "adios" are polite
    // sign-offs. Choosing another agent ends the series.
    ["No more texts, thanks for everything, bye", "not_interested"],
    ["No more texts, bye", "not_interested"],
    ["Thanks for everything, we're going with another agent", "not_interested"],
    ["We went with another agent", "not_interested"],
    // Round 14, item 4: STOP and bare "never text me" stay opt-outs.
    // HELP is not a classifyCadenceReply case: the worker handles
    // STOP/HELP/START keywords on its own path.
    ["STOP", "not_interested"],
    ["never text me", "not_interested"],
    // Round 15, item 1: the "going with another agent" rule is
    // first-person only. Negated, hedged, questioned, third-person
    // or time-limited mentions pause; only a plain first-person
    // statement (English or Spanish) ends the series.
    ["we're NOT going with another agent", "other"],
    ["are you going with another broker?", "other"],
    ["Should I go with another agent?", "other"],
    ["We're going with another agent?", "other"],
    ["my neighbor went with another agent", "other"],
    ["I might go with another realtor", "other"],
    ["going with another agent for now, maybe next year", "other"],
    ["we went with another broker last time, now we want you", "other"],
    ["no nos vamos con otro agente", "other"],
    ["fuimos con otra agente por ahora, quizas el proximo ano", "other"],
    ["we're going with another agent, stop texting me", "not_interested"],
    ["went with another realtor, remove me", "not_interested"],
    ["nos fuimos con otro agente, gracias", "not_interested"],
    ["Ya firmamos con otro agente", "not_interested"],
    // Wave rebase, item 1: "send me nothing" (and no more, anything
    // else, nada) after another-agent is a refusal, not a redirect:
    // the send-me request asks for nothing, so the series ends.
    ["We have already gone with another agent, send me nothing", "not_interested"],
    ["We have already gone with another agent, send me no more", "not_interested"],
    ["We have already gone with another agent, send me anything else", "not_interested"],
    ["We went with another agent, send me nada", "not_interested"],
    ["We went with another agent, send me nothing", "not_interested"],
    ["We went with another agent, send me listings", "other"],
    // Round 17, mS0l: a hard opt-out beats the send-me redirect. The
    // redirect must not fire when "send me" is followed by nothing /
    // anything / no more / nada, or when not / don't / never / no
    // appears earlier in the clause.
    ["Stop texting me, send me nothing", "not_interested"],
    ["Stop texting me, send me no more", "not_interested"],
    ["Stop texting me, send me anything", "not_interested"],
    ["Stop texting me, send me nada", "not_interested"],
    ["Stop texting me, please don't ever send me anything again", "not_interested"],
    // Round 18, item 3: a bare "send me nothing" is a refusal, with or
    // without a leading STOP.
    ["Send me nothing", "not_interested"],
    ["STOP send me nothing", "not_interested"],
    ["STOP. send me nothing", "not_interested"],
    // Round 19, item 2: the bare anything / no more / nada forms are
    // refusals too. A bare "send me anything" stays other: the anything
    // only refuses when a negator ("dont", "please dont") or a STOP
    // carries it.
    ["Don't send me anything", "not_interested"],
    ["Please don't send me anything", "not_interested"],
    ["Send me no more", "not_interested"],
    ["STOP send me no more", "not_interested"],
    ["Send me nada", "not_interested"],
    ["Mandame nada", "not_interested"],
    ["No me mandes nada", "not_interested"],
    ["No me mandes nada mas", "not_interested"],
    // Round 20, item c: "no mandes nada" without "me" is a refusal too.
    ["No mandes nada", "not_interested"],
    // Round 21: bare "no mandes nada" refuses only as the whole reply,
    // optionally followed by "mas", "por favor", "gracias" or
    // punctuation. Any other trailing text stays other.
    ["No mandes nada mas", "not_interested"],
    ["No mandes nada, gracias", "not_interested"],
    ["No mandes nada por favor", "not_interested"],
    ["No mandes nada a mi esposa", "other"],
    ["No mandes nada a mi correo", "other"],
    ["No mandes nada hasta enero", "other"],
    ["Send me anything", "other"],
    // Round 18, item 4: the Spanish "mandame nada" blocks the mandame
    // redirect, so "Deja de escribirme" still ends the series.
    ["Deja de escribirme, mandame nada", "not_interested"],
    ["Deja de escribirme, mandame nada mas", "not_interested"],
    // Round 18, item 2 (coverage): a negator earlier in the clause
    // blocks the send-me redirect, and a send-me after "about" still
    // redirects past an opt-out.
    ["Stop texting me, dont call send me the listings", "not_interested"],
    ["dont call me about the house send me listings", "other"],
    // Round 17, mS0l pins: a positive "send me listings" in its own
    // clause is still a redirect, even after a hard opt-out.
    ["Stop texting me, send me listings", "other"],
    ["Don't text me, send me listings", "other"],
    // Wave rebase, item 2: a past-tense statement with a backward
    // time reference ends the series; last week and yesterday are
    // when it happened, not a time limit on the decision.
    ["We signed with another realtor last week", "not_interested"],
    ["We signed with another realtor yesterday", "not_interested"],
    ["We went with another agent last week", "not_interested"],
    ["We went with another agent yesterday", "not_interested"],
    // Wave rebase, item 3: "with" is optional for hired, chose,
    // chosen and picked: choosing an agent needs no preposition.
    ["We hired a different realtor", "not_interested"],
    ["We hired another agent", "not_interested"],
    ["We chose another agent", "not_interested"],
    ["We have chosen another agent", "not_interested"],
    ["We picked a different realtor", "not_interested"],
    ["We picked another agent", "not_interested"],
    ["We chose another agent for now", "other"],
    // Round 15, item 2: a stop plus a goodbye is still a stop.
    ["Stop. Thanks, bye", "not_interested"],
    ["Stop, bye", "not_interested"],
    ["STOP. BYE", "not_interested"],
    ["Stop, goodbye", "not_interested"],
    ["Stop, adios", "not_interested"],
    ["Stop thank you bye", "not_interested"],
    ["Stop, thanks for everything, bye", "not_interested"],
    ["Stop, gracias, adios", "not_interested"],
    // Round 15, item 3: one shared goodbye list, so any tail made
    // only of goodbye words still pauses after a clock time.
    ["Don't text me after 5, muchas gracias", "other"],
    ["Don't text me after 5 or 6, muchas gracias", "other"],
    ["Don't text me after 5, ok thanks", "other"],
    ["Don't text me after 5 thx", "other"],
    ["Don't text me after 5 ty", "other"],
    ["Don't text me after 5 thankyou", "other"],
    ["Don't text me after 5, take care", "other"],
    ["Don't text me after 5, have a good day", "other"],
    ["Don't call me before 9 cheers", "other"],
    ["No me llames antes de las 9, saludos", "other"],
    ["No me escribas despues de las 8 bendiciones", "other"],
    ["Stop texting me after 5 weeks, thanks", "not_interested"],
    ["No me escribas despues de las 3 semanas, gracias", "not_interested"],
    ["Stop texting me, thanksgiving is coming", "not_interested"],
    // Round 15, item 4: "after this" and "after today" mean "from
    // now on", so they are not a clock time.
    ["No more texts after this, thanks", "not_interested"],
    ["No more texts after this", "not_interested"],
    ["No more texts after today", "not_interested"],
    ["No mas mensajes despues de hoy", "not_interested"],
    ["no more texts after 5, bye", "other"],
    ["no thank you, stop", "not_interested"],
    ["Stop texting me, bye", "not_interested"],
    ["Never text me again after 8pm, thanks", "not_interested"],
    // Round 16, item 2: the another-agent rule is rebuilt on clauses.
    // A declarative first-person clause ends the series, with or
    // without helpers ("decided to", "ended up", "are going to") and
    // with or without an explicit subject.
    ["We are going with another agent", "not_interested"],
    ["We decided to go with another agent", "not_interested"],
    ["We've gone with another agent", "not_interested"],
    ["We already went with another agent", "not_interested"],
    ["We ended up going with another agent", "not_interested"],
    ["I'm going to go with another realtor", "not_interested"],
    ["We have decided to go with another realtor, thanks", "not_interested"],
    ["Decidimos irnos con otro agente", "not_interested"],
    ["Nos quedamos con otro agente", "not_interested"],
    ["my wife and I went with another agent", "not_interested"],
    ["We signed with another agent", "not_interested"],
    // Round 16, item 2: a question, a conditional, a hedge, or a
    // later positive redirect pauses instead.
    ["did we go with another agent", "other"],
    ["Do we go with another agent", "other"],
    ["Why are we going with another agent", "other"],
    ["¿Nos vamos con otro agente", "other"],
    ["si nos vamos con otro agente te aviso", "other"],
    ["We went with another agent but keep sending me listings", "other"],
    ["We went with another agent, but send me listings", "other"],
    ["Vamos con otro agente para la compra, pero sigue mandandome casas", "other"],
    // Round 16, item 2 pins: a sign-off before the statement still
    // ends the series, and so does the Spanish past tense.
    ["Sorry, we went with another agent", "not_interested"],
    ["Honestly we went with another agent", "not_interested"],
    ["my sister and I went with another agent", "not_interested"],
    ["nos fuimos con otro agente, gracias", "not_interested"],
    ["Ya firmamos con otro agente", "not_interested"]
    // The two opt-out pins ("we're going with another agent, stop
    // texting me" and "went with another realtor, remove me") are
    // already pinned above in the round 15 rows.
  ];

  it.each(CORPUS)("reads %p as %p", (text, expected) => {
    expect(classifyCadenceReply(text)).toBe(expected);
  });
});

describe("classifyCadenceReply time-redirect matrix", () => {
  // Round 13: the cross product of refusal, time clause, widener and
  // sign-off. One invariant: with a widener, or with a count-noun
  // "time", the reply is an opt-out; with a plain clock time and no
  // widener, it is a pause. The invariant only decides cells where
  // the refusal is one the classifier recognizes: a negator and a
  // verb from different languages ("nunca text me", "don't escribas")
  // carry no opt-out cue, so those cells are undecided and counted,
  // not asserted. Round 14 decides the sign-off cells too: a refusal
  // limited to a time is a contact time window, so a plain clock time
  // plus a goodbye still pauses (see isClockTimeAfter), and all 406
  // sign-off cells are asserted as pauses.
  const SPANISH_NEGATORS = ["no", "nunca", "jamas", "ya no"];
  const SPANISH_VERBS = ["escribas", "escriban", "llames", "llamen", "contactes"];
  const ENGLISH_NEGATORS = ["don't", "never", "stop"];
  const ENGLISH_VERBS = ["text", "call", "message"];
  const NEGATORS = [...SPANISH_NEGATORS, ...ENGLISH_NEGATORS];
  const VERBS = [...SPANISH_VERBS, ...ENGLISH_VERBS];
  const ING_FORMS: Record<string, string> = {
    text: "texting",
    call: "calling",
    message: "messaging"
  };
  const TIME_CLAUSES: Array<{ text: string; kind: "none" | "plain" | "count" }> = [
    { text: "", kind: "none" },
    { text: "antes de las 8", kind: "plain" },
    { text: "despues de las 8", kind: "plain" },
    { text: "hasta enero", kind: "plain" },
    { text: "tan tarde", kind: "plain" },
    { text: "before 5", kind: "plain" },
    { text: "after 5", kind: "plain" },
    { text: "until January", kind: "plain" },
    { text: "despues de las 3 semanas", kind: "count" },
    { text: "antes de las 2 veces", kind: "count" },
    { text: "after 3 times", kind: "count" },
    { text: "before 2 messages", kind: "count" }
  ];
  const WIDENERS: Array<{
    text: string;
    placement: "after-refusal" | "end";
    kind: "none" | "widener";
  }> = [
    { text: "", placement: "end", kind: "none" },
    { text: "ni nunca", placement: "end", kind: "widener" },
    { text: "ni jamas", placement: "end", kind: "widener" },
    { text: "jamas", placement: "after-refusal", kind: "widener" },
    { text: "or ever", placement: "end", kind: "widener" },
    { text: "ever again", placement: "end", kind: "widener" }
  ];
  // Round 15, item 3: "bye" and "muchas gracias" join the matrix's
  // goodbye list, so every decided cell with a plain clock time and
  // one of these sign-offs is asserted as a pause too.
  const SIGN_OFFS = ["", ", gracias por todo", ", thanks for everything", ", bye", ", muchas gracias"];

  function refusalText(negator: string, verb: string): string | null {
    if (SPANISH_NEGATORS.includes(negator) && SPANISH_VERBS.includes(verb)) {
      return `${negator} me ${verb}`;
    }
    if (ENGLISH_NEGATORS.includes(negator) && ENGLISH_VERBS.includes(verb)) {
      if (negator === "stop") return `stop ${ING_FORMS[verb]} me`;
      return `${negator} ${verb} me`;
    }
    return null;
  }

  it("holds the opt-out invariant on every decided cell", () => {
    const failures: string[] = [];
    let total = 0;
    let decided = 0;
    let noOptOutCue = 0;
    for (const negator of NEGATORS) {
      for (const verb of VERBS) {
        const base = refusalText(negator, verb);
        for (const time of TIME_CLAUSES) {
          for (const widener of WIDENERS) {
            for (const signOff of SIGN_OFFS) {
              total++;
              if (base === null) {
                noOptOutCue++;
                continue;
              }
              let text = base;
              if (widener.placement === "after-refusal" && widener.text) {
                text += ` ${widener.text}`;
              }
              if (time.text) text += `, ${time.text}`;
              if (widener.placement === "end" && widener.text) text += ` ${widener.text}`;
              if (signOff) text += signOff;
              let expected: "not_interested" | "other";
              if (widener.kind === "widener" || time.kind === "count" || time.kind === "none") {
                expected = "not_interested";
              } else {
                // Round 14: a plain clock time pauses, with or without
                // a goodbye after it.
                expected = "other";
              }
              decided++;
              const got = classifyCadenceReply(text);
              if (got !== expected) {
                failures.push(`${text} => ${got}, expected ${expected}`);
              }
            }
          }
        }
      }
    }
    // Pin the shape so a silent change to a list or to the decision
    // rule fails loudly instead of shrinking the matrix: 7 negators
    // x 8 verbs x 12 time clauses x 6 wideners x 5 sign-offs.
    expect(total).toBe(20160);
    expect(decided).toBe(10440);
    expect(noOptOutCue).toBe(9720);
    expect(failures).toEqual([]);
  });
});

describe("classifyCadenceReply another-agent matrix", () => {
  // Round 16: the cross product of prefix, subject, helper, verb,
  // object and suffix, in English and in Spanish. One invariant: a
  // declarative first-person clause is not_interested, unless a
  // question, conditional, hedge, negation, time limit or later
  // positive redirect is present; an opt-out cue anywhere always
  // gives not_interested. The cleanup strips commas and sentence
  // ends, so the redirect check runs on the text after the match,
  // which covers later clauses (and any same-clause tail).
  type Kind = "plain" | "cancel" | "optout";
  const EN_PREFIXES: Array<{ text: string; kind: Kind }> = [
    { text: "", kind: "plain" },
    { text: "sorry, ", kind: "plain" },
    { text: "thanks for everything, ", kind: "plain" },
    { text: "did ", kind: "cancel" },
    { text: "why are ", kind: "cancel" },
    { text: "if ", kind: "cancel" },
    { text: "maybe ", kind: "cancel" },
    { text: "not ", kind: "cancel" }
  ];
  const EN_SUBJECTS = ["we", "i", "im", "my wife and i", ""];
  const EN_HELPERS = ["", "are ", "already ", "decided to ", "ended up ", "are going to "];
  const EN_VERBS = ["go", "went", "gone", "going", "sign", "signed", "hire"];
  const EN_OBJECTS = ["another agent", "another realtor", "another broker", "a different agent"];
  const EN_SUFFIXES: Array<{ text: string; kind: Kind }> = [
    { text: "", kind: "plain" },
    { text: ", thanks", kind: "plain" },
    { text: ", stop texting me", kind: "optout" },
    { text: " for now", kind: "cancel" },
    { text: " but keep sending me listings", kind: "cancel" },
    { text: "?", kind: "cancel" }
  ];
  const ES_PREFIXES: Array<{ text: string; kind: Kind }> = [
    { text: "", kind: "plain" },
    { text: "si ", kind: "cancel" },
    { text: "cuando ", kind: "cancel" },
    { text: "no ", kind: "cancel" }
  ];
  const ES_SUBJECTS = ["nosotros", ""];
  const ES_HELPERS = ["", "ya ", "decidimos "];
  const ES_VERBS = ["vamos", "fuimos", "firmamos", "nos quedamos", "irnos"];
  const ES_OBJECTS = ["otro agente", "otra agente", "otro corredor"];
  const ES_SUFFIXES: Array<{ text: string; kind: Kind }> = [
    { text: "", kind: "plain" },
    { text: ", gracias", kind: "plain" },
    { text: ", no mas mensajes", kind: "optout" },
    { text: " por ahora", kind: "cancel" },
    { text: " pero sigue mandandome casas", kind: "cancel" },
    { text: "?", kind: "cancel" }
  ];

  function expectedFor(prefixKind: Kind, suffixKind: Kind): "not_interested" | "other" {
    if (suffixKind === "optout") return "not_interested";
    if (prefixKind === "plain" && suffixKind === "plain") return "not_interested";
    return "other";
  }

  it("holds the another-agent invariant on every cell", () => {
    const failures: string[] = [];
    let total = 0;
    for (const prefix of EN_PREFIXES) {
      for (const subject of EN_SUBJECTS) {
        for (const helper of EN_HELPERS) {
          for (const verb of EN_VERBS) {
            for (const object of EN_OBJECTS) {
              for (const suffix of EN_SUFFIXES) {
                total++;
                const text = `${prefix.text}${subject ? `${subject} ` : ""}${helper}${verb} with ${object}${suffix.text}`;
                const expected = expectedFor(prefix.kind, suffix.kind);
                const got = classifyCadenceReply(text);
                if (got !== expected) {
                  failures.push(`${text} => ${got}, expected ${expected}`);
                }
              }
            }
          }
        }
      }
    }
    for (const prefix of ES_PREFIXES) {
      for (const subject of ES_SUBJECTS) {
        for (const helper of ES_HELPERS) {
          for (const verb of ES_VERBS) {
            for (const object of ES_OBJECTS) {
              for (const suffix of ES_SUFFIXES) {
                total++;
                const text = `${prefix.text}${subject ? `${subject} ` : ""}${helper}${verb} con ${object}${suffix.text}`;
                const expected = expectedFor(prefix.kind, suffix.kind);
                const got = classifyCadenceReply(text);
                if (got !== expected) {
                  failures.push(`${text} => ${got}, expected ${expected}`);
                }
              }
            }
          }
        }
      }
    }
    // Pin the shape so a silent change to a list or to the decision
    // rule fails loudly instead of shrinking the matrix: EN 8 prefixes
    // x 5 subjects x 6 helpers x 7 verbs x 4 objects x 6 suffixes,
    // plus ES 4 x 2 x 3 x 5 x 3 x 6.
    expect(total).toBe(40320 + 2160);
    expect(failures).toEqual([]);
  });
});

describe("nurturePauseDays", () => {
  // One precedence, shared by the worker and the decision layer: a flow
  // pauseOnResponse wins, then the cadence's own pauseDays, then the
  // 5-day default. The worker used to read only the flow value (or the
  // default), so a cadence that set pauseDays still paused 5 days.
  it("prefers the flow pauseOnResponse over the cadence pauseDays", () => {
    expect(nurturePauseDays(nurtureCadence({}, { pauseDays: 14 }), 3)).toBe(3);
  });

  it("uses the cadence pauseDays when the flow sets none", () => {
    expect(nurturePauseDays(nurtureCadence({}, { pauseDays: 14 }), null)).toBe(14);
  });

  it("falls back to the 5-day default when neither is set", () => {
    expect(nurturePauseDays(nurtureCadence(), null)).toBe(5);
  });
});

describe("topReplyText for nurture email previews", () => {
  it("keeps what the person typed and drops every common quote style", () => {
    expect(topReplyText("Thanks!\n> old text")).toBe("Thanks!");
    expect(topReplyText("Thanks!\n-----Original Message-----\nold")).toBe("Thanks!");
    expect(topReplyText("Thanks!\nOn Mon, Jul 27 2026, Brian wrote:\nold")).toBe("Thanks!");
    expect(topReplyText("Thanks!\nFrom: Brian\nold")).toBe("Thanks!");
    expect(topReplyText("Thanks!\nSent from my iPhone")).toBe("Thanks!");
    expect(topReplyText("No quote here")).toBe("No quote here");
  });

  it("cuts a flattened one-line preview at an inline On ... wrote:", () => {
    const flat =
      "Sounds great, let's talk Tuesday. On Mon, Jan 5, 2026 at 9:00 AM, Brian Lane wrote: You can unsubscribe here and I will not email you again.";
    expect(topReplyText(flat)).toBe("Sounds great, let's talk Tuesday.");
  });

  it("keeps a sentence that merely mentions wrote: with no date after on", () => {
    expect(
      topReplyText("I am on the fence about selling. My husband wrote: we want to sell")
    ).toBe("I am on the fence about selling. My husband wrote: we want to sell");
  });

  it("does not read a quoted unsubscribe footer as an opt-out", () => {
    const warmQuotingFooter = [
      "Sounds great, let's talk Tuesday.",
      "> You can unsubscribe here and I will not email you again: https://example.test/u",
      "> 1 Example Plaza, Phoenix AZ"
    ].join("\n");
    expect(classifyCadenceReply(topReplyText(warmQuotingFooter))).toBe("other");
    const flat =
      "Sounds great, let's talk Tuesday. On Mon, Jan 5, 2026 at 9:00 AM, Brian Lane wrote: You can unsubscribe here and I will not email you again.";
    expect(classifyCadenceReply(topReplyText(flat))).toBe("other");
  });

  it("still honors an opt-out written above the quoted history", () => {
    expect(
      classifyCadenceReply(topReplyText("Please unsubscribe me.\n\n> You can unsubscribe here"))
    ).toBe("not_interested");
  });
});

describe("email preview wiring in follow_up_cadence", () => {
  it("pins topReplyText around the email preview before classifying", async () => {
    // followUpLatestReplyNotInterested reads the latest inbound email as a
    // ~500-char preview that quotes our own unsubscribe footer, so it must
    // classify only what the lead typed above the quoted history. A warm
    // reply quoting the footer must not end the series, and an opt-out
    // written above it still must. The function moved from the worker to
    // the shared cadence module in round 18, item 5, when it learned to
    // compare the two channels by created_at and classify only the newer.
    const fs = await import("node:fs/promises");
    const src = await fs.readFile(
      "supabase/functions/_shared/follow_up_cadence.ts",
      "utf8"
    );
    const start = src.indexOf("export async function followUpLatestReplyNotInterested(");
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, src.indexOf("\nexport async function ", start + 10));
    expect(body).toContain("topReplyText(preview.body)");
    // The SMS branch has no quoted footer to strip.
    expect(body).toContain("inboundSmsBody(inner)");
    // Only the newer reply classifies; on a tie the SMS wins.
    expect(body).toContain("sms.createdAtMs >= emailReply.createdAtMs");
    expect(body).toContain("classifyCadenceReply(latest.text)");
  });
});

describe("nurture entered transition", () => {
  /** Drive sends through decide + settle, counting entered transitions. */
  function driveSends(
    cadence: LeadFollowUpCadence,
    sends: number,
    start: CadenceRuntimeState = state({ anchorMs: ANCHOR }),
    factsOver: Partial<CadenceFacts> = {}
  ): { entered: number; sent: number } {
    let current = start;
    let nowMs = ANCHOR;
    let entered = 0;
    let sent = 0;
    let guard = 0;
    while (sent < sends && guard < 200) {
      guard += 1;
      const decision = decideFollowUp({
        cadence,
        state: current,
        facts: facts({ nowMs, ...factsOver })
      });
      if (decision.action === "done") {
        throw new Error(`nurture ended early as ${decision.reason}`);
      }
      if (decision.action === "defer") {
        if (decision.resumeAtMs <= nowMs) throw new Error("defer did not advance time");
        nowMs = decision.resumeAtMs;
        current = decision.state;
        continue;
      }
      const prior = current;
      const settled = continueAfterCadenceSend({
        cadence,
        sentState: decision.state,
        facts: facts({ nowMs, ...factsOver }),
        status: "sent"
      });
      if (settled.kind === "retry") throw new Error("send did not land");
      if (nurtureEnteredOnSend(prior, settled.state)) entered += 1;
      sent += 1;
      current = settled.state;
      if (settled.kind === "defer") nowMs = Math.max(nowMs, settled.resumeAtMs);
      else break;
    }
    return { entered, sent };
  }

  it("emits entered exactly once across three monthly sends", () => {
    const cadence = nurtureCadence({}, { intervalDays: 30 });
    const { entered, sent } = driveSends(cadence, 3);
    expect(sent).toBe(3);
    expect(entered).toBe(1);
  });

  it("does not enter on the opening email, only on the first pool message", () => {
    const opening = {
      subject: "A note from Amy",
      body: "Hi {{vars.lead_first_name}},\n\nA note from Amy. Reply to this email and say stop, and I will not contact you again."
    };
    const cadence = nurtureCadence({ openingEmail: opening }, { intervalDays: 30 });
    const { entered, sent } = driveSends(cadence, 3, state(), { hasPhone: false });
    expect(sent).toBe(3);
    expect(entered).toBe(1);
  });

  it("enters only when rotation advances past zero", () => {
    expect(nurtureEnteredOnSend(state({ rotation: 0 }), state({ rotation: 0 }))).toBe(false);
    expect(nurtureEnteredOnSend(state({ rotation: 0 }), state({ rotation: 1 }))).toBe(true);
    expect(nurtureEnteredOnSend(state({ rotation: 1 }), state({ rotation: 2 }))).toBe(false);
    expect(nurtureEnteredOnSend(state({ rotation: 2 }), state({ rotation: 3 }))).toBe(false);
  });
});

describe("nurture marketing unsubscribe", () => {
  it("skips an email touch for an unsubscribed lead and texts instead", () => {
    const cadence = nurtureCadence();
    // Rotation 1 is the email-channel pool message.
    const decision = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR, rotation: 1 }),
      facts: facts({
        nowMs: ANCHOR + 14 * 24 * 60 * 60_000,
        marketingUnsubscribed: true
      })
    });
    expect(decision.action).toBe("send_sms");
    if (decision.action !== "send_sms") return;
    expect(decision.body).toContain("a quick note from Amy");
    expect(decision.state.rotation).toBe(2);
  });

  it("ends an email-only unsubscribed lead instead of sending the opening email", () => {
    const opening = {
      subject: "A note from Amy",
      body: "Hi {{vars.lead_first_name}},\n\nA note from Amy. Reply to this email and say stop, and I will not contact you again."
    };
    const decision = decideFollowUp({
      cadence: nurtureCadence({ openingEmail: opening }),
      state: state(),
      facts: facts({ hasPhone: false, marketingUnsubscribed: true })
    });
    expect(decision).toMatchObject({ action: "done", reason: "no_channel" });
  });

  it("still emails a subscribed lead", () => {
    const cadence = nurtureCadence();
    const decision = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR, rotation: 1 }),
      facts: facts({
        nowMs: ANCHOR + 14 * 24 * 60 * 60_000,
        marketingUnsubscribed: false
      })
    });
    expect(decision.action).toBe("send_email");
    if (decision.action !== "send_email") return;
    expect(decision.body).toContain("A quick note from Amy");
    expect(decision.state.rotation).toBe(2);
  });
});

describe("nurture runtime state", () => {
  it("round-trips rotation and the entry snapshot, and ignores junk", () => {
    const vars: Record<string, string> = {};
    writeCadenceState(vars, "s_nurture", {
      ...emptyCadenceState(),
      anchorMs: ANCHOR,
      rotation: 5,
      nurtureOwner: "member-1",
      nurtureTagPresent: true
    });
    expect(readCadenceState(vars, "s_nurture")).toMatchObject({
      anchorMs: ANCHOR,
      rotation: 5,
      nurtureOwner: "member-1",
      nurtureTagPresent: true
    });
    expect(
      readCadenceState(
        { __fu_s_nurture_rotation: "nope", __fu_s_nurture_nurture_tag: "maybe" },
        "s_nurture"
      )
    ).toMatchObject({ rotation: 0, nurtureOwner: null, nurtureTagPresent: null });
  });

  it("round-trips a false tag snapshot, a numeric owner, and a set tag", () => {
    const vars: Record<string, string> = {};
    writeCadenceState(vars, "s_nurture", {
      ...emptyCadenceState(),
      anchorMs: ANCHOR,
      nurtureTagPresent: false
    });
    expect(vars.__fu_s_nurture_nurture_tag).toBe("0");
    expect(readCadenceState(vars, "s_nurture").nurtureTagPresent).toBe(false);

    expect(
      readCadenceState(
        { __fu_s_nurture_nurture_tag: "1", __fu_s_nurture_nurture_owner: 42 },
        "s_nurture"
      )
    ).toMatchObject({ nurtureTagPresent: true, nurtureOwner: "42" });
  });

  it("records an empty owner when the contact row was never read", () => {
    const cadence = nurtureCadence({}, { nurtureTag: "Nurture" });
    const decision = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR }),
      facts: facts({
        nowMs: ANCHOR + 180 * 60_000,
        contactTags: ["Nurture"],
        contactOwner: null
      })
    });
    expect(decision.state.nurtureOwner).toBe("");
  });

  it("stamps the entry snapshot on the first read contact, and keeps it after", () => {
    const cadence = nurtureCadence({}, { nurtureTag: "Nurture" });
    const first = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR }),
      facts: facts({
        nowMs: ANCHOR + 180 * 60_000,
        contactTags: ["Nurture"],
        contactOwner: ""
      })
    });
    expect(first.action).toBe("send_sms");
    if (first.action !== "send_sms") return;
    expect(first.state.nurtureOwner).toBe("");
    expect(first.state.nurtureTagPresent).toBe(true);
    const later = decideFollowUp({
      cadence,
      state: first.state,
      facts: facts({
        nowMs: ANCHOR + 180 * 60_000,
        contactTags: [],
        contactOwner: "member-1"
      })
    });
    expect(later).toMatchObject({ action: "done", reason: "converted" });
  });
});

describe("nurture long run", () => {
  it("stays one parked run with bounded vars over 24 months", () => {
    const cadence = nurtureCadence({}, { intervalDays: 7, nurtureTag: "Nurture" });
    const stepId = "s_nurture";
    const vars: Record<string, string> = {};
    let current = state({ anchorMs: ANCHOR });
    let nowMs = ANCHOR;
    const endMs = ANCHOR + 730 * 24 * 60 * 60_000;
    const bodies: string[] = [];
    let keySets: Array<Set<string>> = [];
    let guard = 0;
    while (nowMs < endMs && guard < 1000) {
      guard += 1;
      const decision = decideFollowUp({
        cadence,
        state: current,
        facts: facts({ nowMs, contactTags: ["Nurture"], contactOwner: "" })
      });
      if (decision.action === "done") {
        throw new Error(`nurture ended early as ${decision.reason}`);
      }
      if (decision.action === "defer") {
        if (decision.resumeAtMs <= nowMs) throw new Error("defer did not advance time");
        nowMs = decision.resumeAtMs;
        current = decision.state;
        continue;
      }
      bodies.push(decision.body);
      current = decision.state;
      writeCadenceState(vars, stepId, current);
      keySets.push(new Set(Object.keys(vars)));
      current = readCadenceState(vars, stepId);
      nowMs =
        Math.max(current.lastSmsMs ?? 0, current.lastEmailMs ?? 0) + 7 * 24 * 60 * 60_000;
    }
    expect(guard).toBeLessThan(1000);
    expect(nowMs).toBeGreaterThanOrEqual(endMs);
    expect(bodies.length).toBeGreaterThan(100);
    for (let i = 1; i < bodies.length; i += 1) {
      expect(bodies[i]).not.toBe(bodies[i - 1]);
    }
    expect(current.rotation).toBe(bodies.length);
    expect(current.index).toBe(0);
    const allowed = new Set([
      "__fu_s_nurture_index",
      "__fu_s_nurture_anchor",
      "__fu_s_nurture_open_email",
      "__fu_s_nurture_sms_count",
      "__fu_s_nurture_rotation",
      "__fu_s_nurture_nurture_owner",
      "__fu_s_nurture_nurture_tag",
      "__fu_s_nurture_last_sms",
      "__fu_s_nurture_last_email",
      "__fu_s_nurture_last_nurture_message"
    ]);
    for (const keys of keySets) {
      expect(keys.size).toBeLessThanOrEqual(allowed.size);
      for (const key of keys) expect(allowed.has(key)).toBe(true);
    }
    expect(keySets[keySets.length - 1]).toEqual(allowed);
  });

  it("parks until the next touch after a send, and finishes on opt-out", () => {
    const cadence = nurtureCadence();
    const first = decideFollowUp({
      cadence,
      state: state({ anchorMs: ANCHOR }),
      facts: facts({ nowMs: ANCHOR + 180 * 60_000 })
    });
    expect(first.action).toBe("send_sms");
    if (first.action !== "send_sms") return;
    const parked = continueAfterCadenceSend({
      cadence,
      sentState: first.state,
      facts: facts({ nowMs: ANCHOR + 180 * 60_000 }),
      status: "sent"
    });
    expect(parked).toMatchObject({ kind: "defer", reason: "next_touch" });
    const ended = continueAfterCadenceSend({
      cadence,
      sentState: first.state,
      facts: facts({ nowMs: ANCHOR + 180 * 60_000, optedOut: true }),
      status: "sent"
    });
    expect(ended).toMatchObject({ kind: "finish", reason: "opted_out" });
  });
});

describe("nurture authoring", () => {
  function flowWithCadence(cadence: unknown, options?: AiFlowDefinition["options"]): AiFlowDefinition {
    return {
      version: 1,
      trigger: { channel: "webhook", conditions: [] },
      ...(options ? { options } : {}),
      steps: [
        {
          id: "s_extract",
          type: "extract_text",
          fields: [
            { name: "lead_phone", description: "phone" },
            { name: "lead_email", description: "email" },
            { name: "lead_first_name", description: "first" },
            { name: "lead_name", description: "name" }
          ]
        },
        {
          id: "s_nurture",
          type: "follow_up_cadence",
          source: "inline",
          phoneVar: "lead_phone",
          emailVar: "lead_email",
          nameVar: "lead_name",
          cadence
        } as FlowStep
      ]
    };
  }

  it("authors an inline nurture schedule cleanly", () => {
    const flow = flowWithCadence(nurtureCadence());
    expect(validateDefinitionSemantics(parseAiFlowDefinition(flow))).toEqual([]);
  });

  it("rejects nurture with stopOnResponse and with a replied goal", () => {
    const stopped = validateDefinitionSemantics(
      aiFlowDefinitionSchema.parse(flowWithCadence(nurtureCadence(), { stopOnResponse: true }))
    );
    expect(stopped.some((i) => i.includes("stop when the contact replies"))).toBe(true);
    const flow = flowWithCadence(nurtureCadence());
    flow.steps.push({
      id: "s_goal",
      type: "goal",
      label: "Answered",
      events: [{ kind: "replied" }]
    } as FlowStep);
    const jumped = validateDefinitionSemantics(aiFlowDefinitionSchema.parse(flow));
    expect(jumped.some((i) => i.includes("nurture series"))).toBe(true);
  });

  it("scope-checks the vars a nurture message references", () => {
    const bad = nurtureCadence();
    bad.nurture!.messages[0] = { ...bad.nurture!.messages[0], smsBody: "Hi {{vars.never_set}}" };
    expect(() => parseAiFlowDefinition(flowWithCadence(bad))).toThrow();
  });

  it("scope-checks a nurture message with missing copy fields", () => {
    const partial = nurtureCadence();
    partial.nurture!.messages[0] = {
      channel: "sms",
      smsBody: undefined,
      emailSubject: undefined,
      emailBody: undefined
    } as never;
    let caught: unknown;
    try {
      parseAiFlowDefinition(flowWithCadence(partial));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(AiFlowValidationError);
    expect(
      ((caught as AiFlowValidationError).issues ?? []).some((i) =>
        i.includes("missing a channel or copy")
      )
    ).toBe(true);
  });

  it("does not flag a replied goal when the cadence step uses the stored schedule", () => {
    const flow = flowWithCadence(nurtureCadence());
    flow.steps[1] = {
      id: "s_nurture",
      type: "follow_up_cadence",
      phoneVar: "lead_phone",
      emailVar: "lead_email",
      nameVar: "lead_name"
    } as FlowStep;
    flow.steps.push({
      id: "s_goal",
      type: "goal",
      label: "Answered",
      events: [{ kind: "replied" }]
    } as FlowStep);
    const issues = validateDefinitionSemantics(aiFlowDefinitionSchema.parse(flow));
    expect(issues.some((i) => i.includes("nurture series"))).toBe(false);
  });
});
