import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createScreenerHold,
  createSellerPitchGuard,
  leadTypeScopeLine,
  resolveVoiceLeadType,
  sellerPitchSuppressed,
  sellerPitchSuppressedCue,
  voiceLeadTypeFromText
} from "../vps/voice-bridge/src/outbound-call-guards";
import { intakeSystemInstruction } from "../vps/voice-bridge/src/intake";

/**
 * Dec 18 audit, item 4: screener hold silence and strict lead_type
 * scoping on outbound calls. Synthetic fixtures only.
 */
describe("SCREENER_HOLD", () => {
  it("each screener/hold phrase enters the hold; a live Hello exits", () => {
    for (const phrase of [
      "This call is being screened by a screening service",
      "Please state your name and why you're calling",
      "Please stay on the line",
      "Thanks, please stay on the line",
      "I'll see if this person is available"
    ]) {
      const hold = createScreenerHold();
      hold.noteCallerText(phrase);
      expect(hold.state()).toBe("SCREENER_HOLD");
      hold.noteCallerText("Hello?");
      expect(hold.state()).toBe("none");
      expect(hold.suppressAssistantAudio()).toBe(false);
    }
  });

  it("assistant audio is suppressed during hold after the one identification sentence", () => {
    const hold = createScreenerHold();
    hold.noteCallerText("state your name and why you're calling");
    // One identification sentence is allowed through the screen.
    expect(hold.suppressAssistantAudio()).toBe(false);
    hold.noteAssistantTurnComplete();
    expect(hold.suppressAssistantAudio()).toBe(true);
    // Hold phrasing spends the identification allowance immediately.
    const hold2 = createScreenerHold();
    hold2.noteCallerText("please stay on the line");
    expect(hold2.suppressAssistantAudio()).toBe(true);
  });

  it("a screener phrase split across fragments still enters the hold", () => {
    const hold = createScreenerHold();
    hold.noteCallerText("please state your name and why you're");
    hold.noteCallerText("calling");
    expect(hold.state()).toBe("SCREENER_HOLD");
  });

  it("machine phrasing does not exit the hold or convert it to voicemail", () => {
    const hold = createScreenerHold();
    hold.noteCallerText("please stay on the line");
    hold.noteCallerText("leave a message after the tone");
    expect(hold.state()).toBe("SCREENER_HOLD");
  });

  it("a screener prompt split across fragments does not exit the hold on its first piece", () => {
    const hold = createScreenerHold();
    hold.noteCallerText("please stay on the line");
    expect(hold.state()).toBe("SCREENER_HOLD");
    hold.noteCallerText("state your name and why");
    expect(hold.state()).toBe("SCREENER_HOLD");
    hold.noteCallerText("you're calling");
    expect(hold.state()).toBe("SCREENER_HOLD");
    hold.noteCallerText("Hello?");
    expect(hold.state()).toBe("none");
  });

  it("a screener lead-in split before the phrase does not exit the hold", () => {
    const hold = createScreenerHold();
    hold.noteCallerText("please stay on the line");
    hold.noteCallerText("This call is being screened by a");
    expect(hold.state()).toBe("SCREENER_HOLD");
    hold.noteCallerText("screening service");
    expect(hold.state()).toBe("SCREENER_HOLD");
    hold.noteCallerText("Hello, this is Test Lead A");
    expect(hold.state()).toBe("none");
  });

  it("a machine phrase split across fragments does not exit the hold", () => {
    const hold = createScreenerHold();
    hold.noteCallerText("please stay on the line");
    hold.noteCallerText("leave a mess");
    expect(hold.state()).toBe("SCREENER_HOLD");
    hold.noteCallerText("age after the tone");
    expect(hold.state()).toBe("SCREENER_HOLD");
    hold.noteCallerText("Hello?");
    expect(hold.state()).toBe("none");
  });

  it("a live reply ending in a phrase opening exits at caller turn end", () => {
    const hold = createScreenerHold();
    hold.noteCallerText("please stay on the line");
    expect(hold.suppressAssistantAudio()).toBe(true);
    // "please" opens "please stay on the line", so the finished reply
    // is held as an unfinished phrase while fragments may arrive.
    hold.noteCallerText("who's calling please");
    expect(hold.state()).toBe("SCREENER_HOLD");
    expect(hold.suppressAssistantAudio()).toBe(true);
    // Turn end: nothing more is coming, the reply was live speech.
    expect(hold.noteCallerTurnComplete()).toBe(true);
    expect(hold.state()).toBe("none");
    expect(hold.suppressAssistantAudio()).toBe(false);
    // No second exit, and an empty buffer never exits a fresh hold.
    expect(hold.noteCallerTurnComplete()).toBe(false);
    const hold2 = createScreenerHold();
    hold2.noteCallerText("please stay on the line");
    expect(hold2.noteCallerTurnComplete()).toBe(false);
    expect(hold2.state()).toBe("SCREENER_HOLD");
  });

  it("a partial hold phrase behind double spacing does not exit the hold", () => {
    const hold = createScreenerHold();
    hold.noteCallerText("please stay on the line");
    expect(hold.state()).toBe("SCREENER_HOLD");
    // "stay  on the" is the start of "stay on the line" with double
    // spacing; containsPhrase collapses it, so the partial-phrase
    // check must too, or the fragment reads as a live human.
    hold.noteCallerText("please stay  on the");
    expect(hold.state()).toBe("SCREENER_HOLD");
    hold.noteCallerText("line");
    expect(hold.state()).toBe("SCREENER_HOLD");
    hold.noteCallerText("Hello?");
    expect(hold.state()).toBe("none");
  });

  it("a hold phrase split inside a word still enters the hold", () => {
    const hold = createScreenerHold();
    hold.noteCallerText("please stay on the li");
    hold.noteCallerText("ne");
    expect(hold.state()).toBe("SCREENER_HOLD");
    expect(hold.suppressAssistantAudio()).toBe(true);
  });
});

