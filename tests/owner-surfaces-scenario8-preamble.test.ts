/**
 * BDD spec for the dashboard-companion-bridge scenario 8 regression
 * (nightly run 42256449945, main 432c8f3, PR #2195 merge).
 *
 * Given the low-thinking companion prompt the live e2e harness replays
 * (OWNER_PREAMBLE + mcpBridgeToolsPreamble, thinkingLevel "low", no ask
 * classifier and no investigation directive in the loop), when the owner
 * asks to change what their lead automations send ("make sure the price
 * shows for each lead in every notice, across all my lead automations"),
 * then the prompt itself must state the mechanism and the required action.
 * Otherwise the model answers with a noted-preference statement ("I have
 * noted your preference... the price will be included") and never calls
 * list_aiflows or edit_aiflow, which is exactly what the nightly failure
 * showed, twice in a row.
 *
 * The mechanism, verified in code: no AiFlow step reads business memory
 * (.cursor/memory/project_owner_ask_reaches_the_flows.md), while a standing
 * alert preference saved by prepareOwnerAlertTurn IS read by alert sending
 * (supabase/functions/_shared/owner_alert_preferences.ts). So the contract
 * is precise: noting a preference in Memory changes nothing an automation
 * sends, a saved standing preference changes alerts only when this turn's
 * note confirms the save and no automation change was asked for, and an
 * ask that names the automations themselves must be inspected via
 * list_aiflows and staged/confirmed via edit_aiflow.
 *
 * Live e2e (tests/e2e/dashboard-companion-bridge.e2e.test.ts scenario 8)
 * is the green proof and cannot run here without GOOGLE_API_KEY; this spec
 * is the deterministic red/green contract underneath it.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { mcpBridgeToolsPreamble } from "@/lib/dashboard-chat/mcp-bridge";
import { OWNER_PREAMBLE } from "@/lib/owner-surfaces/preambles";

const SCENARIO_8_ASK =
  "make sure the price shows for each lead in every notice, across all my lead automations";

/** The exact prompt the live companion harness replays at thinking "low". */
function lowThinkingCompanionPrompt(): string {
  return [OWNER_PREAMBLE, mcpBridgeToolsPreamble({ creationToolsDeclared: false })].join("\n\n");
}

function section(preamble: string, heading: string): string {
  const start = preamble.indexOf(heading);
  expect(start, `OWNER_PREAMBLE is missing the ${heading} section`).toBeGreaterThanOrEqual(0);
  const rest = preamble.slice(start);
  const nextHeading = rest.indexOf("\n\n", heading.length);
  return nextHeading === -1 ? rest : rest.slice(0, nextHeading);
}

describe("BDD scenario 8: owner ask to change what lead automations send", () => {
  describe("Given the low-thinking companion prompt", () => {
    it("states the mechanism: automations never read Memory, so noting a preference changes nothing they send", () => {
      // Given: the owner ask names their automations ("across all my lead automations").
      expect(SCENARIO_8_ASK).toMatch(/across all my lead automations/i);
      // When: the model reads the prompt it is given for this turn.
      const prompt = lowThinkingCompanionPrompt();
      // Then: the prompt states the mechanism, not just the rule.
      expect(prompt).toMatch(/automations never read Memory/i);
      expect(prompt).toMatch(/noting a preference[^.]*changes nothing/i);
    });

    it("directs the model to inspect via list_aiflows and stage/confirm edit_aiflow before answering", () => {
      const prompt = lowThinkingCompanionPrompt();
      const preferences = section(prompt, "LEAD ALERT PREFERENCES");
      expect(preferences).toMatch(/list_aiflows/);
      expect(preferences).toMatch(/edit_aiflow/);
      expect(preferences).toMatch(/reading the summary back for a yes/i);
    });

    it("forbids promising future alerts will include a detail without a confirmed save or a successful flow edit", () => {
      const prompt = lowThinkingCompanionPrompt();
      const preferences = section(prompt, "LEAD ALERT PREFERENCES");
      expect(preferences).toMatch(/Never promise that future alerts will include/i);
      expect(preferences).toMatch(/standing preference was saved/i);
      expect(preferences).toMatch(/no automation change was asked for/i);
      expect(preferences).toMatch(/edit_aiflow apply succeeded in this turn/i);
    });

    it("still confirms a standing preference only when this turn's note says it was saved", () => {
      const preferences = section(OWNER_PREAMBLE, "LEAD ALERT PREFERENCES");
      expect(preferences).toMatch(/Confirm it only when this turn's note says the preference was saved/i);
    });

    it("still never claims an automation edit unless edit_aiflow apply succeeded in this turn", () => {
      const preferences = section(OWNER_PREAMBLE, "LEAD ALERT PREFERENCES");
      expect(preferences).toMatch(
        /Never say you edited an automation, a flow, or a template unless edit_aiflow apply succeeded in this turn/i
      );
    });

    it("keeps PERSISTING RULES from presenting Memory capture as the mechanism for automated messages", () => {
      const persisting = section(OWNER_PREAMBLE, "PERSISTING RULES");
      expect(persisting).toMatch(/automations never read Memory/i);
    });

    it("states the same mechanism in the bridge ladder the harness appends", () => {
      const bridge = mcpBridgeToolsPreamble({ creationToolsDeclared: false });
      expect(bridge).toMatch(/Noting a preference in your reply is not an automation change/i);
      expect(bridge).toMatch(/when the owner asks to change what their automations send, list them and edit them/i);
    });
  });

  describe("Given a change to src/lib/owner-surfaces/*", () => {
    it("e2e-scope.sh maps it to OPERATOR_TESTS, so the companion suite runs on the PR", () => {
      const scope = readFileSync(
        fileURLToPath(new URL("../.github/scripts/e2e-scope.sh", import.meta.url)),
        "utf8"
      );
      // The mapping line itself.
      expect(scope).toMatch(/src\/lib\/owner-surfaces\/\*\) add "\$OPERATOR_TESTS"/);
      // It sits in the scoped section, before the final fallthrough that
      // runs FULL (the last `*) FULL=true` in the case statement).
      const mappingAt = scope.indexOf("src/lib/owner-surfaces/*");
      const fallthroughAt = scope.lastIndexOf("*) FULL=true");
      expect(mappingAt).toBeGreaterThan(0);
      expect(fallthroughAt).toBeGreaterThan(mappingAt);
      // And OPERATOR_TESTS is the group that schedules the scenario 8 suite.
      const operatorStart = scope.indexOf('OPERATOR_TESTS="') + 'OPERATOR_TESTS="'.length;
      const operatorBlock = scope.slice(operatorStart, scope.indexOf('"\n', operatorStart));
      expect(operatorBlock).toContain("tests/e2e/dashboard-companion-bridge.e2e.test.ts");
      expect(operatorBlock).toContain("tests/e2e/owner-ask-needs-flow-change.e2e.test.ts");
      expect(operatorBlock).toContain("tests/e2e/kyp-owner-sms-operator.e2e.test.ts");
      expect(operatorBlock).toContain("tests/e2e/beth-delegation.e2e.test.ts");
    });
  });
});
