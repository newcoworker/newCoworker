import { readFileSync } from "node:fs";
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
  decideWarmCallHangup,
  decideWarmCallStep,
  parseWarmCallDialRequest,
  readWarmCallSession,
  resumeWarmCallRun,
  warmCallBookingUrl,
  warmCallContinueVar,
  warmCallContinues,
  warmCallEntry,
  warmCallFirstName,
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
  warmCallResumeContinue,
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

  it("writes the missed-lead text as the owner and omits a missing booking link", () => {
    expect(
      warmCallFollowUpBody({
        leadFirst: "Ada",
        ownerFirst: "Brian",
        businessName: "North",
        bookingUrl: "https://app.example/book/north"
      })
    ).toBe(
      "Hey Ada, it's Brian from North, just tried you. Grab a time here: https://app.example/book/north"
    );
    expect(
      warmCallFollowUpBody({
        leadFirst: "",
        ownerFirst: "",
        businessName: "",
        bookingUrl: "  "
      })
    ).toBe("Hey, it's me from our team, just tried you.");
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
      "failed",
      "tier_blocked"
    ];
    const outcomes: WarmCallOutcome[] = [...yes, "connected", "lead_no_answer"];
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
    expect(
      warmCallResumeContinue({ followUpRequested: true, followUpLanded: true, bookingUrl: "https://x/book/a" })
    ).toBeUndefined();
    expect(
      warmCallResumeContinue({ followUpRequested: true, followUpLanded: true, bookingUrl: "  " })
    ).toBe("yes");
    expect(
      warmCallResumeContinue({ followUpRequested: true, followUpLanded: false, bookingUrl: "https://x/book/a" })
    ).toBe("yes");
    expect(
      warmCallResumeContinue({ followUpRequested: false, followUpLanded: false, bookingUrl: "" })
    ).toBeUndefined();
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

  it("keeps the booking text when a missed-lead follow-up did not send", async () => {
    const { db, calls } = makeDb([
      { data: parked, error: null },
      { data: [{ id: "run-1" }], error: null }
    ]);
    expect(
      await resumeWarmCallRun(db, SESSION.flow_run, "lead_no_answer", { continue: "yes" })
    ).toBe(true);
    const update = calls.find((c) => c.name === "update")!.args[0] as {
      context: { vars: Record<string, string> };
    };
    expect(update.context.vars.warm_call_outcome).toBe("lead_no_answer");
    expect(update.context.vars.warm_call_outcome_continue).toBe("yes");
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
      "s_notify_owner"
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