describe("lead_type resolution and scope", () => {
  it("resolves from run-context text and from a note line", () => {
    expect(voiceLeadTypeFromText("notes lead_type: buyer")).toBe("buyer");
    expect(resolveVoiceLeadType(["Their name: Test Lead A. lead_type: seller"])).toBe(
      "seller"
    );
    expect(resolveVoiceLeadType([null, "no type here"])).toBeNull();
    expect(resolveVoiceLeadType(["lead_type: buyer", "lead_type: seller"])).toBeNull();
  });

  it("scope lines are strict per type", () => {
    expect(leadTypeScopeLine("buyer")).toContain("NEVER pitch home value");
    expect(leadTypeScopeLine("seller")).toContain("seller framing");
    expect(leadTypeScopeLine(null)).toContain("unless the person raises selling");
  });

  it("outbound intake prompt carries the scope line", () => {
    const instr = intakeSystemInstruction(
      "Acme",
      undefined,
      null,
      [],
      false,
      undefined,
      true,
      undefined,
      undefined,
      false,
      false,
      undefined,
      false,
      undefined,
      null,
      undefined,
      "buyer"
    );
    expect(instr).toContain("LEAD TYPE: this is a BUYER lead");
  });
});

describe("seller-pitch send-time guard", () => {
  const pitch = "I can tell you what your home might sell for with real comps.";

  it("buyer lead + seller pitch is suppressed", () => {
    expect(
      sellerPitchSuppressed({ leadType: "buyer", assistantText: pitch, callerText: "hi" })
    ).toBe(true);
  });

  it("seller lead + seller pitch is allowed", () => {
    expect(
      sellerPitchSuppressed({ leadType: "seller", assistantText: pitch, callerText: "hi" })
    ).toBe(false);
    expect(
      sellerPitchSuppressed({ leadType: "both", assistantText: pitch, callerText: "hi" })
    ).toBe(false);
  });

  it("unknown type + pitch is suppressed unless the caller mentioned selling", () => {
    expect(
      sellerPitchSuppressed({ leadType: null, assistantText: pitch, callerText: "hello" })
    ).toBe(true);
    expect(
      sellerPitchSuppressed({
        leadType: null,
        assistantText: pitch,
        callerText: "we are thinking of selling our home soon"
      })
    ).toBe(false);
  });

  it("ordinary buyer framing is never suppressed", () => {
    expect(
      sellerPitchSuppressed({
        leadType: "buyer",
        assistantText: "Want to tour a home this weekend?",
        callerText: "hi"
      })
    ).toBe(false);
  });

  it("a pitch split across assistant fragments fires once per turn", () => {
    const guard = createSellerPitchGuard();
    expect(
      guard.noteAssistantText({
        leadType: "buyer",
        assistantText: "I can tell you what your home might",
        callerText: "hi"
      })
    ).toBe(false);
    expect(
      guard.noteAssistantText({
        leadType: "buyer",
        assistantText: "sell for with real comps.",
        callerText: "hi"
      })
    ).toBe(true);
    // Same turn: no second fire.
    expect(
      guard.noteAssistantText({
        leadType: "buyer",
        assistantText: "and more comps talk",
        callerText: "hi"
      })
    ).toBe(false);
    guard.endTurn();
    expect(
      guard.noteAssistantText({
        leadType: "buyer",
        assistantText: "Want to tour a home this weekend?",
        callerText: "hi"
      })
    ).toBe(false);
  });

  it("a pitch split inside a word or across spaced fragments still fires", () => {
    const midWord = createSellerPitchGuard();
    expect(
      midWord.noteAssistantText({
        leadType: "buyer",
        assistantText: "I can tell you what your home might sell fo",
        callerText: "hi"
      })
    ).toBe(false);
    expect(
      midWord.noteAssistantText({
        leadType: "buyer",
        assistantText: "r with real numbers.",
        callerText: "hi"
      })
    ).toBe(true);

    const spaced = createSellerPitchGuard();
    expect(
      spaced.noteAssistantText({
        leadType: "buyer",
        assistantText: "I can tell you what your home might ",
        callerText: "hi"
      })
    ).toBe(false);
    expect(
      spaced.noteAssistantText({
        leadType: "buyer",
        assistantText: " sell for with real numbers.",
        callerText: "hi"
      })
    ).toBe(true);
  });

  it("the suppressed cue is buyer framing only for a buyer lead", () => {
    expect(sellerPitchSuppressedCue("buyer")).toContain("buyer framing only");
    const unknownCue = sellerPitchSuppressedCue(null);
    expect(unknownCue).not.toContain("buyer framing");
    expect(unknownCue).toContain("type is unknown");
    expect(unknownCue).toContain("unless the caller raises selling");
  });

  it("bridge wires hold suppression and the pitch guard before the audio loop", () => {
    const bridge = readFileSync(
      join(process.cwd(), "vps/voice-bridge/src/gemini-telnyx-bridge.ts"),
      "utf8"
    );
    expect(bridge).toContain("screenerHold.suppressAssistantAudio()");
    expect(bridge).toContain("sellerPitchGuard.noteAssistantText({");
    expect(bridge).toContain("sellerPitchGuard.endTurn()");
    expect(bridge).toContain("sellerPitchSuppressedCue(resolvedLeadType)");
    // A host-resolved conflict (null) is not re-resolved in the bridge.
    expect(bridge).toContain("leadTypeResolved");
    expect(bridge).toContain("voice_bridge_screener_hold_entered");
    // Caller-turn-end recheck exits a partial-phrase hold and cues a
    // fresh answer to the suppressed reply.
    expect(bridge).toContain("screenerHold.noteCallerTurnComplete()");
    expect(bridge).toContain("voice_bridge_screener_hold_exited_turn_end");
    expect(bridge).toContain("partnerIntake.noteCallerTurnComplete(Date.now())");
    // Host lead_type resolution reads the persona as a source, so a
    // persona-only lead_type line counts and a conflict collapses.
    const host = readFileSync(
      join(process.cwd(), "vps/voice-bridge/src/index.ts"),
      "utf8"
    );
    expect(host).toContain("intake.contextNote,\n                intake.persona,");
  });
});
