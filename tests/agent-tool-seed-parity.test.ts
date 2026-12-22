import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEPLOY_CLIENT_SH,
  extractWorkflowJqProgram,
  renderWorkflowSeed,
  type SeedWorkflow
} from "../debug/_workflow-seed";
import { AGENT_TOOL_REGISTRY, findAgentToolDefinition } from "@/lib/agent-tools/registry";
import { TOOL_GATES, baseToolKey, toolSurface } from "@/lib/agent-tools/rowboat-gates";

/**
 * DRIFT GUARD: the registry (what each coworker SHOULD have), the Rowboat
 * workflow seed (what a fresh provision actually declares), the dispatcher
 * allowlist (what /api/rowboat/tool-call will fulfil), and the voice
 * bridge's declarations must stay in lockstep, every past gap (missing
 * scheduling tools on old boxes, the inline generate_image parity bug, the
 * send_whatsapp seed gap) was exactly this drift.
 *
 * The seed is validated by EXECUTING the WORKFLOW_JSON jq program extracted
 * from vps/scripts/deploy-client.sh (see debug/_workflow-seed.ts), so a jq
 * syntax error or a stray apostrophe fails THIS test instead of the next
 * tenant's provision, and the assertions read structured JSON, not regexes.
 *
 * When this test fails after you add a tool: update the deploy-client.sh
 * seed (agent lists + workflow declaration), the dispatcher gates, and then
 * retrofit live boxes with `tsx debug/reseed-agent-tool-parity.ts --all`.
 */

const seed: SeedWorkflow = renderWorkflowSeed();

const agentTools = new Map(seed.agents.map((a) => [a.name, a.tools]));
const workflowToolNames = new Set(seed.tools.map((t) => t.name));

/** Registry toolKey → Rowboat seed name(s) per surface, with by-design exemptions. */
const DASHBOARD_NAME_MAP: Record<string, string[] | null> = {
  // Fulfilled by the chat-worker's email adapter (/api/voice/tools/dashboard-email),
  // not a Rowboat-declared tool, the worker intercepts email intents itself.
  send_email: null,
  send_sms: ["send_sms"],
  send_whatsapp: ["send_whatsapp"],
  // Deferred send_sms gets its own owner-framed twin (the bare customer
  // declaration is hard-framed to "only ever text THEM", wrong for an owner
  // naming a contact). Owner decision, Aug 29 2026: every worker schedules
  // texts.
  schedule_text: ["dashboard_schedule_text"],
  // Worker-intercepted memory capture rides its own Rowboat tool name.
  memory_capture: ["owner_append_business_memory"],
  run_aiflow: ["dashboard_list_aiflows", "dashboard_run_aiflow"],
  // Custom tables: three Settings toggles over ten seed names, because
  // reads, row writes, and schema work are the three questions an owner
  // actually has an opinion about. Ten switches would bury the page, the
  // same reasoning that puts list_aiflows on run_aiflow's toggle.
  custom_table_read: [
    "dashboard_custom_table_list",
    "dashboard_custom_table_find_rows",
    "dashboard_custom_table_history"
  ],
  custom_table_write: [
    "dashboard_custom_table_add_row",
    "dashboard_custom_table_update_row",
    "dashboard_custom_table_delete_row",
    "dashboard_custom_table_undo"
  ],
  custom_table_manage: [
    "dashboard_custom_table_create",
    "dashboard_custom_table_update_schema",
    "dashboard_custom_table_delete",
    "dashboard_custom_table_restore"
  ],
  // Edit-automations parity with the inline dashboard path (PR: Amy
  // backup-worker fixes). The worker fallback stages and applies edits
  // through the SAME edit-flow-tool.ts core, so both names share the single
  // edit_aiflow toggle. Gating on the worker path is toggle-only: the
  // Rowboat webhook carries no caller identity, so the inline path's
  // manage_aiflows role bar cannot be enforced there.
  edit_aiflow: ["dashboard_edit_aiflow", "dashboard_undo_aiflow_edit"],
  // INLINE-ONLY by design: the dashboard settings-mutation tool is declared
  // only where the authed caller's manage_settings role is verified per turn
  // (the inline Gemini path). The Rowboat OwnerCoworker fallback carries no
  // caller role, so it deliberately gets no dashboard_ twin.
  update_notification_preferences: null,
  // INLINE-ONLY by design: irreversible opt-out suppression + run cancels
  // may only be declared on owner-verified surfaces (inline dashboard chat,
  // the owner-SMS operator turn). The Rowboat paths carry no caller
  // identity, so neither agent gets a twin, the customer-facing texting
  // coworker especially must never hold this tool.
  flag_contact_spam: null,
  // INLINE-ONLY for the same reason: "stop texting X" is an owner decision
  // about the coworker's own behavior; a customer-facing agent must not be
  // able to mute (or re-enable) threads.
  set_contact_reply_mode: null,
  // INLINE-ONLY, and the sharpest case of the rule: the roster decides who
  // receives leads. A customer talking to the texting coworker must never be
  // able to add themselves to it, or take a real teammate off it.
  manage_employee: null,
  // The MCP-bridge gate groups (src/lib/dashboard-chat/mcp-bridge.ts)
  // are all INLINE-ONLY by design, the update_notification_preferences
  // posture generalized: bridged tools run as the authed caller's verified
  // identity through requireMcpBusinessRole per call, and the Rowboat
  // fallback carries no caller identity, so none of them get dashboard_
  // twins in the seed.
  read_business_data: null,
  manage_contacts: null,
  manage_flows: null,
  manage_agents: null,
  update_business_profile: null,
  update_business_knowledge: null,
  manage_coworker_tools: null,
  manage_meetings: null,
  manage_marketing: null
};

