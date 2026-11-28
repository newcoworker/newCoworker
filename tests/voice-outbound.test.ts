import { describe, expect, it } from "vitest";
import {
  classifyTelnyxDialFailure,
  ingestTelnyxDialError,
  NUMBER_NOT_REACHABLE_ERROR,
  originateAttemptRetryable,
  composeRingoutOwnerSms,
  encodeOutboundClientState,
  buildPlaceCallOriginatePayload,
  clipNoAnswerSummaryNote,
  NO_ANSWER_SUMMARY_NOTE_MAX,
  outboundSessionContext,
  parseOutboundClientState,
  parsePlaceCallPayload,
  readRingoutOwnerContext,
  resolveOutboundCallPlan,
  ringoutOwnerSmsApplies
} from "../supabase/functions/_shared/voice_outbound";
import { NO_ANSWER_SUMMARY_NOTE_MAX as BRIDGE_NOTE_MAX } from "../vps/voice-bridge/src/intake";
import { parseHandoffClientState } from "../supabase/functions/_shared/voice_handoff";
import type { AiFlowDefinition } from "../supabase/functions/_shared/ai_flows/types";

const BIZ = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const SESS = "11111111-2222-3333-4444-555555555555";

function outboundDef(
  step: Partial<Extract<AiFlowDefinition["steps"][number], { type: "outbound_call" }>> = {}
): AiFlowDefinition {
  return {
    version: 1,
    trigger: { channel: "voice", direction: "outbound" },
    steps: [{ id: "c", type: "outbound_call", notifyE164: "+16025550104", ...step }]
  } as AiFlowDefinition;
}

describe("outbound client_state", () => {
  it("round-trips plain text", () => {
    const cs = encodeOutboundClientState(BIZ, SESS);
    expect(cs).toBe(`vob:${BIZ}:${SESS}`);
    expect(parseOutboundClientState(cs)).toEqual({ businessId: BIZ, sessionId: SESS });
  });

  it("decodes a base64-encoded state (how Telnyx echoes it)", () => {
    const cs = encodeOutboundClientState(BIZ, SESS);
    const b64 = btoa(cs);
    expect(parseOutboundClientState(b64)).toEqual({ businessId: BIZ, sessionId: SESS });
  });

  it("returns null for empty / non-outbound / malformed states", () => {
    expect(parseOutboundClientState(undefined)).toBeNull();
    expect(parseOutboundClientState("")).toBeNull();
    expect(parseOutboundClientState("hl:abc:0")).toBeNull();
    expect(parseOutboundClientState("vob:onlyone")).toBeNull();
    expect(parseOutboundClientState("vob::")).toBeNull();
  });

  it("a handoff parser ignores an outbound state and vice versa", () => {
    const vob = encodeOutboundClientState(BIZ, SESS);
    // Critical for settlement parity: call-end must NOT treat an outbound leg as
    // a handoff leg (that would short-circuit before settlement).
    expect(parseHandoffClientState(vob)).toBeNull();
    expect(parseHandoffClientState(btoa(vob))).toBeNull();
    expect(parseOutboundClientState("hl:abc:0")).toBeNull();
  });
});

describe("resolveOutboundCallPlan", () => {
  it("reads the outbound_call step config", () => {
    const plan = resolveOutboundCallPlan(
      outboundDef({
        toE164: "+16025550105",
        persona: "Pat's assistant",
        captureFields: ["name", "timeline"]
      })
    );
    expect(plan).toEqual({
      toE164: "+16025550105",
      notifyE164: "+16025550104",
      persona: "Pat's assistant",
      captureFields: ["name", "timeline"]
    });
  });

  it("defaults optional fields and a missing toE164 to null/empty", () => {
    const plan = resolveOutboundCallPlan(outboundDef());
    expect(plan).toEqual({
      toE164: "",
      notifyE164: "+16025550104",
      persona: null,
      captureFields: null
    });
  });

  it("returns null when notifyE164 is blank", () => {
    expect(resolveOutboundCallPlan(outboundDef({ notifyE164: "  " }))).toBeNull();
  });

  it("returns null when notifyE164 is not a string (defensive)", () => {
    expect(resolveOutboundCallPlan(outboundDef({ notifyE164: 16026951142 as never }))).toBeNull();
  });

  it("returns null for an inbound voice flow", () => {
    const inbound = {
      version: 1,
      trigger: { channel: "voice", fromE164: "+16025550107" },
      steps: [{ id: "r", type: "ring_handoff", toE164: "+16025550101" }]
    } as AiFlowDefinition;
    expect(resolveOutboundCallPlan(inbound)).toBeNull();
  });

  it("returns null for a non-voice flow", () => {
    const sms = {
      version: 1,
      trigger: { channel: "sms", correlationWindowMinutes: 10, conditions: [] },
      steps: []
    } as unknown as AiFlowDefinition;
    expect(resolveOutboundCallPlan(sms)).toBeNull();
  });

  it("treats a non-array steps payload as empty (returns null)", () => {
    const malformed = {
      version: 1,
      trigger: { channel: "voice", direction: "outbound" },
      steps: undefined
    } as unknown as AiFlowDefinition;
    expect(resolveOutboundCallPlan(malformed)).toBeNull();
  });
});

