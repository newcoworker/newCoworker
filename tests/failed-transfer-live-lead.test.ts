import { describe, expect, it } from "vitest";
import {
  CALL_REASON,
  callOutcomeLabel
} from "../supabase/functions/_shared/ai_flows/call_outcome_meta";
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
 * The fix, in two parts:
 * 1) when a transfer fails and the lead was confirmed live, the AI never
 *    plays the voicemail script; it apologizes and offers a callback time
 *    (the transfer-failure detail says so, and voicemail_reached refuses
 *    once a transfer has failed on a live lead);
 * 2) the call outcome logs as "transfer failed, lead was live" in the
 *    summary and owner SMS (new reason + label).
 *
 * The owner-as-final-rung (appendOwnerToLadder) used to be part 3 here;
 * NCPO split it into its own Draft PR (muse/reach-ladder-owner-final-rung),
 * so this PR stays the live-lead fix only.
 *
 * Synthetic data only (Pat Example style). No prod data.
 */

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

describe("callerIsLive ignores turns once machine detection has fired", () => {
  // Hand case (NCPO, Dec 2): the caller's only transcript turns are a
  // machine greeting, followed by a failed transfer. The greeting is
  // speech on the leg, so without machine detection it counts as live;
  // once machine detection has fired, the leg is a recording, not a
  // live lead, so the turns must not arm the voicemail refusal.
  const machineGreeting = [
    "You have reached the voicemail of Pat Example. Please leave a message after the tone."
  ];

  it("is not live when the only turns are a machine greeting and machine detection fired", () => {
    expect(callerIsLive(machineGreeting, true)).toBe(false);
  });

  it("is not live when machine detection fired even if a turn sounds human", () => {
    expect(callerIsLive(["Hello, this is Pat"], true)).toBe(false);
  });

  it("still counts a machine greeting when machine detection has not fired", () => {
    // The greeting alone does not prove a machine; the detection flag is
    // the authority, so without it the turn still counts.
    expect(callerIsLive(machineGreeting)).toBe(true);
    expect(callerIsLive(machineGreeting, false)).toBe(true);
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
