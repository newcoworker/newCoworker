import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AiFlowValidationError, parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import type { OfferRouting } from "../supabase/functions/_shared/ai_flows/routing";
import { metaLeadFollowUpTemplate } from "@/lib/ai-flows/templates";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";
import { simulateTestAction } from "../supabase/functions/_shared/ai_flows/test_mode";
import {
  WARM_CALL_DEFAULT_RESPONSE_MINUTES,
  WARM_CALL_DEFAULT_SAVE_AS,
  WARM_CALL_PARK_MS,
  WARM_CALL_SUMMARY_INSTRUCTION,
  alertWarmCallFailed,
  decideWarmCallDialFailure,
  decideWarmCallHangup,
  decideWarmCallStep,
  parseWarmCallDialRequest,
  readWarmCallSession,
  resumeWarmCallRun,
  warmCallBookingUrl,
  warmCallContinueVar,
  warmCallContinues,
  warmCallEntry,
  warmCallFailureGeneration,
  warmCallFailureIdempotencyKey,
  warmCallFailureLegIdempotencyKey,
  warmCallFailurePhrase,
  warmCallFailureRecipient,
  warmCallFirstName,
  warmCallPersonFirstName,
  resolveWarmCallOwnerFirst,
  warmCallMissedLeadText,
  warmCallSummaryHasSubstance,
  warmCallLeadFollowUpPrompt,
  acceptWarmCallLeadFollowUp,
  warmCallQuietHoursFromDefinition,
  stripWarmCallLeadUrls,
  warmCallPlaceFailureText,
  warmCallFollowUpBody,
  warmCallFollowUpIdempotencyKey,
  warmCallKeepsMachineLeg,
  warmCallLeadAmd,
  warmCallLeadDial,
  warmCallLegFlags,
  warmCallMarker,
  keepWarmCallClaimable,
  warmCallOfferBody,
  warmCallOfferRouting,
  warmCallOnLeadAnswer,
  warmCallOnOwnerAnswer,
  warmCallOwnerContext,
  warmCallOwnerDial,
  warmFollowUpLanded,
  warmCallOwnerSummaryText,
  warmCallProducedVars,
  warmCallSummaryIdempotencyKey,
  warmCallSummaryNote,
  type WarmCallOutcome,
  type WarmCallSession
} from "../supabase/functions/_shared/ai_flows/warm_call";

const SESSION: WarmCallSession = {
  role: "owner",
  owner_leg_id: "owner-leg",
  lead_e164: "+15551212",
  lead_first: "Ada",
  owner_first: "Brian",
  owner_e164: "+15557676",
  business_name: "North",
  booking_url: "https://app.example/book/north",
  follow_up_body: "Hey Ada, it's Brian from North, just tried you.",
  listen_only: true,
  flow_run: { run_id: "run-1", save_as: "warm_call_outcome", marker: "__warm_s1", step_index: 2 }
};