describe("outboundSessionContext", () => {
  it("includes persona + capture_fields when present", () => {
    const ctx = outboundSessionContext({
      toE164: "+16025550105",
      notifyE164: "+16025550104",
      persona: "Pat's assistant",
      captureFields: ["name", "timeline"]
    });
    expect(ctx).toEqual({
      outbound: true,
      ai_takeover: {
        notify_e164: "+16025550104",
        persona: "Pat's assistant",
        capture_fields: ["name", "timeline"]
      }
    });
  });

  it("omits persona + capture_fields when null/empty (bridge uses defaults)", () => {
    const ctx = outboundSessionContext({
      toE164: "",
      notifyE164: "+16025550104",
      persona: null,
      captureFields: null
    });
    expect(ctx).toEqual({ outbound: true, ai_takeover: { notify_e164: "+16025550104" } });
    expect(ctx.ai_takeover).not.toHaveProperty("persona");
    expect(ctx.ai_takeover).not.toHaveProperty("capture_fields");
  });

  it("omits capture_fields for an empty array", () => {
    const ctx = outboundSessionContext({
      toE164: "",
      notifyE164: "+16025550104",
      persona: null,
      captureFields: []
    });
    expect(ctx.ai_takeover).not.toHaveProperty("capture_fields");
  });

  it("carries a place_ai_call transfer config + parked-run link into the session", () => {
    const ctx = outboundSessionContext({
      toE164: "+16025550105",
      notifyE164: "+16025550104",
      persona: "Pat's assistant",
      contextNote: "Their name: Pat Example.",
      captureFields: null,
      transfer: {
        toE164: "+16025550101",
        preSmsBody: "LIVE TRANSFER incoming, pick up!",
        agentName: "Sam Rivera"
      },
      flowRun: { runId: "run-1", saveAs: "call_outcome", marker: "__called_c1", stepIndex: 4 }
    });
    expect(ctx.ai_takeover.context_note).toBe("Their name: Pat Example.");
    expect(ctx.transfer).toEqual({
      to_e164: "+16025550101",
      pre_sms_body: "LIVE TRANSFER incoming, pick up!",
      agent_name: "Sam Rivera"
    });
    expect(ctx.flow_run).toEqual({
      run_id: "run-1",
      save_as: "call_outcome",
      marker: "__called_c1",
      step_index: 4
    });
  });

  it("a bare transfer target omits the optional pre-alert/name keys", () => {
    const ctx = outboundSessionContext({
      toE164: "+16025550105",
      notifyE164: "+16025550104",
      persona: null,
      captureFields: null,
      transfer: { toE164: "+16025550101" }
    });
    expect(ctx.transfer).toEqual({ to_e164: "+16025550101" });
    expect(ctx).not.toHaveProperty("flow_run");
  });

  it("stamps the assigned-agent copy onto also_notify_e164, and omits it when unset", () => {
    // The bridge already appends also_notify_e164 to the summary recipients
    // (deduped against notify_e164), so carrying the resolved copy number
    // here is the whole bridge side of the option.
    const ctx = outboundSessionContext({
      toE164: "+16025550105",
      notifyE164: "+16025550104",
      persona: null,
      captureFields: null,
      copyNotifyE164: "+16025550101"
    });
    expect(ctx.ai_takeover.also_notify_e164).toBe("+16025550101");
    const without = outboundSessionContext({
      toE164: "+16025550105",
      notifyE164: "+16025550104",
      persona: null,
      captureFields: null
    });
    expect(without.ai_takeover).not.toHaveProperty("also_notify_e164");
  });
});

