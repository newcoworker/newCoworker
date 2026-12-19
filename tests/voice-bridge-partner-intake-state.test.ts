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
    expect(machine.noteCallerText("Hello?", 1000)).toBe("greet");
    expect(machine.transferAllowed()).toBe(true);
    machine.noteCallerText("Say hi at the beep.", 1500);
    expect(machine.suppressAssistantAudio()).toBe(true);
    expect(machine.transferAllowed()).toBe(false);
    // The seller already answered live and heard the opener, so this
    // beep only ends the wait; greet (and its opener cue) fires once.
    expect(machine.noteBeep(2000)).toBe("none");
    expect(machine.state()).toBe("SELLER_LIVE");
    expect(machine.suppressAssistantAudio()).toBe(false);
    expect(machine.transferAllowed()).toBe(true);
  });

  it("a seller reply ending in a phrase opening greets at caller turn end", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    // "please" opens "please hold while", so the finished reply is
    // held as an unfinished phrase while fragments may arrive.
    expect(machine.noteCallerText("Hello, who's calling please", 1000)).toBe("none");
    expect(machine.state()).toBe("CONNECTING");
    expect(machine.transferAllowed()).toBe(false);
    expect(machine.noteCallerTurnComplete(2000)).toBe("greet");
    expect(machine.state()).toBe("SELLER_LIVE");
    expect(machine.transferAllowed()).toBe(true);
  });

  it("caller turn end never cuts the say-hi beep wait short", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    machine.noteCallerText("Say hi at the beep.", 1000);
    machine.noteCallerText("Hello, who's calling please", 1500);
    expect(machine.noteCallerTurnComplete(2000)).toBe("none");
    expect(machine.state()).toBe("CONNECTING");
    expect(machine.suppressAssistantAudio()).toBe(true);
    expect(machine.noteBeep(2500)).toBe("greet");
    expect(machine.state()).toBe("SELLER_LIVE");
  });

  it("a mailbox phrase split inside a word enters voicemail, not live", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    expect(machine.noteCallerText("at th", 1000)).toBe("none");
    expect(machine.state()).toBe("CONNECTING");
    expect(machine.noteCallerText("e tone, please record your message.", 1500)).toBe(
      "none"
    );
    expect(machine.state()).toBe("SELLER_VOICEMAIL");
    expect(machine.transferAllowed()).toBe(false);
  });

  it("human-sayable mailbox wording never flips a live seller to voicemail", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    expect(machine.noteCallerText("Hello, this is Test Lead A", 1000)).toBe("greet");
    machine.noteCallerText(
      "Just leave your message with my assistant, the mailbox is checked " +
        "daily, and we are not accepting calls after six.",
      2000
    );
    expect(machine.state()).toBe("SELLER_LIVE");
    expect(machine.transferAllowed()).toBe(true);
  });

  it("the same wording in CONNECTING is still the carrier recording", () => {
    for (const greeting of [
      "Please leave your message.",
      "You have reached the mailbox.",
      "This number is not accepting calls."
    ]) {
      const machine = createPartnerIntakeMachine();
      machine.noteAcceptPressed();
      machine.noteCallerText(greeting, 1000);
      expect(machine.state()).toBe("SELLER_VOICEMAIL");
      expect(machine.transferAllowed()).toBe(false);
    }
  });

  it("a seller agreeing in their first words enters SELLER_LIVE", () => {
    for (const firstWords of [
      "Hi, I'm calling to agree to the terms.",
      "Hello, I want to accept the offer.",
      "Hi, I might have to decline that timing."
    ]) {
      const machine = createPartnerIntakeMachine();
      machine.noteAcceptPressed();
      expect(machine.noteCallerText(firstWords, 1000)).toBe("greet");
      expect(machine.state()).toBe("SELLER_LIVE");
      expect(machine.transferAllowed()).toBe(true);
    }
  });

  it("a split menu tail after 'Press 1' does not enter SELLER_LIVE", () => {
    for (const tail of ["to agree", "to accept", "to decline"]) {
      const machine = createPartnerIntakeMachine();
      machine.noteAcceptPressed();
      expect(machine.noteCallerText("Press 1", 1000)).toBe("none");
      expect(machine.state()).toBe("CONNECTING");
      // The menu prompt's tail arrives as its own fragment: still the
      // recording, not the seller answering.
      expect(machine.noteCallerText(tail, 1500)).toBe("none");
      expect(machine.state()).toBe("CONNECTING");
      expect(machine.transferAllowed()).toBe(false);
      expect(machine.noteCallerText("Hello, this is Test Lead A", 2000)).toBe(
        "greet"
      );
      expect(machine.state()).toBe("SELLER_LIVE");
    }
  });

  it("a menu tail split further still does not enter SELLER_LIVE", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    machine.noteCallerText("Press 1", 1000);
    expect(machine.noteCallerText("to", 1300)).toBe("none");
    expect(machine.state()).toBe("CONNECTING");
    expect(machine.noteCallerText("agree", 1600)).toBe("none");
    expect(machine.state()).toBe("CONNECTING");
    expect(machine.noteCallerText("Hello?", 2000)).toBe("greet");
    expect(machine.state()).toBe("SELLER_LIVE");
  });

  it("seller words after a consumed menu tail in one fragment still greet", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    machine.noteCallerText("Press 1", 1000);
    expect(
      machine.noteCallerText("to agree. Hello, this is Test Lead A", 1500)
    ).toBe("greet");
    expect(machine.state()).toBe("SELLER_LIVE");
  });

  it("seller first words after the menu are not eaten by the tail guard", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    machine.noteCallerText("Press 1", 1000);
    expect(
      machine.noteCallerText("Hi, I'm calling to agree to the terms.", 1500)
    ).toBe("greet");
    expect(machine.state()).toBe("SELLER_LIVE");
  });

  it("the menu tail guard expires; a late 'to agree' is seller speech", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    machine.noteCallerText("Press 1", 1000);
    expect(machine.noteCallerText("to agree", 8000)).toBe("greet");
    expect(machine.state()).toBe("SELLER_LIVE");
  });

  it("a partial phrase behind double spacing is held, not judged live", () => {
    const machine = createPartnerIntakeMachine();
    machine.noteAcceptPressed();
    // "leave  your" is the start of "leave your message" with the
    // fragment's own double spacing; containsPhrase collapses it, so
    // the partial-phrase check must too.
    expect(machine.noteCallerText("Please leave  your", 1000)).toBe("none");
    expect(machine.state()).toBe("CONNECTING");
    expect(machine.noteCallerText("message after the beep.", 1500)).toBe("none");
    expect(machine.state()).toBe("SELLER_VOICEMAIL");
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
