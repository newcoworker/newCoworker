import { describe, expect, it } from "vitest";
import {
  prependAssignedAgentToLadder,
  type AssignedAgent,
  type ReachLadderTarget
} from "../supabase/functions/_shared/ai_flows/reach_assigned_agent";

/**
 * reachAssignedAgentFirst: the dialed contact's assigned agent rings FIRST
 * on the reach ladder, then the authored refs. The pure ordering rule only
 * (no I/O): the worker resolves the agent and calls this after rotation, so
 * rotateFirst still orders the authored refs exactly as before.
 */

const SAM_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PAT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ALEX_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const sam: ReachLadderTarget = {
  name: "Sam Rivera",
  e164: "+16025550993",
  refId: SAM_ID,
  source: "employee"
};
const pat: ReachLadderTarget = {
  name: "Pat Example",
  e164: "+16025550994",
  refId: PAT_ID,
  source: "employee"
};
const alex: ReachLadderTarget = {
  name: "Alex Sample",
  e164: "+16025550995",
  refId: ALEX_ID,
  source: "employee"
};

const patAgent: AssignedAgent = { memberId: PAT_ID, name: "Pat Example", phone: "+16025550994" };

describe("prependAssignedAgentToLadder", () => {
  it("prepends the assigned agent before the authored refs", () => {
    expect(prependAssignedAgentToLadder([sam, alex], patAgent)).toEqual([
      { name: "Pat Example", e164: "+16025550994", refId: PAT_ID, source: "employee" },
      sam,
      alex
    ]);
  });

  it("is a no-op when the contact has no assigned agent", () => {
    expect(prependAssignedAgentToLadder([sam, pat], null)).toEqual([sam, pat]);
  });

  it("never rings the same person twice: an already-listed owner keeps their position", () => {
    // Pat is already second (e.g. after rotation put her there); the
    // prepend is skipped, so she rings exactly once, where she already is.
    expect(prependAssignedAgentToLadder([sam, pat, alex], patAgent)).toEqual([
      sam,
      pat,
      alex
    ]);
    // Same when the owner already rings first.
    expect(
      prependAssignedAgentToLadder([pat, sam], patAgent)
    ).toEqual([pat, sam]);
  });

  it("does not dedupe against a contact ref with the same id string", () => {
    // A contacts-row id and a roster id live in different tables: only an
    // employee ref with the same roster id is the same person.
    const asContact: ReachLadderTarget = { ...pat, source: "contact" };
    expect(prependAssignedAgentToLadder([sam, asContact], patAgent)).toEqual([
      { name: "Pat Example", e164: "+16025550994", refId: PAT_ID, source: "employee" },
      sam,
      asContact
    ]);
  });

  it("does not mutate the input ladder", () => {
    const ladder = [sam, alex];
    const out = prependAssignedAgentToLadder(ladder, patAgent);
    expect(ladder).toEqual([sam, alex]);
    expect(out).not.toBe(ladder);
  });
});