describe("parsePlaceCallPayload", () => {
  const BASE = { toE164: "+16025550106", notifyE164: "+16025550104" };

  it("parses a full payload", () => {
    const plan = parsePlaceCallPayload({
      ...BASE,
      persona: "Hi, Pat's office!",
      contextNote: "Their name: Pat Example.",
      captureFields: ["best time", " ", 7],
      transfer: {
        toE164: "+16025550101",
        preSmsBody: "pick up!",
        agentName: "Sam Rivera"
      },
      flowRun: { runId: "run-1", saveAs: "call_outcome", marker: "__called_c1", stepIndex: 4 }
    });
    expect(plan).toEqual({
      toE164: "+16025550106",
      notifyE164: "+16025550104",
      persona: "Hi, Pat's office!",
      contextNote: "Their name: Pat Example.",
      captureFields: ["best time"],
      transfer: { toE164: "+16025550101", preSmsBody: "pick up!", agentName: "Sam Rivera" },
      flowRun: { runId: "run-1", saveAs: "call_outcome", marker: "__called_c1", stepIndex: 4 }
    });
  });

  it("drops a blank contextNote", () => {
    expect(parsePlaceCallPayload({ ...BASE, contextNote: "  " })).not.toHaveProperty(
      "contextNote"
    );
  });

  // The voicemail message crosses the worker/originate boundary as JSON, so
  // the parser is the last place a blank one can be caught before it reaches
  // the session and gets spoken at a stranger's recording.
  it("carries a trimmed voicemail script, and drops a blank one", () => {
    expect(
      parsePlaceCallPayload({ ...BASE, voicemailScript: "  Hi, Pat's office.  " })
    ).toMatchObject({ voicemailScript: "Hi, Pat's office." });
    expect(parsePlaceCallPayload({ ...BASE, voicemailScript: "   " })).not.toHaveProperty(
      "voicemailScript"
    );
    expect(parsePlaceCallPayload(BASE)).not.toHaveProperty("voicemailScript");
  });

  it("carries a trimmed no-answer summary note, clips past 200, and drops a blank one", () => {
    expect(parsePlaceCallPayload({ ...BASE, noAnswerSummaryNote: "  and sent text  " })).toMatchObject(
      { noAnswerSummaryNote: "and sent text" }
    );
    expect(
      parsePlaceCallPayload({ ...BASE, noAnswerSummaryNote: "a".repeat(250) })?.noAnswerSummaryNote
    ).toBe("a".repeat(200));
    expect(parsePlaceCallPayload({ ...BASE, noAnswerSummaryNote: "   " })).not.toHaveProperty(
      "noAnswerSummaryNote"
    );
    expect(parsePlaceCallPayload(BASE)).not.toHaveProperty("noAnswerSummaryNote");
  });

  it("carries a trimmed assigned-agent copy number, and drops a blank or non-string one", () => {
    expect(
      parsePlaceCallPayload({ ...BASE, copyNotifyE164: "  +16025550101  " })
    ).toMatchObject({ copyNotifyE164: "+16025550101" });
    expect(parsePlaceCallPayload({ ...BASE, copyNotifyE164: "   " })).not.toHaveProperty(
      "copyNotifyE164"
    );
    expect(parsePlaceCallPayload({ ...BASE, copyNotifyE164: 16025245719 })).not.toHaveProperty(
      "copyNotifyE164"
    );
    expect(parsePlaceCallPayload(BASE)).not.toHaveProperty("copyNotifyE164");
  });

  it("parses a minimal payload (no persona/captureFields/transfer/flowRun)", () => {
    expect(parsePlaceCallPayload(BASE)).toEqual({
      toE164: "+16025550106",
      notifyE164: "+16025550104",
      persona: null,
      captureFields: null
    });
  });

  it("drops a capture list that filters to empty and a transfer with only a target", () => {
    const plan = parsePlaceCallPayload({
      ...BASE,
      captureFields: ["  "],
      transfer: { toE164: "+16025550101", preSmsBody: "  ", agentName: "" }
    });
    expect(plan?.captureFields).toBeNull();
    expect(plan?.transfer).toEqual({ toE164: "+16025550101" });
  });

  it("rejects non-objects and missing callee/notify", () => {
    expect(parsePlaceCallPayload(null)).toBeNull();
    expect(parsePlaceCallPayload("x")).toBeNull();
    expect(parsePlaceCallPayload({ notifyE164: "+16025550104" })).toBeNull();
    expect(parsePlaceCallPayload({ toE164: "+16025550106" })).toBeNull();
  });

  it("rejects a transfer without a target (half-read configs must not dial)", () => {
    expect(parsePlaceCallPayload({ ...BASE, transfer: {} })).toBeNull();
    expect(parsePlaceCallPayload({ ...BASE, transfer: null })).toBeNull();
  });

  it("rejects a malformed flowRun link", () => {
    for (const flowRun of [
      null,
      {},
      { runId: "run-1", saveAs: "v", marker: "m" }, // no stepIndex
      { runId: "run-1", saveAs: "v", marker: "m", stepIndex: -1 },
      { runId: "run-1", saveAs: "v", marker: "m", stepIndex: 1.5 },
      { runId: "", saveAs: "v", marker: "m", stepIndex: 0 }
    ]) {
      expect(parsePlaceCallPayload({ ...BASE, flowRun })).toBeNull();
    }
  });
});