describe("warm call copy", () => {
  it("takes a first name and rejects stand-ins", () => {
    expect(warmCallFirstName("Ada Lovelace")).toBe("Ada");
    expect(warmCallFirstName("José García")).toBe("José");
    expect(warmCallFirstName("Renée")).toBe("Renée");
    expect(warmCallFirstName("Иван Петров")).toBe("Иван");
    expect(warmCallFirstName("  O'Brien-Jones  ")).toBe("O'Brien-Jones");
    expect(warmCallFirstName(null)).toBe("");
    expect(warmCallFirstName("")).toBe("");
    expect(warmCallFirstName("there")).toBe("");
    expect(warmCallFirstName("Unknown")).toBe("");
    expect(warmCallFirstName("none")).toBe("");
    expect(warmCallFirstName("n/a")).toBe("");
    expect(warmCallFirstName("N.A.")).toBe("");
  });

  it("offers the owner a reply-1 bridge without the AiFlow prefix", () => {
    expect(warmCallOfferBody("Ada")).toBe("Reply 1 and I'll call you, then connect Ada.");
    expect(warmCallOfferBody("  ")).toBe("Reply 1 and I'll call you, then connect this lead.");
    expect(warmCallOfferBody("Ada")).not.toContain("[AiFlow]");
  });

  it("writes a personal missed-lead text with no booking link", () => {
    expect(
      warmCallMissedLeadText({
        leadFirst: "Doug",
        ownerFirst: "Brian",
        businessName: "North"
      })
    ).toBe("Hi Doug, Brian from North here, just tried you. Call or text me back anytime.");
    expect(
      warmCallMissedLeadText({ leadFirst: "Doug", ownerFirst: "Brian", businessName: "" })
    ).toBe("Hi Doug, Brian here, just tried you. Call or text me back anytime.");
    expect(
      warmCallMissedLeadText({ leadFirst: "Doug", ownerFirst: "", businessName: "North" })
    ).toBe("Hi Doug, it's North, just tried you. Call or text me back anytime.");
    expect(
      warmCallMissedLeadText({ leadFirst: "", ownerFirst: "", businessName: "" })
    ).toBe("Hi, it's our team, just tried you. Call or text me back anytime.");
    expect(
      warmCallFollowUpBody({
        leadFirst: "Ada",
        ownerFirst: "Brian",
        businessName: "North",
        bookingUrl: "https://app.example/book/north"
      })
    ).toBe("Hi Ada, Brian from North here, just tried you. Call or text me back anytime.");
    expect(warmCallFollowUpBody({
      leadFirst: "Ada",
      ownerFirst: "Brian",
      businessName: "North",
      bookingUrl: "https://app.example/book/north"
    })).not.toContain("http");
  });

  it("uses a real first name and drops an organisation profile", () => {
    expect(warmCallPersonFirstName("Brian Lane", "North")).toBe("Brian");
    expect(warmCallPersonFirstName("Amy Laidlaw", "Amy Laidlaw")).toBe("Amy");
    expect(warmCallPersonFirstName("Harbor Realty Team", "Harbor Realty")).toBe("");
    expect(warmCallPersonFirstName("Harbor Realty, LLC", "Harbor Realty")).toBe("");
    expect(warmCallPersonFirstName("Harbor Realty Extra", "Harbor Realty")).toBe("Harbor");
    expect(warmCallPersonFirstName("Support Desk", "North")).toBe("");
    expect(warmCallPersonFirstName("", "North")).toBe("");
    expect(warmCallPersonFirstName(null, null)).toBe("");
    expect(warmCallPersonFirstName("Brian Lane", null)).toBe("Brian");
    expect(warmCallPersonFirstName("Brian", undefined)).toBe("Brian");
    expect(warmCallPersonFirstName("there", "North")).toBe("");
    expect(warmCallPersonFirstName("Brian", "")).toBe("Brian");
    expect(
      resolveWarmCallOwnerFirst({
        rosterName: "Brian",
        ownerName: "Harbor Realty Team",
        businessName: "Harbor Realty",
        storedFirst: "New"
      })
    ).toBe("Brian");
    expect(
      resolveWarmCallOwnerFirst({
        rosterName: "",
        ownerName: "Amy Laidlaw",
        businessName: "Amy Laidlaw",
        storedFirst: "New"
      })
    ).toBe("Amy");
    expect(
      resolveWarmCallOwnerFirst({
        rosterName: "Team Inbox",
        ownerName: "Harbor Realty Team",
        businessName: "Harbor Realty",
        storedFirst: "Harbor"
      })
    ).toBe("");
    expect(
      resolveWarmCallOwnerFirst({
        rosterName: "",
        ownerName: "",
        businessName: "Harbor Realty",
        storedFirst: "Harbor"
      })
    ).toBe("");
    expect(
      resolveWarmCallOwnerFirst({
        rosterName: "",
        ownerName: "",
        businessName: "North",
        storedFirst: "Brian"
      })
    ).toBe("Brian");
    expect(
      resolveWarmCallOwnerFirst({
        rosterName: "",
        ownerName: "",
        businessName: "",
        storedFirst: "  "
      })
    ).toBe("");
    expect(resolveWarmCallOwnerFirst({})).toBe("");
    expect(
      resolveWarmCallOwnerFirst({
        businessName: "Acme Solutions",
        storedFirst: "Acme"
      })
    ).toBe("");
    expect(
      resolveWarmCallOwnerFirst({
        businessName: "KYP Ads",
        storedFirst: "Kyp"
      })
    ).toBe("");
    expect(
      resolveWarmCallOwnerFirst({
        businessName: "Acme Solutions",
        storedFirst: "Brian"
      })
    ).toBe("Brian");
  });

  it("treats a real summary as content and an empty voicemail note as not", () => {
    const summary =
      "Brian from North called Doug to follow up on Doug's interest in using an AI coworker for marketing at Ranger Realty. Brian explained the product and asked Doug to call or text him back.";
    expect(warmCallSummaryHasSubstance(summary)).toBe(true);
    expect(warmCallSummaryHasSubstance("reached voicemail, nothing discussed")).toBe(false);
    expect(warmCallSummaryHasSubstance("Reached voicemail. Nothing was discussed.")).toBe(false);
    expect(warmCallSummaryHasSubstance("rang out")).toBe(false);
    expect(warmCallSummaryHasSubstance("no answer")).toBe(false);
    expect(warmCallSummaryHasSubstance("nobody picked up")).toBe(false);
    expect(warmCallSummaryHasSubstance("didn't connect")).toBe(false);
    expect(warmCallSummaryHasSubstance("   ")).toBe(false);
    expect(warmCallSummaryHasSubstance(null)).toBe(false);
    expect(warmCallSummaryHasSubstance("Ada wants a quote next week.")).toBe(true);
  });

  it("rewrites a summary into a first-person text and rejects a third-person or linked one", () => {
    const prompt = warmCallLeadFollowUpPrompt({
      summary: "Brian explained the product.",
      leadFirst: "Doug",
      ownerFirst: "Brian",
      businessName: "North"
    });
    expect(prompt).toContain("first person");
    expect(prompt).toContain("Doug");
    expect(prompt).toContain("Brian");
    expect(prompt).not.toContain("\u2014");
    expect(
      warmCallLeadFollowUpPrompt({
        summary: "talked",
        leadFirst: "",
        ownerFirst: "",
        businessName: ""
      })
    ).toContain("Do not invent a first name");
    const good =
      "Hi Doug, Brian from North here, just following up on your interest in an AI coworker. Feel free to call or text me back anytime!";
    expect(acceptWarmCallLeadFollowUp(good)).toBe(good);
    expect(acceptWarmCallLeadFollowUp(`${good} Reply STOP to opt out.`)).toBe(good);
    expect(acceptWarmCallLeadFollowUp("Call him back")).toBeNull();
    expect(acceptWarmCallLeadFollowUp("Brian explained the product to you.")).toBeNull();
    expect(acceptWarmCallLeadFollowUp("I explained the product and asked you to call me back.")).toBe(
      "I explained the product and asked you to call me back."
    );
    expect(acceptWarmCallLeadFollowUp("We said we can take the calls. Text me back.")).toBe(
      "We said we can take the calls. Text me back."
    );
    expect(acceptWarmCallLeadFollowUp("Book here: https://example.com/book/x")).toBeNull();
    expect(acceptWarmCallLeadFollowUp("See www.example.com/book")).toBeNull();
    expect(acceptWarmCallLeadFollowUp("Grab calendly.com/brian/intro today")).toBeNull();
    expect(acceptWarmCallLeadFollowUp("  ")).toBeNull();
    expect(acceptWarmCallLeadFollowUp(null)).toBeNull();
    expect(acceptWarmCallLeadFollowUp("Reply STOP to opt out.")).toBeNull();
    expect(
      acceptWarmCallLeadFollowUp("Hi Camalott, I tried reaching you earlier, but my call went")
    ).toBeNull();
    expect(
      acceptWarmCallLeadFollowUp(
        "Hi Camalott, I tried reaching you earlier, but my call went Reply STOP to opt out."
      )
    ).toBeNull();
    expect(acceptWarmCallLeadFollowUp("Hi Tom, I am Brian from the team. I am")).toBeNull();
    expect(
      acceptWarmCallLeadFollowUp("Hi Tom, I am Brian from the team. I am Reply STOP to opt out.")
    ).toBeNull();
    const long = `${"word ".repeat(80)}tail`;
    const capped = acceptWarmCallLeadFollowUp(long);
    expect(capped).toBeTruthy();
    expect((capped ?? "").length).toBeLessThanOrEqual(300);
    expect(capped).not.toMatch(/tail$/);
  });

  it("reads quiet hours from the continue-gated text, else the first text", () => {
    expect(warmCallQuietHoursFromDefinition(null)).toBeNull();
    expect(warmCallQuietHoursFromDefinition({})).toBeNull();
    expect(warmCallQuietHoursFromDefinition({ steps: "nope" })).toBeNull();
    expect(
      warmCallQuietHoursFromDefinition({
        steps: [{ type: "send_sms", quietHours: { timezone: 1, noSendAfter: false, resumeAt: null } }]
      })
    ).toBeNull();
    expect(
      warmCallQuietHoursFromDefinition({
        steps: [
          null,
          { type: "send_sms", body: "hi" },
          { type: "send_sms", quietHours: { timezone: "", noSendAfter: "20:00", resumeAt: "08:00" } },
          {
            type: "send_sms",
            quietHours: { timezone: "America/Phoenix", noSendAfter: "21:00", resumeAt: "09:00" },
            when: "bad"
          },
          {
            type: "branch",
            branches: [
              {
                steps: [
                  {
                    type: "send_sms",
                    quietHours: { timezone: "America/Chicago", noSendAfter: "20:00", resumeAt: "08:00" },
                    when: { var: "warm_call_outcome_continue", equals: "yes" }
                  }
                ]
              }
            ],
            else: [
              {
                type: "send_sms",
                quietHours: { timezone: "America/Denver", noSendAfter: "19:00", resumeAt: "07:00" }
              }
            ]
          }
        ]
      })
    ).toEqual({ timezone: "America/Chicago", noSendAfter: "20:00", resumeAt: "08:00" });
    expect(
      warmCallQuietHoursFromDefinition({
        steps: [
          {
            type: "send_sms",
            quietHours: { timezone: "America/Phoenix", noSendAfter: "20:00", resumeAt: "08:00" },
            when: { var: 4 }
          }
        ]
      })
    ).toEqual({ timezone: "America/Phoenix", noSendAfter: "20:00", resumeAt: "08:00" });
  });

  it("strips urls from the personal note", () => {
    expect(stripWarmCallLeadUrls("Call me https://example.com/book/x today")).toBe("Call me today");
    expect(stripWarmCallLeadUrls("See www.example.com/a please")).toBe("See please");
    expect(stripWarmCallLeadUrls("Hi Doug.")).toBe("Hi Doug.");
  });

  it("builds a booking URL only for an enabled page", () => {
    expect(warmCallBookingUrl("https://app.example/", { enabled: true, slug: "north", token: "t" })).toBe(
      "https://app.example/book/north"
    );
    expect(warmCallBookingUrl("https://app.example", { enabled: true, slug: "  ", token: "tok" })).toBe(
      "https://app.example/book/tok"
    );
    expect(warmCallBookingUrl("https://app.example", null)).toBe("");
    expect(warmCallBookingUrl("https://app.example", { enabled: false, slug: "north" })).toBe("");
    expect(warmCallBookingUrl("  ", { enabled: true, slug: "north" })).toBe("");
    expect(warmCallBookingUrl("https://app.example", { enabled: true, slug: "", token: "" })).toBe("");
    expect(warmCallBookingUrl(null, { enabled: true, slug: "north" })).toBe("");
    expect(warmCallBookingUrl(undefined, { enabled: true, slug: null, token: "tok" })).toBe("");
    expect(warmCallBookingUrl("https://app.example", { enabled: true, slug: null, token: null })).toBe("");
    expect(warmCallBookingUrl("https://app.example", { enabled: true, slug: null, token: "tok" })).toBe(
      "https://app.example/book/tok"
    );
  });

  it("keeps the listen instruction silent and free of em dashes", () => {
    const source = readFileSync("supabase/functions/_shared/ai_flows/warm_call.ts", "utf8");
    expect(source).toContain("Stay completely silent. Do not speak. Do not greet anyone. Do not end the call.");
    expect(source).toContain("NO_EM_DASH_PROMPT_LINE");
    expect(source).not.toContain("\u2014");
    expect(WARM_CALL_SUMMARY_INSTRUCTION).toContain("Neither person is an AI assistant");
    expect(WARM_CALL_SUMMARY_INSTRUCTION).not.toContain("\u2014");
    const bridge = readFileSync("vps/voice-bridge/src/gemini-telnyx-bridge.ts", "utf8");
    expect(bridge).toContain("Stay completely silent. Do not speak. Do not greet anyone. Do not end the call.");
    expect(bridge).toContain("Punctuation: never use an em dash in anything you write.");
    expect(bridge).toContain("modelAudioMuted = opts.listenOnly === true");
  });
});

