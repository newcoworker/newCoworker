import { describe, expect, it } from "vitest";
import {
  prependAssignedAgentToLadder,
  selectReachStampMemberId,
  type AssignedAgent,
  type ReachLadderTarget
} from "../supabase/functions/_shared/ai_flows/reach_assigned_agent";

/**
 * reachAssignedAgentFirst: the dialed contact's assigned agent rings FIRST
 * on the reach ladder, then the authored refs. The pure ordering rule only
 * (no I/O): the worker resolves the agent and calls this after rotation, so
 * rotateFirst still orders the authored refs exactly as before.
 *
 * Round 3: an assigned agent already on the ladder moves to the front
 * (dropping the later copy) instead of keeping their position, so they ring
 * exactly once and first. The rotation cursor stamp still goes to the
 * authored rotation winner, computed from the authored order before the
 * move: a rung never takes the stamp only because it moved.
 */

const SAM_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PAT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ALEX_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const JORDAN_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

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
const alexAgent: AssignedAgent = { memberId: ALEX_ID, name: "Alex Sample", phone: "+16025550995" };
const samAgent: AssignedAgent = { memberId: SAM_ID, name: "Sam Rivera", phone: "+16025550993" };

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

  it("moves an already-listed owner to the front and rings them exactly once", () => {
    // Round 3: Pat is already second (e.g. after rotation put her there);
    // she moves to the front and the later copy is dropped, so she rings
    // exactly once and first. The old rule kept her position.
    expect(prependAssignedAgentToLadder([sam, pat, alex], patAgent)).toEqual([
      pat,
      sam,
      alex
    ]);
    // Same when the owner already rings first: no change, still once.
    expect(
      prependAssignedAgentToLadder([pat, sam], patAgent)
    ).toEqual([pat, sam]);
  });

  it("rings the assigned agent first for every owner on refs [D, G, A]", () => {
    // Round 3 scenarios, refs [Sam, Pat, Alex], no rotation.
    expect(prependAssignedAgentToLadder([sam, pat, alex], patAgent)).toEqual([
      pat,
      sam,
      alex
    ]);
    expect(prependAssignedAgentToLadder([sam, pat, alex], alexAgent)).toEqual([
      alex,
      sam,
      pat
    ]);
    expect(prependAssignedAgentToLadder([sam, pat, alex], samAgent)).toEqual([
      sam,
      pat,
      alex
    ]);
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

  it("does not mutate the input ladder when moving an already-listed owner", () => {
    const ladder = [sam, pat, alex];
    const out = prependAssignedAgentToLadder(ladder, patAgent);
    expect(ladder).toEqual([sam, pat, alex]);
    expect(out).not.toBe(ladder);
    expect(out).toEqual([pat, sam, alex]);
  });
});

describe("selectReachStampMemberId", () => {
  // The stamp is computed from the authored order (rotated, before any
  // assigned-agent move) against the availability-filtered rung: the first
  // authored rung that survived the filter owns the stamp.
  const entry = (memberId: string | undefined, e164: string) => ({ memberId, e164 });
  const samEntry = entry(SAM_ID, "+16025550993");
  const patEntry = entry(PAT_ID, "+16025550994");
  const alexEntry = entry(ALEX_ID, "+16025550995");
  const jordanEntry = entry(JORDAN_ID, "+16025550996");

  it("stamps the authored rotation winner, never the prepended assigned agent", () => {
    // rotateFirst 2 on refs [sam, pat, alex] with sam the rotation winner
    // and the contact owned by jordan (off the authored ladder): ring order
    // is jordan, sam, pat, alex, and only sam gets last_reach_first_at.
    expect(
      selectReachStampMemberId(
        [jordanEntry, samEntry, patEntry, alexEntry],
        [samEntry, patEntry, alexEntry]
      )
    ).toBe(SAM_ID);
  });

  it("stamps the next authored rung when the rotation winner is filtered out", () => {
    // Sam is on time off, so the availability filter dropped him: the stamp
    // falls to the next authored rung, still never to the prepended agent.
    expect(
      selectReachStampMemberId(
        [jordanEntry, patEntry, alexEntry],
        [samEntry, patEntry, alexEntry]
      )
    ).toBe(PAT_ID);
  });

  it("stamps nobody when only the prepended agent remains", () => {
    expect(
      selectReachStampMemberId([jordanEntry], [samEntry, patEntry, alexEntry])
    ).toBeUndefined();
  });

  it("keeps today's rule when nobody was prepended", () => {
    expect(
      selectReachStampMemberId(
        [samEntry, patEntry, alexEntry],
        [samEntry, patEntry, alexEntry]
      )
    ).toBe(SAM_ID);
  });

  it("stamps the owner when the owner IS the rotation winner", () => {
    // Round 3: Pat won rotation (authored order starts with her), so the
    // move to the front changes nothing about the stamp: she won it.
    expect(
      selectReachStampMemberId(
        [patEntry, samEntry, alexEntry],
        [patEntry, samEntry, alexEntry]
      )
    ).toBe(PAT_ID);
  });

  it("never stamps a rung only because it moved to the front", () => {
    // Round 3: refs [sam, pat, alex], sam won rotation, owner Pat moved to
    // the front and rings first, but the stamp stays with sam, the authored
    // rotation winner.
    expect(
      selectReachStampMemberId(
        [patEntry, samEntry, alexEntry],
        [samEntry, patEntry, alexEntry]
      )
    ).toBe(SAM_ID);
  });

  it("stamps the rotation winner when the owner is a moved rung (rotateFirst 2)", () => {
    // Round 3 scenarios, refs [A, B, C] = [alex, sam, pat], alex wins
    // rotation. Owner sam (B): ring sam, alex, pat; only alex is stamped.
    expect(
      selectReachStampMemberId(
        [samEntry, alexEntry, patEntry],
        [alexEntry, samEntry, patEntry]
      )
    ).toBe(ALEX_ID);
    // Owner alex (A): ring alex, sam, pat; alex is stamped (she won).
    expect(
      selectReachStampMemberId(
        [alexEntry, samEntry, patEntry],
        [alexEntry, samEntry, patEntry]
      )
    ).toBe(ALEX_ID);
    // Owner jordan, not on the ladder: ring jordan, alex, sam, pat; only
    // alex is stamped.
    expect(
      selectReachStampMemberId(
        [jordanEntry, alexEntry, samEntry, patEntry],
        [alexEntry, samEntry, patEntry]
      )
    ).toBe(ALEX_ID);
  });

  it("stamp falls to the next available authored rung when the owner is on time off", () => {
    // Round 3: Pat owns the lead but is on time off, so the availability
    // filter skipped her; the stamp falls to the next available authored
    // rung (sam), not to the moved-away owner.
    expect(
      selectReachStampMemberId(
        [samEntry, alexEntry],
        [samEntry, patEntry, alexEntry]
      )
    ).toBe(SAM_ID);
  });

  it("stamps nobody when the first available authored rung is a contact with no roster id", () => {
    const contactEntry = entry(undefined, "+16025550100");
    expect(
      selectReachStampMemberId(
        [contactEntry, samEntry],
        [contactEntry, samEntry]
      )
    ).toBeUndefined();
  });
});
