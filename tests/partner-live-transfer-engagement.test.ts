import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  composeIntakeLeadSms,
  extractIntakeAlertContext,
  isIntakeBusinessHeaderLine,
  partnerReferralDetails,
  INTAKE_CALLER_HUNG_UP_HEADER_WORDING,
  INTAKE_CAPTURED_HEADER_WORDING,
  INTAKE_MISSED_NO_DETAILS_HEADER_WORDING
} from "../vps/voice-bridge/src/intake";
import {
  decidePartnerCapture,
  decidePartnerRingCompletion,
  partnerRingExhaustedCue,
  partnerRingingDetail
} from "../vps/voice-bridge/src/partner-transfer-fast-path";
import {
  runReachLadder,
  type ReachLadderConfig,
  type ReachTelnyxDeps
} from "../vps/voice-bridge/src/reach-teammate";
import { reachOutcomeShouldApply } from "../supabase/functions/_shared/voice_reach";
import {
  buildPreCallBrief,
  canClaimArmedExpectedTransfer,
  EXPECTED_TRANSFER_MAX_WINDOW_MINUTES,
  expectedTransferAlertTextFromRunContext,
  expectedTransferArmingRunBounds,
  expectedTransferArmingRunLookup,
  expectedTransferCueFromRunContext
} from "../supabase/functions/_shared/voice_handoff";

/**
 * Unanswered partner live transfers (Dec 18-23 2026): callers hung up in
 * dead air while the reach ladder blocked Gemini, the owner alert then
 * claimed a capture that never happened (or a missed handoff that had
 * actually bridged), and the partner announcement never reached the AI
 * brief or the alert when a separate SMS cue flow armed the transfer.
 * All data here is synthetic.
 */

const BIZ = "Example Realty";
const ALERT =
  "New partner referral: Pat Example, seller in Mesa, AZ, list price $450,000, " +
  "property 123 Main St. Reply Y to connect.";

function summary(over: Record<string, unknown> = {}): string {
  return composeIntakeLeadSms({
    businessName: BIZ,
    lead: {},
    transferFromE164: "+18335550100",
    transcript: "",
    maxChars: 3000,
    ...over
  } as Parameters<typeof composeIntakeLeadSms>[0]);
}

