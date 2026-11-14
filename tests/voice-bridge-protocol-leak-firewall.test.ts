import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createProtocolLeakFirewall,
  detectProtocolLeak,
  PROTOCOL_LEAK_SUPPRESSED_CUE,
  PROTOCOL_LEAK_TURN_TAIL_CHARS
} from "../vps/voice-bridge/src/protocol-leak-firewall";

/**
 * The call-time firewall for leaked tool-protocol speech. On call e0592c64
 * (Susan Nelson) the model spoke "invalid format: tool response must be a
 * single tool call JSON, not wrapped in any other text. Totally get
 * that..." even though the capture_lead tool response was clean JSON and
 * the telemetry recorded ok=true. The fixture phrases below are that leak
 * and its near neighbors.
 */
describe("detectProtocolLeak", () => {
  it("flags the exact Susan Nelson leak", () => {
    expect(
      detectProtocolLeak(
        "invalid format: tool response must be a single tool call JSON, not wrapped in any other text. Totally get that..."
      )
    ).toBe("invalid format");
  });

  it("flags each protocol phrase in the family", () => {
    expect(detectProtocolLeak("the tool response must be a single tool call")).toBe(
      "tool response must be"
    );
    expect(detectProtocolLeak("I need a single tool call JSON here")).toBe("single tool call");
    expect(detectProtocolLeak("send it as a tool call JSON object")).toBe("tool call json");
    expect(detectProtocolLeak("not wrapped in any other text, please")).toBe(
      "not wrapped in any other text"
    );
    expect(detectProtocolLeak("that was a function call JSON error")).toBe("function call json");
    expect(detectProtocolLeak("got a tool_response back")).toBe("tool_response");
    expect(detectProtocolLeak("JSON parse error on the reply")).toBe("json parse error");
    expect(detectProtocolLeak("the payload must be valid JSON")).toBe("must be valid json");
  });

  it("matches case-insensitively", () => {
    expect(detectProtocolLeak("INVALID FORMAT: try again")).toBe("invalid format");
  });

  it("does not flag ordinary seller speech", () => {
    expect(detectProtocolLeak("Totally get that, thanks for explaining")).toBeNull();
    expect(detectProtocolLeak("I am just wondering what the hell it would sell for")).toBeNull();
    expect(detectProtocolLeak("the home at 859 W Desert Seasons Dr listed at $385,000")).toBeNull();
    expect(detectProtocolLeak("my tool shed is in the back yard")).toBeNull();
    expect(detectProtocolLeak("can you format the listing for me")).toBeNull();
    expect(detectProtocolLeak("I have a JSON file from the portal")).toBeNull();
  });
});

describe("createProtocolLeakFirewall", () => {
  it("suppresses a repeated leak on every later turn, and records the phrase once", () => {
    const firewall = createProtocolLeakFirewall();
    const first = firewall.noteAssistantText(
      "invalid format: tool response must be a single tool call JSON, not wrapped in any other text."
    );
    expect(first).toHaveLength(1);
    expect(first[0]!.phrase).toBe("invalid format");
    // Same turn: a second fragment of the phrase already being suppressed
    // does not report again.
    expect(firewall.noteAssistantText(" invalid format still")).toEqual([]);
    // Next turn: the same phrase must report again so the bridge clears
    // and suppresses that turn too. Telemetry stays one row.
    firewall.endAssistantTurn();
    const again = firewall.noteAssistantText("invalid format again");
    expect(again.map((v) => v.phrase)).toEqual(["invalid format"]);
    expect(firewall.suppressedPhrases()).toEqual(["invalid format"]);
  });

  it("assembles a leak phrase split across transcription fragments", () => {
    const firewall = createProtocolLeakFirewall();
    expect(firewall.noteAssistantText("invalid form")).toEqual([]);
    const v = firewall.noteAssistantText("at: tool response must be a single tool call JSON");
    expect(v.map((x) => x.phrase)).toEqual(["invalid format"]);
  });

  it("resets the turn buffer at turn end so unrelated turns cannot join a phrase", () => {
    const firewall = createProtocolLeakFirewall();
    firewall.noteAssistantText("invalid form");
    firewall.endAssistantTurn();
    expect(firewall.noteAssistantText("at: tool response")).toEqual([]);
  });

  it("flags a second, different phrase in a later turn", () => {
    const firewall = createProtocolLeakFirewall();
    expect(firewall.noteAssistantText("invalid format here")).toHaveLength(1);
    firewall.endAssistantTurn();
    const v = firewall.noteAssistantText("that was a JSON parse error");
    expect(v.map((x) => x.phrase)).toEqual(["json parse error"]);
    expect(firewall.suppressedPhrases()).toEqual(["invalid format", "json parse error"]);
  });

  it("ignores empty and non-string input", () => {
    const firewall = createProtocolLeakFirewall();
    expect(firewall.noteAssistantText(null)).toEqual([]);
    expect(firewall.noteAssistantText(undefined)).toEqual([]);
    expect(firewall.noteAssistantText("")).toEqual([]);
  });

  it("bounds the turn buffer while still catching a leak at the tail", () => {
    const firewall = createProtocolLeakFirewall();
    const filler = "so anyway ".repeat(PROTOCOL_LEAK_TURN_TAIL_CHARS / 5);
    const v = firewall.noteAssistantText(filler + "invalid format: try again");
    expect(v.map((x) => x.phrase)).toEqual(["invalid format"]);
  });
});

describe("firewall cue constant", () => {
  it("the correction cue never contains a leak phrase the model could parrot back", () => {
    expect(detectProtocolLeak(PROTOCOL_LEAK_SUPPRESSED_CUE)).toBeNull();
    expect(PROTOCOL_LEAK_SUPPRESSED_CUE.startsWith("[Coordinator]")).toBe(true);
  });
});

describe("bridge wiring", () => {
  it("checks the firewall before forwarding audio, and resets it at turn end", () => {
    const bridge = readFileSync(
      join(__dirname, "..", "vps", "voice-bridge", "src", "gemini-telnyx-bridge.ts"),
      "utf8"
    );
    expect(bridge).toContain("createProtocolLeakFirewall()");
    expect(bridge).toContain("handleProtocolLeak(leaks)");
    expect(bridge).toContain("protocolFirewall.endAssistantTurn()");
    // Ordering is the contract: the check must sit ahead of the audio loop
    // so a same-message leak never reaches the wire, and the late
    // transcription path still clears the queue and suppresses the turn.
    const checkAt = bridge.indexOf("handleProtocolLeak(leaks)");
    const audioAt = bridge.indexOf("const audioChunks = extractModelAudioParts(message)");
    expect(checkAt).toBeGreaterThan(-1);
    expect(audioAt).toBeGreaterThan(-1);
    expect(checkAt).toBeLessThan(audioAt);
    expect(bridge).toContain("voice_bridge_protocol_leak_suppressed");
  });
});