const WEBCHAT_CANONICAL = [
  "webchat_business_knowledge_lookup",
  "webchat_capture_lead",
  "webchat_calendar_find_slots",
  "webchat_calendar_search_events",
  "webchat_calendar_book_appointment",
  "webchat_document_share"
];

function registrySurface(key: "dashboard" | "sms" | "webchat" | "voice") {
  const agent = AGENT_TOOL_REGISTRY.find((a) => a.key === key);
  if (!agent) throw new Error(`registry surface ${key} missing`);
  return agent;
}

describe("workflow seed (deploy-client.sh) executes and has the expected shape", () => {
  it("renders via jq with all six agents and the Coworker start agent", () => {
    expect(seed.agents.map((a) => a.name)).toEqual([
      "Coworker",
      "CoworkerLocal",
      "OwnerCoworker",
      "OwnerCoworkerLocal",
      "WebchatCoworker",
      "WebchatCoworkerLocal"
    ]);
    expect((seed as unknown as { startAgent: string }).startAgent).toBe("Coworker");
  });

  it("contains no apostrophes in the jq program (bash would truncate the seed)", () => {
    // extractWorkflowJqProgram throws when the program's first apostrophe is
    // not the closing quote, rendering above already proved it, but assert
    // explicitly so the failure message names the real constraint.
    const shText = fs.readFileSync(path.join(process.cwd(), DEPLOY_CLIENT_SH), "utf8");
    expect(() => extractWorkflowJqProgram(shText)).not.toThrow();
  });

  it("every tool a seeded agent declares has a workflow-level declaration", () => {
    for (const agent of seed.agents) {
      for (const tool of agent.tools) {
        expect(workflowToolNames.has(tool), `${agent.name} declares undeclared tool ${tool}`).toBe(
          true
        );
      }
    }
  });

  it("the Local spend-cap twins mirror their primary agent's tool surface exactly", () => {
    expect(agentTools.get("CoworkerLocal")).toEqual(agentTools.get("Coworker"));
    // Deliberate exception (PR #2291 rework): OwnerCoworkerLocal carries
    // the primary surface MINUS owner_append_business_memory. Local
    // over-cap turns must never write memory, so the local twin has no
    // memory tool at all (and the worker skips background capture for
    // local turns too).
    expect(agentTools.get("OwnerCoworkerLocal")).toEqual(
      (agentTools.get("OwnerCoworker") ?? []).filter((t) => t !== "owner_append_business_memory")
    );
    expect(agentTools.get("OwnerCoworkerLocal")).not.toContain("owner_append_business_memory");
    expect(agentTools.get("WebchatCoworkerLocal")).toEqual(agentTools.get("WebchatCoworker"));
  });
});

