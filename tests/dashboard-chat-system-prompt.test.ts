import { describe, expect, it } from "vitest";
import { mcpBridgeToolsPreamble } from "@/lib/dashboard-chat/mcp-bridge";
import { assembleDashboardChatSystemInstruction } from "@/lib/dashboard-chat/system-prompt";
import { AVAILABILITY_CONFIRMATION_PROMPT_LINE } from "../supabase/functions/_shared/sms_prompt_lines";
import { OWNER_PREAMBLE, EMAIL_TOOL_DISABLED_PREAMBLE } from "@/lib/owner-surfaces/preambles";
import { currentDateTimeLine } from "../supabase/functions/_shared/datetime_line";

/**
 * Gemini implicit caching only reuses a prefix that is byte-identical
 * across requests. These turns share every static block and differ in
 * the clock, recent events, and history. The shared prefix must include
 * the instructions, tool text, and business knowledge, and must stop
 * before the first per-turn block.
 */
const KNOWLEDGE =
  "YOUR BUSINESS CONFIGURATION (identity + memory, the owner's own data; quote from it freely):\n\n# identity.md\nAcme Plumbing";
const INTEGRATIONS =
  "CONNECTED INTEGRATIONS (ground truth for THIS turn, answer connection questions from this line, never guess or ask the owner for API details):\n- Calendar: not connected";
const BOOKING = "Public booking page: https://book.example/acme";
const BRIDGE = mcpBridgeToolsPreamble({ creationToolsDeclared: true });

const TURN_A_EVENTS = "Owner-side context, recent customers across SMS and voice:\n\n- Pat Example +15555550987";
const TURN_B_EVENTS = "Owner-side context, recent customers across SMS and voice:\n\n- Sam Example +15555550199";

function parts(dynamic: {
  now: Date;
  recentEvents: string;
  summaryMd: string;
  historyTranscript: string;
}) {
  return {
    emailBlock: EMAIL_TOOL_DISABLED_PREAMBLE,
    bridgePreamble: BRIDGE,
    integrationsLine: INTEGRATIONS,
    bookingLinkLine: BOOKING,
    businessContextBlock: KNOWLEDGE,
    dateTimeLine: currentDateTimeLine(dynamic.now, "America/Phoenix"),
    recentEvents: dynamic.recentEvents,
    summaryMd: dynamic.summaryMd,
    historyTranscript: dynamic.historyTranscript
  };
}

function cachePrefix(instruction: string): string {
  const at = instruction.indexOf("\n\nCurrent date/time");
  expect(at).toBeGreaterThan(0);
  return instruction.slice(0, at);
}

