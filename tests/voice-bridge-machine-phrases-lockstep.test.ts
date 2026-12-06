import { describe, expect, it } from "vitest";
import {
  MACHINE_PHRASES as EDGE_MACHINE_PHRASES,
  SCREENER_PHRASES as EDGE_SCREENER_PHRASES,
  looksMachineGenerated as edgeLooksMachine,
  looksMachineOrScreenerGenerated as edgeLooksMachineOrScreener
} from "../supabase/functions/_shared/call_integrity.ts";
import {
  MACHINE_PHRASES as BRIDGE_MACHINE_PHRASES,
  SCREENER_PHRASES as BRIDGE_SCREENER_PHRASES,
  looksMachineGenerated as bridgeLooksMachine,
  looksMachineOrScreenerGenerated as bridgeLooksMachineOrScreener
} from "../vps/voice-bridge/src/machine-phrases";

// Dec 3 2026: the bridge needs the screener list too, so the owner SMS can
// relabel a screener prompt as "Call screener:" instead of quoting it as
// the lead's words. The bridge cannot import the Deno _shared module, so
// it keeps a lockstep copy next to machine-phrases.ts, pinned here.
describe("screener-phrase lockstep (bridge vs edge)", () => {
  it("the screener list is identical, including order", () => {
    expect([...BRIDGE_SCREENER_PHRASES]).toEqual([...EDGE_SCREENER_PHRASES]);
    expect([...BRIDGE_SCREENER_PHRASES]).toEqual([
      "screening service",
      "state your name and why you're calling"
    ]);
  });

  it("SCREENER_PHRASES never enters MACHINE_PHRASES", () => {
    // A screen is not a mailbox: a screener prompt must never arm beep
    // speak or flag talked_to_recording (PR #2407 follow-up).
    for (const phrases of [EDGE_MACHINE_PHRASES, BRIDGE_MACHINE_PHRASES]) {
      expect(phrases).not.toContain("screening service");
      expect(phrases).not.toContain("state your name and why you're calling");
    }
    // And the machine list never enters the screener list.
    for (const phrases of [EDGE_SCREENER_PHRASES, BRIDGE_SCREENER_PHRASES]) {
      expect(phrases).not.toContain("leave a message");
      expect(phrases).not.toContain("voicemail");
    }
  });

  it("looksMachineOrScreenerGenerated agrees on machine, screener, and ordinary speech", () => {
    const corpus = [
      "Press one to be connected to the client",
      "Please leave a message after the tone",
      "say hi AT THE BEEP",
      "The person you're calling is using a screening service.",
      "Please state your name and why you're calling.",
      "Record your name after the tone.",
      "Please send me a message tomorrow with the offer.",
      "Hi, I want to sell my house in Mesa.",
      ""
    ];
    for (const line of corpus) {
      expect(bridgeLooksMachineOrScreener(line), line).toBe(edgeLooksMachineOrScreener(line));
    }
    // The screener lines are the ones the combined predicate adds over the
    // machine-only predicate.
    expect(
      bridgeLooksMachineOrScreener("The person you're calling is using a screening service.")
    ).toBe(true);
    expect(bridgeLooksMachine("The person you're calling is using a screening service.")).toBe(
      false
    );
    expect(
      edgeLooksMachineOrScreener("Please state your name and why you're calling.")
    ).toBe(true);
    expect(edgeLooksMachine("Please state your name and why you're calling.")).toBe(false);
  });
});