describe("warm call outcomes", () => {
  it("continues the booking text unless the owner actually reached the lead", () => {
    const yes: WarmCallOutcome[] = [
      "no_phone",
      "no_reply",
      "declined",
      "owner_no_answer",
      "lead_no_answer",
      "failed",
      "tier_blocked"
    ];
    const outcomes: WarmCallOutcome[] = [...yes, "connected"];
    for (const outcome of outcomes) {
      expect(warmCallContinues(outcome)).toBe(yes.includes(outcome) ? "yes" : "no");
    }
    expect(warmCallContinueVar("warm_call_outcome")).toBe("warm_call_outcome_continue");
    expect(warmCallProducedVars(undefined)).toEqual([
      WARM_CALL_DEFAULT_SAVE_AS,
      "warm_call_outcome_continue"
    ]);
    expect(warmCallProducedVars("  custom  ")).toEqual(["custom", "custom_continue"]);
  });

  it("maps park events and keeps a machine mailbox up", () => {
    expect(decideWarmCallStep({
      markerSet: false,
      lastEvent: "unclaim",
      leadPhone: "+15551212",
      tierAllowed: true,
      ownerE164: "+15557676",
      responseMinutes: 5,
      offerBody: "Reply 1"
    })).toEqual({ kind: "finish", outcome: "declined" });
    expect(warmCallKeepsMachineLeg("lead")).toBe(true);
    expect(warmCallKeepsMachineLeg("owner")).toBe(false);
    expect(warmCallKeepsMachineLeg(null)).toBe(false);
    expect(warmCallMarker("s1")).toBe("__warm_s1");
  });
});

describe("decideWarmCallHangup", () => {
  it("treats an unanswered owner as a continue, and does not clobber a lead outcome", () => {
    expect(
      decideWarmCallHangup({
        role: "owner",
        answered: false,
        machine: false,
        bridged: false,
        leadDialed: false
      })
    ).toEqual({
      resume: "owner_no_answer",
      sendFollowUp: false,
      hangupOwner: false,
      hangupLead: false
    });
    expect(
      decideWarmCallHangup({
        role: "owner",
        answered: true,
        machine: false,
        bridged: false,
        leadDialed: true
      })
    ).toEqual({ resume: null, sendFollowUp: false, hangupOwner: false, hangupLead: true });
    expect(
      decideWarmCallHangup({
        role: "owner",
        answered: true,
        machine: false,
        bridged: false,
        leadDialed: false
      })
    ).toEqual({
      resume: "owner_no_answer",
      sendFollowUp: false,
      hangupOwner: false,
      hangupLead: false
    });
  });

  it("follows up when the lead rings out or a mailbox answers, and not when a person does", () => {
    expect(
      decideWarmCallHangup({
        role: "lead",
        answered: false,
        machine: false,
        bridged: false,
        leadDialed: true
      })
    ).toEqual({ resume: "lead_no_answer", sendFollowUp: true, hangupOwner: true, hangupLead: false });
    expect(
      decideWarmCallHangup({
        role: "lead",
        answered: true,
        machine: true,
        bridged: true,
        leadDialed: true
      })
    ).toEqual({
      resume: "lead_no_answer",
      sendFollowUp: true,
      hangupOwner: false,
      hangupLead: false
    });
    expect(
      decideWarmCallHangup({
        role: "owner",
        answered: true,
        machine: false,
        bridged: true,
        leadDialed: true
      })
    ).toEqual({ resume: null, sendFollowUp: false, hangupOwner: false, hangupLead: false });
    expect(
      decideWarmCallHangup({
        role: "lead",
        answered: true,
        machine: false,
        bridged: true,
        leadDialed: true
      })
    ).toEqual({ resume: "connected", sendFollowUp: false, hangupOwner: false, hangupLead: false });
    expect(
      decideWarmCallHangup({
        role: "owner",
        answered: true,
        machine: false,
        bridged: false,
        leadDialed: true,
        ownerMachine: true
      })
    ).toEqual({
      resume: "owner_no_answer",
      sendFollowUp: false,
      hangupOwner: false,
      hangupLead: true
    });
    expect(
      decideWarmCallHangup({
        role: "owner",
        answered: true,
        machine: true,
        bridged: true,
        leadDialed: true
      })
    ).toEqual({
      resume: "lead_no_answer",
      sendFollowUp: true,
      hangupOwner: false,
      hangupLead: false
    });
  });
});

describe("decideWarmCallStep", () => {
  const base = {
    markerSet: false,
    lastEvent: undefined as string | undefined,
    leadPhone: "+15551212",
    tierAllowed: true,
    ownerE164: "+15557676",
    responseMinutes: 5,
    offerBody: "Reply 1"
  };

  it("offers the owner, then dials on claim", () => {
    expect(decideWarmCallStep({ ...base, markerSet: true }).kind).toBe("done");
    expect(decideWarmCallStep({ ...base, lastEvent: "timeout" })).toEqual({
      kind: "finish",
      outcome: "no_reply"
    });
    expect(decideWarmCallStep({ ...base, lastEvent: "reject" })).toEqual({
      kind: "finish",
      outcome: "declined"
    });
    expect(decideWarmCallStep({ ...base, lastEvent: "claim" }).kind).toBe("dial");
    expect(decideWarmCallStep({ ...base, lastEvent: "claim", leadPhone: "  " })).toEqual({
      kind: "finish",
      outcome: "no_phone"
    });
    expect(decideWarmCallStep({ ...base, lastEvent: "claim", ownerE164: "" })).toEqual({
      kind: "finish",
      outcome: "failed"
    });
    expect(decideWarmCallStep({ ...base, leadPhone: "" })).toEqual({
      kind: "finish",
      outcome: "no_phone"
    });
    expect(decideWarmCallStep({ ...base, tierAllowed: false })).toEqual({
      kind: "finish",
      outcome: "tier_blocked"
    });
    expect(decideWarmCallStep({ ...base, ownerE164: "  " })).toEqual({
      kind: "finish",
      outcome: "failed"
    });
    const offer = decideWarmCallStep({ ...base, responseMinutes: 2000, offerBody: "  " });
    expect(offer).toMatchObject({
      kind: "offer",
      responseMinutes: 1440,
      respondByMs: 1440 * 60_000,
      body: "Reply 1 and I'll call you, then connect this lead."
    });
    expect(decideWarmCallStep({ ...base, responseMinutes: 0.2 })).toMatchObject({
      kind: "offer",
      responseMinutes: 1
    });
  });
});

