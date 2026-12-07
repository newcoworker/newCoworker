/**
 * Meetings on the in-app coworker: the same MCP tools, declared only on
 * owner surfaces, and only when the manage_meetings Settings toggle is on.
 */
import { describe, expect, it } from "vitest";
import { AGENT_TOOL_REGISTRY } from "@/lib/agent-tools/registry";
import {
  mcpBridgeDeclarations,
  mcpBridgeDeclaresMeetingTools,
  mcpBridgeSideEffectNote,
  mcpBridgeToolsPreamble,
  MCP_BRIDGE_GATE_KEYS,
  type McpBridgeGates
} from "@/lib/dashboard-chat/mcp-bridge";

const on = true as const; // pragma: allowlist secret

const MEETING_TOOLS = [
  "list_meetings",
  "get_meeting",
  "create_meeting",
  "update_meeting",
  "delete_meeting"
] as const;

function gates(manageMeetings: boolean): McpBridgeGates {
  return Object.fromEntries(
    MCP_BRIDGE_GATE_KEYS.map((key) => [key, key === "manage_meetings" ? manageMeetings : on])
  ) as McpBridgeGates;
}

function toolKeys(agentKey: string): string[] {
  return AGENT_TOOL_REGISTRY.find((agent) => agent.key === agentKey)?.tools.map((tool) => tool.toolKey) ?? [];
}

describe("Meetings stay on owner surfaces", () => {
  it("is a Settings toggle on dashboard chat and Slack only", () => {
    for (const key of ["dashboard", "slack"] as const) {
      const tool = AGENT_TOOL_REGISTRY.find((agent) => agent.key === key)?.tools.find(
        (entry) => entry.toolKey === "manage_meetings"
      );
      expect(tool?.configurable).toBe(on);
      expect(tool?.defaultEnabled).toBe(on);
      expect(tool?.description.toLowerCase()).toContain("appointment");
    }
    for (const key of ["voice", "sms", "webchat", "email"] as const) {
      expect(toolKeys(key)).not.toContain("manage_meetings");
    }
  });

  it("declares the Meetings tools for an owner or manager when the toggle is on", () => {
    const owner = mcpBridgeDeclarations(gates(on), "owner").map((decl) => decl.name);
    const manager = mcpBridgeDeclarations(gates(on), "manager").map((decl) => decl.name);
    for (const name of MEETING_TOOLS) {
      expect(owner).toContain(name);
      expect(manager).toContain(name);
    }
  });

  it("hides them from staff and when the toggle is off", () => {
    const staff = mcpBridgeDeclarations(gates(on), "staff").map((decl) => decl.name);
    const off = mcpBridgeDeclarations(gates(false), "owner").map((decl) => decl.name);
    for (const name of MEETING_TOOLS) {
      expect(staff).not.toContain(name);
      expect(off).not.toContain(name);
    }
    expect(off).toContain("search_contacts");
  });

  it("tells the model these are bookable Meetings only when the tools are declared", () => {
    const declared = mcpBridgeToolsPreamble({
      creationToolsDeclared: false,
      meetingToolsDeclared: on
    });
    expect(declared).toContain("list_meetings");
    expect(declared).toContain("not appointments already on the calendar");
    expect(declared).toContain("Confirm before delete_meeting");
    expect(declared).toContain(
      "Payment and Square settings stay on the Bookings page.\n- OUT OF SCOPE"
    );
    const hidden = mcpBridgeToolsPreamble({ creationToolsDeclared: false });
    expect(hidden).not.toContain("list_meetings");
    expect(hidden).not.toContain("delete_meeting");
    expect(hidden).toContain("not the test number.\n- OUT OF SCOPE");
    expect(mcpBridgeSideEffectNote("create_meeting", { data: {} })).toContain("Bookings page");
    expect(mcpBridgeSideEffectNote("update_meeting", { data: {} })).toContain("updated");
    expect(mcpBridgeSideEffectNote("delete_meeting", { data: {} })).toMatch(/Appointments already booked/);
    expect(mcpBridgeSideEffectNote("delete_meeting", { data: {} })).not.toContain("went through");
  });

  it("detects list_meetings in the turn's declarations", () => {
    expect(mcpBridgeDeclaresMeetingTools(null)).toBe(false);
    expect(mcpBridgeDeclaresMeetingTools(undefined)).toBe(false);
    expect(mcpBridgeDeclaresMeetingTools({ declarations: [] })).toBe(false);
    expect(
      mcpBridgeDeclaresMeetingTools({ declarations: [{ name: "search_contacts" }] })
    ).toBe(false);
    expect(
      mcpBridgeDeclaresMeetingTools({
        declarations: [{ name: "search_contacts" }, { name: "list_meetings" }]
      })
    ).toBe(on);
  });
});
