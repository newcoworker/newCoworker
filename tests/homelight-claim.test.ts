import { describe, expect, it } from "vitest";
import {
  confirmClaimState,
  HOMELIGHT_CLAIM_CONFIRMED,
  HOMELIGHT_CLAIM_FROM_E164,
  claimClickAnchor,
  claimClickStamp,
  inboundClaimCallCounts,
  isHomeLightClaimClick,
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
    const list =
      'data-test="referralsList-row" Claimed By: Amy Laidlaw ' +
      'data-test="referralsList-row" Claimed By: Amy Laidlaw';
    expect(pageAlreadyClaimedByOwner(list, "Amy Laidlaw")).toBe(false);
    expect(
      pageAlreadyClaimedByOwner(`${list}\nalready claimed by Amy Laidlaw`, "Amy Laidlaw")
    ).toBe(true);
    expect(
      pageAlreadyClaimedByOwner(
        'data-test="referralsList-row" Claimed By: Amy Laidlaw',
        "Amy Laidlaw"
      )
    ).toBe(true);
  });

  it("lets the claim call win, then the owner line, and otherwise keeps the extraction", () => {
    expect(
      confirmClaimState({
        claimState: "NOT CONFIRMED",
        pageText: "Call me to claim referral",
        ownerName: "Amy Laidlaw",
        inboundClaimCall: true
      })
    ).toEqual({ state: HOMELIGHT_CLAIM_CONFIRMED, reason: "inbound_call", portalConfirmed: false });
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
    ).toEqual({ state: "NOT CONFIRMED", reason: null, portalConfirmed: false });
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
    // Unlinked, and this run has not clicked Claim yet. Another lead's ring.
    expect(
      inboundClaimCallCounts({
        fromE164: HOMELIGHT_CLAIM_FROM_E164,
        createdAt: "2026-10-24T16:01:00.000Z",
        runStartedAt,
        runId: "run"
      })
    ).toBe(false);
    expect(
      inboundClaimCallCounts({
        fromE164: HOMELIGHT_CLAIM_FROM_E164,
        createdAt: "2026-10-24T16:01:00.000Z",
        runStartedAt,
        runId: "run",
        clickedAt: "   "
      })
    ).toBe(false);
    expect(
      inboundClaimCallCounts({
        fromE164: HOMELIGHT_CLAIM_FROM_E164,
        createdAt: "2026-10-24T16:04:00.000Z",
        runStartedAt,
        runId: "run",
        clickedAt: "2026-10-24T16:05:00.000Z"
      })
    ).toBe(false);
    expect(
      inboundClaimCallCounts({
        fromE164: HOMELIGHT_CLAIM_FROM_E164,
        createdAt: "2026-10-24T16:05:00+00:00",
        runStartedAt,
        runId: "run",
        clickedAt: "2026-10-24T16:05:00.000Z"
      })
    ).toBe(true);
    expect(
      inboundClaimCallCounts({
        fromE164: HOMELIGHT_CLAIM_FROM_E164,
        createdAt: "2026-10-24T16:06:00+00:00",
        runStartedAt,
        runId: "run",
        clickedAt: "2026-10-24T16:05:00.000Z"
      })
    ).toBe(true);
    expect(
      inboundClaimCallCounts({
        fromE164: HOMELIGHT_CLAIM_FROM_E164,
        createdAt: "not-a-date",
        runStartedAt,
        runId: "run",
        clickedAt: "2026-10-24T16:05:00.000Z"
      })
    ).toBe(false);
    expect(
      inboundClaimCallCounts({
        fromE164: HOMELIGHT_CLAIM_FROM_E164,
        createdAt: "2026-10-24T16:06:00.000Z",
        runStartedAt,
        runId: "run",
        clickedAt: "not-a-date"
      })
    ).toBe(false);
  });

  it("matches a claim call from HomeLight's real caller id", () => {
    // HOMELIGHT_CLAIM_FROM_E164 is a production identifier, compared to live
    // voice_handoff_sessions.from_e164. It must stay the real HomeLight
    // number; a redacted fake silently stops claim calls from confirming.
    expect(HOMELIGHT_CLAIM_FROM_E164).toBe("+14159851909");
    expect(
      inboundClaimCallCounts({
        fromE164: "+14159851909",
        createdAt: "2026-10-24T16:01:00.000Z",
        runStartedAt: "2026-10-24T16:00:00.000Z",
        linkedRunId: "run",
        runId: "run"
      })
    ).toBe(true);
  });

  it("anchors the claim click at the renderer's click, not the HTTP return", () => {
    expect(
      claimClickAnchor({
        actionStartedAt: " 2026-10-24T16:05:00.000Z ",
        renderSentAt: "2026-10-24T16:00:00.000Z"
      })
    ).toBe("2026-10-24T16:05:00.000Z");
    expect(
      claimClickAnchor({ actionStartedAt: "not-a-date", renderSentAt: "2026-10-24T16:00:00.000Z" })
    ).toBe("2026-10-24T16:00:00.000Z");
    expect(claimClickAnchor({ actionStartedAt: "   ", renderSentAt: "2026-10-24T16:00:00.000Z" })).toBe(
      "2026-10-24T16:00:00.000Z"
    );
    expect(claimClickAnchor({ renderSentAt: "not-a-date" })).toBe("");
    expect(claimClickAnchor({})).toBe("");
  });

  it("does not stamp a prefix click when the claim control misses", () => {
    expect(
      claimClickStamp({
        actionsCompleted: 1,
        actionsPlanned: 2,
        actionStartedAt: "2026-10-24T16:05:00.000Z",
        renderSentAt: "2026-10-24T16:00:00.000Z"
      })
    ).toBe("");
    expect(
      claimClickStamp({
        actionsCompleted: 0,
        actionsPlanned: 0,
        actionStartedAt: "2026-10-24T16:05:00.000Z"
      })
    ).toBe("");
    expect(
      claimClickStamp({
        actionsCompleted: 2,
        actionsPlanned: 2,
        actionStartedAt: "2026-10-24T16:05:00.000Z",
        renderSentAt: "2026-10-24T16:00:00.000Z"
      })
    ).toBe("2026-10-24T16:05:00.000Z");
    expect(
      claimClickStamp({
        actionsCompleted: 1,
        actionsPlanned: 1,
        renderSentAt: "2026-10-24T16:00:00.000Z"
      })
    ).toBe("2026-10-24T16:00:00.000Z");
  });

  it("recognizes only a HomeLight claim click", () => {
    expect(isHomeLightClaimClick({ id: "claim_click", type: "browse_extract" })).toBe(false);
    expect(isHomeLightClaimClick({ type: "browse_action" })).toBe(false);
    expect(isHomeLightClaimClick({ id: null, type: "browse_action" })).toBe(false);
    expect(isHomeLightClaimClick({ id: "accept", type: "browse_action" })).toBe(false);
    expect(isHomeLightClaimClick({ id: "claiming", type: "browse_action" })).toBe(false);
    expect(isHomeLightClaimClick({ id: "claim", type: "browse_action" })).toBe(true);
    expect(isHomeLightClaimClick({ id: " claim_click ", type: "browse_action" })).toBe(true);
    expect(
      isHomeLightClaimClick({
        id: "claim-retry",
        type: "browse_action",
        integrationLabel: " HomeLight "
      })
    ).toBe(true);
    expect(
      isHomeLightClaimClick({
        id: "CLAIM_CLICK",
        type: "browse_action",
        integrationLabel: "Clever Buyer"
      })
    ).toBe(false);
    expect(
      isHomeLightClaimClick({ id: "claim_click", type: "browse_action", integrationLabel: "" })
    ).toBe(true);
  });

  it("skips another claim click only after that call, and only on a HomeLight claim step", () => {
    const claim = { id: "claim_again", type: "browse_action" };
    expect(skipClaimClickAfterInboundCall(claim, false)).toBe(false);
    expect(skipClaimClickAfterInboundCall({ id: "open", type: "browse_extract" }, true)).toBe(false);
    expect(skipClaimClickAfterInboundCall(claim, true)).toBe(true);
    expect(
      skipClaimClickAfterInboundCall({ id: "note", type: "browse_action" }, true)
    ).toBe(false);
    expect(skipClaimClickAfterInboundCall({ id: "accept", type: "browse_action" }, true)).toBe(false);
    expect(
      skipClaimClickAfterInboundCall(
        { id: "claim_click", type: "browse_action", integrationLabel: "Clever" },
        true
      )
    ).toBe(false);
    expect(
      skipClaimClickAfterInboundCall(
        { id: "claim_click", type: "browse_action", integrationLabel: "HomeLight" },
        true
      )
    ).toBe(true);
  });
});
