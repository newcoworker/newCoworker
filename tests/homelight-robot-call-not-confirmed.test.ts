import { describe, expect, it } from "vitest";
import {
  confirmClaimState,
  HOMELIGHT_CLAIM_CONFIRMED,
  portalShowsClaim
} from "../supabase/functions/_shared/ai_flows/homelight_claim";
import {
  HOMELIGHT_CALL_ONLY_CLAIM_TEXT,
  homeLightClaimCallOnly,
  homeLightClaimConfirmed,
  homeLightReminderClaimLine,
  reconcileHomeLightClaimStatus,
  reconcileHomeLightPendingContact
} from "../supabase/functions/_shared/ai_flows/homelight_contact_retry";
import { shouldSendStreetAddressFollowUp } from "../supabase/functions/_shared/ai_flows/lead_alert_header";
import {
  CLAIM_CALL_SAFE_SUMMARY,
  claimCallSummaryOrSafe
} from "../src/lib/call-summaries/warm-delivery";
import {
  CLAIM_CALL_OUTCOME_LINE,
  claimConfirmationLine,
  composeIntakeLeadSms
} from "../vps/voice-bridge/src/intake";

/**
 * HomeLight robot calls (HomeLight's own system calling the tenant line to
 * offer or confirm a referral). Real shapes from Amy Laidlaw Real Estate,
 * Dec 8 2026, with no customer contact values:
 *  - 11:27 AM and 2:26 PM: the robot rang the AI, the AI pressed through, and
 *    the far end was the seller's voicemail. The owner text said
 *    "Claim confirmed: yes" and "Outcome: reached voicemail, left the
 *    scripted message", and later reminders said "HomeLight claim confirmed."
 *    while the portal still showed "Call me to claim referral" and no phone.
 *  - 2:26 PM call summary: "resulting in a voicemail message".
 */
const CALL_ONLY = { claim_state: HOMELIGHT_CLAIM_CONFIRMED };
const PORTAL = { claim_state: HOMELIGHT_CLAIM_CONFIRMED, claim_portal_confirmed: "yes" };

describe("HomeLight robot call is not a portal-confirmed claim", () => {
  it("an inbound claim call alone routes as claimed but is not portal confirmed", () => {
    const decided = confirmClaimState({
      claimState: "NOT CONFIRMED, claim by hand now",
      pageText: "Call me to claim referral",
      ownerName: "Amy Laidlaw",
      inboundClaimCall: true
    });
    expect(decided.state).toBe(HOMELIGHT_CLAIM_CONFIRMED);
    expect(decided.reason).toBe("inbound_call");
    expect(decided.portalConfirmed).toBe(false);
  });

  it("the portal confirms through the owner line or an extraction with no Call me button", () => {
    expect(
      confirmClaimState({
        claimState: "NOT CONFIRMED",
        pageText: "already claimed by Amy Laidlaw",
        ownerName: "Amy Laidlaw",
        inboundClaimCall: true
      }).portalConfirmed
    ).toBe(true);
    expect(
      portalShowsClaim({ claimState: HOMELIGHT_CLAIM_CONFIRMED, pageText: "Contact Details", ownerName: "Amy Laidlaw" })
    ).toBe(true);
    expect(
      portalShowsClaim({
        claimState: HOMELIGHT_CLAIM_CONFIRMED,
        pageText: "Call me to claim referral",
        ownerName: "Amy Laidlaw"
      })
    ).toBe(false);
    expect(portalShowsClaim({ claimState: "NOT CONFIRMED", pageText: "", ownerName: "Amy Laidlaw" })).toBe(false);
  });

  it("reminders never say confirmed unless the portal did", () => {
    expect(homeLightClaimConfirmed(CALL_ONLY)).toBe(false);
    expect(homeLightClaimCallOnly(CALL_ONLY)).toBe(true);
    expect(homeLightReminderClaimLine(CALL_ONLY)).toBe(`${HOMELIGHT_CALL_ONLY_CLAIM_TEXT}.`);
    expect(homeLightReminderClaimLine(CALL_ONLY)).not.toMatch(/claim confirmed/i);
    expect(homeLightReminderClaimLine(PORTAL)).toBe("HomeLight claim confirmed.");
    expect(homeLightReminderClaimLine({ claim_state: "NOT CONFIRMED, claim by hand now" })).toBe("");
  });

  it("flow-authored Claim lines stop saying 'claim message sent' on a call-only claim", () => {
    const text = "Price: $389K\nClaim: claim message sent\n\nReply 1 to claim it.";
    expect(reconcileHomeLightClaimStatus(text, CALL_ONLY)).toContain(
      `Claim: ${HOMELIGHT_CALL_ONLY_CLAIM_TEXT}`
    );
    expect(reconcileHomeLightClaimStatus("Claim status: claim message sent.", CALL_ONLY)).toBe(
      `Claim status: ${HOMELIGHT_CALL_ONLY_CLAIM_TEXT}`
    );
    expect(reconcileHomeLightPendingContact(text, CALL_ONLY)).toContain(HOMELIGHT_CALL_ONLY_CLAIM_TEXT);
    // Portal confirmed and unclaimed runs are untouched.
    expect(reconcileHomeLightClaimStatus(text, PORTAL)).toBe(text);
    expect(reconcileHomeLightClaimStatus(text, { claim_state: "NOT CONFIRMED, claim by hand now" })).toBe(text);
  });

  it("the street follow-up 'claim is confirmed' text waits for the portal", () => {
    const base = {
      __owner_alert_sent: "yes",
      claimed_agent: "none",
      lead_address: "1234 E Main St, Mesa, AZ 85205",
      __owner_alert_address: "Mesa, AZ"
    };
    expect(shouldSendStreetAddressFollowUp({ ...base, ...CALL_ONLY })).toBe(false);
    expect(shouldSendStreetAddressFollowUp({ ...base, ...PORTAL })).toBe(true);
  });
});

