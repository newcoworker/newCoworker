import { describe, expect, it } from "vitest";
import {
  CALL_REASON,
  callOutcomeLabel
} from "../supabase/functions/_shared/ai_flows/call_outcome_meta";
import {
  appendOwnerToLadder,
  type ReachLadderTarget
} from "../supabase/functions/_shared/ai_flows/reach_assigned_agent";
import {
  callerIsLive,
  transferFailedDetail,
  VOICEMAIL_REFUSAL_AFTER_FAILED_TRANSFER
} from "../vps/voice-bridge/src/transfer-live-lead";

/**
 * Failed live transfer with a live lead (Amy 621a5b0d, Clever, Nov 26):
 * Barry Hatch answered live, the AI said it would connect him to Gabrielle
 * Mota, the transfer failed, and it then read him the voicemail script while
 * he was on the line. The team summary said "reached voicemail".
 *
 * The fix, in three parts:
 * 1) when a transfer fails and the lead was confirmed live, the AI never
 *    plays the voicemail script; it apologizes and offers a callback time
 *    (the transfer-failure detail says so, and voicemail_reached refuses
 *    once a transfer has failed on a live lead);
 * 2) the call outcome logs as "transfer failed, lead was live" in the
 *    summary and owner SMS (new reason + label);
 * 3) when the assigned teammate is unreachable, the ladder keeps going to
 *    the next step, ending at the business owner before giving up.
 *
 * Synthetic data only (Pat Example style). No prod data.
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

describe("transfer failed, lead was live: outcome reason and label", () => {
  it("carries a stable reason token", () => {
    expect(CALL_REASON.TRANSFER_FAILED_LIVE_LEAD).toBe("transfer_failed_live_lead");
  });

  it("labels an answered call as transfer failed, lead was live", () => {
    expect(callOutcomeLabel("answered", CALL_REASON.TRANSFER_FAILED_LIVE_LEAD)).toBe(
      "transfer failed, lead was live"
    );
  });

  it("keeps the reason winning over the coarse outcome", () => {
    // A reason always wins: the label must not fall back to "spoke with them".
    expect(callOutcomeLabel("answered", CALL_REASON.TRANSFER_FAILED_LIVE_LEAD)).not.toBe(
      "spoke with them"
    );
  });
});

describe("callerIsLive", () => {
  it("is live when the caller has said anything", () => {
    expect(callerIsLive(["Yes, what do you want?"])).toBe(true);
    expect(callerIsLive(["", "  ", "Hello"])).toBe(true);
  });

  it("is not live when the caller has said nothing", () => {
    expect(callerIsLive([])).toBe(false);
    expect(callerIsLive(["", "   "])).toBe(false);
  });
});

describe("transferFailedDetail", () => {
  it.each(["nobody_answered", "dials_refused", "telnyx_error"] as const)(
    "tells the model the caller is live, never the voicemail script, for %s",
    (kind) => {
      const detail = transferFailedDetail(kind);
      expect(detail.toLowerCase()).toContain("live on the line");
      expect(detail.toLowerCase()).toContain("do not read the voicemail script");
      expect(detail.toLowerCase()).toContain("callback");
    }
  );

  it("keeps the do-not-retry rule for an exhausted ladder", () => {
    expect(transferFailedDetail("nobody_answered").toLowerCase()).toContain(
      "do not call this tool again"
    );
  });

  it("never tells the model the team ignored a call nobody rang", () => {
    expect(transferFailedDetail("dials_refused").toLowerCase()).toContain(
      "nobody was actually rung"
    );
  });
});

describe("voicemail refusal after a failed transfer", () => {
  it("refuses the voicemail and points at a callback instead", () => {
    const detail = VOICEMAIL_REFUSAL_AFTER_FAILED_TRANSFER;
    expect(detail.toLowerCase()).toContain("live on the line");
    expect(detail.toLowerCase()).toContain("do not leave a voicemail");
    expect(detail.toLowerCase()).toContain("callback");
  });
});

describe("appendOwnerToLadder", () => {
  const owner = { name: "Amy Laidlaw", e164: "+16026951142" };

  it("appends the owner as the final rung when absent", () => {
    const next = appendOwnerToLadder([pat, sam], owner);
    expect(next).toHaveLength(3);
    expect(next[2]).toEqual({
      name: "Amy Laidlaw",
      e164: "+16026951142",
      refId: "",
      source: "contact"
    });
    expect(next[0]).toBe(pat);
    expect(next[1]).toBe(sam);
  });

  it("does not duplicate the owner when already on the ladder", () => {
    const amyRung: ReachLadderTarget = {
      name: "Amy Laidlaw",
      e164: "+16026951142",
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
