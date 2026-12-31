import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createTransferAvailabilityGuard,
  detectFalseOutBeforeTransfer,
  FALSE_OUT_SUPPRESSED_CUE
} from "../vps/voice-bridge/src/transfer-availability-guard";
import { TRANSFER_AVAILABILITY_LINE } from "../vps/voice-bridge/src/call-integrity-lines";
import { systemInstructionForBusiness } from "../vps/voice-bridge/src/system-instruction";
import { intakeSystemInstruction } from "../vps/voice-bridge/src/intake";

/**
 * Dec 21 2026, Amy Laidlaw Real Estate: a caller asked for Amy, there was
 * no time-off record, and the AI said "Amy is out right now, but I'm happy
 * to help you or get someone from the team to connect. I'm connecting you
 * with Amy." The transfer then succeeded. The "out" was invented filler in
 * the same breath as connecting the caller to the very person it called
 * out. That contradiction is what the guard detects; a plain availability
 * statement with no connecting line to that person is left alone, so a
 * real time-off record can still be spoken and a reroute to a teammate
 * still works.
 */
describe("detectFalseOutBeforeTransfer", () => {
  it("flags the exact Dec 21 utterance", () => {
    const hit = detectFalseOutBeforeTransfer(
      "Amy is out right now, but I'm happy to help you or get someone from the team to connect. I'm connecting you with Amy."
    );
    expect(hit?.subject).toBe("Amy");
  });

  it("flags the claim family when connecting to the same person", () => {
    for (const text of [
      "Amy is unavailable, let me connect you with Amy.",
      "Amy's away today. One moment while I get Amy on the line.",
      "Amy is not available right now, I'm transferring you to Amy.",
      "Amy isn't in, but I'll put you through to her.",
      "She is out right now, I'm connecting you with her.",
      "The owner is out, connecting you now.",
      "Amy is out of the office, connecting you with Amy Laidlaw."
    ]) {
      expect(detectFalseOutBeforeTransfer(text), text).not.toBeNull();
    }
  });

  it("preserves a legitimate availability statement with no transfer to that person", () => {
    expect(
      detectFalseOutBeforeTransfer(
        "Amy is out today, so she will call you back tomorrow morning."
      )
    ).toBeNull();
    expect(
      detectFalseOutBeforeTransfer("Amy is unavailable until Friday. Can I take a message?")
    ).toBeNull();
  });

  it("preserves a reroute to a different person", () => {
    expect(
      detectFalseOutBeforeTransfer("Amy is out today, let me connect you with Gabby instead.")
    ).toBeNull();
    expect(
      detectFalseOutBeforeTransfer(
        "Amy is out right now, but I'm happy to get someone from the team to connect."
      )
    ).toBeNull();
    expect(
      detectFalseOutBeforeTransfer("She is out today, one moment while I get Gabby on the line.")
    ).toBeNull();
  });

  it("preserves every reroute target shape", () => {
    for (const text of [
      "Amy is out today, let me connect you with someone else.",
      "Amy is out today, let me connect you with somebody on the team.",
      "Amy is out today, I'm connecting you with the team.",
      "Amy is out today, I'll transfer you to another agent.",
      "Amy is out today, let me put you through to the right person."
    ]) {
      expect(detectFalseOutBeforeTransfer(text), text).toBeNull();
    }
  });

  it("does not flag ordinary speech or non-person availability", () => {
    expect(detectFalseOutBeforeTransfer("I'm connecting you with Amy now.")).toBeNull();
    expect(
      detectFalseOutBeforeTransfer("That time is unavailable, connecting you with Amy.")
    ).toBeNull();
    expect(
      detectFalseOutBeforeTransfer("Amy is out showing homes, connecting you with Amy.")
    ).not.toBeNull();
    expect(detectFalseOutBeforeTransfer("Is Amy out? Let me connect you with Amy.")).toBeNull();
    expect(
      detectFalseOutBeforeTransfer("Amy is not out, I'm connecting you with Amy.")
    ).toBeNull();
    expect(
      detectFalseOutBeforeTransfer("Amy isn't available, connecting you with Amy.")
    ).not.toBeNull();
    expect(
      detectFalseOutBeforeTransfer("Amy is out today, connecting you with her voicemail.")
    ).toBeNull();
    expect(
      detectFalseOutBeforeTransfer("If Amy is out, I'm connecting you with Amy.")
    ).toBeNull();
    expect(detectFalseOutBeforeTransfer("")).toBeNull();
  });
});

describe("createTransferAvailabilityGuard", () => {
  it("assembles the contradiction across transcription fragments, once per turn", () => {
    const guard = createTransferAvailabilityGuard();
    expect(guard.noteAssistantText("Amy is out right now, but I'm happy to help. ")).toBeNull();
    const hit = guard.noteAssistantText("I'm connecting you with Amy.");
    expect(hit?.subject).toBe("Amy");
    // Same turn: already suppressed, do not report again.
    expect(guard.noteAssistantText(" Connecting you with Amy.")).toBeNull();
    // Next turn: a repeat must report again so that turn is suppressed too.
    guard.endAssistantTurn();
    expect(guard.noteAssistantText("Amy is out, connecting you with Amy.")?.subject).toBe("Amy");
  });

  it("does not carry a claim across turns into a later connecting line", () => {
    const guard = createTransferAvailabilityGuard();
    expect(guard.noteAssistantText("Amy is out today.")).toBeNull();
    guard.endAssistantTurn();
    expect(guard.noteAssistantText("I'm connecting you with Amy.")).toBeNull();
  });
});

describe("transfer availability prompt line", () => {
  it("tells every persona to say connecting, never invented out", () => {
    expect(TRANSFER_AVAILABILITY_LINE).toContain("connecting");
    expect(TRANSFER_AVAILABILITY_LINE).toContain("time-off record");
    const receptionist = systemInstructionForBusiness("Acme", true, true);
    const staff = systemInstructionForBusiness("Acme", true, true, undefined, undefined, null, {
      kind: "owner",
      name: "Amy"
    });
    const intake = intakeSystemInstruction("Acme", undefined, null, [], false, {
      agentName: "Amy"
    });
    expect(receptionist).toContain(TRANSFER_AVAILABILITY_LINE);
    expect(staff).toContain(TRANSFER_AVAILABILITY_LINE);
    expect(intake).toContain(TRANSFER_AVAILABILITY_LINE);
  });

  it("the correction cue does not itself trip the guard", () => {
    expect(detectFalseOutBeforeTransfer(FALSE_OUT_SUPPRESSED_CUE)).toBeNull();
    expect(FALSE_OUT_SUPPRESSED_CUE.startsWith("[Coordinator")).toBe(true);
  });
});

describe("bridge wiring", () => {
  it("checks spoken text before forwarding audio and resets at turn end", () => {
    const bridge = readFileSync(
      join(__dirname, "..", "vps", "voice-bridge", "src", "gemini-telnyx-bridge.ts"),
      "utf8"
    );
    expect(bridge).toContain("createTransferAvailabilityGuard()");
    expect(bridge).toContain("transferAvailabilityGuard.noteAssistantText(");
    expect(bridge).toContain("transferAvailabilityGuard.endAssistantTurn()");
    const checkAt = bridge.indexOf("transferAvailabilityGuard.noteAssistantText(");
    const audioAt = bridge.indexOf("const audioChunks = extractModelAudioParts(message)");
    expect(checkAt).toBeGreaterThan(-1);
    expect(audioAt).toBeGreaterThan(-1);
    expect(checkAt).toBeLessThan(audioAt);
    expect(bridge).toContain("voice_bridge_false_out_suppressed");
  });
});
