/**
 * Smart Lists and email campaign drafts on the in-app coworker: the same
 * MCP tools, declared only on owner surfaces, and only when the
 * manage_marketing Settings toggle is on. Staff keep list_segments (they
 * work the lists); segment writes and campaigns need manage_settings, so
 * staff declarations never carry them.
 */
import { describe, expect, it } from "vitest";
import { AGENT_TOOL_REGISTRY } from "@/lib/agent-tools/registry";
import {
  mcpBridgeDeclarations,
  mcpBridgeDeclaresMarketingManageTools,
  mcpBridgeDeclaresMarketingTools,
  mcpBridgeEffectCommitted,
  mcpBridgeSideEffectNote,
  mcpBridgeToolsPreamble,
  MCP_BRIDGE_GATE_KEYS,
  type McpBridgeGates
} from "@/lib/dashboard-chat/mcp-bridge";
import { OWNER_PREAMBLE, OWNER_WORKER_PREAMBLE } from "@/lib/owner-surfaces/preambles";

const on = true as const; // pragma: allowlist secret

const MARKETING_TOOLS = [
  "list_segments",
  "create_segment",
  "update_segment",
  "list_email_campaigns",
  "create_email_campaign_draft"
] as const;

function gates(manageMarketing: boolean): McpBridgeGates {
  return Object.fromEntries(
    MCP_BRIDGE_GATE_KEYS.map((key) => [key, key === "manage_marketing" ? manageMarketing : on])
  ) as McpBridgeGates;
}

function toolKeys(agentKey: string): string[] {
  return AGENT_TOOL_REGISTRY.find((agent) => agent.key === agentKey)?.tools.map((tool) => tool.toolKey) ?? [];
}

