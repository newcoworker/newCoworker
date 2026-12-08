import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { telnyxTransferCall } from "../supabase/functions/_shared/telnyx_call_actions";
import {
  encodeHandoffClientState,
  parseHandoffClientState
} from "../supabase/functions/_shared/voice_handoff";

/**
 * NCPO-26: Amy Laidlaw's Clever live transfers on Dec 6 2026
 * (v3:hSe5mNNFyq8, v3:vtRZF29Q3W, v3:x-tyiOJASj) texted "successful warm
 * transfer" for calls nobody answered.
 *
 * Root cause: a Telnyx transfer's `client_state` lands on the commanded (A)
 * leg, not the new (B) leg. The ladder's step leg therefore rang out with no
 * state (so the chain never advanced to the next target), and the caller's
 * own hangup carried `hl:<aLeg>:0`, hit the normal_clearing "answered"
 * defence, flipped the session to bridged and sent hl:success.
 *
 * The edge functions run under Deno, so the wiring is asserted on source the
 * same way tests/clever-live-transfer-false-success.test.ts does; the helper
 * and the client_state codec are exercised directly.
 */

const inbound = readFileSync("supabase/functions/telnyx-voice-inbound/index.ts", "utf8");
const callEnd = readFileSync("supabase/functions/telnyx-voice-call-end/index.ts", "utf8");

function block(src: string, anchor: string, length = 5000): string {
  const at = src.indexOf(anchor);
  expect(at, `anchor missing: ${anchor}`).toBeGreaterThan(-1);
  return src.slice(at, at + length);
}

describe("telnyxTransferCall target_leg_client_state", () => {
  it("base64-encodes targetLegClientState onto target_leg_client_state", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, text: () => Promise.resolve("") });
    const state = encodeHandoffClientState("v3:aLeg-123", 1);
    await telnyxTransferCall(
      "key",
      "v3:aLeg-123",
      "+15551234567",
      { timeoutSecs: 20, clientState: state, targetLegClientState: state },
      fetchMock as typeof fetch
    );
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.target_leg_client_state).toBe(Buffer.from(state, "utf8").toString("base64"));
    expect(body.client_state).toBe(Buffer.from(state, "utf8").toString("base64"));
    // The B leg's webhook echo parses back to the same step.
    expect(parseHandoffClientState(body.target_leg_client_state)).toEqual({
      aLegCallId: "v3:aLeg-123",
      step: 1
    });
  });

  it("omits target_leg_client_state when not provided", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, text: () => Promise.resolve("") });
    await telnyxTransferCall("key", "cc", "+15551234567", {}, fetchMock as typeof fetch);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).not.toHaveProperty("target_leg_client_state");
  });
});

describe("ladder transfers tag the B leg", () => {
  it("the chain's first transfer sets targetLegClientState", () => {
    const blk = block(inbound, "const transferToFirstStep", 4000);
    expect(blk).toContain("targetLegClientState: encodeHandoffClientState(callControlId, 0)");
  });

  it("each advance transfer sets targetLegClientState", () => {
    const blk = block(callEnd, "async function advanceHandoff", 6000);
    expect(blk).toContain("targetLegClientState: encodeHandoffClientState(aLeg, plan.step)");
  });
});

describe("the caller's A leg is never a step leg", () => {
  it("routes an A-leg hangup carrying hl: state to the A-leg terminal branch", () => {
    const blk = block(callEnd, "async function handleHandoffLifecycle", 3000);
    expect(blk).toContain("const isALegHangup =");
    expect(blk).toContain('eventType === "call.hangup"');
    expect(blk).toContain("callControlId === parsedState.aLegCallId");
    expect(blk).toContain("const parsed = isALegHangup ? null : parsedState;");
  });

  it("the normal_clearing answered defence only runs on a parsed (B leg) event", () => {
    const blk = block(callEnd, "async function handleHandoffLifecycle", 30000);
    const hangup = blk.indexOf("  // call.hangup\n  if (parsed) {");
    const defence = blk.indexOf('cause === "normal_clearing" && !machineMarked');
    expect(hangup).toBeGreaterThan(-1);
    expect(defence).toBeGreaterThan(hangup);
  });

  it("ignores an AMD verdict on the A leg instead of hanging the caller up", () => {
    const blk = block(callEnd, "async function handleHandoffAmd", 7000);
    const guard = blk.indexOf("bLegCallControlId === handoff.aLegCallId");
    const hangup = blk.indexOf("telnyxHangupCall");
    expect(guard).toBeGreaterThan(-1);
    expect(hangup).toBeGreaterThan(guard);
    expect(blk).toContain("amd_handoff_a_leg_ignored");
  });
});
