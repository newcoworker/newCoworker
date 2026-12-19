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

  it("live seller unavailability speech never flips SELLER_LIVE to voicemail", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    expect(machine.noteCallerText("Hello, this is Test Lead A", 1000)).toBe("greet");
    expect(machine.state()).toBe("SELLER_LIVE");
    machine.noteCallerText("I'm not available right now, can you call tomorrow?", 2000);
    expect(machine.state()).toBe("SELLER_LIVE");
    expect(machine.transferAllowed()).toBe(true);
    machine.noteCallerText("Or just leave a message with my assistant.", 3000);
    expect(machine.state()).toBe("SELLER_LIVE");
    expect(machine.transferAllowed()).toBe(true);
  });

  it("a mailbox greeting after a live answer still enters SELLER_VOICEMAIL", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    machine.noteCallerText("Hello?", 1000);
    expect(machine.state()).toBe("SELLER_LIVE");
    machine.noteCallerText(
      "Your call has been forwarded to voicemail. Leave your message after the beep.",
      2000
    );
    expect(machine.state()).toBe("SELLER_VOICEMAIL");
    expect(machine.transferAllowed()).toBe(false);
  });

  it("unrecognized mailbox greetings in CONNECTING enter voicemail, not live", () => {
    for (const greeting of [
      "Please leave your message after the beep.",
      "The person you are calling has been forwarded to voicemail.",
      "Welcome to the voicemail system. When you have finished recording, hang up."
    ]) {
      const machine = createPartnerIntakeMachine();
      machine.noteAcceptPressed();
      machine.noteCallerText(greeting, 1000);
      expect(machine.state()).toBe("SELLER_VOICEMAIL");
      expect(machine.transferAllowed()).toBe(false);
    }
  });

  it("lingering menu speech after the press does not enter SELLER_LIVE", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    expect(machine.noteCallerText("Press 1 to agree to our referral fee.", 1000)).toBe(
      "none"
    );
    expect(machine.state()).toBe("CONNECTING");
    expect(machine.transferAllowed()).toBe(false);
    expect(machine.noteCallerText("Hello, this is Test Lead A", 2000)).toBe("greet");
    expect(machine.state()).toBe("SELLER_LIVE");
    expect(machine.transferAllowed()).toBe(true);
  });

  it("menu speech split across fragments does not enter SELLER_LIVE on the first piece", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    expect(machine.noteCallerText("press", 1000)).toBe("none");
    expect(machine.state()).toBe("CONNECTING");
    expect(machine.noteCallerText("1 to agree", 1500)).toBe("none");
    expect(machine.state()).toBe("CONNECTING");
    expect(machine.transferAllowed()).toBe(false);
  });

  it("transfer stays refused during the say-hi beep wait", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    machine.noteCallerText("Hello?", 1000);
    expect(machine.transferAllowed()).toBe(true);
    machine.noteCallerText("Say hi at the beep.", 1500);
    expect(machine.suppressAssistantAudio()).toBe(true);
    expect(machine.transferAllowed()).toBe(false);
    expect(machine.noteBeep(2000)).toBe("greet");
    expect(machine.transferAllowed()).toBe(true);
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
    // Entering a silence state clears audio already queued to Telnyx.
    expect(bridge).toContain("voice_bridge_partner_silence_clear");
    // The beep-ended say-hi wait cues the opener instead of silence.
    expect(bridge).toContain("voice_bridge_partner_beep_greet_cue");
    // Edge already leaving the message: model muted, never talks over it.
    expect(bridge).toContain("alreadyBeingLeft");
  });
});