describe("reach ladder payload and context", () => {
  const BASE = { toE164: "+16025550106", notifyE164: "+16025550104" };
  const REACH = {
    targets: [
      { name: "Sam Rivera", e164: "+16025550101" },
      { name: "Pat Example", e164: "+16025550104" }
    ],
    ringSeconds: 20,
    preSmsBody: "Seller on the line NOW. Pick up!"
  };

  it("parses the ladder in order with ring seconds and pre-SMS", () => {
    const plan = parsePlaceCallPayload({ ...BASE, reach: REACH });
    expect(plan?.reach).toEqual(REACH);
  });

  it("parses a minimal ladder (targets only)", () => {
    const plan = parsePlaceCallPayload({
      ...BASE,
      reach: { targets: [{ name: "", e164: "+16025550101" }], preSmsBody: "  " }
    });
    expect(plan?.reach).toEqual({ targets: [{ name: "", e164: "+16025550101" }] });
  });

  it("rejects a ladder with a numberless rung: the ORDER is the feature", () => {
    expect(
      parsePlaceCallPayload({
        ...BASE,
        reach: { targets: [{ name: "Sam Rivera", e164: "+16025550101" }, { name: "Pat" }] }
      })
    ).toBeNull();
    expect(parsePlaceCallPayload({ ...BASE, reach: { targets: [] } })).toBeNull();
    expect(parsePlaceCallPayload({ ...BASE, reach: {} })).toBeNull();
  });

  it("stamps reach_targets onto the session context in snake case", () => {
    const plan = parsePlaceCallPayload({ ...BASE, reach: REACH });
    const ctx = outboundSessionContext(plan!);
    expect(ctx.reach_targets).toEqual({
      targets: REACH.targets,
      ring_seconds: 20,
      pre_sms_body: REACH.preSmsBody
    });
  });

  it("stamps a minimal ladder without ring seconds or pre-SMS keys", () => {
    const plan = parsePlaceCallPayload({
      ...BASE,
      // A rung whose name is not a string keeps its number and gets "".
      reach: { targets: [{ name: 7, e164: "+16025550101" }] }
    });
    expect(plan?.reach).toEqual({ targets: [{ name: "", e164: "+16025550101" }] });
    const ctx = outboundSessionContext(plan!);
    expect(ctx.reach_targets).toEqual({ targets: [{ name: "", e164: "+16025550101" }] });
    expect(ctx.reach_targets).not.toHaveProperty("ring_seconds");
    expect(ctx.reach_targets).not.toHaveProperty("pre_sms_body");
  });

  it("omits reach_targets entirely when the plan has no ladder", () => {
    const plan = parsePlaceCallPayload(BASE);
    expect(outboundSessionContext(plan!)).not.toHaveProperty("reach_targets");
  });
});

/**
 * The voicemail message rides the session, not the run: the AMD webhook has
 * only a call_control_id to work from, so anything it must say has to be on
 * the row it can already reach.
 */
describe("outboundSessionContext: voicemail", () => {
  const base = { toE164: "+14805551212", notifyE164: "+16025550101", persona: "Hi.", captureFields: null };

  it("carries a trimmed script when one was rendered", () => {
    const ctx = outboundSessionContext({ ...base, voicemailScript: "  Hi Pat, Pat's office.  " });
    expect(ctx.voicemail).toEqual({ script: "Hi Pat, Pat's office." });
  });

  // Absence is the off switch, and the off state is the pre-#1214 behavior:
  // hang up on the verdict rather than speak at a recording.
  it("omits the key entirely when no script was configured", () => {
    expect("voicemail" in outboundSessionContext(base)).toBe(false);
  });

  it("treats an all-whitespace script as no script", () => {
    expect("voicemail" in outboundSessionContext({ ...base, voicemailScript: "   " })).toBe(false);
  });

  it("carries the no-answer summary note beside the prompt fields, and omits it when absent", () => {
    const ctx = outboundSessionContext({ ...base, noAnswerSummaryNote: "  and sent text  " });
    expect(ctx.no_answer_summary_note).toBe("and sent text");
    // Not under ai_takeover: that object is what the bridge copies into the
    // model prompt, and this clause must not be spoken on the call.
    expect(ctx.ai_takeover).not.toHaveProperty("no_answer_summary_note");
    expect(ctx.ai_takeover).not.toHaveProperty("noAnswerSummaryNote");
    expect("no_answer_summary_note" in outboundSessionContext(base)).toBe(false);
    expect(
      "no_answer_summary_note" in
        outboundSessionContext({ ...base, noAnswerSummaryNote: "   " })
    ).toBe(false);
  });
});

