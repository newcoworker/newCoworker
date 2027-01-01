import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createTransferAvailabilityGuard,
  detectFalseOutBeforeTransfer,
  falseOutSuppressedCue,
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
    for (const text of [
      "Amy is in, connecting you with Amy.",
      "Amy is here, connecting you with Amy.",
      "Amy is available, connecting you with Amy.",
      "Today is unavailable, connecting you with Amy.",
      "Whether Amy is out, connecting you with Amy.",
      "if Amy is out, connecting you now.",
      "If Amy is out, connecting you now."
    ]) {
      expect(detectFalseOutBeforeTransfer(text), text).toBeNull();
    }
  });

  it("round 2: pronoun and owner targets are not swallowed as names", () => {
    for (const text of [
      "Amy is out, connecting you with her.",
      "Amy is out, connecting you with him.",
      "Amy is out, connecting you with them.",
      "Amy is out, connecting you with the owner.",
      "Amy is out, connecting you to Her.",
      "Amy is out, connecting you to The owner."
    ]) {
      expect(detectFalseOutBeforeTransfer(text), text).not.toBeNull();
    }
  });

  it("round 2: pronoun target after another person or team is a reroute", () => {
    for (const text of [
      "Amy is out today, Gabby can help, connecting you with her.",
      "Amy is out today, connecting you with the team, connecting you with her.",
      "She is out today, Gabby can help, connecting you with her."
    ]) {
      expect(detectFalseOutBeforeTransfer(text), text).toBeNull();
    }
  });

  it("round 2: connecting you now with a named person parses that target", () => {
    expect(
      detectFalseOutBeforeTransfer("Amy is out today, connecting you now with Gabby.")
    ).toBeNull();
    expect(
      detectFalseOutBeforeTransfer("Amy is out today, connecting you now to Gabby.")
    ).toBeNull();
    expect(
      detectFalseOutBeforeTransfer("Amy is out today, connecting you now with Amy.")
    ).not.toBeNull();
    expect(
      detectFalseOutBeforeTransfer("Amy is out today, connecting you now with her.")
    ).not.toBeNull();
  });

  it("round 2: plural they claims match", () => {
    for (const text of [
      "They are out right now, connecting you with them.",
      "They aren't available, connecting you with them.",
      "They are not available, connecting you with them.",
      "They are not in, connecting you with them."
    ]) {
      expect(detectFalseOutBeforeTransfer(text), text).not.toBeNull();
    }
    expect(
      detectFalseOutBeforeTransfer("They are not out, connecting you with them.")
    ).toBeNull();
  });

  it("round 3 item 1: generic connect respects a named reroute", () => {
    expect(
      detectFalseOutBeforeTransfer(
        "Amy is out today, but Gabby can help. Connecting you now."
      )
    ).toBeNull();
    expect(
      detectFalseOutBeforeTransfer("Amy is out today. Connecting you now.")
    ).not.toBeNull();
    expect(
      detectFalseOutBeforeTransfer(
        "Amy is out today, but Gabby is here to help. Connecting you now.",
        { knownNames: ["Amy Laidlaw", "Gabby"] }
      )
    ).toBeNull();
  });

  it("round 3 item 2: refusals, modals, offers and questions never fire", () => {
    for (const text of [
      "Amy is out today, so I can't connect you with Amy.",
      "Amy is out today, so I cannot connect you with Amy.",
      "Amy is out until Friday, would you like me to connect you with her?",
      "Amy is out today, can I connect you with her instead?",
      "Amy is out today, I could connect you with Amy if you want.",
      "Amy is out today, I can connect you with Amy.",
      "Amy is out today, I'm unable to connect you with Amy.",
      "Amy is out today, shall I transfer you to Amy?",
      "Amy is out today, would you like me to put you through to her?",
      "Amy is out today, do you want me to get Amy on the line?",
      "Amy is out today, I won't connect you now.",
      "Amy is out today, connecting you with Amy is not possible."
    ]) {
      expect(detectFalseOutBeforeTransfer(text), text).toBeNull();
    }
    // Affirmative present or immediate connects still fire.
    for (const text of [
      "Amy is out today, I'm connecting you with Amy.",
      "Amy is out today, let me connect you with Amy.",
      "Amy is out today, I'll connect you with Amy.",
      "Amy is out today, I will transfer you to Amy."
    ]) {
      expect(detectFalseOutBeforeTransfer(text), text).not.toBeNull();
    }
  });

  it("round 4: progressive and indirect refusals never fire", () => {
    for (const text of [
      "Amy is out today, so I'm not connecting you with Amy.",
      "Amy is out today, so I am not going to connect you with Amy.",
      "Amy is out today, so I'm unable to put you through to her.",
      "Amy is out today, so there's no way to transfer you to Amy.",
      "Amy is out today, so I won't be able to connect you with Amy.",
      "Amy is out today, rather than connecting you with Amy, I can take a message.",
      "Amy is out today, so I'm not putting you through to her.",
      "Amy is out today, so I will not be connecting you with Amy.",
      "Amy is out today, so I won't be connecting you with Amy.",
      "Amy is out today, instead of connecting you with Amy, I can take a message.",
      "Amy is out today, so there is no way to connect you with Amy.",
      "Amy is out today, so I'm not able to connect you with Amy."
    ]) {
      expect(detectFalseOutBeforeTransfer(text), text).toBeNull();
    }
    // Affirmative progressive and immediate forms still fire, including
    // when a negation belongs to the availability claim, not the connect.
    for (const text of [
      "Amy is not available, I'm connecting you with Amy.",
      "Amy is out today, I'm now connecting you with Amy.",
      "Amy is out today, I'll be connecting you with Amy.",
      "Amy is out today, I'm going to connect you with Amy."
    ]) {
      expect(detectFalseOutBeforeTransfer(text), text).not.toBeNull();
    }
  });

  it("round 5: long repeated refusal filler returns quickly", () => {
    // The old refusal pattern repeated a group whose alternatives could
    // split the same spaces several ways, so a long run of "be able to"
    // after a negation backtracked exponentially on live spoken text
    // (CodeQL inefficient regular expression). Both shapes must settle
    // fast: a genuine long refusal stays silent, and a long run broken
    // by a non-filler word is not a refusal, so the contradiction fires.
    const filler = "be able to ".repeat(60);
    const started = Date.now();
    expect(
      detectFalseOutBeforeTransfer(
        `Amy is out today, so I won't ${filler}connect you with Amy.`
      )
    ).toBeNull();
    expect(
      detectFalseOutBeforeTransfer(
        `Amy is out today, so I won't ${filler}somehow connect you with Amy.`
      )
    ).not.toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
    // Every refusal head and filler shape the word walk replaces still
    // stays silent, and "not only" is not a refusal.
    for (const text of [
      "Amy is out today, so I will never connect you with Amy.",
      "Amy is out today, so without connecting you with Amy, I can help.",
      "Amy is out today, so it is impossible to connect you with Amy.",
      "Amy is out today, so I refuse to connect you with Amy.",
      "Amy is out today, so I am refusing to connect you with Amy.",
      "Amy is out today, so I decline to connect you with Amy.",
      "Amy is out today, so I am declining to connect you with Amy.",
      "Amy is out today, so I am no longer able to connect you with Amy.",
      "Amy is out today, so I would not connect you with Amy.",
      "Amy is out today, so I'm not gonna connect you with Amy.",
      "Amy is out today, so I'm not ever going to connect you with Amy.",
      "Amy is out today, so I won't just connect you with Amy.",
      "Amy is out today, so I'm not really able to connect you with Amy."
    ]) {
      expect(detectFalseOutBeforeTransfer(text), text).toBeNull();
    }
    expect(
      detectFalseOutBeforeTransfer(
        "Amy is out today, so I'm not only connecting you with Amy, I will help too."
      )
    ).not.toBeNull();
  });

  it("round 3 item 3: capitalized non-names do not hide a pronoun transfer", () => {
    for (const text of [
      "Thanks for calling Acme Realty on Monday. Amy is out, connecting you with her.",
      "Hi John, thanks for calling. Amy is out, connecting you with her.",
      "Good Morning, Amy is out right now, connecting you with her."
    ]) {
      expect(detectFalseOutBeforeTransfer(text), text).not.toBeNull();
    }
    // A known other person named in the turn is a reroute; the caller
    // being a known name does not by itself reroute a pronoun to them
    // when they are only greeted, but a known teammate who is presented
    // as helping does.
    expect(
      detectFalseOutBeforeTransfer(
        "Amy is out today, Gabby is available, connecting you with her.",
        { knownNames: ["Amy", "Gabby"] }
      )
    ).toBeNull();
    expect(
      detectFalseOutBeforeTransfer(
        "Amy is out today, connecting you with Gabby, connecting you with her."
      )
    ).toBeNull();
  });


  it("round 3: non-reroute known names and helpers still fire", () => {
    // Known names that are empty, the claim person, or never presented
    // as helping do not reroute; neither does the claim person or a
    // non-person presented as the helper.
    expect(
      detectFalseOutBeforeTransfer("Amy is out, connecting you with her.", {
        knownNames: ["", "Amy", "Gabby"]
      })
    ).not.toBeNull();
    expect(
      detectFalseOutBeforeTransfer(
        "Amy is out, Amy can help, connecting you with her."
      )
    ).not.toBeNull();
    expect(
      detectFalseOutBeforeTransfer(
        "Amy is out, Someone can help, connecting you with her."
      )
    ).not.toBeNull();
  });

  it("round 3 item 4: a generic team offer does not suppress the Dec 21 shape", () => {
    expect(
      detectFalseOutBeforeTransfer(
        "Amy is out right now, but I'm happy to help you or get someone from the team to connect. I'm connecting you with her."
      )
    ).not.toBeNull();
    expect(
      detectFalseOutBeforeTransfer(
        "Amy is out today, someone from the team can help, connecting you with her."
      )
    ).not.toBeNull();
    // An explicit connect to the team is still a reroute.
    expect(
      detectFalseOutBeforeTransfer(
        "Amy is out today, connecting you with the team, connecting you with her."
      )
    ).toBeNull();
  });

  it("round 3 item 5: they're claims match", () => {
    expect(
      detectFalseOutBeforeTransfer("They're out, connecting you with them.")
    ).not.toBeNull();
    expect(
      detectFalseOutBeforeTransfer("They're not available, connecting you with them.")
    ).not.toBeNull();
    expect(
      detectFalseOutBeforeTransfer("They're not out, connecting you with them.")
    ).toBeNull();
    expect(
      detectFalseOutBeforeTransfer("They're available, connecting you with them.")
    ).toBeNull();
  });

  it("round 3 item 6: titled targets and claims compare by name", () => {
    for (const text of [
      "Amy is out, connecting you now with Dr. Amy.",
      "Amy is out, connecting you with Mr Amy.",
      "Amy is out, connecting you with Mrs. Amy.",
      "Amy is out, connecting you with Ms Amy.",
      "Amy is out, connecting you with Miss Amy.",
      "Dr. Amy is out, connecting you with Amy.",
      "Dr Amy is out, connecting you with Amy."
    ]) {
      expect(detectFalseOutBeforeTransfer(text), text).not.toBeNull();
    }
    expect(
      detectFalseOutBeforeTransfer("Amy is out, connecting you with Dr. Gabby.")
    ).toBeNull();
  });

  it("round 3: guard carries known names from construction", () => {
    const guard = createTransferAvailabilityGuard({ knownNames: ["Amy", "Gabby"] });
    expect(
      guard.noteAssistantText("Amy is out, Gabby is available, connecting you with her.")
    ).toBeNull();
    const plain = createTransferAvailabilityGuard();
    expect(
      plain.noteAssistantText("Thanks for calling Acme Realty. Amy is out, connecting you with her.")
    ).not.toBeNull();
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

  it("round 2: skips entirely while translator mode is active", () => {
    const guard = createTransferAvailabilityGuard();
    expect(
      guard.noteAssistantText("Amy is out, connecting you with Amy.", {
        translatorActive: true
      })
    ).toBeNull();
    // Relayed text must not seed a later same-turn contradiction either.
    expect(guard.noteAssistantText("Connecting you with Amy.")).toBeNull();
    guard.endAssistantTurn();
    expect(guard.noteAssistantText("Amy is out, connecting you with Amy.")).not.toBeNull();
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

  it("round 2: cue orders transfer only when enabled and not already done", () => {
    const enabled = falseOutSuppressedCue({
      transferEnabled: true,
      transferInProgress: false
    });
    expect(enabled).toContain("call transfer_to_owner");
    const alreadyDone = falseOutSuppressedCue({
      transferEnabled: true,
      transferInProgress: true
    });
    expect(alreadyDone).not.toContain("call transfer_to_owner");
    expect(alreadyDone).toContain("connecting the caller with them now");
    const disabled = falseOutSuppressedCue({
      transferEnabled: false,
      transferInProgress: false
    });
    expect(disabled).not.toContain("transfer_to_owner");
    expect(disabled).not.toContain("connecting the caller");
    for (const cue of [enabled, alreadyDone, disabled]) {
      expect(detectFalseOutBeforeTransfer(cue)).toBeNull();
    }
  });
});

describe("bridge wiring", () => {
  it("checks spoken text before forwarding audio and resets at turn end", () => {
    const bridge = readFileSync(
      join(__dirname, "..", "vps", "voice-bridge", "src", "gemini-telnyx-bridge.ts"),
      "utf8"
    );
    expect(bridge).toContain("createTransferAvailabilityGuard({");
    expect(bridge).toContain("transferAvailabilityGuard.noteAssistantText(");
    expect(bridge).toContain("transferAvailabilityGuard.endAssistantTurn()");
    const checkAt = bridge.indexOf("transferAvailabilityGuard.noteAssistantText(");
    const audioAt = bridge.indexOf("const audioChunks = extractModelAudioParts(message)");
    expect(checkAt).toBeGreaterThan(-1);
    expect(audioAt).toBeGreaterThan(-1);
    expect(checkAt).toBeLessThan(audioAt);
    expect(bridge).toContain("voice_bridge_false_out_suppressed");
    expect(bridge).toContain("translatorActive");
    expect(bridge).toContain("falseOutSuppressedCue({");
    // Round 4: a transfer that already succeeded counts as in progress
    // for the cue, so a late transcript during the handoff never orders
    // a second transfer_to_owner. A failed attempt sets no such flag, so
    // a permitted retry is still ordered and the gate decides.
    expect(bridge).toContain(
      "transferInProgress: transferInFlight || transferSucceeded"
    );
    expect(bridge).toContain("let transferSucceeded = false;");
    expect(bridge).toContain("if (result.ok) transferSucceeded = true;");
    expect(bridge).not.toContain("transferAlreadyDone: transferAttemptCount > 0");
    expect(bridge).toContain("knownNames");
    const index = readFileSync(
      join(__dirname, "..", "vps", "voice-bridge", "src", "index.ts"),
      "utf8"
    );
    expect(index).toContain("knownPersonNames");
    expect(index).toContain("ai_flow_team_members");
  });
});
