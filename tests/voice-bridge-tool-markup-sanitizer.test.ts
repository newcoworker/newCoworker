import { describe, expect, it } from "vitest";
import {
  detectToolMarkup,
  REGISTERED_TOOL_NAMES,
  stripToolMarkup,
  TOOL_MARKUP_STRIPPED_MARKER
} from "../vps/voice-bridge/src/tool-markup-sanitizer";
import {
  createProtocolLeakFirewall,
  detectProtocolLeak
} from "../vps/voice-bridge/src/protocol-leak-firewall";
import { createTranscriptRecorder } from "../vps/voice-bridge/src/voice-transcript";

/**
 * Dec 18 audit, item 1: raw tool-call markup spoken aloud on a partner
 * live-transfer call. Pins detection, fragment assembly through the
 * firewall, and transcript stripping. Synthetic fixtures only.
 */
describe("detectToolMarkup", () => {
  it("detects response:<tool>{...} markup", () => {
    const spans = detectToolMarkup(
      "response:capture_lead{name:Test Lead A, phone:+15555550100}"
    );
    expect(spans).toHaveLength(1);
    expect(spans[0]!.tool).toBe("capture_lead");
  });

  it("does not flag plain speech or unregistered brace words", () => {
    expect(detectToolMarkup("Thanks, Test Lead A, I have your details.")).toEqual([]);
    expect(detectToolMarkup("the recipe{sugar} is in the book")).toEqual([]);
    expect(detectToolMarkup("my response: thanks for calling")).toEqual([]);
    expect(detectToolMarkup("we talked about {the house} yesterday")).toEqual([]);
  });

  it("detects every registered tool name in markup form", () => {
    for (const tool of REGISTERED_TOOL_NAMES) {
      expect(detectToolMarkup(`${tool}{x:1}`).map((s) => s.tool)).toEqual([tool]);
      expect(detectToolMarkup(`call:${tool}(x)`).map((s) => s.tool)).toEqual([tool]);
    }
    expect(detectToolMarkup("calendar_find_slots{day:1}")[0]!.tool).toBe(
      "calendar_find_slots"
    );
  });

  it("detects fenced JSON tool blocks and bare function_call JSON", () => {
    expect(
      detectToolMarkup('```json {"name":"capture_lead","args":{}} ```')
    ).toHaveLength(1);
    expect(detectToolMarkup('{"function_call": {"name": "end_call"}}')).toHaveLength(1);
    expect(detectToolMarkup('{"tool_call": {}}')).toHaveLength(1);
    expect(detectToolMarkup("```json {\"unrelated\": true} ```")).toEqual([]);
  });

  it("handles nested braces and quoted strings in the span", () => {
    const spans = detectToolMarkup(
      'before capture_lead{notes:"a } brace", nested:{x:1}} after'
    );
    expect(spans).toHaveLength(1);
    expect(spans[0]!.text).toContain("nested:{x:1}");
  });

  it("an apostrophe in an unquoted value does not swallow the rest of the turn", () => {
    const spans = detectToolMarkup(
      "One moment. capture_lead{name:O'Brien, notes:don't call} Thanks for waiting, we'll follow up."
    );
    expect(spans).toHaveLength(1);
    expect(spans[0]!.text).toBe("capture_lead{name:O'Brien, notes:don't call}");
    const out = stripToolMarkup(
      "One moment. capture_lead{name:O'Brien} Thanks for waiting."
    );
    expect(out.text).toContain("Thanks for waiting.");
  });

  it("an apostrophe inside a single-quoted value is not the closing quote", () => {
    const spans = detectToolMarkup(
      "capture_lead{name:'O'Brien', notes:'don't call after 5'} done"
    );
    expect(spans).toHaveLength(1);
    expect(spans[0]!.text).toBe(
      "capture_lead{name:'O'Brien', notes:'don't call after 5'}"
    );
  });
});

describe("firewall integration", () => {
  it("reports markup under a stable per-tool phrase", () => {
    expect(detectProtocolLeak("response:capture_lead{name:Test Lead A}")).toBe(
      "tool_markup:capture_lead"
    );
  });

  it("detects markup split across transcription fragments once", () => {
    const firewall = createProtocolLeakFirewall();
    expect(firewall.noteAssistantText("response:capture_")).toEqual([]);
    expect(firewall.noteAssistantText("lead{name:Test")).toHaveLength(1);
    expect(firewall.noteAssistantText(" Lead A}")).toEqual([]);
  });
});

describe("stripToolMarkup + transcript flush", () => {
  it("strips the span and keeps surrounding speech with a marker", () => {
    const out = stripToolMarkup(
      "One moment. response:capture_lead{name:Test Lead A} Thanks for waiting."
    );
    expect(out.removed).toBe(1);
    expect(out.text).toContain("One moment.");
    expect(out.text).toContain("Thanks for waiting.");
    expect(out.text).toContain(TOOL_MARKUP_STRIPPED_MARKER);
    expect(out.text).not.toContain("capture_lead");
  });

  it("transcript flush writes the stripped turn, not the markup", async () => {
    const turns: Array<{ role: string; content: string }> = [];
    const recorder = createTranscriptRecorder(
      {
        createTranscript: async () => "t1",
        insertTurn: async (input) => {
          turns.push({ role: input.role, content: input.content });
        },
        finalizeTranscript: async () => {}
      },
      {
        businessId: "b1",
        callControlId: "c1",
        callerE164: "+15555550100",
        model: "test",
        direction: "inbound"
      }
    );
    await recorder.ingest({
      serverContent: {
        outputTranscription: {
          text: "One moment. response:capture_lead{name:Test Lead A} Thanks."
        },
        turnComplete: true
      }
    });
    await recorder.finalize();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.content).toContain(TOOL_MARKUP_STRIPPED_MARKER);
    expect(turns[0]!.content).not.toContain("capture_lead");
    expect(turns[0]!.content).toContain("Thanks.");
  });
});