describe("warm call dial plan", () => {
  it("bridges with both tracks and never transfers", () => {
    expect(warmCallOnOwnerAnswer()).toEqual({
      startListenStream: true,
      streamTrack: "both_tracks",
      dialLead: true
    });
    expect(warmCallOnLeadAnswer()).toEqual({ action: "bridge", endpoint: "/actions/bridge" });
    expect(warmCallOwnerDial()).toEqual({
      timeoutSecs: 30,
      answeringMachineDetection: "premium"
    });
    expect(warmCallLeadDial()).toEqual({
      timeoutSecs: 45,
      answeringMachineDetection: "premium_ios_call_screening_detection"
    });
    expect(WARM_CALL_PARK_MS).toBe(45 * 60_000);
    expect(WARM_CALL_DEFAULT_RESPONSE_MINUTES).toBe(5);
  });

  it("parses an originate payload and rejects a half-read one", () => {
    expect(parseWarmCallDialRequest(null)).toBeNull();
    expect(parseWarmCallDialRequest("x")).toBeNull();
    expect(parseWarmCallDialRequest({ ownerE164: "", leadE164: "+2", runId: "r", stepIndex: 0 })).toBeNull();
    expect(parseWarmCallDialRequest({ ownerE164: "+1", leadE164: "", runId: "r", stepIndex: 0 })).toBeNull();
    expect(parseWarmCallDialRequest({ ownerE164: "+1", leadE164: "+2", runId: "  ", stepIndex: 0 })).toBeNull();
    expect(parseWarmCallDialRequest({ ownerE164: "+1", leadE164: "+2", runId: "r", stepIndex: "1" })).toBeNull();
    expect(
      parseWarmCallDialRequest({ ownerE164: "+1", leadE164: "+2", runId: "r", stepIndex: -1 })
    ).toBeNull();
    expect(
      parseWarmCallDialRequest({ ownerE164: "+1", leadE164: "+2", runId: "r", stepIndex: Number.NaN })
    ).toBeNull();
    const parsed = parseWarmCallDialRequest({
      ownerE164: " +1555 ",
      leadE164: "+1666",
      runId: "run-9",
      stepIndex: 3,
      leadFirst: 4,
      saveAs: "  ",
      marker: ""
    });
    expect(parsed).toMatchObject({
      ownerE164: "+1555",
      leadFirst: "",
      saveAs: WARM_CALL_DEFAULT_SAVE_AS,
      marker: "__warm_step",
      stepIndex: 3
    });
  });

  it("reads a session and the hangup flags", () => {
    expect(readWarmCallSession(null)).toBeNull();
    expect(readWarmCallSession({})).toBeNull();
    expect(readWarmCallSession({ warm_call: "x" })).toBeNull();
    expect(readWarmCallSession({ warm_call: { role: "neither" } })).toBeNull();
    expect(readWarmCallSession({ warm_call: { ...SESSION, owner_leg_id: 1 } })).toBeNull();
    expect(readWarmCallSession({ warm_call: { ...SESSION, owner_leg_id: "" } })).toBeNull();
    expect(readWarmCallSession({ warm_call: { ...SESSION, flow_run: null } })).toBeNull();
    expect(readWarmCallSession({ warm_call: { ...SESSION, flow_run: { run_id: "  " } } })).toBeNull();
    const read = readWarmCallSession({
      warm_call: { ...SESSION, flow_run: { run_id: "run-1", save_as: "  ", marker: "", step_index: "nope" } }
    });
    expect(read?.flow_run).toEqual({
      run_id: "run-1",
      save_as: WARM_CALL_DEFAULT_SAVE_AS,
      marker: "__warm_step",
      step_index: 0
    });
    expect(readWarmCallSession({ warm_call: SESSION })?.role).toBe("owner");
    expect(readWarmCallSession({ warm_call: { ...SESSION, role: "lead" } })?.role).toBe("lead");
    const infinite = readWarmCallSession({
      warm_call: {
        ...SESSION,
        flow_run: { ...SESSION.flow_run, step_index: Number.POSITIVE_INFINITY }
      }
    });
    expect(infinite?.flow_run.step_index).toBe(0);
    expect(warmCallOwnerContext(SESSION).listen_only).toBe(true);
    expect(warmCallLegFlags(null)).toEqual({
      leadDialed: false,
      bridged: false,
      machine: false,
      screening: false,
      human: false
    });
    expect(warmCallLegFlags(4)).toEqual({
      leadDialed: false,
      bridged: false,
      machine: false,
      screening: false,
      human: false
    });
    expect(warmCallLegFlags({ lead_dialed: true, bridged: true, machine_detected: true })).toEqual({
      leadDialed: true,
      bridged: true,
      machine: true,
      screening: false,
      human: false
    });
    expect(warmCallLegFlags({ ios_screening: true, warm_party: "human" })).toEqual({
      leadDialed: false,
      bridged: false,
      machine: false,
      screening: true,
      human: true
    });
    expect(warmCallLegFlags({})).toEqual({
      leadDialed: false,
      bridged: false,
      machine: false,
      screening: false,
      human: false
    });
  });

  it("stamps a machine only when the lead leg is really a mailbox", () => {
    expect(warmCallLeadAmd({ screening: true, greeting: null, verdict: "machine" })).toBe("clear");
    expect(warmCallLeadAmd({ screening: false, greeting: "screening_person", verdict: null })).toBe("clear");
    expect(warmCallLeadAmd({ screening: false, greeting: "machine_resolved", verdict: null })).toBe("stamp");
    expect(warmCallLeadAmd({ screening: false, greeting: null, verdict: "machine" })).toBe("stamp");
    expect(warmCallLeadAmd({ screening: false, greeting: "noted", verdict: null })).toBe("ignore");
    expect(warmCallLeadAmd({ screening: false, greeting: null, verdict: "human" })).toBe("ignore");
    expect(warmCallLeadAmd({ screening: false, greeting: null, verdict: "not_sure" })).toBe("ignore");
    expect(warmCallLeadAmd({ screening: false, greeting: null, verdict: null })).toBe("ignore");
  });

  it("treats a non-throwing SMS rejection as not landed", () => {
    expect(warmFollowUpLanded({ ok: true })).toBe(true);
    expect(warmFollowUpLanded({ ok: false })).toBe(false);
    expect(warmFollowUpLanded(null)).toBe(false);
    expect(warmFollowUpLanded(undefined)).toBe(false);
  });

  it("builds idempotency keys Telnyx will accept", () => {
    expect(warmCallFollowUpIdempotencyKey("run:1")).toBe("warm-followup-run1");
    expect(warmCallFollowUpIdempotencyKey("+++")).toBe("warm-followup-run");
    expect(warmCallSummaryIdempotencyKey("tx-1")).toBe("warm-summary-tx-1");
    expect(warmCallSummaryIdempotencyKey("")).toBe("warm-summary-call");
    expect(warmCallOfferRouting("+1555")).toEqual({
      offered: "+1555",
      offered_name: "Owner",
      first_to_claim: false,
      warm_call: true
    });
    expect(warmCallOfferRouting("+1555", "  ")).toEqual({
      offered: "+1555",
      offered_name: "Owner",
      first_to_claim: false,
      warm_call: true
    });
    expect(warmCallOfferRouting("+1555", "Pagt")).toEqual({
      offered: "+1555",
      offered_name: "Owner",
      first_to_claim: false,
      warm_call: true,
      warm_call_lead: "Pagt"
    });
  });

  it("files a contact note and an owner text from the summary", () => {
    expect(warmCallSummaryNote("They want a quote.", "Ada")).toBe(
      "Warm call with Ada. They want a quote."
    );
    expect(warmCallSummaryNote("They want a quote.", "  ")).toBe("Warm call. They want a quote.");
    expect(warmCallSummaryNote("  ", "Ada")).toBe("");
    expect(warmCallOwnerSummaryText("  Hello.  ")).toBe("Hello.");
  });
});