describe("buildPlaceCallOriginatePayload", () => {
  const flowRun = { runId: "run-1", saveAs: "call_outcome", marker: "__called_c1", stepIndex: 2 };

  it("includes the note when the step rendered one, and posts the old shape when it did not", () => {
    const withNote = buildPlaceCallOriginatePayload({
      toE164: "+14805551212",
      persona: "Hi.",
      contextNote: "Their name: Pat.",
      voicemailScript: "Please call us back.",
      noAnswerSummaryNote: "and sent text",
      notifyE164: "+16025550101",
      flowRun
    });
    expect(withNote.noAnswerSummaryNote).toBe("and sent text");
    expect(withNote.contextNote).toBe("Their name: Pat.");
    expect(withNote.voicemailScript).toBe("Please call us back.");

    const without = buildPlaceCallOriginatePayload({
      toE164: "+14805551212",
      persona: "Hi.",
      contextNote: "",
      notifyE164: "+16025550101",
      flowRun
    });
    expect(without).not.toHaveProperty("noAnswerSummaryNote");
    expect(without).not.toHaveProperty("contextNote");
    expect(without).not.toHaveProperty("voicemailScript");
    expect(without).toEqual({
      toE164: "+14805551212",
      persona: "Hi.",
      notifyE164: "+16025550101",
      flowRun
    });
  });

  it("clips the note at the authoring max, in lockstep with the bridge", () => {
    expect(NO_ANSWER_SUMMARY_NOTE_MAX).toBe(200);
    expect(BRIDGE_NOTE_MAX).toBe(NO_ANSWER_SUMMARY_NOTE_MAX);
    expect(clipNoAnswerSummaryNote("  and sent text  ")).toBe("and sent text");
    expect(clipNoAnswerSummaryNote("a".repeat(200))).toBe("a".repeat(200));
    expect(clipNoAnswerSummaryNote("a".repeat(250))).toBe("a".repeat(200));
    expect(clipNoAnswerSummaryNote(`${"a".repeat(199)} ${"b".repeat(20)}`)).toBe("a".repeat(199));
    expect(clipNoAnswerSummaryNote("   ")).toBe("");
    expect(clipNoAnswerSummaryNote(undefined)).toBe("");
  });

  it("keeps transfer, ladder, and capture fields, and drops an empty capture list", () => {
    const full = buildPlaceCallOriginatePayload({
      toE164: "+14805551212",
      notifyE164: "+16025550101",
      captureFields: ["name"],
      transfer: { toE164: "+16025550101", preSmsBody: "pick up" },
      reach: { targets: [{ name: "Sam", e164: "+16025550100" }], ringSeconds: 20 },
      flowRun
    });
    expect(full).not.toHaveProperty("persona");
    expect(full.captureFields).toEqual(["name"]);
    expect(full.transfer).toEqual({ toE164: "+16025550101", preSmsBody: "pick up" });
    expect(full.reach?.targets).toEqual([{ name: "Sam", e164: "+16025550100" }]);
    expect(full.reach?.ringSeconds).toBe(20);

    const emptyCaps = buildPlaceCallOriginatePayload({
      toE164: "+14805551212",
      notifyE164: "+16025550101",
      captureFields: [],
      flowRun
    });
    expect(emptyCaps).not.toHaveProperty("captureFields");
    expect(emptyCaps).not.toHaveProperty("transfer");
    expect(emptyCaps).not.toHaveProperty("reach");
  });

  it("carries the assigned-agent copy number, and omits it when unset", () => {
    const withCopy = buildPlaceCallOriginatePayload({
      toE164: "+14805551212",
      notifyE164: "+16025550101",
      copyNotifyE164: "+16025550101",
      flowRun
    });
    expect(withCopy.copyNotifyE164).toBe("+16025550101");
    const without = buildPlaceCallOriginatePayload({
      toE164: "+14805551212",
      notifyE164: "+16025550101",
      flowRun
    });
    expect(without).not.toHaveProperty("copyNotifyE164");
  });
});

