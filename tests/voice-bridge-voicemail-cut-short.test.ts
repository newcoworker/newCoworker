/**
 * Source pins for the voicemail cut-short stamp
 * (vps/voice-bridge/src/gemini-telnyx-bridge.ts, vps/voice-bridge/src/index.ts,
 * vps/voice-bridge/src/intake.ts).
 *
 * The bug these pin: Brittnee Smith's Nov 17 2026 owner summary said her
 * voicemail "is being left", but the call record shows none was left. The
 * model won the speak claim, the end_call plausibility gate refused to
 * confirm (the read was cut short), and no stamp recorded the refusal, so
 * the close handler rendered the mid-call claim as "being left" even though
 * the end_call verdict was already final.
 *
 * The bridge runtime is not importable by the unit suite, so these pins are
 * the CI guard for the wiring, matching the style of
 * tests/ai-flows-broadcast-owner-recheck.test.ts. The pure pieces
 * (extractIntakeAlertContext, voicemailMessageBeingLeft) have their own unit
 * tests in tests/voice-bridge-intake.test.ts.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const bridge = readFileSync("vps/voice-bridge/src/gemini-telnyx-bridge.ts", "utf8");
const index = readFileSync("vps/voice-bridge/src/index.ts", "utf8");

describe("voicemail cut-short: capability and end_call refusal", () => {
  it("VoicemailCapability carries a markCutShort stamp next to confirmSpoken", () => {
    expect(bridge).toContain("markCutShort?: () => Promise<void>;");
    const confirmAt = bridge.indexOf("confirmSpoken?: () => Promise<void>;");
    const cutShortAt = bridge.indexOf("markCutShort?: () => Promise<void>;");
    expect(confirmAt).toBeGreaterThan(-1);
    expect(cutShortAt).toBeGreaterThan(confirmAt);
  });

  it("the plausibility refusal stamps cut-short instead of staying silent", () => {
    // The else branch of the voicemailPlausiblyDelivered check: the read
    // was cut short, so the verdict is recorded on the session instead of
    // leaving the held claim to read as "being left" at alert time.
    const refusalAt = bridge.indexOf("voicemail read cut short, not confirming");
    expect(refusalAt).toBeGreaterThan(-1);
    const endCallAt = bridge.indexOf("if (!endCallRequested)", refusalAt);
    const refusalBlock = bridge.slice(refusalAt, endCallAt);
    expect(refusalBlock).toContain("markCutShort");
    expect(refusalBlock).toContain("voice_bridge_voicemail_cut_short");
  });
});

describe("voicemail cut-short: bridge stamps and alert rendering", () => {
  it("the voicemail capability stamps voicemail_cut_short on the session", () => {
    const implAt = index.indexOf("markCutShort:");
    expect(implAt).toBeGreaterThan(-1);
    const implSlice = index.slice(implAt, implAt + 600);
    expect(implSlice).toContain("voice_session_context_merge");
    expect(implSlice).toContain("voicemail_cut_short: true");
  });

  it("markCutShort is documented as a verdict record, not the line flip", () => {
    // NCPO #2290 item 4: voicemailMessageBeingLeft already returns false
    // on the model path (its deterministicVoicemail term is false there),
    // so the stamp is not what flips the alert line. It is kept as the
    // durable record of the gate's final refusal verdict, and the backstop
    // term in the helper's conjunction. The old comment overstated it as
    // the thing that stops the close handler reading "being left".
    const docAt = bridge.indexOf("markCutShort?: () => Promise<void>;");
    expect(docAt).toBeGreaterThan(-1);
    const docSlice = bridge.slice(Math.max(0, docAt - 1400), docAt);
    expect(docSlice).toContain("durable");
    expect(docSlice).toContain("backstop");
    expect(docSlice).toContain("already returns false");
    expect(docSlice).not.toContain("so the owner summary renders \"no message left\"");
  });

  it("the close handler gates 'being left' on the cut-short stamp and deterministic mode", () => {
    // "Being left" renders only when a platform speak is genuinely still
    // pending (deterministic path). A held claim without a delivered stamp
    // on the model path renders "no message left" instead.
    expect(index).toMatch(/voicemailMessageBeingLeft\(\s*alertCtx,\s*deterministicVoicemail\s*\)/);
    expect(index).toContain("const deterministicVoicemail = booted.deterministicVoicemail;");
  });

  it("BootedGemini carries deterministicVoicemail from pack to the close handler", () => {
    expect(index).toContain("deterministicVoicemail: boolean;");
    const packAt = index.indexOf("const pack = (ready: boolean): BootedGemini => ({");
    expect(packAt).toBeGreaterThan(-1);
    const packSlice = index.slice(packAt, packAt + 2000);
    expect(packSlice).toContain("deterministicVoicemail\n  });");
  });
});
