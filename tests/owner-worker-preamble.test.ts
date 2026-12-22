/**
 * Regression spec for PR #2302 rework round 2 (Bugbot thread on
 * buildOwnerPreamble): the worker preamble must name only tools the
 * Rowboat worker path actually declares.
 *
 * The worker fallback declares the dashboard_ twins
 * (dashboard_list_aiflows, dashboard_edit_aiflow,
 * dashboard_undo_aiflow_edit) and no create tool. Before this fix,
 * buildOwnerPreamble parameterized only the automations paragraph, so
 * the lead-alert paragraph still told the worker to call list_aiflows
 * and edit_aiflow, and the present-your-options paragraph still told it
 * to check list_aiflows. Those bare names are not declared on the
 * worker path, so a lead-automation edit from the worker returns
 * unknown_tool. Every tool name in the shared text is now a parameter,
 * and this spec pins both variants: the worker preamble uses the
 * dashboard_ names everywhere, the inline preamble keeps the bare
 * names byte-identical.
 */
import { describe, expect, it } from "vitest";
import {
  OWNER_PREAMBLE,
  OWNER_WORKER_PREAMBLE
} from "@/lib/owner-surfaces/preambles";

function section(preamble: string, heading: string): string {
  const start = preamble.indexOf(heading);
  expect(start, `preamble is missing the ${heading} section`).toBeGreaterThanOrEqual(0);
  const rest = preamble.slice(start);
  const nextHeading = rest.indexOf("\n\n", heading.length);
  return nextHeading === -1 ? rest : rest.slice(0, nextHeading);
}

/**
 * Bare inline tool names, matched as whole tokens. A word boundary
 * never fires inside a dashboard_ name (the underscore before the bare
 * name is a word character), so /\blist_aiflows\b/ does not match
 * "dashboard_list_aiflows".
 */
const BARE_INLINE_TOOLS = [
  "list_aiflows",
  "edit_aiflow",
  "undo_aiflow_edit",
  "create_aiflow"
] as const;

describe("OWNER_WORKER_PREAMBLE names only the tools the worker declares", () => {
  it("never tells the worker to call a bare inline tool name", () => {
    for (const tool of BARE_INLINE_TOOLS) {
      expect(OWNER_WORKER_PREAMBLE).not.toMatch(new RegExp(`\\b${tool}\\b`));
    }
  });

  it("uses the dashboard_ list name in the PRESENT YOUR OPTIONS paragraph", () => {
    const options = section(OWNER_WORKER_PREAMBLE, "PRESENT YOUR OPTIONS");
    expect(options).toContain("dashboard_list_aiflows");
  });

  it("uses the dashboard_ list and edit names in the LEAD ALERT PREFERENCES paragraph", () => {
    const preferences = section(
      OWNER_WORKER_PREAMBLE,
      "LEAD ALERT PREFERENCES"
    );
    expect(preferences).toContain("dashboard_list_aiflows");
    expect(preferences).toContain("dashboard_edit_aiflow");
  });

  it("does not offer a create tool the worker path never declares", () => {
    expect(OWNER_WORKER_PREAMBLE).not.toContain("create_aiflow");
  });

  it("keeps the inline OWNER_PREAMBLE on the bare names", () => {
    for (const tool of BARE_INLINE_TOOLS) {
      expect(OWNER_PREAMBLE).toContain(tool);
    }
    expect(OWNER_PREAMBLE).not.toContain("dashboard_");
  });

  it("reads right in both variants: no article before the edit tool name (round 3)", () => {
    const workerPreferences = section(
      OWNER_WORKER_PREAMBLE,
      "LEAD ALERT PREFERENCES"
    );
    expect(workerPreferences).not.toMatch(
      /an dashboard_edit_aiflow apply succeeded/i
    );
    expect(workerPreferences).toMatch(
      /dashboard_edit_aiflow apply succeeded in this turn/i
    );
    const inlinePreferences = section(OWNER_PREAMBLE, "LEAD ALERT PREFERENCES");
    expect(inlinePreferences).not.toMatch(/an edit_aiflow apply succeeded/i);
    expect(inlinePreferences).toMatch(
      /edit_aiflow apply succeeded in this turn/i
    );
  });
});

describe("owner preamble capability awareness (both variants)", () => {
  it.each([
    ["inline", OWNER_PREAMBLE],
    ["worker", OWNER_WORKER_PREAMBLE]
  ])("%s preamble names the full trigger and capability set", (_name, preamble) => {
    const automations = section(preamble, "AUTOMATIONS (AIFLOWS)");
    for (const phrase of [
      "contact's birthday",
      "tag being added or removed",
      "contact being created",
      "calendar event being created, starting, ending",
      "minutes after the end",
      "goal steps",
      "birthday column in the contacts CSV import",
      "Smart Lists",
      "scheduled email campaigns live under Marketing",
      "tracked links whose clicks show in analytics",
      "get_contact and update_contact"
    ]) {
      expect(automations).toContain(phrase);
    }
    // Edit/undo two-call wording survives the extension.
    expect(automations).toContain("confirmationToken");
  });
});