/**
 * classifyTelnyxDialFailure: the 2026-08-16 incident classifier. A capacity
 * rejection (HTTP 403 + channel-limit wording) must be distinguishable from
 * permanent config/auth failures, because the worker retries capacity and
 * must NOT retry the rest.
 */
describe("classifyTelnyxDialFailure", () => {
  it("classifies the documented REST channel-limit rejection as capacity", () => {
    const body = JSON.stringify({
      errors: [{ code: "90010", title: "Channel limit exceeded", detail: "You have reached the maximum number of concurrent calls." }]
    });
    expect(classifyTelnyxDialFailure(403, body)).toEqual({
      capacity: true,
      badNumber: false,
      code: "90010",
      title: "Channel limit exceeded"
    });
  });

  it("classifies the SIP-derived wording as capacity even when the body is not JSON", () => {
    const out = classifyTelnyxDialFailure(403, "403 User channel limit exceeded D1");
    expect(out.capacity).toBe(true);
    expect(out.badNumber).toBe(false);
    expect(out.code).toBeNull();
    expect(out.title).toBeNull();
  });

  it("does NOT classify an auth 403 as capacity", () => {
    const body = JSON.stringify({
      errors: [{ code: "10009", title: "Authentication failed" }]
    });
    expect(classifyTelnyxDialFailure(403, body)).toEqual({
      capacity: false,
      badNumber: false,
      code: "10009",
      title: "Authentication failed"
    });
  });

  it("requires the 403 status: channel wording on another status is not capacity", () => {
    const body = JSON.stringify({ errors: [{ code: "90010", title: "Channel limit exceeded" }] });
    expect(classifyTelnyxDialFailure(422, body).capacity).toBe(false);
    expect(classifyTelnyxDialFailure(500, body).capacity).toBe(false);
  });

  it("tolerates malformed bodies (no crash, no capacity)", () => {
    expect(classifyTelnyxDialFailure(403, "<html>gateway error</html>")).toEqual({
      capacity: false,
      badNumber: false,
      code: null,
      title: null
    });
    expect(classifyTelnyxDialFailure(403, "")).toEqual({
      capacity: false,
      badNumber: false,
      code: null,
      title: null
    });
  });

  it("handles valid JSON with no errors array (and a literal null body)", () => {
    expect(classifyTelnyxDialFailure(403, "{}")).toEqual({
      capacity: false,
      badNumber: false,
      code: null,
      title: null
    });
    expect(classifyTelnyxDialFailure(403, "null")).toEqual({
      capacity: false,
      badNumber: false,
      code: null,
      title: null
    });
  });

  it("keeps a numeric Telnyx code and ignores a blank title", () => {
    const body = JSON.stringify({ errors: [{ code: 90010, title: "  " }] });
    const out = classifyTelnyxDialFailure(403, body);
    expect(out).toEqual({
      capacity: false,
      badNumber: false,
      code: "90010",
      title: null
    });
  });

  it("ignores a code that is neither a string nor a number", () => {
    const body = JSON.stringify({ errors: [{ code: { n: 1 }, title: "" }] });
    expect(classifyTelnyxDialFailure(403, body)).toEqual({
      capacity: false,
      badNumber: false,
      code: null,
      title: null
    });
  });

  it("flags Telnyx 10010, including a numeric code, as a permanent bad number", () => {
    const body = JSON.stringify({ errors: [{ code: 10010, title: "D50" }] });
    expect(classifyTelnyxDialFailure(422, body)).toEqual({
      capacity: false,
      badNumber: true,
      code: "10010",
      title: "D50"
    });
  });
});

describe("ingestTelnyxDialError", () => {
  it("reads 10010 from a body whose first 300 characters are not valid JSON", () => {
    const detail = "x".repeat(400);
    const full = JSON.stringify({ errors: [{ detail, code: "10010", title: "No LRN" }] });
    expect(full.length).toBeGreaterThan(300);
    const snippetAlone = full.slice(0, 300);
    expect(() => JSON.parse(snippetAlone)).toThrow();
    const { failure, snippet } = ingestTelnyxDialError(422, full);
    expect(failure).toEqual({
      capacity: false,
      badNumber: true,
      code: "10010",
      title: "No LRN"
    });
    expect(snippet).toBe(snippetAlone);
    expect(snippet.length).toBe(300);
  });
});

