import { describe, expect, it, vi } from "vitest";

// The Meta CAPI stage hook makes its own DB reads; mocking it keeps the
// import graph quiet (same mock as tests/needs-human.test.ts).
vi.mock("../supabase/functions/_shared/ai_flows/meta_capi.ts", () => ({
  recordStageChangeForMeta: vi.fn(async () => false)
}));

import { NEEDS_HUMAN_TEAM_FLOW_NAME, TEAM_FIRST_FLOW_DEFINITION } from "../supabase/functions/_shared/needs_human";
import { needsHumanTeamFlowDefinition } from "../src/lib/ai-flows/needs-human-flow";

/**
 * The platform team-first fallback (supabase/functions/_shared/needs_human.ts)
 * restores the seeded flow by name when no flow enqueues, so the setting
 * works even when the hand-built automation is missing. The Deno side cannot
 * import the Node definition, so it carries a lockstep copy; this pins the
 * two together. If the Node definition changes, update the Deno copy in the
 * same PR.
 */
describe("team-first seeded flow definition parity", () => {
  it("the Deno-side definition matches the Node seeded flow exactly", () => {
    expect(TEAM_FIRST_FLOW_DEFINITION).toEqual(needsHumanTeamFlowDefinition());
  });

  it("the Deno-side flow name matches the managed name", () => {
    expect(NEEDS_HUMAN_TEAM_FLOW_NAME).toBe("Human handoff \u2014 offer to team first");
  });
});