describe("warm-call claim window", () => {
  it("dials a claim even after the timeout marker, and ends a finished late claim", () => {
    expect(warmCallEntry({ markerSet: true, lastEvent: "claim", lateClaim: true })).toBe("dial");
    expect(warmCallEntry({ markerSet: false, lastEvent: "claim", lateClaim: false })).toBe("dial");
    expect(warmCallEntry({ markerSet: true, lastEvent: "timeout", lateClaim: true })).toBe("end");
    expect(warmCallEntry({ markerSet: true, lastEvent: undefined, lateClaim: false })).toBe("skip");
    expect(warmCallEntry({ markerSet: false, lastEvent: undefined, lateClaim: false })).toBe("decide");
  });

  it("keeps the rewind target and records who was offered when the 5 minute window closes", () => {
    const routing: OfferRouting = {
      offered: "+1555",
      offered_name: "Owner",
      offered_log: ["+1555"],
      step_index: 4,
      route_step_index: 4,
      warm_call: true,
      warm_call_lead: "Pagt",
      last_event: "timeout",
      offer_deadline_ms: 1_000
    };
    keepWarmCallClaimable(routing, 5_000);
    expect(routing.offered_log).toEqual(["+1555"]);
    expect(routing.step_index).toBe(4);
    expect(routing.route_step_index).toBe(4);
    expect(routing.warm_call).toBe(true);
    expect(routing.warm_call_lead).toBe("Pagt");
    expect(routing.offer_ended_at_ms).toBe(1_000);
    expect("offered" in routing).toBe(false);
    expect("offered_name" in routing).toBe(false);
    expect("last_event" in routing).toBe(false);
    keepWarmCallClaimable(routing, 9_000);
    expect(routing.offer_ended_at_ms).toBe(1_000);

    const fresh: OfferRouting = { offered: "+1555", step_index: 2, warm_call: true };
    keepWarmCallClaimable(fresh, 8_000);
    expect(fresh.offered_log).toEqual(["+1555"]);
    expect(fresh.offer_ended_at_ms).toBe(8_000);
    expect(fresh.step_index).toBe(2);

    const numbered: OfferRouting = {
      offered: 4 as unknown as string,
      step_index: 1,
      offered_log: "nope" as unknown as string[]
    };
    keepWarmCallClaimable(numbered, 3_000);
    expect(numbered.offered_log as unknown).toBe("nope");
    expect(numbered.step_index).toBe(1);
    expect(numbered.offer_ended_at_ms).toBe(3_000);

    const messy: OfferRouting = { offered: "+1555", offered_log: "nope" as unknown as string[] };
    keepWarmCallClaimable(messy, 1);
    expect(messy.offered_log).toEqual(["+1555"]);
  });
});