describe("engage caller during the ring", () => {
  it("answers transfer_to_owner immediately with a keep-them-engaged detail", () => {
    const detail = partnerRingingDetail("Gabrielle");
    expect(detail).toContain("Gabrielle's phone is ringing now");
    expect(detail).toContain("NOT connected yet");
    expect(detail).toContain("ask for their name and best callback number");
    expect(detail).toContain("capture_lead");
    expect(detail).toContain("do not call transfer_to_owner again");
    expect(partnerRingingDetail()).toContain("the team's phone is ringing");
    expect(partnerRingingDetail("  ")).toContain("the team's phone is ringing");
  });

  it("allows capture_lead during the ring, not only after a failure", () => {
    expect(
      decidePartnerCapture({
        inboundForward: true,
        transferAttempted: true,
        transferFailed: false
      })
    ).toEqual({ action: "capture" });
    // Before any attempt the fast path still transfers first.
    expect(
      decidePartnerCapture({
        inboundForward: true,
        transferAttempted: false,
        transferFailed: false
      }).action
    ).toBe("transfer_first");
  });

  it("decides ring completion: exhaustion cues, stamps and unlocks booking", () => {
    expect(
      decidePartnerRingCompletion({
        ok: false,
        detail: "nobody answered script",
        machineDetected: false
      })
    ).toEqual({
      cue: true,
      stampTransferFailed: true,
      unlockBooking: true,
      armLiveLead: true
    });
  });

  it("mid-ring caller hangup is silent and stamps nothing", () => {
    expect(
      decidePartnerRingCompletion({
        ok: false,
        detail: "caller_gone",
        machineDetected: false
      })
    ).toEqual({
      cue: false,
      stampTransferFailed: false,
      unlockBooking: false,
      armLiveLead: false
    });
  });

  it("a bridged ring needs no cue (detach owns it)", () => {
    expect(decidePartnerRingCompletion({ ok: true, machineDetected: false }).cue).toBe(
      false
    );
  });

  it("gate refusals cue the model but stamp nothing and keep booking locked", () => {
    expect(
      decidePartnerRingCompletion({
        ok: false,
        detail: "lead not live script",
        skipLiveLead: true,
        machineDetected: false
      })
    ).toEqual({
      cue: true,
      stampTransferFailed: false,
      unlockBooking: false,
      armLiveLead: false
    });
  });

  it("a proven machine greeting gets no cue and no stamp, booking still unlocks", () => {
    expect(
      decidePartnerRingCompletion({
        ok: false,
        detail: "nobody answered script",
        machineDetected: true
      })
    ).toEqual({
      cue: false,
      stampTransferFailed: false,
      unlockBooking: true,
      armLiveLead: false
    });
  });

  it("exhaustion cue carries only a flagged speakable script, never raw detail", () => {
    const script =
      "Gabrielle could not pick up right now; finish collecting their name " +
      "and callback number, then offer a phone call back with Gabrielle.";
    expect(partnerRingExhaustedCue(script, true)).toBe(
      `[Coordinator, speak aloud now] ${script}`
    );
    const fallback = partnerRingExhaustedCue("transfer not configured");
    expect(fallback).not.toContain("transfer not configured");
    expect(fallback).toContain("could not pick up");
    expect(fallback).toContain("capture_lead");
    // A thrown execute error is routinely longer than any script: length
    // alone must never make internal text speakable to the caller.
    const thrown =
      "transfer error: fetch failed connecting to the telephony provider " +
      "after three retries with socket hang up ECONNRESET";
    const thrownCue = partnerRingExhaustedCue(thrown);
    expect(thrownCue).not.toContain("transfer error");
    expect(thrownCue).not.toContain("ECONNRESET");
    expect(thrownCue).toContain("could not pick up");
    // Even flagged, an empty detail falls back to the honest script.
    expect(partnerRingExhaustedCue("   ", true)).toContain("could not pick up");
  });

  it("bridge answers the tool before the ladder runs, only on inbound forward", () => {
    const src = readFileSync(
      join(process.cwd(), "vps/voice-bridge/src/gemini-telnyx-bridge.ts"),
      "utf8"
    );
    const engage = src.indexOf("const engageDuringRing = intakeInboundForward;");
    const immediate = src.indexOf("detail: partnerRingingDetail(");
    const execute = src.indexOf("result = await opts.transfer!.execute(");
    expect(engage).toBeGreaterThan(-1);
    expect(immediate).toBeGreaterThan(engage);
    expect(execute).toBeGreaterThan(immediate);
    expect(src).toContain("result.speakableDetail === true");
  });
});

