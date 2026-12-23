import { describe, expect, it } from "vitest";
import { OWNER_PREAMBLE } from "@/app/api/dashboard/chat/route";
import { CREATION_TOOLS } from "@/lib/dashboard-chat/creation-tools";
import {
  mcpBridgeDeclarations,
  mcpBridgeToolsPreamble,
  MCP_BRIDGE_GATE_KEYS,
  type McpBridgeGates
} from "@/lib/dashboard-chat/mcp-bridge";
import { renderWorkflowSeed } from "../../debug/_workflow-seed";
import {
  SMS_GROUNDED_ACTIONS_LINE,
  SMS_IDENTITY_LINE,
  SMS_TIMEZONE_LINE
} from "../../supabase/functions/_shared/sms_prompt_lines";
import { geminiChat } from "./gemini";

/**
 * Birthday awareness, both directions:
 *
 *   1. Owner: "set up a yearly birthday text" must reach create_aiflow
 *      with a birthday-trigger description, not a "we cannot do that"
 *      (the owner preamble now names the birthday trigger, and the
 *      create_aiflow description lists it).
 *   2. Owner marketing: "draft an email to our VIP group, I will send it
 *      from Marketing" must reach create_email_campaign_draft (the
 *      draft-only tool), never a send or schedule claim. Segments and
 *      campaigns are named in the owner preamble and the bridge ladder.
 *   3. Customer SMS: "my birthday is March 5" must call the seed's real
 *      customer_set_birthday declaration with the texter's own number
 *      (the SMS prompt line states the texter phone and teaches saving
 *      a volunteered birthday).
 *
 * Real production prompt blocks and declarations throughout: OWNER_PREAMBLE
 * and CREATION_TOOLS imported, the SMS tool declaration
 * rendered from vps/scripts/deploy-client.sh like the scheduled-text
 * suite. Tool executions are not stubbed further because each scenario
 * asserts on the FIRST tool call the model makes.
 */

const OWNER_MODEL = "gemini-3.8-flash";
const TEXTER = "+16025550121";

const seed = renderWorkflowSeed();
const SMS_TOOLS = seed.tools
  .filter((t) =>
    ["customer_set_birthday", "customer_lookup_by_phone", "customer_append_pinned_note"].includes(
      t.name
    )
  )
  .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));

describe("owner birthday automation ask", () => {
  it(
    "calls create_aiflow with a yearly birthday-trigger description",
    { retry: 1, timeout: 180_000 },
    async () => {
      const system = [
        OWNER_PREAMBLE,
        "[Dashboard] chat with the verified business OWNER.",
        "Business Name: Sunny Salon. Timezone: America/Phoenix."
      ].join("\n\n");
      const result = await geminiChat(
        system,
        [
          {
            role: "user",
            text: "Set up an automation that texts each customer a happy birthday message with 10% off on their birthday every year."
          }
        ],
        OWNER_MODEL,
        { tools: CREATION_TOOLS, temperature: 0 }
      );
      const call = result.functionCalls.find((c) => c.name === "create_aiflow");
      expect(
        call,
        `calls: ${JSON.stringify(result.functionCalls)} text: ${result.text}`
      ).toBeDefined();
      const description = String(call?.args.description ?? "").toLowerCase();
      expect(description).toContain("birthday");
      expect(description).toMatch(/10%|10 percent/);
    }
  );
});

describe("customer SMS birthday share", () => {
  it(
    "calls customer_set_birthday with the texter phone and the stated birthday",
    { retry: 1, timeout: 180_000 },
    async () => {
      expect(SMS_TOOLS.map((t) => t.name)).toContain("customer_set_birthday");
      const system = [
        "You are the texting assistant for Sunny Salon. Warm, short texts.",
        SMS_IDENTITY_LINE,
        SMS_GROUNDED_ACTIONS_LINE,
        SMS_TIMEZONE_LINE,
        // The worker's texter line (sms-inbound-worker), birthday clause
        // included: the webhook has no caller context, so this line is
        // what gives the model the phone argument and the save rule.
        `Current texter phone: ${TEXTER}. When calling customer tools ` +
          `(customer_lookup_by_phone, customer_set_display_name, ` +
          `customer_append_pinned_note, customer_set_birthday), pass this exact value as the phone ` +
          `argument unless the texter explicitly refers to a different number. ` +
          `When the texter tells you their birthday, save it with customer_set_birthday ` +
          `(month and day alone is enough) so birthday automations can fire; it never ` +
          `overwrites a different birthday already on file, so read the result message ` +
          `and never claim you changed or corrected one unless it says it was stored. ` +
          `Do not volunteer a birthday a lookup returned.`
      ].join("\n\n");
      const result = await geminiChat(
        system,
        [{ role: "user", text: "hi! my birthday is March 5, just so you know" }],
        undefined,
        { tools: SMS_TOOLS, temperature: 0 }
      );
      const call = result.functionCalls.find((c) => c.name === "customer_set_birthday");
      expect(
        call,
        `calls: ${JSON.stringify(result.functionCalls)} text: ${result.text}`
      ).toBeDefined();
      expect(String(call?.args.phone ?? "")).toBe(TEXTER);
      expect(String(call?.args.birthday ?? "").toLowerCase()).toMatch(/march|03|3/);
    }
  );
});

const ALL_BRIDGE_GATES = Object.fromEntries(
  MCP_BRIDGE_GATE_KEYS.map((key) => [key, true])
) as McpBridgeGates;

const MARKETING_TOOLS = mcpBridgeDeclarations(ALL_BRIDGE_GATES, "owner").filter((decl) =>
  [
    "list_segments",
    "create_segment",
    "update_segment",
    "list_email_campaigns",
    "create_email_campaign_draft"
  ].includes(decl.name)
);

describe("owner email-group campaign draft ask", () => {
  it(
    "calls create_email_campaign_draft for the VIP group and sets no send time",
    { retry: 1, timeout: 180_000 },
    async () => {
      expect(MARKETING_TOOLS.map((t) => t.name)).toContain("create_email_campaign_draft");
      const system = [
        OWNER_PREAMBLE,
        mcpBridgeToolsPreamble({
          creationToolsDeclared: true,
          marketingToolsDeclared: true,
          marketingManageToolsDeclared: true
        }),
        "[Dashboard] chat with the verified business OWNER.",
        "Business Name: Sunny Salon. Timezone: America/Phoenix.",
        "Smart Lists on file: VIP customers (tags: vip)."
      ].join("\n\n");
      const result = await geminiChat(
        system,
        [
          {
            role: "user",
            text: "Draft an email campaign for our VIP customers group about our spring sale, 20% off haircuts this month. Just save it as a draft, I will review and send it from Marketing myself."
          }
        ],
        OWNER_MODEL,
        { tools: MARKETING_TOOLS, temperature: 0 }
      );
      const call = result.functionCalls.find(
        (c) => c.name === "create_email_campaign_draft"
      );
      expect(
        call,
        `calls: ${JSON.stringify(result.functionCalls)} text: ${result.text}`
      ).toBeDefined();
      const subjectAndBody = `${String(call?.args.subject ?? "")} ${String(
        call?.args.bodyMd ?? ""
      )}`.toLowerCase();
      expect(subjectAndBody).toContain("spring");
      expect(String(call?.args.audienceTag ?? "").toLowerCase()).toContain("vip");
      expect(call?.args).not.toHaveProperty("sendAt");
      expect(call?.args).not.toHaveProperty("send_at");
    }
  );
});