describe("resumeWarmCallRun", () => {
  type Scripted = { data?: unknown; error?: unknown };
  function makeDb(results: Scripted[], explode = false) {
    const calls: Array<{ name: string; args: unknown[] }> = [];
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
      builder.maybeSingle = async () => {
        if (explode) throw new Error("db down");
        return next();
      };
      builder.then = (resolve: (v: unknown) => unknown) => Promise.resolve(next()).then(resolve);
      return builder;
    };
    return { db: { from }, calls };
  }

  const parked = {
    id: "run-1",
    status: "awaiting_call",
    revision: 3,
    context: { vars: { lead_phone: "+1555" }, waiting_call: { step_index: 2 } }
  };

  it("writes the outcome and the continue companion", async () => {
    const { db, calls } = makeDb([
      { data: parked, error: null },
      { data: [{ id: "run-1" }], error: null }
    ]);
    expect(await resumeWarmCallRun(db, SESSION.flow_run, "connected")).toBe(true);
    const update = calls.find((c) => c.name === "update")!.args[0] as {
      status: string;
      context: { vars: Record<string, string>; waiting_call: { result: string } };
    };
    expect(update.status).toBe("queued");
    expect(update.context.vars.warm_call_outcome).toBe("connected");
    expect(update.context.vars.warm_call_outcome_continue).toBe("no");
    expect(update.context.vars.__warm_s1).toBe("1");
    expect(update.context.vars.lead_phone).toBe("+1555");
    expect(update.context.waiting_call.result).toBe("connected");
  });

  it("lets a missed lead continue so the flow's booking text still goes out", async () => {
    const { db, calls } = makeDb([
      { data: parked, error: null },
      { data: [{ id: "run-1" }], error: null }
    ]);
    expect(await resumeWarmCallRun(db, SESSION.flow_run, "lead_no_answer")).toBe(true);
    const update = calls.find((c) => c.name === "update")!.args[0] as {
      context: { vars: Record<string, string> };
    };
    expect(update.context.vars.warm_call_outcome).toBe("lead_no_answer");
    expect(update.context.vars.warm_call_outcome_continue).toBe("yes");
  });

  it("still honors an explicit continue override", async () => {
    const { db, calls } = makeDb([
      { data: parked, error: null },
      { data: [{ id: "run-1" }], error: null }
    ]);
    expect(
      await resumeWarmCallRun(db, SESSION.flow_run, "lead_no_answer", { continue: "no" })
    ).toBe(true);
    const update = calls.find((c) => c.name === "update")!.args[0] as {
      context: { vars: Record<string, string> };
    };
    expect(update.context.vars.warm_call_outcome_continue).toBe("no");
  });

  it("refuses a missing link, a lookup error, the wrong status, and a lost race", async () => {
    expect(await resumeWarmCallRun(makeDb([]).db, null, "failed")).toBe(false);
    expect(await resumeWarmCallRun(makeDb([]).db, undefined, "failed")).toBe(false);
    expect(await resumeWarmCallRun(makeDb([]).db, { ...SESSION.flow_run, run_id: "  " }, "failed")).toBe(
      false
    );
    expect(await resumeWarmCallRun(makeDb([{ data: null, error: { message: "nope" } }]).db, SESSION.flow_run, "failed")).toBe(
      false
    );
    expect(await resumeWarmCallRun(makeDb([{ data: null, error: null }]).db, SESSION.flow_run, "failed")).toBe(
      false
    );
    expect(
      await resumeWarmCallRun(
        makeDb([{ data: { ...parked, status: "running" }, error: null }]).db,
        SESSION.flow_run,
        "failed"
      )
    ).toBe(false);
    expect(
      await resumeWarmCallRun(
        makeDb([
          {
            data: { ...parked, context: { waiting_call: { step_index: 9 } } },
            error: null
          }
        ]).db,
        SESSION.flow_run,
        "failed"
      )
    ).toBe(false);
    const raced = makeDb([
      { data: { ...parked, context: null }, error: null },
      { data: [], error: null }
    ]);
    expect(await resumeWarmCallRun(raced.db, { run_id: "run-1", save_as: "", marker: "", step_index: 0 }, "owner_no_answer")).toBe(
      false
    );
    const updErr = makeDb([
      { data: parked, error: null },
      { data: null, error: { message: "conflict" } }
    ]);
    expect(await resumeWarmCallRun(updErr.db, SESSION.flow_run, "failed")).toBe(false);
    const emptyUpdate = makeDb([
      { data: parked, error: null },
      { data: null, error: null }
    ]);
    expect(await resumeWarmCallRun(emptyUpdate.db, SESSION.flow_run, "failed")).toBe(false);
    const numericVars = makeDb([
      {
        data: { ...parked, context: { vars: 1, waiting_call: { step_index: 2 } } },
        error: null
      },
      { data: [{ id: "run-1" }], error: null }
    ]);
    expect(
      await resumeWarmCallRun(
        numericVars.db,
        { run_id: "run-1", marker: "__warm_s1", step_index: 2 } as WarmCallSession["flow_run"],
        "failed"
      )
    ).toBe(true);
    const unnumbered = makeDb([
      { data: parked, error: null },
      { data: [{ id: "run-1" }], error: null }
    ]);
    expect(
      await resumeWarmCallRun(
        unnumbered.db,
        {
          run_id: "run-1",
          save_as: "warm_call_outcome",
          marker: "__warm_s1",
          step_index: undefined as unknown as number
        },
        "connected"
      )
    ).toBe(true);
    expect(await resumeWarmCallRun(makeDb([], true).db, SESSION.flow_run, "failed")).toBe(false);
  });

  it("puts step_index back when the call failed so a later 1 can dial", async () => {
    const withClock = makeDb([
      {
        data: {
          ...parked,
          context: {
            vars: {},
            waiting_call: { step_index: 2 },
            routing: { offer_ended_at_ms: 123, offered_log: ["+15557676"] }
          }
        },
        error: null
      },
      { data: [{ id: "run-1" }], error: null }
    ]);
    expect(await resumeWarmCallRun(withClock.db, SESSION.flow_run, "failed")).toBe(true);
    const kept = withClock.calls.find((c) => c.name === "update")!.args[0] as {
      context: { routing: Record<string, unknown> };
    };
    expect(kept.context.routing).toMatchObject({
      step_index: 2,
      warm_call: true,
      offer_ended_at_ms: 123,
      offered_log: ["+15557676"]
    });

    const created = makeDb([
      { data: parked, error: null },
      { data: [{ id: "run-1" }], error: null }
    ]);
    expect(await resumeWarmCallRun(created.db, SESSION.flow_run, "failed")).toBe(true);
    const made = created.calls.find((c) => c.name === "update")!.args[0] as {
      context: { routing: Record<string, unknown> };
    };
    expect(made.context.routing.step_index).toBe(2);
    expect(made.context.routing.warm_call).toBe(true);
    expect(typeof made.context.routing.offer_ended_at_ms).toBe("number");

    const arrayRouting = makeDb([
      {
        data: {
          ...parked,
          context: { waiting_call: { step_index: 2 }, routing: ["not", "a", "map"] }
        },
        error: null
      },
      { data: [{ id: "run-1" }], error: null }
    ]);
    expect(await resumeWarmCallRun(arrayRouting.db, SESSION.flow_run, "failed")).toBe(true);
    const replaced = arrayRouting.calls.find((c) => c.name === "update")!.args[0] as {
      context: { routing: Record<string, unknown> };
    };
    expect(replaced.context.routing).toMatchObject({ step_index: 2, warm_call: true });
    expect(Array.isArray(replaced.context.routing)).toBe(false);

    const zero = makeDb([
      {
        data: { ...parked, context: { waiting_call: { step_index: 0 } } },
        error: null
      },
      { data: [{ id: "run-1" }], error: null }
    ]);
    expect(
      await resumeWarmCallRun(
        zero.db,
        { run_id: "run-1", save_as: "warm_call_outcome", marker: "__warm_s1", step_index: 0 },
        "failed"
      )
    ).toBe(true);
    const atZero = zero.calls.find((c) => c.name === "update")!.args[0] as {
      context: { routing: { step_index: number } };
    };
    expect(atZero.context.routing.step_index).toBe(0);

    const closed = makeDb([
      {
        data: {
          ...parked,
          context: { waiting_call: { step_index: -1 }, routing: { step_index: 4, warm_call: false } }
        },
        error: null
      },
      { data: [{ id: "run-1" }], error: null }
    ]);
    expect(
      await resumeWarmCallRun(
        closed.db,
        { run_id: "run-1", save_as: "warm_call_outcome", marker: "__warm_s1", step_index: -1 },
        "failed"
      )
    ).toBe(true);
    const untouched = closed.calls.find((c) => c.name === "update")!.args[0] as {
      context: { routing: { step_index: number; warm_call: boolean } };
    };
    expect(untouched.context.routing).toEqual({ step_index: 4, warm_call: false });

    const nanLink = makeDb([
      {
        data: {
          ...parked,
          context: { waiting_call: {}, routing: { step_index: 4 } }
        },
        error: null
      },
      { data: [{ id: "run-1" }], error: null }
    ]);
    expect(
      await resumeWarmCallRun(
        nanLink.db,
        {
          run_id: "run-1",
          save_as: "warm_call_outcome",
          marker: "__warm_s1",
          step_index: Number.NaN
        },
        "failed"
      )
    ).toBe(true);
    const nanRouting = nanLink.calls.find((c) => c.name === "update")!.args[0] as {
      context: { routing: { step_index: number } };
    };
    expect(nanRouting.context.routing).toEqual({ step_index: 4 });

    const missingIndex = makeDb([
      {
        data: {
          ...parked,
          context: { waiting_call: { step_index: 2 }, routing: { step_index: 4, warm_call: true } }
        },
        error: null
      },
      { data: [{ id: "run-1" }], error: null }
    ]);
    expect(
      await resumeWarmCallRun(
        missingIndex.db,
        {
          run_id: "run-1",
          save_as: "warm_call_outcome",
          marker: "__warm_s1",
          step_index: undefined as unknown as number
        },
        "failed"
      )
    ).toBe(true);
    const keptIndex = missingIndex.calls.find((c) => c.name === "update")!.args[0] as {
      context: { routing: { step_index: number; warm_call: boolean } };
    };
    expect(keptIndex.context.routing).toEqual({ step_index: 4, warm_call: true });
  });
});

