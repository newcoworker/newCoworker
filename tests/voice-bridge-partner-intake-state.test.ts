import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createPartnerIntakeMachine,
  PARTNER_VOICEMAIL_CEILING_MS
} from "../vps/voice-bridge/src/partner-intake-state";

/**
 * Dec 18 audit, item 5: HomeLight intake voicemail state machine.
 * Synthetic fixtures only.
 */
describe("partner intake state machine", () => {
  it("PARTNER_MENU is silent and never transferable over Press 1 to agree", () => {
    const machine = createPartnerIntakeMachine();
    expect(machine.state()).toBe("PARTNER_MENU");
    expect(machine.suppressAssistantAudio()).toBe(true);
    expect(machine.transferAllowed()).toBe(false);
    machine.noteCallerText("Press one to agree to our referral fee.", 0);
    expect(machine.state()).toBe("PARTNER_MENU");
    expect(machine.suppressAssistantAudio()).toBe(true);
  });

  it("'Press one to agree Connecting you now. Say hi at the beep.' keeps the AI silent until beep", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteCallerText(
      "Press one to agree Connecting you now. Say hi at the beep.",
      0
    );
    machine.noteAcceptPressed();
    expect(machine.suppressAssistantAudio()).toBe(true);
    expect(machine.noteBeep(1000)).toBe("greet");
    expect(machine.state()).toBe("SELLER_LIVE");
    expect(machine.suppressAssistantAudio()).toBe(false);
  });

  it("CONNECTING hold music is not a mailbox; a live Hello enters SELLER_LIVE", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    expect(machine.state()).toBe("CONNECTING");
    machine.noteCallerText("Connecting you now.", 0);
    expect(machine.state()).toBe("CONNECTING");
    expect(machine.noteCallerText("Hello, this is Test Lead A", 1000)).toBe("greet");
    expect(machine.state()).toBe("SELLER_LIVE");
    expect(machine.transferAllowed()).toBe(true);
  });

  it("'At the tone, please record your message.' after connect enters SELLER_VOICEMAIL; no transfer; beep triggers message or hang-up", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    machine.noteCallerText("Connecting you now.", 0);
    machine.noteCallerText("At the tone, please record your message.", 5000);
    expect(machine.state()).toBe("SELLER_VOICEMAIL");
    expect(machine.transferAllowed()).toBe(false);
    expect(machine.suppressAssistantAudio()).toBe(true);
    expect(machine.noteBeep(8000)).toBe("leave_message_or_hangup");
    machine.noteVoicemailActionTaken();
    expect(machine.suppressAssistantAudio()).toBe(false);
    expect(machine.noteBeep(9000)).toBe("none");
  });

  it("silence longer than the ceiling triggers message or hang-up", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    machine.noteCallerText("The person you are calling is not available.", 10_000);
    expect(machine.state()).toBe("SELLER_VOICEMAIL");
    expect(machine.tick(10_000 + PARTNER_VOICEMAIL_CEILING_MS - 1)).toBe("none");
    expect(machine.tick(10_000 + PARTNER_VOICEMAIL_CEILING_MS)).toBe(
      "leave_message_or_hangup"
    );
  });

  it("bridge enforces silence, transfer refusal, and the ceiling timer", () => {
    const bridge = readFileSync(
      join(process.cwd(), "vps/voice-bridge/src/gemini-telnyx-bridge.ts"),
      "utf8"
    );
    expect(bridge).toContain("partnerIntake.suppressAssistantAudio()");
    expect(bridge).toContain("voice_bridge_partner_transfer_refused");
    expect(bridge).toContain("armPartnerVoicemailCeiling()");
    expect(bridge).toContain("runPartnerVoicemailAction");
  });
});
