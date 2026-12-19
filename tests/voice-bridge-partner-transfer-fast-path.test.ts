import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decidePartnerCapture } from "../vps/voice-bridge/src/partner-transfer-fast-path";
import {
  coordinatorGreetingCue,
  intakeSystemInstruction
} from "../vps/voice-bridge/src/intake";

/**
 * Dec 18 audit, item 2: partner live-transfer fast path. The transfer is
 * the first action; callback/email capture opens only after a failed
 * transfer. Pins the prompt, the greeting cue, the code decision, and the
 * bridge wiring.
 */
describe("partner live-transfer prompt", () => {
  const instr = intakeSystemInstruction(
    "Acme",
    undefined,
    null,
    [],
    false,
    undefined,
    false,
    undefined,
    undefined,
    false,
    false,
    undefined,
    false,
    undefined,
    null,
    { agentName: "Agent One", canBook: true }
  );

  it("instructs immediate transfer with no pre-transfer capture ask", () => {
    expect(instr).toContain("the transfer is your FIRST action");
    expect(instr).toContain("Do NOT ask for their name, callback number, or email before the transfer");
    expect(instr).not.toContain("Right after your opening, get their name");
  });

  it("opens callback capture only after a failed transfer", () => {
    expect(instr).toContain("Only if the transfer does not connect do you collect details");
    expect(instr).toContain("best callback number");
  });

  it("greeting cue transfers first, no callback ask", () => {
    const cue = coordinatorGreetingCue("Hi there", "inbound_forward", "Agent One");
    expect(cue).toContain("transfer_to_owner");
    expect(cue).toContain("Do not ask for a callback number or email before the transfer");
    expect(cue).not.toContain("get their name and their best callback number");
  });

  it("non-partner inbound intake keeps its capture script", () => {
    const plain = intakeSystemInstruction("Acme", undefined, null, []);
    expect(plain).toContain("YOUR FIRST PRIORITY is their phone number");
    expect(plain).not.toContain("FIRST action");
  });
});

describe("decidePartnerCapture", () => {
  it("redirects pre-transfer capture to the transfer", () => {
    const d = decidePartnerCapture({
      inboundForward: true,
      transferAttempted: false,
      transferFailed: false
    });
    expect(d.action).toBe("transfer_first");
  });

  it("allows capture after a failed transfer", () => {
    expect(
      decidePartnerCapture({
        inboundForward: true,
        transferAttempted: true,
        transferFailed: true
      }).action
    ).toBe("capture");
  });

  it("allows capture on non-partner sessions", () => {
    expect(
      decidePartnerCapture({
        inboundForward: false,
        transferAttempted: false,
        transferFailed: false
      }).action
    ).toBe("capture");
  });

  it("bridge wires the decision into the capture_lead handler", () => {
    const bridge = readFileSync(
      join(process.cwd(), "vps/voice-bridge/src/gemini-telnyx-bridge.ts"),
      "utf8"
    );
    expect(bridge).toContain("decidePartnerCapture({");
    expect(bridge).toContain("voice_bridge_partner_capture_redirected_to_transfer");
    expect(bridge).toContain("Call it immediately after your opening line");
  });
});