describe("Smart Lists and campaign drafts stay on owner surfaces", () => {
  it("is a Settings toggle on dashboard chat and Slack only", () => {
    for (const key of ["dashboard", "slack"] as const) {
      const tool = AGENT_TOOL_REGISTRY.find((agent) => agent.key === key)?.tools.find(
        (entry) => entry.toolKey === "manage_marketing"
      );
      expect(tool?.configurable).toBe(on);
      expect(tool?.defaultEnabled).toBe(on);
      expect(tool?.description.toLowerCase()).toContain("draft");
    }
    for (const key of ["voice", "sms", "webchat", "email"] as const) {
      expect(toolKeys(key)).not.toContain("manage_marketing");
    }
  });

  it("declares all five tools for an owner or manager when the toggle is on", () => {
    const owner = mcpBridgeDeclarations(gates(on), "owner").map((decl) => decl.name);
    const manager = mcpBridgeDeclarations(gates(on), "manager").map((decl) => decl.name);
    for (const name of MARKETING_TOOLS) {
      expect(owner).toContain(name);
      expect(manager).toContain(name);
    }
  });

  it("gives staff only list_segments, and hides all five when the toggle is off", () => {
    const staff = mcpBridgeDeclarations(gates(on), "staff").map((decl) => decl.name);
    expect(staff).toContain("list_segments");
    for (const name of MARKETING_TOOLS.slice(1)) {
      expect(staff).not.toContain(name);
    }
    const off = mcpBridgeDeclarations(gates(false), "owner").map((decl) => decl.name);
    for (const name of MARKETING_TOOLS) {
      expect(off).not.toContain(name);
    }
    expect(off).toContain("search_contacts");
  });

  it("declares no send or schedule argument on the draft tool", () => {
    const decl = mcpBridgeDeclarations(gates(on), "owner").find(
      (candidate) => candidate.name === "create_email_campaign_draft"
    );
    const properties = Object.keys(
      (decl?.parameters as { properties?: Record<string, unknown> } | undefined)
        ?.properties ?? {}
    );
    expect(properties).toContain("subject");
    expect(properties).toContain("bodyMd");
    for (const banned of ["sendAt", "send_at", "schedule", "send", "status", "business_id"]) {
      expect(properties).not.toContain(banned);
    }
    expect(decl?.description).toContain("never sends and never schedules");
  });

  it("tells the model drafts never send only when the tools are declared", () => {
    const declared = mcpBridgeToolsPreamble({
      creationToolsDeclared: false,
      marketingToolsDeclared: on,
      marketingManageToolsDeclared: on
    });
    for (const name of MARKETING_TOOLS) {
      expect(declared).toContain(name);
    }
    expect(declared).toContain("create_email_campaign_draft saves an UNSENT draft");
    expect(declared).toContain("never say a campaign was sent or scheduled");
    const hidden = mcpBridgeToolsPreamble({ creationToolsDeclared: false });
    expect(hidden).not.toContain("list_segments");
    expect(hidden).not.toContain("create_email_campaign_draft");
  });

  it("names only list_segments on a staff turn that declared no manage tools", () => {
    const staffDeclarations = mcpBridgeDeclarations(gates(on), "staff");
    const staff = mcpBridgeToolsPreamble({
      creationToolsDeclared: false,
      marketingToolsDeclared: mcpBridgeDeclaresMarketingTools({
        declarations: staffDeclarations
      }),
      marketingManageToolsDeclared: mcpBridgeDeclaresMarketingManageTools({
        declarations: staffDeclarations
      })
    });
    expect(staff).toContain("list_segments reads the saved contact segments");
    for (const name of MARKETING_TOOLS.slice(1)) {
      expect(staff).not.toContain(name);
    }
    const ownerDeclarations = mcpBridgeDeclarations(gates(on), "owner");
    const owner = mcpBridgeToolsPreamble({
      creationToolsDeclared: false,
      marketingToolsDeclared: mcpBridgeDeclaresMarketingTools({
        declarations: ownerDeclarations
      }),
      marketingManageToolsDeclared: mcpBridgeDeclaresMarketingManageTools({
        declarations: ownerDeclarations
      })
    });
    for (const name of MARKETING_TOOLS) {
      expect(owner).toContain(name);
    }
    expect(owner).toContain("UNSENT draft");
  });

  it("requires every manage_settings marketing tool before naming them", () => {
    expect(mcpBridgeDeclaresMarketingManageTools(null)).toBe(false);
    expect(mcpBridgeDeclaresMarketingManageTools(undefined)).toBe(false);
    expect(mcpBridgeDeclaresMarketingManageTools({ declarations: [] })).toBe(false);
    expect(
      mcpBridgeDeclaresMarketingManageTools({
        declarations: MARKETING_TOOLS.slice(1, 4).map((name) => ({ name }))
      })
    ).toBe(false);
    expect(
      mcpBridgeDeclaresMarketingManageTools({
        declarations: MARKETING_TOOLS.map((name) => ({ name }))
      })
    ).toBe(on);
  });

  it("detects list_segments in the turn's declarations", () => {
    expect(mcpBridgeDeclaresMarketingTools(null)).toBe(false);
    expect(mcpBridgeDeclaresMarketingTools(undefined)).toBe(false);
    expect(mcpBridgeDeclaresMarketingTools({ declarations: [] })).toBe(false);
    expect(
      mcpBridgeDeclaresMarketingTools({ declarations: [{ name: "search_contacts" }] })
    ).toBe(false);
    expect(
      mcpBridgeDeclaresMarketingTools({
        declarations: [{ name: "search_contacts" }, { name: "list_segments" }]
      })
    ).toBe(on);
  });

  it("pins the turn on committed marketing writes with honest notes", () => {
    for (const name of ["create_segment", "update_segment", "create_email_campaign_draft"]) {
      expect(mcpBridgeEffectCommitted(name, { ok: on, data: {} })).toBe(on);
    }
    expect(mcpBridgeEffectCommitted("list_segments", { ok: on, data: {} })).toBe(false);
    expect(mcpBridgeSideEffectNote("create_segment", { data: {} })).toContain("Smart List");
    expect(mcpBridgeSideEffectNote("update_segment", { data: {} })).toContain("updated");
    expect(mcpBridgeSideEffectNote("create_email_campaign_draft", { data: {} })).toContain(
      "Nothing was sent or scheduled"
    );
  });
});

describe("owner preamble marketing awareness", () => {
  it("inline preamble names the Smart List and campaign draft tools", () => {
    for (const name of MARKETING_TOOLS) {
      expect(OWNER_PREAMBLE).toContain(name);
    }
    expect(OWNER_PREAMBLE).toContain("UNSENT draft");
    expect(OWNER_PREAMBLE).toContain("never sends or schedules itself");
  });

  it("worker preamble describes the capability without naming undeclared tools", () => {
    for (const name of MARKETING_TOOLS) {
      expect(OWNER_WORKER_PREAMBLE).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
    expect(OWNER_WORKER_PREAMBLE).toContain("Smart Lists");
    expect(OWNER_WORKER_PREAMBLE).toContain("campaign drafts there stay unsent");
  });
});
