import { describe, expect, it } from "vitest";
import {
  appendOwnerToLadder,
  type ReachLadderTarget
} from "../supabase/functions/_shared/ai_flows/reach_assigned_agent";

/**
 * End the reach ladder at the business owner (Amy 621a5b0d, Clever,
 * Nov 26 2026): the transfer to Gabrielle Mota failed and nobody else
 * was tried. When the assigned teammate is unreachable, the ladder keeps
 * going to the next step and the business owner rings last, before
 * giving up. The owner passes through the same availability filter as
 * every other rung, never takes the rotation stamp, and is deduped by
 * phone when already on the ladder.
 *
 * Split out of PR #2390 (failed live transfer with a live lead) per
 * NCPO's Dec 2 fix brief: this needs the owner's product OK before it
 * can go Ready. Synthetic data only (Pat Example style). No prod data.
 */

const PAT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SAM_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const pat: ReachLadderTarget = {
  name: "Pat Example",
  e164: "+16025550994",
  refId: PAT_ID,
  source: "employee"
};
const sam: ReachLadderTarget = {
  name: "Sam Rivera",
  e164: "+16025550993",
  refId: SAM_ID,
  source: "employee"
};

describe("appendOwnerToLadder", () => {
  const owner = { name: "Amy Laidlaw", e164: "+15555550135" };

  it("appends the owner as the final rung when absent", () => {
    const next = appendOwnerToLadder([pat, sam], owner);
    expect(next).toHaveLength(3);
    expect(next[2]).toEqual({
      name: "Amy Laidlaw",
      e164: "+15555550135",
      refId: "",
      source: "contact"
    });
    expect(next[0]).toBe(pat);
    expect(next[1]).toBe(sam);
  });

  it("does not duplicate the owner when already on the ladder", () => {
    const amyRung: ReachLadderTarget = {
      name: "Amy Laidlaw",
      e164: "+15555550135",
      refId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      source: "employee"
    };
    expect(appendOwnerToLadder([pat, amyRung], owner)).toEqual([pat, amyRung]);
  });

  it("adds nothing when the owner has no number", () => {
    expect(appendOwnerToLadder([pat], { name: "Amy Laidlaw", e164: "" })).toEqual([pat]);
    expect(appendOwnerToLadder([pat], { name: "Amy Laidlaw", e164: "   " })).toEqual([pat]);
    expect(appendOwnerToLadder([pat], null)).toEqual([pat]);
  });

  it("never mutates the input ladder", () => {
    const input = [pat];
    appendOwnerToLadder(input, owner);
    expect(input).toEqual([pat]);
  });
});
