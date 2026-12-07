import { describe, expect, it } from "vitest";
import {
  applyStandardLeadHeader as shared,
  isPlaceholderAddress as sharedIsPlaceholder
} from "../supabase/functions/_shared/ai_flows/lead_alert_header";
import { isCoarsePostalAddress as sharedCoarse } from "../supabase/functions/_shared/ai_flows/referral_identity";
import {
  applyStandardLeadHeader as bridge,
  isCoarsePostalAddress as bridgeCoarse,
  isPlaceholderAddress as bridgeIsPlaceholder
} from "../vps/voice-bridge/src/lead-alert-header";

const FIXTURES: {
  body: string;
  vars: Record<string, unknown>;
  extra?: string[];
  omit?: boolean;
}[] = [
  { body: "", vars: {} },
  { body: "New lead", vars: { lead_type: "selling", lead_address: "72 Farnsworth Drive, Mesa AZ 85209" } },
  { body: "****************\nHello", vars: { buyer_or_seller: "both" } },
  // An outbound follow-up summary opens with the caps title: the runVars
  // lines go right after it, never above it (PR #2422 follow-up).
  {
    body: "AI FOLLOW-UP CALL SUMMARY\nOutcome: reached voicemail, left the scripted message.",
    vars: { lead_type: "seller", lead_address: "72 Farnsworth Drive, Mesa AZ 85209" }
  },
  {
    body: "Lead type: Seller\nAddress: 1 Main St",
    vars: { lead_address: "Mesa, AZ 85209" }
  },
  {
    body: "Address: Mesa, AZ 85209\n\nHello",
    vars: { property_address: "3075 East Agritopia Loop North, Gilbert AZ 85296" }
  },
  { body: "Address: none", vars: {} },
  // A placeholder address is no address: dropped when the run has none,
  // replaced when it has a street.
  { body: "Address: the area\n\nHello", vars: {} },
  {
    body: "Address: the area",
    vars: { lead_address: "72 Farnsworth Drive, Mesa AZ 85209" }
  },
  { body: "New lead", vars: { lead_address: "the area" } },
  // A garbled source is canonicalized on the Source extra and on a line
  // the template already printed.
  { body: "Hello", vars: { web_source: "RealRealEstateAgents com" }, extra: ["source"] },
  { body: "Lead source: RealRealEstateAgents com\nHello", vars: {} },
  {
    body: "Address: Florence, AZ 85132\n\nHello",
    vars: { lead_address: "12357 N Hohokam Rd, Florence, AZ 85132" }
  },
  // A heard-on-the-call Address line is still the Address line: the header
  // keeps it and does not add a coarse run address beside it.
  {
    body: "Address (heard on the call): 123 Main St\n\nHello",
    vars: { city: "Mesa", state: "AZ", zip: "85209" }
  },
  { body: "Callback: +14805550100", vars: { lead_price: "$1M", lead_email: "a@b.co" }, extra: ["price", "email", "phone"] },
  { body: "Lead type: Buyer\nLead type: Seller", vars: {} },
  // omitUnknownLeadType: a batch run with no lead context gains no line.
  { body: "Weekly update: 12 deals.", vars: {}, omit: true },
  { body: "Weekly update.", vars: { summary: "12 deals" }, omit: true },
  // ...while a real lead run with an unknown buyer/seller keeps it.
  { body: "New lead", vars: { lead_phone: "+14805550123" }, omit: true },
  // ...and a template that already prints one keeps it.
  { body: "Lead type: Unknown\nWeekly update.", vars: {}, omit: true },
  // BA Fitness: a clinic type means a clinic-owner lead; a present-but-
  // empty clinic_type means a patient / consumer lead.
  {
    body: "Closed, they declined. Name: Pat Example. Phone: +14805550100. Clinic type: none.",
    vars: { clinic_type: "none", lead_name: "Pat Example", lead_phone: "+14805550100" }
  },
  {
    body: "Closed, they declined. Name: Pat Example. Phone: +14805550100. Clinic type: Med spa.",
    vars: { clinic_type: "Med spa", lead_name: "Pat Example", lead_phone: "+14805550100" }
  },
  // An unknowable type omits the line; a real label already on the line stays.
  { body: "New lead", vars: { lead_phone: "+14805550123" } },
  { body: "Lead type: Patient\nNew lead", vars: {} },
  { body: "Lead type: Unknown\nWeekly update.", vars: {} }
];

describe("voice-bridge lead alert header lockstep", () => {
  it("matches the shared header on every fixture", () => {
    for (const fixture of FIXTURES) {
      const opts =
        fixture.extra || fixture.omit
          ? {
              ...(fixture.extra ? { extraFields: fixture.extra } : {}),
              ...(fixture.omit ? { omitUnknownLeadType: true } : {})
            }
          : undefined;
      expect(bridge(fixture.body, fixture.vars, opts)).toBe(shared(fixture.body, fixture.vars, opts));
    }
  });

  it("never prints Unknown in either copy: an unknowable type omits the line", () => {
    for (const fn of [shared, bridge]) {
      expect(fn("Weekly update: 12 deals.", {}, { omitUnknownLeadType: true })).toBe(
        "Weekly update: 12 deals."
      );
      expect(fn("New lead", { lead_phone: "+14805550123" }, { omitUnknownLeadType: true })).toBe(
        "New lead"
      );
    }
  });

  it("agrees on which postal lines are coarse in both copies", () => {
    for (const value of ["85213, AZ", "85213,AZ", "85142 AZ", "123 Main St, 85213, AZ", "Mesa, AZ 85205"]) {
      expect(bridgeCoarse(value)).toBe(sharedCoarse(value));
    }
    expect(sharedCoarse("85213, AZ")).toBe(true); // pragma: allowlist secret
    expect(bridgeCoarse("85213, AZ")).toBe(true); // pragma: allowlist secret
  });

  it("agrees on which addresses are placeholders in both copies", () => {
    for (const value of ["the area", "in the area", "none", "", "72 Farnsworth Drive"]) {
      expect(bridgeIsPlaceholder(value)).toBe(sharedIsPlaceholder(value));
    }
  });
});