describe("caller_gone reach stamp", () => {
  it("precedence: caller_gone beats a landed no_answer, never an answer", () => {
    expect(
      reachOutcomeShouldApply(
        { attempt: 0, status: "no_answer" },
        { attempt: 0, status: "caller_gone" }
      )
    ).toBe(true);
    expect(
      reachOutcomeShouldApply(
        { attempt: 0, status: "caller_gone" },
        { attempt: 0, status: "no_answer" }
      )
    ).toBe(false);
    expect(
      reachOutcomeShouldApply(
        { attempt: 0, status: "answered" },
        { attempt: 0, status: "caller_gone" }
      )
    ).toBe(false);
    expect(
      reachOutcomeShouldApply(
        { attempt: 0, status: "answered" },
        { attempt: 0, status: "no_answer" }
      )
    ).toBe(false);
    expect(
      reachOutcomeShouldApply(
        { attempt: 0, status: "caller_gone" },
        { attempt: 1, status: "no_answer" }
      )
    ).toBe(true);
    expect(
      reachOutcomeShouldApply(
        { attempt: 1, status: "caller_gone" },
        { attempt: 0, status: "answered" }
      )
    ).toBe(false);
  });

  const CONFIG: ReachLadderConfig = {
    targets: [{ name: "Gabrielle", e164: "+16025550121" }],
    ringSeconds: 5,
    preSmsBody: "Seller on the line now. Pick up!",
    connectionId: "conn-1",
    fromE164: "+16232633832"
  };

  function ladderHarness(contexts: Array<Record<string, unknown>>) {
    let i = 0;
    const events: string[] = [];
    const supabase = {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => {
              const context = contexts[Math.min(i, contexts.length - 1)];
              i += 1;
              return { data: { context }, error: null };
            }
          })
        })
      }),
      rpc: async (fn: string, args: Record<string, unknown>) => {
        events.push(`rpc:${fn}:${String(args.p_status ?? "")}`);
        return { data: true, error: null };
      }
    };
    const telnyx: ReachTelnyxDeps = {
      dial: async () => ({ ok: true, status: 200, callControlId: "b-leg-1" }),
      bridge: async () => ({ ok: true, status: 200 }),
      hangup: async (leg) => {
        events.push(`hangup:${leg}`);
        return { ok: true, status: 200 };
      },
      sendPreSms: async () => undefined
    };
    return { supabase, telnyx, events };
  }

  it("mid-ring caller hangup stamps caller_gone before cancelling the B leg", async () => {
    const { supabase, telnyx, events } = ladderHarness([{}]);
    const controller = new AbortController();
    const result = await runReachLadder(
      supabase as unknown as Parameters<typeof runReachLadder>[0],
      telnyx,
      {
        businessId: "biz-1",
        aLegCallControlId: "a-leg-1",
        config: CONFIG,
        signal: controller.signal,
        poll: {
          pollMs: 1,
          graceMs: 0,
          sleep: async () => {
            controller.abort();
          }
        }
      }
    );
    expect(result).toEqual({ ok: false, detail: "caller_gone" });
    expect(events).toEqual([
      "rpc:record_reach_outcome:caller_gone",
      "hangup:b-leg-1"
    ]);
  });

  it("a genuine ring-out stays nobody_answered with no caller_gone stamp", async () => {
    const { supabase, telnyx, events } = ladderHarness([
      { reach: { attempt: 0, status: "no_answer", b_leg: "b-leg-1" } }
    ]);
    const result = await runReachLadder(
      supabase as unknown as Parameters<typeof runReachLadder>[0],
      telnyx,
      {
        businessId: "biz-1",
        aLegCallControlId: "a-leg-1",
        config: CONFIG,
        poll: { pollMs: 1, graceMs: 0, sleep: async () => undefined }
      }
    );
    expect(result).toEqual({ ok: false, detail: "nobody_answered" });
    expect(events).toEqual(["hangup:b-leg-1"]);
  });
});

describe("honest owner alerts", () => {
  it("empty capture after a failed transfer says no details were captured", () => {
    const text = summary({ transferFailed: true, callerTurns: 2 });
    expect(text.split("\n")[0]).toBe(
      `${BIZ}: ${INTAKE_MISSED_NO_DETAILS_HEADER_WORDING}`
    );
    expect(text).not.toContain("so I captured this");
  });

  it("empty capture with no failed transfer says the caller hung up", () => {
    const text = summary({});
    expect(text.split("\n")[0]).toBe(
      `${BIZ}: ${INTAKE_CALLER_HUNG_UP_HEADER_WORDING}`
    );
    expect(text).not.toContain("so I captured this");
  });

  it("blank fields are not a capture", () => {
    const text = summary({ lead: { name: "  ", phone: "" }, transferFailed: true });
    expect(text).toContain(INTAKE_MISSED_NO_DETAILS_HEADER_WORDING);
  });

  it("captured header only with a field or a booked callback", () => {
    expect(summary({ lead: { name: "Pat Example" } })).toContain(
      INTAKE_CAPTURED_HEADER_WORDING
    );
    expect(summary({ lead: { callback_phone: "+16025550199" } })).toContain(
      INTAKE_CAPTURED_HEADER_WORDING
    );
    expect(
      summary({ callbackBooking: { startLocal: "Fri, Dec 26 at 10:00 AM" } })
    ).toContain(INTAKE_CAPTURED_HEADER_WORDING);
    expect(summary({ callbackBooking: { startLocal: "  " } })).toContain(
      INTAKE_CALLER_HUNG_UP_HEADER_WORDING
    );
  });

  it("new headers are recognized business header lines", () => {
    expect(
      isIntakeBusinessHeaderLine(`${BIZ}: ${INTAKE_MISSED_NO_DETAILS_HEADER_WORDING}`)
    ).toBe(true);
    expect(
      isIntakeBusinessHeaderLine(`${BIZ}: ${INTAKE_CALLER_HUNG_UP_HEADER_WORDING}`)
    ).toBe(true);
    expect(isIntakeBusinessHeaderLine(`${BIZ}: ${INTAKE_CAPTURED_HEADER_WORDING}`)).toBe(
      true
    );
    expect(isIntakeBusinessHeaderLine("Referral details: something")).toBe(false);
  });

  it("bridged stamps suppress the missed-handoff summary", () => {
    expect(extractIntakeAlertContext({ reach_bridged: { attempt: 0 } }).transferBridged).toBe(true);
    // reach.status "answered" only means the B leg picked up (voicemail
    // included) before AMD clearance and any bridge: not a bridge, so the
    // intake SMS must not be suppressed on it alone.
    expect(
      extractIntakeAlertContext({ reach: { attempt: 0, status: "answered" } })
        .transferBridged
    ).toBe(false);
    expect(extractIntakeAlertContext({ transfer_initiated: true }).transferBridged).toBe(true);
    expect(extractIntakeAlertContext({ reach_bridged: null }).transferBridged).toBe(false);
    expect(
      extractIntakeAlertContext({ reach: { attempt: 0, status: "caller_gone" } })
        .transferBridged
    ).toBe(false);
    const src = readFileSync(
      join(process.cwd(), "vps/voice-bridge/src/index.ts"),
      "utf8"
    );
    expect(src).toContain(
      'const bridgedInbound = callDirection === "inbound" && alertCtx.transferBridged;'
    );
    expect(src).toContain("geminiGetLead && !bridgedInbound");
  });
});

