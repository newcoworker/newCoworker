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

const DAVE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GABBY_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const AMY_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const dave: ReachLadderTarget = {
  name: "Dave Lane",
  e164: "+14165550993",
  refId: DAVE_ID,
  source: "employee"
};
const gabby: ReachLadderTarget = {
  name: "Gabrielle Mota",
  e164: "+14165550994",
  refId: GABBY_ID,
  source: "employee"
};
const amy: ReachLadderTarget = {
  name: "Amy Laidlaw",
  e164: "+14165550995",
  refId: AMY_ID,
  source: "employee"
};

const gabbyAgent: AssignedAgent = { memberId: GABBY_ID, name: "Gabrielle Mota", phone: "+14165550994" };

describe("prependAssignedAgentToLadder", () => {
  it("prepends the assigned agent before the authored refs", () => {
    expect(prependAssignedAgentToLadder([dave, amy], gabbyAgent)).toEqual([
      { name: "Gabrielle Mota", e164: "+14165550994", refId: GABBY_ID, source: "employee" },
      dave,
      amy
    ]);
  });

  it("is a no-op when the contact has no assigned agent", () => {
    expect(prependAssignedAgentToLadder([dave, gabby], null)).toEqual([dave, gabby]);
  });

  it("never rings the same person twice: an already-listed owner keeps their position", () => {
    // Gabby is already second (e.g. after rotation put her there); the
    // prepend is skipped, so she rings exactly once, where she already is.
    expect(prependAssignedAgentToLadder([dave, gabby, amy], gabbyAgent)).toEqual([
      dave,
      gabby,
      amy
    ]);
    // Same when the owner already rings first.
    expect(
      prependAssignedAgentToLadder([gabby, dave], gabbyAgent)
    ).toEqual([gabby, dave]);
  });

  it("does not dedupe against a contact ref with the same id string", () => {
    // A contacts-row id and a roster id live in different tables: only an
    // employee ref with the same roster id is the same person.
    const asContact: ReachLadderTarget = { ...gabby, source: "contact" };
    expect(prependAssignedAgentToLadder([dave, asContact], gabbyAgent)).toEqual([
      { name: "Gabrielle Mota", e164: "+14165550994", refId: GABBY_ID, source: "employee" },
      dave,
      asContact
    ]);
  });

  it("does not mutate the input ladder", () => {
    const ladder = [dave, amy];
    const out = prependAssignedAgentToLadder(ladder, gabbyAgent);
    expect(ladder).toEqual([dave, amy]);
    expect(out).not.toBe(ladder);
  });
});