describe("registry ↔ seed parity per surface", () => {
  it("dashboard: every configurable registry tool is declared on OwnerCoworker (or exempt by design)", () => {
    const owner = agentTools.get("OwnerCoworker") ?? [];
    for (const tool of registrySurface("dashboard").tools) {
      if (!tool.configurable) continue;
      const mapped = DASHBOARD_NAME_MAP[tool.toolKey];
      if (mapped === null) continue; // by-design exemption
      const names = mapped ?? [`dashboard_${tool.toolKey}`];
      for (const name of names) {
        expect(owner, `dashboard tool ${tool.toolKey} → ${name} missing from OwnerCoworker seed`)
          .toContain(name);
      }
    }
  });

  it("sms: every configurable registry tool is declared bare on Coworker", () => {
    const coworker = agentTools.get("Coworker") ?? [];
    for (const tool of registrySurface("sms").tools) {
      if (!tool.configurable) continue;
      expect(coworker, `sms tool ${tool.toolKey} missing from Coworker seed`).toContain(
        tool.toolKey
      );
    }
  });

  it("webchat: the seed list is EXACTLY the restricted canonical set (threat model)", () => {
    expect([...(agentTools.get("WebchatCoworker") ?? [])].sort()).toEqual(
      [...WEBCHAT_CANONICAL].sort()
    );
    // Registry webchat tools all map onto that set (no registry tool without
    // a seed twin, no seed twin without a registry toggle).
    const fromRegistry = registrySurface("webchat")
      .tools.map((t) => `webchat_${t.toolKey}`)
      .sort();
    expect(fromRegistry).toEqual([...WEBCHAT_CANONICAL].sort());
  });
});

describe("seed ↔ dispatcher (TOOL_GATES) parity", () => {
  it("every seeded webhook tool has a dispatcher gate (unknown names fail closed)", () => {
    for (const tool of seed.tools) {
      if (tool.isWebhook !== true) continue; // worker-intercepted (owner_append_business_memory)
      expect(TOOL_GATES[tool.name], `webhook tool ${tool.name} has no TOOL_GATES entry`).toBeTruthy();
    }
  });

  it("every gate resolves to a real registry toggle", () => {
    for (const [name, gate] of Object.entries(TOOL_GATES)) {
      expect(
        findAgentToolDefinition(gate.agentKey, gate.toolKey),
        `gate ${name} points at unknown registry toggle ${gate.agentKey}/${gate.toolKey}`
      ).not.toBeNull();
    }
  });

  it("the webchat_ gate allowlist is exactly the canonical webchat set", () => {
    const webchatGates = Object.keys(TOOL_GATES)
      .filter((n) => n.startsWith("webchat_"))
      .sort();
    expect(webchatGates).toEqual([...WEBCHAT_CANONICAL].sort());
  });

  it("name-prefix helpers classify every seed name onto the right surface", () => {
    expect(baseToolKey("dashboard_document_list")).toBe("document_list");
    expect(baseToolKey("webchat_capture_lead")).toBe("capture_lead");
    expect(baseToolKey("send_sms")).toBe("send_sms");
    expect(toolSurface("dashboard_document_list")).toBe("dashboard");
    expect(toolSurface("webchat_capture_lead")).toBe("webchat");
    expect(toolSurface("send_email")).toBe("sms");
  });
});

describe("registry ↔ voice bridge parity", () => {
  it("every registry voice tool is declared in the bridge's tool-declarations", () => {
    const declText = fs.readFileSync(
      path.join(process.cwd(), "vps/voice-bridge/src/tool-declarations.ts"),
      "utf8"
    );
    for (const tool of registrySurface("voice").tools) {
      expect(
        declText.includes(`name: "${tool.toolKey}"`),
        `voice tool ${tool.toolKey} missing from vps/voice-bridge/src/tool-declarations.ts`
      ).toBe(true);
    }
  });

  it("sms and voice notify_team declare optional leadType", () => {
    const notify = seed.tools.find((t) => t.name === "notify_team");
    expect(notify, "sms seed is missing notify_team").toBeTruthy();
    const props =
      ((notify?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties) ??
      {};
    expect(props.leadType, "sms notify_team is missing leadType").toBeTruthy();
    const declText = fs.readFileSync(
      path.join(process.cwd(), "vps/voice-bridge/src/tool-declarations.ts"),
      "utf8"
    );
    expect(declText).toMatch(/leadType:\s*\{/);
  });
});