describe("partner announcement details", () => {
  it("strips the pre-call brief wrapper, round-tripping buildPreCallBrief", () => {
    expect(partnerReferralDetails(buildPreCallBrief(ALERT))).toBe(ALERT);
    expect(partnerReferralDetails("Authored model instructions.")).toBeNull();
    expect(partnerReferralDetails("")).toBeNull();
    expect(partnerReferralDetails(undefined)).toBeNull();
    expect(partnerReferralDetails(null)).toBeNull();
  });

  it("renders clean Referral details even on an empty capture", () => {
    const text = summary({
      transferFailed: true,
      callerTurns: 1,
      flowContextNote: buildPreCallBrief(ALERT)
    });
    expect(text).toContain(INTAKE_MISSED_NO_DETAILS_HEADER_WORDING);
    expect(text).toContain(`Referral details: ${ALERT}`);
    expect(text).not.toContain("verbatim");
    expect(text).not.toContain("never ask for it");
    expect(text).not.toContain("Call briefing:");
  });

  it("renders referral details alongside a capture too", () => {
    const text = summary({
      lead: { name: "Pat Example", phone: "+16025550199" },
      flowContextNote: buildPreCallBrief(ALERT)
    });
    expect(text).toContain(INTAKE_CAPTURED_HEADER_WORDING);
    expect(text).toContain(`Referral details: ${ALERT}`);
  });

  it("never renders an unwrapped authored note inbound", () => {
    const text = summary({ flowContextNote: "Model-only: ask about the roof age." });
    expect(text).not.toContain("roof age");
    expect(text).not.toContain("Referral details:");
  });

  it("outbound keeps Call briefing and gains no Referral details line", () => {
    const text = summary({
      callDirection: "outbound",
      leadE164: "+16025550199",
      flowContextNote: buildPreCallBrief(ALERT)
    });
    expect(text).toContain("Call briefing:");
    expect(text).not.toContain("Referral details:");
  });

  it("reads the triggering SMS text off the arming flow run", () => {
    expect(
      expectedTransferAlertTextFromRunContext({
        trigger: { windowText: ALERT, messageText: "Y" }
      })
    ).toBe(ALERT);
    expect(
      expectedTransferAlertTextFromRunContext({
        trigger: { windowText: "  ", messageText: ALERT }
      })
    ).toBe(ALERT);
    expect(expectedTransferAlertTextFromRunContext({ trigger: {} })).toBe("");
    expect(expectedTransferAlertTextFromRunContext(null)).toBe("");
    expect(expectedTransferAlertTextFromRunContext("nope")).toBe("");
  });

  it("reads the cue SMS sender off the arming flow run", () => {
    expect(
      expectedTransferCueFromRunContext({ trigger: { from: "+18335550100" } })
    ).toBe("+18335550100");
    expect(expectedTransferCueFromRunContext({ trigger: { from: "  " } })).toBe("");
    expect(expectedTransferCueFromRunContext({ trigger: {} })).toBe("");
    expect(expectedTransferCueFromRunContext(null)).toBe("");
    expect(expectedTransferCueFromRunContext("nope")).toBe("");
  });

  it("armed window: partner contexts claim, ordinary matched flows need a binding", () => {
    const ordinary = {
      ai_takeover: { notify_e164: "+16025550111", answer_first: true },
      steps: [{ to_e164: "+16025550122", ring_secs: 20 }]
    };
    // Partner-eligible contexts claim outright, no binding needed.
    expect(
      canClaimArmedExpectedTransfer(
        {
          ai_takeover: {
            notify_e164: "+16025550111",
            answer_first: true,
            partner_live_transfer: true
          },
          steps: []
        },
        { callerE164: "+18335550100" }
      )
    ).toBe(true);
    expect(
      canClaimArmedExpectedTransfer(
        {
          ai_takeover: {
            notify_e164: "+16025550111",
            answer_first: true,
            brief_sms_contains: "Partner Referral"
          },
          steps: []
        },
        {}
      )
    ).toBe(true);
    // The matched-call case the fallback exists for: an ordinary
    // fromE164 answerFirst flow, and the caller is the line that sent
    // the cue SMS that armed the window.
    expect(
      canClaimArmedExpectedTransfer(ordinary, {
        callerE164: "+18335550100",
        cueFromE164: "8335550100",
        windowToE164: "+16025550199"
      })
    ).toBe(true);
    // Or the window was armed to bridge to one of this flow's humans
    // (ring step, summary recipient, or copy recipient).
    expect(
      canClaimArmedExpectedTransfer(ordinary, {
        callerE164: "+18335550100",
        cueFromE164: "+18335550177",
        windowToE164: "+1 (602) 555-0122"
      })
    ).toBe(true);
    expect(
      canClaimArmedExpectedTransfer(ordinary, { windowToE164: "+16025550111" })
    ).toBe(true);
    expect(
      canClaimArmedExpectedTransfer(
        {
          ai_takeover: {
            notify_e164: "+16025550111",
            also_notify_e164: "+16025550133",
            answer_first: true
          },
          steps: []
        },
        { windowToE164: "+16025550133" }
      )
    ).toBe(true);
    // An unrelated AI-first flow (different caller, different humans)
    // must not steal the window: no brief, no stamp, no consume.
    expect(
      canClaimArmedExpectedTransfer(ordinary, {
        callerE164: "+18335550100",
        cueFromE164: "+18335550177",
        windowToE164: "+16025550199"
      })
    ).toBe(false);
    // A reach ladder filtered down to empty targets is not a partner
    // signal and binds nobody; the notify recipient still binds.
    expect(
      canClaimArmedExpectedTransfer(
        {
          ...ordinary,
          reach_targets: { targets: [{ name: "Nobody", e164: " " }] }
        },
        { windowToE164: "+16025550111" }
      )
    ).toBe(true);
    // No binding data at all is not a claim, and neither is no takeover.
    expect(canClaimArmedExpectedTransfer(ordinary, {})).toBe(false);
    expect(
      canClaimArmedExpectedTransfer(
        { ai_takeover: null, steps: [] },
        { callerE164: "+18335550100", cueFromE164: "+18335550100" }
      )
    ).toBe(false);
    expect(canClaimArmedExpectedTransfer(null, {})).toBe(false);
    // A stored/legacy context with no steps array at all still binds
    // through its summary recipient, and binds nobody else.
    const noSteps = {
      ai_takeover: { notify_e164: "+16025550111", answer_first: true }
    } as unknown as Parameters<typeof canClaimArmedExpectedTransfer>[0];
    expect(
      canClaimArmedExpectedTransfer(noSteps, { windowToE164: "+16025550111" })
    ).toBe(true);
    expect(
      canClaimArmedExpectedTransfer(noSteps, { windowToE164: "+16025550122" })
    ).toBe(false);
  });

  it("armed window claim uses the pre-filter humans, not the roster-filtered ones", () => {
    // The armed human (+16025550122) is off, so filterHandoffContext
    // stripped her ring step and rewrote the summary recipient. The
    // filtered context alone cannot claim; the authored pre-filter
    // context (what the inbound handler now passes as claimCtx) can,
    // so the AI-first call still gets its announcement while routing
    // keeps the filtered context.
    const authored = {
      ai_takeover: { notify_e164: "+16025550122", answer_first: true },
      steps: [{ to_e164: "+16025550122", ring_secs: 20 }]
    };
    const filtered = {
      ai_takeover: { notify_e164: "+16025550111", answer_first: true },
      steps: []
    };
    const binding = {
      callerE164: "+18335550100",
      cueFromE164: "+18335550177",
      windowToE164: "+16025550122"
    };
    expect(canClaimArmedExpectedTransfer(filtered, binding)).toBe(false);
    expect(canClaimArmedExpectedTransfer(authored, binding)).toBe(true);
  });

  it("arming-run lookup prefers the exact run id, then armed_at bounds, then none", () => {
    const armedAt = "2026-12-24T20:00:00.000Z";
    // Exact: the window names the run whose arm step wrote it. A
    // delayed older run armed while a newer run of the same flow
    // exists, so any newest-before-arm guess would read the newer
    // run's announcement and cue sender; the id cannot.
    expect(
      expectedTransferArmingRunLookup({
        armed_by_run_id: " run-older ",
        armed_by_flow_id: "flow-1",
        armed_at: armedAt
      })
    ).toEqual({ kind: "exact", runId: "run-older" });
    // Bounded: run pruned (FK set the id null) but armed_at stamped.
    expect(
      expectedTransferArmingRunLookup({
        armed_by_run_id: null,
        armed_by_flow_id: " flow-1 ",
        armed_at: armedAt
      })
    ).toEqual({ kind: "bounded", flowId: "flow-1" });
    // None: armed before the columns existed. No run guess (the SMS
    // fallback supplies the announcement); an unparseable armed_at or
    // a missing flow id is likewise no guess, never a throw.
    expect(
      expectedTransferArmingRunLookup({ armed_by_flow_id: "flow-1", armed_at: null })
    ).toEqual({ kind: "none" });
    expect(
      expectedTransferArmingRunLookup({ armed_by_flow_id: "flow-1", armed_at: "nope" })
    ).toEqual({ kind: "none" });
    expect(expectedTransferArmingRunLookup({ armed_at: armedAt })).toEqual({
      kind: "none"
    });
    expect(
      expectedTransferArmingRunLookup({ armed_by_run_id: "  ", armed_by_flow_id: 42 })
    ).toEqual({ kind: "none" });
    expect(expectedTransferArmingRunLookup(null)).toEqual({ kind: "none" });
    expect(expectedTransferArmingRunLookup(undefined)).toEqual({ kind: "none" });
  });

  it("arming-run bounds cover the full window TTL and cap at armed_at, never updated_at", () => {
    expect(EXPECTED_TRANSFER_MAX_WINDOW_MINUTES).toBe(120);
    // Armed 90 minutes ago for the max 120: the arming run (created
    // just before the arm step) is far outside the 30-minute needle
    // lookback, and a newer run of the same flow exists. Bounds must
    // include the arming run and exclude anything created after the
    // arm instant.
    const armedAt = "2026-12-24T20:00:00.000Z";
    const bounds = expectedTransferArmingRunBounds(
      { armed_at: armedAt, expires_at: "2026-12-24T22:00:00.000Z" },
      Date.parse("2026-12-24T21:30:00.000Z")
    );
    expect(bounds.untilIso).toBe(armedAt);
    expect(bounds.sinceIso).toBe("2026-12-24T18:00:00.000Z");
    expect(bounds.sinceIso <= "2026-12-24T19:59:00.000Z").toBe(true);
    expect(bounds.untilIso < "2026-12-24T21:00:00.000Z").toBe(true);
    // A failed direct transfer released the window back to unconsumed
    // at 21:00, advancing updated_at. The bound must stay at the arm
    // instant: updated_at is not read, so runs created after arming
    // (21:00) stay excluded even though the window re-opened.
    const reopened = expectedTransferArmingRunBounds(
      {
        armed_at: armedAt,
        expires_at: "2026-12-24T22:00:00.000Z",
        // Not part of the helper's input shape; present on the row.
        ...({ updated_at: "2026-12-24T21:00:00.000Z" } as Record<string, unknown>)
      },
      Date.parse("2026-12-24T21:30:00.000Z")
    );
    expect(reopened.untilIso).toBe(armedAt);
    // Missing/unparseable armed_at degrades to the expiry; no usable
    // stamp at all degrades to now. Never throws.
    expect(
      expectedTransferArmingRunBounds(
        { armed_at: "nope", expires_at: "2026-12-24T22:00:00.000Z" },
        0
      )
    ).toEqual({
      sinceIso: "2026-12-24T20:00:00.000Z",
      untilIso: "2026-12-24T22:00:00.000Z"
    });
    expect(expectedTransferArmingRunBounds({ armed_at: 42 }, Date.parse(armedAt))).toEqual(
      { sinceIso: "2026-12-24T18:00:00.000Z", untilIso: armedAt }
    );
    expect(expectedTransferArmingRunBounds(null, Date.parse(armedAt))).toEqual({
      sinceIso: "2026-12-24T18:00:00.000Z",
      untilIso: armedAt
    });
  });

  it("inbound brief: needle first, then armed expected transfer, then consume", () => {
    const src = readFileSync(
      join(process.cwd(), "supabase/functions/telnyx-voice-inbound/index.ts"),
      "utf8"
    );
    const brief = src.slice(src.indexOf("const withPreCallBrief"));
    const needleAt = brief.indexOf("if (needle)");
    const authoredAt = brief.indexOf("if ((ai.context_note ?? \"\").trim()) return ctx;");
    const windowAt = brief.indexOf('.from("voice_expected_transfers")');
    const runAt = brief.indexOf('.from("ai_flow_runs")');
    // Eligibility is decided from the window + arming run binding, so
    // the gate sits after those reads but before the SMS fallback and
    // the consume: a non-claimant earns no brief and burns no window,
    // while an ordinary matched partner flow can still claim.
    // Claim predicate runs on the PRE-FILTER context: roster
    // filtering may have stripped the armed human from ctx, and the
    // announcement must not be lost with her.
    const gateAt = brief.indexOf("!canClaimArmedExpectedTransfer(claimCtx, {");
    const smsFallbackAt = brief.indexOf("expected-transfer sms read failed");
    const consumeAt = brief.indexOf("consumed_call_control_id: callControlId");
    expect(needleAt).toBeGreaterThan(-1);
    expect(authoredAt).toBeGreaterThan(needleAt);
    expect(windowAt).toBeGreaterThan(authoredAt);
    expect(runAt).toBeGreaterThan(windowAt);
    expect(gateAt).toBeGreaterThan(runAt);
    expect(smsFallbackAt).toBeGreaterThan(gateAt);
    expect(consumeAt).toBeGreaterThan(gateAt);
    expect(brief).toContain('.is("consumed_at", null)');
    expect(brief).toContain('.gt("expires_at", nowIso)');
    expect(brief).toContain("expectedTransferAlertTextFromRunContext(");
    expect(brief).toContain("expectedTransferCueFromRunContext(");
    expect(brief).toContain("buildPreCallBrief(alertText)");
    // Arming-run read: exact by armed_by_run_id when the window names
    // its run (a delayed older run armed while a newer run exists;
    // newest-before-arm would read the wrong announcement). The
    // bounded guess (pruned run) is bound to the window horizon
    // (armed_at minus max TTL, capped at armed_at), never the
    // 30-minute needle cutoff and never updated_at, which a release
    // of a failed direct transfer advances past post-arm runs.
    const lookupAt = brief.indexOf("expectedTransferArmingRunLookup(");
    expect(lookupAt).toBeGreaterThan(windowAt);
    expect(lookupAt).toBeLessThan(runAt);
    const boundsAt = brief.indexOf("expectedTransferArmingRunBounds(");
    expect(boundsAt).toBeGreaterThan(runAt);
    expect(boundsAt).toBeLessThan(gateAt);
    const runQuery = brief.slice(lookupAt, gateAt);
    expect(runQuery).toContain('.eq("id", runLookup.runId)');
    expect(runQuery).toContain('.gte("created_at", runBounds.sinceIso)');
    expect(runQuery).toContain('.lte("created_at", runBounds.untilIso)');
    expect(runQuery).not.toContain('.gte("created_at", cutoffIso)');
    expect(runQuery).not.toContain("updated_at?: unknown");
    expect(brief).toContain(
      '.select("armed_by_flow_id, armed_by_run_id, armed_at, expires_at, to_e164")'
    );
    // Both chain entry points hand the brief their pre-filter
    // context as the claim identity.
    expect(src).toContain("await withPreCallBrief(ctx, claimCtx)");
    expect(src).toContain("await runHandoffChain(ctx, plan.context)");
    expect(src).toContain("await runHandoffChain(ctx, built)");
  });
});