describe("originateAttemptRetryable", () => {
  it("retries a dial that never started", () => {
    expect(originateAttemptRetryable({ dialed: false, error: "budget" })).toBe(true);
  });

  it("does not retry a 10010, a placed call, or a missing result", () => {
    expect(originateAttemptRetryable(null)).toBe(false);
    expect(originateAttemptRetryable({ dialed: true })).toBe(false);
    expect(originateAttemptRetryable({})).toBe(false);
    expect(
      originateAttemptRetryable({ dialed: false, error: NUMBER_NOT_REACHABLE_ERROR })
    ).toBe(false);
  });
});

const RING_LEAD = "+14805551212";
const RING_OWNER = "+16025550101";
const RING_PLAIN = `AI follow-up call to Pat Example (${RING_LEAD}): rang out, no answer.`;

describe("composeRingoutOwnerSms", () => {
  it("names the lead and the phone, and appends the note before the period", () => {
    expect(
      composeRingoutOwnerSms({
        leadName: "Pat Example",
        leadE164: RING_LEAD,
        noAnswerSummaryNote: "and sent text"
      })
    ).toBe(`AI follow-up call to Pat Example (${RING_LEAD}): rang out, no answer, and sent text.`);
  });

  it("strips a leading comma and a trailing period so the sentence has one of each", () => {
    expect(
      composeRingoutOwnerSms({
        leadName: "Pat Example",
        leadE164: RING_LEAD,
        noAnswerSummaryNote: ", and sent text."
      })
    ).toBe(`AI follow-up call to Pat Example (${RING_LEAD}): rang out, no answer, and sent text.`);
  });

  it("omits the clause when the note is blank, punctuation, or null", () => {
    expect(
      composeRingoutOwnerSms({
        leadName: " Pat Example ",
        leadE164: ` ${RING_LEAD} `,
        noAnswerSummaryNote: "   "
      })
    ).toBe(RING_PLAIN);
    expect(
      composeRingoutOwnerSms({
        leadName: "Pat Example",
        leadE164: RING_LEAD,
        noAnswerSummaryNote: "..."
      })
    ).toBe(RING_PLAIN);
    expect(
      composeRingoutOwnerSms({
        leadName: "Pat Example",
        leadE164: RING_LEAD,
        noAnswerSummaryNote: null
      })
    ).toBe(RING_PLAIN);
  });

  it("renders phone only, name only, or neither", () => {
    expect(composeRingoutOwnerSms({ leadE164: RING_LEAD })).toBe(
      `AI follow-up call to ${RING_LEAD}: rang out, no answer.`
    );
    expect(composeRingoutOwnerSms({ leadName: "Pat Example", leadE164: "  " })).toBe(
      "AI follow-up call to Pat Example: rang out, no answer."
    );
    expect(composeRingoutOwnerSms({})).toBe("AI follow-up call: rang out, no answer.");
  });

  it("clips a long note at 200 characters, and drops punctuation the clip lands on", () => {
    const clipped = composeRingoutOwnerSms({
      leadName: "Pat Example",
      leadE164: RING_LEAD,
      noAnswerSummaryNote: "a".repeat(250)
    });
    expect(clipped).toBe(
      `AI follow-up call to Pat Example (${RING_LEAD}): rang out, no answer, ${"a".repeat(200)}.`
    );
    const punct = composeRingoutOwnerSms({
      leadName: "Pat Example",
      leadE164: RING_LEAD,
      noAnswerSummaryNote: `${"b".repeat(199)}.${"q".repeat(20)}`
    });
    expect(punct.endsWith(`${"b".repeat(199)}.`)).toBe(true);
    expect(punct.endsWith("..")).toBe(false);
    expect(punct).not.toContain("q");
  });
});

/**
 * notifyOwner, notifyE164, and notifyRef are resolved by the worker into
 * notifyE164 before originate writes the session. The ring-out reader uses
 * that stored number, so all three recipient choices are covered by one field.
 */
