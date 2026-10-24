import { describe, expect, it } from "vitest";
import {
  confirmClaimState,
  HOMELIGHT_CLAIM_CONFIRMED,
  HOMELIGHT_CLAIM_FROM_E164,
  inboundClaimCallCounts,
  pageAlreadyClaimedByOwner,
  skipClaimClickAfterInboundCall
} from "../supabase/functions/_shared/ai_flows/homelight_claim";

describe("HomeLight claim confirmation", () => {
  it("treats the owner's name on the claim line as our claim", () => {
    expect(pageAlreadyClaimedByOwner("", "Amy Laidlaw")).toBe(false);
    expect(pageAlreadyClaimedByOwner("Claimed By: Amy Laidlaw", "")).toBe(false);
    expect(pageAlreadyClaimedByOwner("Claimed By: Amy Laidlaw", "Al")).toBe(false);
    expect(pageAlreadyClaimedByOwner("Claimed By: Amy Laidlaw", "Amy Laidlaw")).toBe(true);
    expect(pageAlreadyClaimedByOwner("already claimed by Amy Laidlaw", "Amy Laidlaw.")).toBe(true);
    expect(pageAlreadyClaimedByOwner("already claimed by another agent", "Amy Laidlaw")).toBe(false);
    expect(pageAlreadyClaimedByOwner("New Referral for Amy Laidlaw", "Amy Laidlaw")).toBe(false);
    expect(pageAlreadyClaimedByOwner("claimed by: O'Brien-Smith", "Pat O'Brien-Smith")).toBe(true);
  });

  it("lets the claim call win, then the owner line, and otherwise keeps the extraction", () => {
    expect(
      confirmClaimState({
        claimState: "NOT CONFIRMED",
        pageText: "Call me to claim referral",
        ownerName: "Amy Laidlaw",
        inboundClaimCall: true
      })
    ).toEqual({ state: HOMELIGHT_CLAIM_CONFIRMED, reason: "inbound_call" });
    expect(
      confirmClaimState({
        claimState: "NOT CONFIRMED",
        pageText: "already claimed by Amy Laidlaw",
        ownerName: "Amy Laidlaw",
        inboundClaimCall: false
      }).reason
    ).toBe("claimed_by_owner");
    expect(
      confirmClaimState({
        claimState: "NOT CONFIRMED",
        pageText: "Call me to claim referral",
        ownerName: "Amy Laidlaw",
        inboundClaimCall: false
      })
    ).toEqual({ state: "NOT CONFIRMED", reason: null });
  });

  it("counts only HomeLight's caller id during this run", () => {
    const runStartedAt = "2026-10-24T16:00:00.000Z";
    expect(
      inboundClaimCallCounts({
        fromE164: "+16025550100",
        createdAt: "2026-10-24T16:01:00.000Z",
        runStartedAt,
        runId: "run"
      })
    ).toBe(false);
    expect(
      inboundClaimCallCounts({
        fromE164: HOMELIGHT_CLAIM_FROM_E164,
        createdAt: null,
        runStartedAt,
        runId: "run"
      })
    ).toBe(false);
    expect(
      inboundClaimCallCounts({
        fromE164: HOMELIGHT_CLAIM_FROM_E164,
        createdAt: "2026-10-24T15:00:00.000Z",
        runStartedAt,
        runId: "run"
      })
    ).toBe(false);
    expect(
      inboundClaimCallCounts({
        fromE164: HOMELIGHT_CLAIM_FROM_E164,
        createdAt: "2026-10-24T16:01:00.000Z",
        runStartedAt,
        linkedRunId: "other",
        runId: "run"
      })
    ).toBe(false);
    expect(
      inboundClaimCallCounts({
        fromE164: HOMELIGHT_CLAIM_FROM_E164,
        createdAt: "2026-10-24T16:01:00.000Z",
        runStartedAt,
        linkedRunId: "run",
        runId: "run"
      })
    ).toBe(true);
    expect(
      inboundClaimCallCounts({
        createdAt: "2026-10-24T16:01:00.000Z",
        runStartedAt,
        runId: "run"
      })
    ).toBe(false);
  });

  it("skips another claim click only after that call", () => {
    const claim = { id: "claim_again", type: "browse_action", actions: [{ target: "Call me again" }] };
    expect(skipClaimClickAfterInboundCall(claim, false)).toBe(false);
    expect(skipClaimClickAfterInboundCall({ id: "open", type: "browse_extract" }, true)).toBe(false);
    expect(skipClaimClickAfterInboundCall(claim, true)).toBe(true);
    expect(
      skipClaimClickAfterInboundCall(
        { id: "note", type: "browse_action", actions: [{ target: "Referrals" }] },
        true
      )
    ).toBe(false);
  });
});
