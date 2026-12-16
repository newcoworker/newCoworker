import { describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import {
  buildDefinition,
  DEFAULT_ACCEPT_ACTIONS
} from "../scripts/oneshot/seed-clever-lead-accept-aiflow";
import { clickAttemptTargets } from "../vps/aiflow-render/actions.mjs";
import {
  CLEVER_ACCEPT_SETTLE_MS,
  CLEVER_ACCEPT_UNTIL_TEXT,
  CLEVER_BRIEFING_CONTINUE,
  CLEVER_BRIEFING_INTRO
} from "../supabase/functions/_shared/ai_flows/clever_accept_briefing";

/**
 * The "Clever Lead - Accept" seed must carry the "Claim this referral"
 * alternate target. On Dec 1 2026 the accept step's click_text "Accept" found
 * no control on a Clever Offers invitation because the page now shows a
 * primary button "Claim this referral" (flow ffb54048, run 37d49684). The
 * seed's first accept action tries "Accept" then that alternate, and the
 * built definition must validate through the SAME parser the dashboard +
 * CRUD API use.
 */

// The same defaults main() passes when the seed runs.
const OPTS = {
  integrationLabel: "Clever",
  matchText: "Clever referral",
  acceptActions: DEFAULT_ACCEPT_ACTIONS,
  skipWhenText: "already been claimed",
  qtEmailTo: "redacted01@example.com",
  agentName: "Dave Lane"
};

describe("seed-clever-lead-accept-aiflow", () => {
  it("accepts via 'Accept', then walks Next, Continue, and the intro button", () => {
    expect(DEFAULT_ACCEPT_ACTIONS).toEqual([
      {
        kind: "click_text",
        target: "Accept",
        alternateTargets: ["Claim this referral"]
      },
      { kind: "click_text_while_present", target: "Next" },
      {
        kind: "click_text_while_present",
        target: CLEVER_BRIEFING_CONTINUE,
        appearWithinMs: CLEVER_ACCEPT_SETTLE_MS,
        untilText: CLEVER_ACCEPT_UNTIL_TEXT
      },
      { kind: "click_text_while_present", target: CLEVER_BRIEFING_INTRO }
    ]);
  });

  it("builds a definition that passes flow schema validation", () => {
    const def = parseAiFlowDefinition(buildDefinition(OPTS));
    const accept = def.steps.find((step) => step.id === "accept");
    expect(accept).toBeDefined();
    expect(accept?.type).toBe("browse_action");
    const actions = (accept as { actions: unknown[] }).actions;
    expect(actions).toEqual(DEFAULT_ACCEPT_ACTIONS);
    expect((accept as { expectText?: string }).expectText).toBe("You just accepted");
  });

  it("clickAttemptTargets tries 'Accept' then 'Claim this referral'", () => {
    const first = DEFAULT_ACCEPT_ACTIONS[0] as {
      target: string;
      alternateTargets: string[];
    };
    expect(clickAttemptTargets(first)).toEqual(["Accept", "Claim this referral"]);
  });
});
