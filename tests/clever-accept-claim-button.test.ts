import { describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import {
  buildDefinition,
  DEFAULT_ACCEPT_ACTIONS
} from "../scripts/oneshot/seed-clever-lead-accept-aiflow";
import { clickAttemptTargets } from "../vps/aiflow-render/actions.mjs";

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
  it("accepts via 'Accept' with 'Claim this referral' as the only alternate", () => {
    expect(DEFAULT_ACCEPT_ACTIONS).toHaveLength(2);
    expect(DEFAULT_ACCEPT_ACTIONS[0]).toEqual({
      kind: "click_text",
      target: "Accept",
      alternateTargets: ["Claim this referral"]
    });
    // The Next loop is untouched.
    expect(DEFAULT_ACCEPT_ACTIONS[1]).toEqual({
      kind: "click_text_while_present",
      target: "Next"
    });
  });

  it("builds a definition that passes flow schema validation", () => {
    const def = parseAiFlowDefinition(buildDefinition(OPTS));
    const accept = def.steps.find((step) => step.id === "accept");
    expect(accept).toBeDefined();
    expect(accept?.type).toBe("browse_action");
    const actions = (accept as { actions: unknown[] }).actions;
    expect(actions).toHaveLength(2);
    expect(actions[0]).toEqual({
      kind: "click_text",
      target: "Accept",
      alternateTargets: ["Claim this referral"]
    });
  });

  it("clickAttemptTargets tries 'Accept' then 'Claim this referral'", () => {
    const first = DEFAULT_ACCEPT_ACTIONS[0] as {
      target: string;
      alternateTargets: string[];
    };
    expect(clickAttemptTargets(first)).toEqual(["Accept", "Claim this referral"]);
  });
});