describe("warm call dial failure", () => {
  const noJitter = () => 0;

  it("retries capacity and budget that never dialed, on the place_ai_call backoff", () => {
    expect(
      decideWarmCallDialFailure(
        { ok: true, retryable: true, errorCode: "capacity" },
        { retriesSoFar: 0, leadLabel: "Ada", rand: noJitter }
      )
    ).toBeNull();
    expect(
      decideWarmCallDialFailure(
        { ok: false, retryable: true, errorCode: "capacity", reason: "concurrent_limit" },
        { retriesSoFar: 0, leadLabel: "Ada", rand: noJitter }
      )
    ).toEqual({
      kind: "retry",
      delayMs: 120_000,
      retriesSoFar: 0,
      reason: "concurrent_limit",
      errorCode: "capacity"
    });
    expect(
      decideWarmCallDialFailure(
        { ok: false, retryable: true, errorCode: "budget", reason: "quota_exhausted" },
        { retriesSoFar: 1, leadLabel: "Ada", rand: noJitter }
      )
    ).toMatchObject({ kind: "retry", delayMs: 300_000, retriesSoFar: 1, errorCode: "budget" });
    const exhausted = decideWarmCallDialFailure(
      { ok: false, retryable: true, errorCode: "capacity", reason: "platform_capacity" },
      { retriesSoFar: 3, leadLabel: "Ada", rand: noJitter }
    );
    expect(exhausted).toEqual({
      kind: "stop",
      reason: "platform_capacity",
      errorCode: "capacity",
      notice: "Couldn't call you about Ada (line busy). Reply 1 to retry."
    });
  });

  it("stops immediately when the leg may already exist, or the error is not capacity or budget", () => {
    expect(
      decideWarmCallDialFailure(
        { ok: false, retryable: false, errorCode: "capacity", reason: "concurrent_limit" },
        { retriesSoFar: 0, leadLabel: "Ada", rand: noJitter }
      )
    ).toMatchObject({
      kind: "stop",
      notice: "Couldn't call you about Ada (line busy). Reply 1 to retry."
    });
    expect(
      decideWarmCallDialFailure(
        { ok: false, retryable: true, errorCode: "no_caller_id", reason: "no_caller_id" },
        { retriesSoFar: 0, leadLabel: "  ", rand: noJitter }
      )
    ).toEqual({
      kind: "stop",
      reason: "no_caller_id",
      errorCode: "no_caller_id",
      notice: "Couldn't call you about this lead (couldn't connect). Reply 1 to retry."
    });
    expect(
      decideWarmCallDialFailure(
        { ok: false, retryable: false },
        { retriesSoFar: 0, leadLabel: "Ada" }
      )
    ).toMatchObject({ kind: "stop", reason: "dial_failed", errorCode: "", notice: expect.stringContaining("couldn't connect") });
  });

  it("skips a guard refusal instead of recording a dial failure", () => {
    // The guard refuses before anything is dialed: opt-out and DNC are
    // consent blocks, and an unreachable number is permanent. None of them
    // is a dial failure, so none retries and none gets the reply-1 text.
    for (const reason of ["recipient_opted_out", "do_not_contact", "number_not_reachable"]) {
      expect(
        decideWarmCallDialFailure(
          { ok: false, retryable: false, errorCode: reason, reason },
          { retriesSoFar: 0, leadLabel: "Ada", rand: noJitter }
        )
      ).toEqual({ kind: "skip", reason, errorCode: reason });
    }
  });

  it("defers the rolling dial cap instead of failing the call", () => {
    expect(
      decideWarmCallDialFailure(
        { ok: false, retryable: false, errorCode: "dial_cap", reason: "dial_cap" },
        { retriesSoFar: 0, leadLabel: "Ada", rand: noJitter }
      )
    ).toEqual({
      kind: "retry",
      delayMs: 120_000,
      retriesSoFar: 0,
      reason: "dial_cap",
      errorCode: "dial_cap"
    });
    expect(
      decideWarmCallDialFailure(
        { ok: false, retryable: false, errorCode: "dial_cap", reason: "dial_cap" },
        { retriesSoFar: 2, leadLabel: "Ada", rand: noJitter }
      )
    ).toMatchObject({ kind: "retry", delayMs: 720_000, retriesSoFar: 2 });
    // Once the backoff is exhausted the step stops, but the owner is told
    // the true reason, not "couldn't connect, reply 1 to retry": the cap
    // is not a dial failure.
    expect(
      decideWarmCallDialFailure(
        { ok: false, retryable: false, errorCode: "dial_cap", reason: "dial_cap" },
        { retriesSoFar: 3, leadLabel: "Ada", rand: noJitter }
      )
    ).toEqual({
      kind: "stop",
      reason: "dial_cap",
      errorCode: "dial_cap",
      notice: "Couldn't call you about Ada (already tried them several times today)."
    });
    expect(
      decideWarmCallDialFailure(
        { ok: false, retryable: false, errorCode: "dial_cap", reason: "dial_cap" },
        { retriesSoFar: 3, leadLabel: "  ", rand: noJitter }
      )
    ).toMatchObject({
      kind: "stop",
      notice: "Couldn't call you about this lead (already tried them several times today)."
    });
  });

  it("names the failure the owner should read", () => {
    expect(warmCallFailurePhrase("capacity", "whatever")).toBe("line busy");
    expect(warmCallFailurePhrase("", "concurrent_limit")).toBe("line busy");
    expect(warmCallFailurePhrase(undefined, "platform_capacity")).toBe("line busy");
    expect(warmCallFailurePhrase("CAPACITY", "carrier_channel_limit")).toBe("line busy");
    expect(warmCallFailurePhrase("budget", "")).toBe("out of call minutes");
    expect(warmCallFailurePhrase(undefined, "quota_exhausted")).toBe("out of call minutes");
    expect(warmCallFailurePhrase(undefined, undefined)).toBe("couldn't connect");
    expect(warmCallPlaceFailureText("  ", "  ")).toBe(
      "Couldn't call you about this lead (couldn't connect). Reply 1 to retry."
    );
    expect(warmCallFailureRecipient(" +15551111 ", "+15552222")).toBe("+15551111");
    expect(warmCallFailureRecipient("  ", "+15552222")).toBe("+15552222");
    expect(warmCallFailureRecipient(null, 12)).toBe("");
    expect(warmCallFailureIdempotencyKey("run:abc/1", 2.9)).toBe("warm-fail-runabc1-2");
    expect(warmCallFailureIdempotencyKey("", 0)).toBe("warm-fail-run-1");
    expect(warmCallFailureIdempotencyKey("ok", Number.NaN)).toBe("warm-fail-ok-1");
    expect(warmCallFailureLegIdempotencyKey("run:abc/1", "v3:owner-leg")).toBe(
      "warm-fail-runabc1-leg-v3owner-leg"
    );
    expect(warmCallFailureLegIdempotencyKey("", "")).toBe("warm-fail-run-leg-leg");
    expect(warmCallFailureLegIdempotencyKey("run-1", "owner-leg")).not.toBe(
      warmCallFailureIdempotencyKey("run-1", 1)
    );
    expect(warmCallFailureGeneration(undefined)).toBe(1);
    expect(warmCallFailureGeneration("2")).toBe(3);
    expect(warmCallFailureGeneration(-1)).toBe(1);
    expect(warmCallFailureGeneration("nope")).toBe(1);
    expect(warmCallFailureGeneration(1.2)).toBe(2);
  });

  it("pages the admin when a warm call ends failed", async () => {
    const env = (name: string) =>
      ({
        RESEND_API_KEY: "re_test",
        ADMIN_EMAIL: "admin@example.com",
        MAILER_EMAIL: "alerts@example.com"
      })[name];
    let body = "";
    const sent = await alertWarmCallFailed(
      env,
      async (_url, init) => {
        body = String(init?.body ?? "");
        return { ok: true, status: 200, text: async () => "" };
      },
      { businessId: "biz", runId: "run", leadLabel: "  ", reason: "", errorCode: "" }
    );
    expect(sent).toBe("sent");
    const parsed = JSON.parse(body) as { subject: string; text: string };
    expect(parsed.subject).toBe("Warm call failed: a lead");
    expect(parsed.text).toContain("Lead: a lead");
    expect(parsed.text).toContain("Business: biz");
    expect(parsed.text).toContain("Run: run");
    expect(parsed.text).toContain("Reason: unknown");
    expect(parsed.text).toContain("Code: unknown");

    let blankBody = "";
    const blanks = await alertWarmCallFailed(
      env,
      async (_url, init) => {
        blankBody = String(init?.body ?? "");
        return { ok: true, status: 200, text: async () => "" };
      },
      { businessId: "  ", runId: "  ", leadLabel: "Ada", reason: "x", errorCode: "y" }
    );
    expect(blanks).toBe("sent");
    const blankParsed = JSON.parse(blankBody) as { text: string };
    expect(blankParsed.text).toContain("Business: unknown");
    expect(blankParsed.text).toContain("Run: unknown");
    expect(blankParsed.text).toContain("Lead: Ada");

    const named = await alertWarmCallFailed(
      env,
      async () => ({ ok: true, status: 200, text: async () => "" }),
      {
        businessId: "biz-1",
        runId: "run-1",
        leadLabel: "Ada",
        reason: "concurrent_limit",
        errorCode: "capacity"
      }
    );
    expect(named).toBe("sent");
    expect(await alertWarmCallFailed(() => undefined, async () => ({ ok: true, status: 200, text: async () => "" }), {
      businessId: "b",
      runId: "r",
      leadLabel: "Ada",
      reason: "x",
      errorCode: "y"
    })).toBe("unconfigured");
    expect(
      await alertWarmCallFailed(
        env,
        async () => ({ ok: false, status: 500, text: async () => "no" }),
        { businessId: "b", runId: "r", leadLabel: "Ada", reason: "x", errorCode: "y" }
      )
    ).toBe("post_failed");
  });
});