describe("dashboard chat system prompt, Gemini implicit-cache prefix", () => {
  const turnA = assembleDashboardChatSystemInstruction(
    parts({
      now: new Date("2026-10-15T15:00:00.000Z"),
      recentEvents: TURN_A_EVENTS,
      summaryMd: "Owner asked about Pat's leak.",
      historyTranscript: "[Owner]: how is Pat\n\n[Coworker]: checking"
    })
  );
  const turnB = assembleDashboardChatSystemInstruction(
    parts({
      now: new Date("2026-10-15T16:30:00.000Z"),
      recentEvents: TURN_B_EVENTS,
      summaryMd: "Owner asked about Sam's quote.",
      historyTranscript: "[Owner]: what about Sam\n\n[Coworker]: looking"
    })
  );

  it("keeps a byte-identical prefix across turns when only the clock, events, and history change", () => {
    const prefixA = cachePrefix(turnA);
    const prefixB = cachePrefix(turnB);
    expect(prefixA).toBe(prefixB);
    expect(turnA.slice(prefixA.length)).not.toBe(turnB.slice(prefixB.length));

    expect(prefixA.startsWith(OWNER_PREAMBLE)).toBe(true);
    expect(prefixA).toContain(EMAIL_TOOL_DISABLED_PREAMBLE);
    expect(prefixA).toContain("DIRECT BUSINESS TOOLS");
    expect(prefixA).toContain(INTEGRATIONS);
    expect(prefixA).toContain(BOOKING);
    expect(prefixA).toContain(KNOWLEDGE);

    expect(prefixA).not.toContain("Current date/time");
    expect(prefixA).not.toContain("Pat Example");
    expect(prefixA).not.toContain("Sam Example");
    expect(prefixA).not.toContain("Conversation summary so far:");
    expect(prefixA).not.toContain("Recent conversation context");
  });

  it("places tool text before business knowledge, and the clock before events and history", () => {
    const toolsAt = turnA.indexOf("DIRECT BUSINESS TOOLS");
    const knowledgeAt = turnA.indexOf("YOUR BUSINESS CONFIGURATION");
    const timeAt = turnA.indexOf("\n\nCurrent date/time");
    const eventsAt = turnA.indexOf("Pat Example");
    const summaryAt = turnA.indexOf("Conversation summary so far:");
    const historyAt = turnA.indexOf("Recent conversation context");
    expect(toolsAt).toBeGreaterThan(0);
    expect(toolsAt).toBeLessThan(knowledgeAt);
    expect(knowledgeAt).toBeLessThan(timeAt);
    expect(timeAt).toBeLessThan(eventsAt);
    expect(eventsAt).toBeLessThan(summaryAt);
    expect(summaryAt).toBeLessThan(historyAt);
    expect(turnA).toContain("[Owner]: how is Pat");
    expect(turnB).toContain("Owner asked about Sam's quote.");
  });

  it("changes the prefix when static business knowledge changes", () => {
    const other = assembleDashboardChatSystemInstruction({
      ...parts({
        now: new Date("2026-10-15T15:00:00.000Z"),
        recentEvents: TURN_A_EVENTS,
        summaryMd: "Owner asked about Pat's leak.",
        historyTranscript: "[Owner]: how is Pat"
      }),
      businessContextBlock: `${KNOWLEDGE}\n\n# memory.md\n- New rule`
    });
    expect(cachePrefix(other)).not.toBe(cachePrefix(turnA));
  });

  it("puts a browser page snapshot after history so the cacheable prefix stays stable", () => {
    const withPage = assembleDashboardChatSystemInstruction({
      ...parts({
        now: new Date("2026-10-15T15:00:00.000Z"),
        recentEvents: TURN_A_EVENTS,
        summaryMd: "Owner asked about Pat's leak.",
        historyTranscript: "[Owner]: how is Pat\n\n[Coworker]: checking"
      }),
      pageContextBlock: "BROWSER PAGE THE OWNER ATTACHED TO THIS MESSAGE\nTitle: Lead"
    });
    expect(cachePrefix(withPage)).toBe(cachePrefix(turnA));
    expect(withPage.indexOf("Recent conversation context")).toBeLessThan(
      withPage.indexOf("BROWSER PAGE THE OWNER ATTACHED")
    );
    expect(withPage).toContain("Title: Lead");
  });

  it("drops blank optional blocks so the clock follows the last real static block", () => {
    const dateTimeLine = "Current date/time: 2026-10-15T00:00:00.000Z (Thursday, UTC).";
    const instruction = assembleDashboardChatSystemInstruction({
      emailBlock: "EMAIL TOOL: DISABLED.",
      bridgePreamble: null,
      integrationsLine: "   ",
      bookingLinkLine: "",
      businessContextBlock: undefined,
      dateTimeLine,
      recentEvents: " \n ",
      summaryMd: null,
      historyTranscript: undefined,
      pageContextBlock: "   "
    });
    expect(instruction).toBe(
      [OWNER_PREAMBLE, AVAILABILITY_CONFIRMATION_PROMPT_LINE, "EMAIL TOOL: DISABLED.", dateTimeLine].join(
        "\n\n"
      )
    );
    expect(instruction).not.toContain("\n\n\n");
  });
});