describe("readRingoutOwnerContext", () => {
  it("reads the recipient and note the session writer stored", () => {
    const ctx = outboundSessionContext({
      toE164: RING_LEAD,
      notifyE164: RING_OWNER,
      persona: null,
      captureFields: null,
      noAnswerSummaryNote: "  and sent text  "
    });
    expect(readRingoutOwnerContext(ctx)).toEqual({
      notifyE164: RING_OWNER,
      copyE164: "",
      noAnswerSummaryNote: "and sent text",
      transferred: false,
      machineOrVoicemail: false
    });
  });

  it("reads the assigned-agent copy from also_notify_e164, and dedupes it against the owner", () => {
    const ctx = outboundSessionContext({
      toE164: RING_LEAD,
      notifyE164: RING_OWNER,
      persona: null,
      captureFields: null,
      copyNotifyE164: "+16025550102"
    });
    expect(readRingoutOwnerContext(ctx).copyE164).toBe("+16025550102");
    // The copy is the same number as the primary recipient: one text, not two.
    const same = outboundSessionContext({
      toE164: RING_LEAD,
      notifyE164: RING_OWNER,
      persona: null,
      captureFields: null,
      copyNotifyE164: RING_OWNER
    });
    expect(readRingoutOwnerContext(same).copyE164).toBe("");
    expect(readRingoutOwnerContext({}).copyE164).toBe("");
    expect(readRingoutOwnerContext({ ai_takeover: { also_notify_e164: 1602 } }).copyE164).toBe(
      ""
    );
    expect(
      readRingoutOwnerContext({ ai_takeover: { also_notify_e164: "  +16025550101  " } }).copyE164
    ).toBe("+16025550101");
  });

  it("treats a missing or non-string recipient as none", () => {
    expect(readRingoutOwnerContext(null).notifyE164).toBe("");
    expect(readRingoutOwnerContext("nope").notifyE164).toBe("");
    expect(readRingoutOwnerContext({}).notifyE164).toBe("");
    expect(readRingoutOwnerContext({ ai_takeover: null }).notifyE164).toBe("");
    expect(readRingoutOwnerContext({ ai_takeover: "x" }).notifyE164).toBe("");
    expect(readRingoutOwnerContext({ ai_takeover: { notify_e164: 1602 } }).notifyE164).toBe("");
    expect(
      readRingoutOwnerContext({ ai_takeover: { notify_e164: `  ${RING_OWNER}  ` } }).notifyE164
    ).toBe(RING_OWNER);
  });

  it("flags a transfer, a machine, and each voicemail stamp, and ignores lookalikes", () => {
    expect(readRingoutOwnerContext({ transfer_initiated: true }).transferred).toBe(true);
    expect(readRingoutOwnerContext({ transfer_initiated: "true" }).transferred).toBe(false);
    expect(readRingoutOwnerContext({ machine_detected: true }).machineOrVoicemail).toBe(true);
    expect(readRingoutOwnerContext({ voicemail_spoken: true }).machineOrVoicemail).toBe(true);
    expect(readRingoutOwnerContext({ voicemail_claimed: true }).machineOrVoicemail).toBe(true);
    expect(
      readRingoutOwnerContext({ voicemail_speak_started_at: "2026-10-05T15:31:00Z" })
        .machineOrVoicemail
    ).toBe(true);
    expect(readRingoutOwnerContext({ voicemail_speak_started_at: "  " }).machineOrVoicemail).toBe(
      false
    );
    expect(readRingoutOwnerContext({ voicemail_speak_started_at: 1 }).machineOrVoicemail).toBe(
      false
    );
    expect(readRingoutOwnerContext({ no_answer_summary_note: 1 }).noAnswerSummaryNote).toBe("");
    expect(
      readRingoutOwnerContext({ no_answer_summary_note: "  and sent text  " }).noAnswerSummaryNote
    ).toBe("and sent text");
  });
});

describe("ringoutOwnerSmsApplies", () => {
  const ok = {
    answered: false,
    machineOrVoicemail: false,
    transferred: false,
    notifyE164: RING_OWNER
  };

  it("applies to an unanswered non-machine call that has a recipient", () => {
    expect(ringoutOwnerSmsApplies(ok)).toBe(true);
  });

  it("does not apply when the leg was answered, a machine or voicemail, or transferred", () => {
    expect(ringoutOwnerSmsApplies({ ...ok, answered: true })).toBe(false);
    expect(ringoutOwnerSmsApplies({ ...ok, machineOrVoicemail: true })).toBe(false);
    expect(ringoutOwnerSmsApplies({ ...ok, transferred: true })).toBe(false);
  });

  it("does not apply without a recipient", () => {
    expect(ringoutOwnerSmsApplies({ ...ok, notifyE164: "" })).toBe(false);
    expect(ringoutOwnerSmsApplies({ ...ok, notifyE164: "   " })).toBe(false);
  });
});