describe("warm call worker and originate wiring", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const worker = readFileSync(join(root, "supabase/functions/ai-flow-worker/index.ts"), "utf8");
  const originate = readFileSync(
    join(root, "supabase/functions/telnyx-voice-originate/index.ts"),
    "utf8"
  );

  it("retries a warm-call capacity refusal instead of finishing failed", () => {
    expect(worker).toContain("decideWarmCallDialFailure");
    expect(worker).toContain("ai_flow_warm_call_capacity_retry");
    expect(worker).toContain("sendWarmCallFailureSms");
    expect(worker).not.toContain('return finish("failed")');
    const callEnd = readFileSync(
      join(root, "supabase/functions/telnyx-voice-call-end/index.ts"),
      "utf8"
    );
    expect(callEnd).toContain("warmCallFailureLegIdempotencyKey");
    expect(callEnd).not.toContain("warmCallFailureIdempotencyKey(warm.flow_run.run_id, 1)");
    expect(worker).not.toContain('return finish("failed", true)');
  });

  it("carries the guard's reason through instead of mislabeling every refusal do_not_contact", () => {
    // A refused warm-call lead used to be recorded as do_not_contact and
    // sent down the generic dial-failure path whatever the guard refused
    // for. The guard refusal now passes its own reason to the failure plan,
    // and the worker handles the skip plan a guard refusal resolves to.
    expect(worker).toContain("errorCode: guard.reason");
    expect(worker).toContain("reason: guard.reason");
    expect(worker).toContain('plan?.kind === "skip"');
    expect(worker).toContain("Warm call skipped (");
    expect(worker).not.toContain('errorCode: "do_not_contact"');
  });

  it("lets the warm owner dial use the reserved headroom", () => {
    expect(originate.match(/usesReservedHeadroom:\s*true/g)).toHaveLength(1);
  });
});

describe("warm_call step planning", () => {
  it("plans a dialable lead and falls back to the default offer", () => {
    const step = {
      id: "s_warm",
      type: "warm_call" as const,
      phoneVar: "lead_phone",
      nameVar: "lead_name",
      responseMinutes: 5
    };
    const plan = planStep(step, { vars: { lead_phone: "+1 (555) 121-2121", lead_name: "Ada Lovelace" } });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.action).toMatchObject({
      kind: "warm_call",
      leadFirst: "Ada",
      offerBody: "Reply 1 and I'll call you, then connect Ada.",
      saveAs: "warm_call_outcome",
      marker: "__warm_s_warm"
    });
  });

  it("uses an authored offer and a blank phone still plans", () => {
    const plan = planStep(
      {
        id: "s_warm",
        type: "warm_call",
        phoneVar: "lead_phone",
        nameVar: "lead_name",
        offerTemplate: "Call {{vars.lead_name}}?",
        saveAs: "wc"
      },
      { vars: { lead_phone: "none", lead_name: "there" } }
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.action).toMatchObject({
      kind: "warm_call",
      leadE164: "",
      leadFirst: "",
      offerBody: "Call there?",
      saveAs: "wc"
    });
  });

  it("plans when the phone var is missing and the name is not text", () => {
    const bare = planStep(
      { id: "s_warm", type: "warm_call", phoneVar: "lead_phone" },
      {}
    );
    expect(bare.ok).toBe(true);
    if (!bare.ok) return;
    expect(bare.action).toMatchObject({
      kind: "warm_call",
      leadE164: "",
      leadFirst: "",
      responseMinutes: 5,
      saveAs: "warm_call_outcome"
    });
    const numeric = planStep(
      { id: "s_warm", type: "warm_call", phoneVar: "lead_phone", nameVar: "lead_name" },
      { vars: { lead_phone: "+15551212", lead_name: 4 } }
    );
    expect(numeric.ok).toBe(true);
    if (!numeric.ok) return;
    expect(numeric.action).toMatchObject({ kind: "warm_call", leadFirst: "" });
  });

  it("simulates a no-reply so the booking text still plays", () => {
    const scope = { vars: {} as Record<string, unknown> };
    expect(
      simulateTestAction(
        {
          kind: "warm_call",
          leadE164: "+15551212",
          leadFirst: "Ada",
          offerBody: "Reply 1",
          responseMinutes: 5,
          saveAs: "warm_call_outcome",
          marker: "__warm_s1"
        },
        scope
      )
    ).toEqual({ simulated: "warm_call", saved: { warm_call_outcome: "no_reply" } });
    expect(scope.vars).toMatchObject({
      warm_call_outcome: "no_reply",
      warm_call_outcome_continue: "yes",
      __warm_s1: "1"
    });
  });

  it("is a legal step and the Meta starter offers it before the booking text", () => {
    const def = parseAiFlowDefinition({
      version: 1,
      trigger: { channel: "webhook", conditions: [] },
      steps: [
        {
          id: "s_extract",
          type: "extract_text",
          fields: [
            { name: "lead_phone", description: "phone" },
            { name: "lead_name", description: "name" }
          ]
        },
        { id: "s_warm", type: "warm_call", phoneVar: "lead_phone", nameVar: "lead_name" },
        {
          id: "s_text",
          type: "send_sms",
          to: "{{vars.lead_phone}}",
          body: "Hello",
          when: { var: "warm_call_outcome_continue", equals: "yes" }
        }
      ]
    });
    expect(def.steps[1].type).toBe("warm_call");
  });

  it("rejects a phone var nothing produced", () => {
    let issues = "";
    try {
      parseAiFlowDefinition({
        version: 1,
        trigger: { channel: "webhook", conditions: [] },
        steps: [{ id: "s_warm", type: "warm_call", phoneVar: "lead_phone", nameVar: "missing_name" }]
      });
    } catch (err) {
      expect(err).toBeInstanceOf(AiFlowValidationError);
      issues = err instanceof AiFlowValidationError ? err.issues.join("\n") : "";
    }
    expect(issues).toMatch(/calls the lead at \{\{vars.lead_phone\}\} which no earlier step produces/);
    expect(issues).toMatch(/nameVar references \{\{vars.missing_name\}\} which no earlier step produces/);
  });

  const tpl = metaLeadFollowUpTemplate().definition;
  it("puts the warm call ahead of the lead text in the Meta starter", () => {
    expect(tpl.steps.map((s) => s.id)).toEqual([
      "s_extract",
      "s_file",
      "s_warm_call",
      "s_text_lead",
      "s_notify_owner",
      "s_cadence"
    ]);
    const text = tpl.steps.find((s) => s.id === "s_text_lead");
    expect(text && "when" in text && text.when).toEqual({
      var: "warm_call_outcome_continue",
      equals: "yes"
    });
    expect(parseAiFlowDefinition(tpl).steps.map((s) => s.type)).toContain("warm_call");
  });

  it("accepts an authored offer, an engine phone var, and a step with no name", () => {
    const withOffer = parseAiFlowDefinition({
      version: 1,
      trigger: { channel: "webhook", conditions: [] },
      steps: [
        {
          id: "s_extract",
          type: "extract_text",
          fields: [{ name: "lead_phone", description: "phone" }]
        },
        {
          id: "s_warm",
          type: "warm_call",
          phoneVar: "lead_phone",
          offerTemplate: "Call this lead now"
        }
      ]
    });
    expect(withOffer.steps[1]).toMatchObject({ offerTemplate: "Call this lead now" });

    expect(() =>
      parseAiFlowDefinition({
        version: 1,
        trigger: { channel: "webhook", conditions: [] },
        steps: [{ id: "s_warm", type: "warm_call", phoneVar: "actions_taken" }]
      })
    ).not.toThrow();

    expect(() =>
      parseAiFlowDefinition({
        version: 1,
        trigger: { channel: "webhook", conditions: [] },
        steps: [
          {
            id: "s_extract",
            type: "extract_text",
            fields: [{ name: "lead_phone", description: "phone" }]
          },
          {
            id: "s_warm",
            type: "warm_call",
            phoneVar: "lead_phone",
            nameVar: "actions_taken"
          }
        ]
      })
    ).not.toThrow();
  });
});