describe("HomeLight robot call owner text from the voice bridge", () => {
  const args = {
    businessName: "Amy Laidlaw Real Estate",
    lead: {},
    transferFromE164: "+14159851909",
    transcript:
      "Client: Our client would like to sell a single family home.\nAI: [pressed 1]\nClient: I'm sorry, this person is not available. Please reply after the tone.",
    maxChars: 3000
  };

  it("never says the claim was confirmed and never writes a voicemail outcome", () => {
    for (const confirmed of ["yes", "unclear", "no"] as const) {
      const text = composeIntakeLeadSms({
        ...args,
        voicemail: { detected: true, messageLeft: true },
        claimCall: { partnerName: "HomeLight", leadLabel: "the referral", confirmed }
      });
      expect(text).not.toMatch(/Claim confirmed: yes/i);
      expect(text).toContain(confirmed === "no" ? "Claim confirmed: no" : "Claim confirmed: not yet");
      expect(text).toContain(CLAIM_CALL_OUTCOME_LINE);
      expect(text).not.toMatch(/reached voicemail/i);
      expect(text).not.toMatch(/missed the warm handoff/i);
      expect(text).not.toMatch(/live-transfer/i);
    }
    expect(claimConfirmationLine("yes")).not.toContain("yes");
  });
});

describe("HomeLight robot call summary on the call page", () => {
  it("replaces a summary that calls the robot call a voicemail, a transfer or a confirmed claim", () => {
    const wrote = [
      "The AI assistant attempted to connect with a lead who was unavailable, resulting in a voicemail message.",
      "An AI phone assistant called a voicemail belonging to the client.",
      "HomeLight's system sent a live transfer and the claim was confirmed.",
      "The team missed the warm handoff."
    ];
    for (const summary of wrote) {
      expect(claimCallSummaryOrSafe(summary)).toBe(CLAIM_CALL_SAFE_SUMMARY);
    }
    const ok = "HomeLight's automated line called to offer a seller referral in Mesa. The AI answered and said the office would try again shortly.";
    expect(claimCallSummaryOrSafe(ok)).toBe(ok);
    expect(CLAIM_CALL_SAFE_SUMMARY).not.toMatch(/voicemail|confirmed the claim was/i);
  });
});
