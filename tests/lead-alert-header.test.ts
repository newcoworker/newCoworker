import { describe, expect, it } from "vitest";
import { HOMELIGHT_CLAIM_CONFIRMED } from "../supabase/functions/_shared/ai_flows/homelight_claim";
import {
  applyStandardLeadHeader,
  canonicalLeadType,
  hasLeadContext,
  isPlaceholderAddress,
  readCanonicalLeadType,
  readLeadAddress,
  restoreShownOwnerAddress,
  shouldSendStreetAddressFollowUp,
  stampOwnerAlert,
  streetAddressFollowUpText,
  streetFollowUpIdempotencyKey
} from "../supabase/functions/_shared/ai_flows/lead_alert_header";

const STREET = "72 Farnsworth Drive, Mesa AZ 85209";
const COARSE = "Mesa, AZ 85209";

describe("canonicalLeadType", () => {
  it("maps buying, selling, both, and everything else", () => {
    expect(canonicalLeadType("buyer")).toBe("Buyer");
    expect(canonicalLeadType("buying")).toBe("Buyer");
    expect(canonicalLeadType("seller")).toBe("Seller");
    expect(canonicalLeadType("selling")).toBe("Seller");
    expect(canonicalLeadType("both")).toBe("Both");
    expect(canonicalLeadType("buyer and seller")).toBe("Both");
    // A flow's own short value is the label; an unknowable value is "".
    expect(canonicalLeadType("landlord")).toBe("Landlord");
    expect(canonicalLeadType("none")).toBe("");
    expect(canonicalLeadType("")).toBe("");
    expect(canonicalLeadType(null)).toBe("");
  });

  it("maps fitness and clinic lead types, and uses a flow's own short value as the label", () => {
    expect(canonicalLeadType("patient")).toBe("Patient");
    expect(canonicalLeadType("consumer")).toBe("Consumer");
    expect(canonicalLeadType("clinic owner")).toBe("Clinic owner");
    expect(canonicalLeadType("partnership")).toBe("Partnership");
    expect(canonicalLeadType("renter")).toBe("Renter");
    expect(canonicalLeadType("vendor")).toBe("Vendor");
    // A sentence is not a type label.
    expect(canonicalLeadType("they called about the listing and want a tour")).toBe("");
  });
});

describe("readCanonicalLeadType", () => {
  it("reads the flow's lead_type keys, then the clinic type", () => {
    expect(readCanonicalLeadType({ lead_type: "seller" })).toBe("Seller");
    expect(readCanonicalLeadType({ lead_type: "patient" })).toBe("Patient");
    // A clinic type on the run means a clinic-owner lead.
    expect(readCanonicalLeadType({ clinic_type: "Med spa" })).toBe("Clinic owner");
    expect(readCanonicalLeadType({ clinic_type: "Wellness clinic" })).toBe("Clinic owner");
    // The BA flow files an empty or "none" clinic_type exactly when the
    // lead is a patient / consumer, so a present-but-empty clinic_type is
    // a patient, not an unknown.
    expect(readCanonicalLeadType({ clinic_type: "none" })).toBe("Patient");
    expect(readCanonicalLeadType({ clinic_type: "" })).toBe("Patient");
    // No clinic_type key at all: not a clinic flow, nothing to infer.
    expect(readCanonicalLeadType({ lead_phone: "+14805550123" })).toBe("");
    expect(readCanonicalLeadType({})).toBe("");
    // The direct lead_type wins over the clinic type.
    expect(readCanonicalLeadType({ lead_type: "buyer", clinic_type: "Med spa" })).toBe("Buyer");
  });
});

describe("industry-aware lead types in the header", () => {
  it("labels BA Fitness patient and clinic-owner leads, and never prints Unknown", () => {
    const patientVars = {
      clinic_type: "none",
      lead_name: "Pat Example",
      lead_phone: "+14805550100"
    };
    expect(
      applyStandardLeadHeader(
        "Closed, they declined. Name: Pat Example. Phone: +14805550100. Clinic type: none.",
        patientVars
      )
    ).toBe(
      "Lead type: Patient\nClosed, they declined. Name: Pat Example. Phone: +14805550100. Clinic type: none."
    );
    const ownerVars = {
      clinic_type: "Med spa",
      lead_name: "Pat Example",
      lead_phone: "+14805550100"
    };
    expect(
      applyStandardLeadHeader(
        "Closed, they declined. Name: Pat Example. Phone: +14805550100. Clinic type: Med spa.",
        ownerVars
      )
    ).toBe(
      "Lead type: Clinic owner\nClosed, they declined. Name: Pat Example. Phone: +14805550100. Clinic type: Med spa."
    );
    // A flow that sets lead_type directly keeps its own label.
    expect(
      applyStandardLeadHeader("New lead", { lead_type: "patient", lead_phone: "+14805550100" })
    ).toBe("Lead type: Patient\nNew lead");
  });

  it("omits the line when the type is truly unknowable, and keeps a real label already on the line", () => {
    expect(applyStandardLeadHeader("New lead", { lead_phone: "+14805550123" })).toBe("New lead");
    expect(applyStandardLeadHeader("New lead", {})).toBe("New lead");
    expect(applyStandardLeadHeader("Lead type: Patient\nNew lead", {})).toBe(
      "Lead type: Patient\nNew lead"
    );
    expect(
      applyStandardLeadHeader("Lead type: Facebook GLP-1 patient / consumer\nNew lead", {})
    ).toBe("Lead type: Facebook GLP-1 patient / consumer\nNew lead");
    expect(applyStandardLeadHeader("Lead type: landlord\nNew lead", {})).toBe(
      "Lead type: landlord\nNew lead"
    );
    // A sentinel or Unknown line is dropped, never kept.
    expect(applyStandardLeadHeader("Lead type: Unknown\nWeekly update.", {})).toBe("Weekly update.");
    expect(applyStandardLeadHeader("Lead type: none\nHello", {})).toBe("Hello");
  });
});

describe("readLeadAddress", () => {
  it("prefers a street over a coarse address field and falls back to city, state, and ZIP", () => {
    expect(readLeadAddress({ lead_address: COARSE, property_address: STREET })).toBe(STREET);
    expect(readLeadAddress({ lead_address: COARSE })).toBe(COARSE);
    expect(readLeadAddress({ lead_address: "none", location: "Mesa", state: "AZ", zip: "85209" })).toBe(
      COARSE
    );
    expect(readLeadAddress({ lead_type: 1, route_lead_type: "seller" })).toBe("");
    expect(readCanonicalLeadType({ lead_type: 1, route_lead_type: "seller" })).toBe("Seller");
  });
});

describe("applyStandardLeadHeader", () => {
  it("inserts lead type and address, including after a star row, and leaves an empty body without a blank line", () => {
    expect(applyStandardLeadHeader("New lead", { lead_type: "seller", lead_address: STREET })).toBe(
      `Lead type: Seller\nAddress: ${STREET}\nNew lead`
    );
    expect(applyStandardLeadHeader("", { lead_type: "buyer", city: "Mesa", lead_state: "AZ", lead_zip: "85209" })).toBe(
      "Lead type: Buyer\nAddress: Mesa, AZ 85209"
    );
    const starred = applyStandardLeadHeader(`****************\nHello`, {
      sms_lead_type: "both"
    });
    expect(starred.startsWith("****************\nLead type: Both\nHello")).toBe(true);
  });

  it("does not duplicate a real lead type or street, and upgrades a coarse or sentinel address", () => {
    const already = `Lead type: Seller\nAddress: ${STREET}\nNew lead`;
    expect(applyStandardLeadHeader(already, { lead_type: "seller", lead_address: STREET })).toBe(already);

    expect(
      applyStandardLeadHeader(`Intro\nAddress: ${COARSE}`, { lead_address: STREET })
    ).toBe(`Intro\nAddress: ${STREET}`);

    expect(applyStandardLeadHeader("Address: none\n\nHello", {})).toBe("\nHello");

    expect(applyStandardLeadHeader("Address: n/a", { lead_address: STREET })).toBe(
      `Address: ${STREET}`
    );

    expect(applyStandardLeadHeader(`Address: ${STREET}`, { lead_address: COARSE })).toBe(
      `Address: ${STREET}`
    );

    expect(applyStandardLeadHeader(`Address: ${STREET}`, { lead_address: "9 Other Rd" })).toBe(
      `Address: ${STREET}`
    );
  });

  it("treats a heard-on-the-call Address line as the Address line", () => {
    // The bridge labels a captured street "Address (heard on the call): ...".
    // The header must still see it as the Address line, so a coarse run
    // address is not added as a second line next to it.
    expect(
      applyStandardLeadHeader("Address (heard on the call): 123 Main St\n\nHello", {
        city: "Mesa",
        state: "AZ",
        zip: "85209"
      })
    ).toBe("Address (heard on the call): 123 Main St\n\nHello");
  });

  it("keeps a recognizable lead type already on the line when the run does not know, and rewrites it when the run does", () => {
    expect(applyStandardLeadHeader("Lead type: seller", {})).toBe("Lead type: seller");
    expect(applyStandardLeadHeader("Lead type: Buyer", {})).toBe("Lead type: Buyer");
    expect(applyStandardLeadHeader("Lead type: Both", {})).toBe("Lead type: Both");
    expect(applyStandardLeadHeader("Lead type: landlord", {})).toBe("Lead type: landlord");
    expect(applyStandardLeadHeader("Lead type: seller", { lead_type: "buyer" })).toBe("Lead type: Buyer");
    expect(applyStandardLeadHeader("Lead type: Seller\nLead type: Buyer\nAddress: 1\nAddress: 2", {})).toBe(
      "Lead type: Seller\nAddress: 1"
    );
  });

  it("adds price, phone, email, and source only when asked, when the value exists, and when the template does not already print them", () => {
    const body = applyStandardLeadHeader(
      "Callback: +14805550100",
      {
        lead_price: "$1.2M",
        phone: "none",
        lead_email: "a@b.co",
        web_source: "HomeLight"
      },
      { extraFields: ["source", "nope", "price", "phone", "email"] }
    );
    expect(body).toBe(
      "Price: $1.2M\nEmail: a@b.co\nSource: HomeLight\nCallback: +14805550100"
    );
    expect(applyStandardLeadHeader("Price: already", { lead_price: "$1" }, { extraFields: ["price"] })).toBe(
      "Price: already"
    );
    expect(applyStandardLeadHeader("Hello", { price: "none" }, { extraFields: ["price"] })).toBe(
      "Hello"
    );
  });
});

describe("placeholder addresses and garbled sources", () => {
  it("names the placeholder addresses the composer drops", () => {
    expect(isPlaceholderAddress("the area")).toBe(true);
    expect(isPlaceholderAddress("in the area")).toBe(true);
    expect(isPlaceholderAddress("none")).toBe(true);
    expect(isPlaceholderAddress("")).toBe(true);
    expect(isPlaceholderAddress("72 Farnsworth Drive, Mesa AZ 85209")).toBe(false);
    expect(isPlaceholderAddress("Mesa, AZ 85209")).toBe(false);
  });

  it("treats 'the area' as no address at all", () => {
    // The model writes "the area" into a captured address when it has no
    // street. The summary must leave the line out, never print it.
    expect(readLeadAddress({ lead_address: "the area" })).toBe("");
    expect(
      readLeadAddress({ lead_address: "the area", city: "Mesa", state: "AZ", zip: "85209" })
    ).toBe(COARSE);
    expect(hasLeadContext({ lead_address: "the area" })).toBe(false);
    expect(applyStandardLeadHeader("Address: the area\n\nHello", {})).toBe("\nHello");
    expect(applyStandardLeadHeader("Address: the area\n\nHello", { lead_address: STREET })).toBe(
      `Address: ${STREET}\n\nHello`
    );
    expect(applyStandardLeadHeader("New lead", { lead_address: "the area" })).toBe("New lead");
  });

  it("canonicalizes a garbled source on the Source extra and on an existing Source line", () => {
    const added = applyStandardLeadHeader(
      "Hello",
      { web_source: "RealRealEstateAgents com" },
      { extraFields: ["source"] }
    );
    expect(added).toContain("Source: RealEstateAgents.com");
    expect(added).not.toContain("RealRealEstateAgents com");
    const rewritten = applyStandardLeadHeader(
      "Lead source: RealRealEstateAgents com\nHello",
      { web_source: "Clever" },
      { extraFields: ["source"] }
    );
    expect(rewritten).toContain("Lead source: RealEstateAgents.com");
    expect(rewritten).not.toContain("RealRealEstateAgents com");
    // Clean values are untouched, including the internal vendor name.
    expect(
      applyStandardLeadHeader("Lead source: ReferralExchange\nHello", { web_source: "Clever" })
    ).toContain("Lead source: ReferralExchange");
    expect(
      applyStandardLeadHeader("Hello", { web_source: "HomeLight" }, { extraFields: ["source"] })
    ).toContain("Source: HomeLight");
  });

  it("shows the tenant display name on the Source line when the run vars carry it", () => {
    const seeded = {
      __lead_source_display_names: JSON.stringify({ ReferralExchange: "Realestateagents.com" })
    };
    const added = applyStandardLeadHeader(
      "Hello",
      { web_source: "RealRealEstateAgents.com", ...seeded },
      { extraFields: ["source"] }
    );
    expect(added).toContain("Source: Realestateagents.com");
    expect(added).not.toContain("RealEstateAgents.com");
    const rewritten = applyStandardLeadHeader(
      "Lead source: ReferralExchange\nHello",
      { web_source: "Clever", ...seeded }
    );
    expect(rewritten).toContain("Lead source: Realestateagents.com");
    const garbled = applyStandardLeadHeader(
      "Lead source: RealRealEstateAgents com\nHello",
      { web_source: "Clever", ...seeded }
    );
    expect(garbled).toContain("Lead source: Realestateagents.com");
    // No seeded var: the internal vendor name stays as-is on owner text.
    expect(
      applyStandardLeadHeader("Lead source: ReferralExchange\nHello", { web_source: "Clever" })
    ).toContain("Lead source: ReferralExchange");
  });
});

describe("hasLeadContext and omitUnknownLeadType", () => {
  it("treats empty and sentinel-only vars as no lead context", () => {
    expect(hasLeadContext({})).toBe(false);
    expect(hasLeadContext({ lead_type: "none", lead_address: "n/a", lead_phone: "" })).toBe(false);
    expect(hasLeadContext({ summary: "12 deals updated" })).toBe(false);
  });

  it("finds lead context in a type, an address, or any contact var", () => {
    expect(hasLeadContext({ lead_type: "seller" })).toBe(true);
    expect(hasLeadContext({ city: "Mesa", state: "AZ", zip: "85209" })).toBe(true);
    expect(hasLeadContext({ lead_phone: "+14805550123" })).toBe(true);
    expect(hasLeadContext({ lead_name: "Ravi" })).toBe(true);
    expect(hasLeadContext({ seller_phone: "+16026866672" })).toBe(true);
    expect(hasLeadContext({ web_source: "HomeLight" })).toBe(true);
    expect(hasLeadContext({ lead_price: "$1.2M" })).toBe(true);
  });

  it("never prints Unknown: an unknowable type omits the line, and a literal Unknown line is dropped", () => {
    expect(
      applyStandardLeadHeader("Weekly update: 12 deals.", {}, { omitUnknownLeadType: true })
    ).toBe("Weekly update: 12 deals.");
    expect(applyStandardLeadHeader("", {}, { omitUnknownLeadType: true })).toBe("");
    // A template that already prints an Unknown line loses it: the header
    // never prints "Unknown".
    expect(
      applyStandardLeadHeader("Lead type: Unknown\nWeekly update.", {}, { omitUnknownLeadType: true })
    ).toBe("Weekly update.");
    // A real lead run with an unknowable type omits the line instead of
    // stamping "Unknown" on it.
    expect(
      applyStandardLeadHeader("New lead", { lead_phone: "+14805550123" }, { omitUnknownLeadType: true })
    ).toBe("New lead");
    // Without the flag, the same: the type is unknowable, so no line.
    expect(applyStandardLeadHeader("Weekly update: 12 deals.", {})).toBe(
      "Weekly update: 12 deals."
    );
  });
});

describe("owner alert stamps and the street follow-up", () => {
  it("stamps the address the alert showed", () => {
    const vars: Record<string, unknown> = {};
    stampOwnerAlert(vars, `Lead type: Seller\nAddress: ${STREET}`);
    expect(vars.__owner_alert_sent).toBe("yes");
    expect(vars.__owner_alert_address).toBe(STREET);
    const plain: Record<string, unknown> = {};
    stampOwnerAlert(plain, "Lead type: Unknown");
    expect(plain.__owner_alert_address).toBeUndefined();
  });

  it("sends one follow-up when a confirmed claim learns a street the owner has not been shown", () => {
    const base = {
      __owner_alert_sent: "YES",
      claimed_agent: "Jane",
      lead_address: STREET,
      __owner_alert_address: COARSE
    };
    expect(shouldSendStreetAddressFollowUp(base)).toBe(true);
    expect(shouldSendStreetAddressFollowUp({ ...base, __owner_alert_sent: "no" })).toBe(false);
    expect(shouldSendStreetAddressFollowUp({ lead_address: STREET })).toBe(false);
    expect(shouldSendStreetAddressFollowUp({ __owner_alert_sent: "yes", lead_address: STREET })).toBe(false);
    expect(shouldSendStreetAddressFollowUp({ ...base, __owner_alert_address: "" })).toBe(true);
    expect(shouldSendStreetAddressFollowUp({ ...base, claimed_agent: "none" })).toBe(false);
    expect(shouldSendStreetAddressFollowUp({ ...base, claimed_agent: "unknown" })).toBe(false);
    expect(
      shouldSendStreetAddressFollowUp({
        ...base,
        claimed_agent: "none",
        claim_state: "already claimed by another agent"
      })
    ).toBe(false);
    expect(
      shouldSendStreetAddressFollowUp({
        ...base,
        claimed_agent: "none",
        claim_state: HOMELIGHT_CLAIM_CONFIRMED,
        claim_portal_confirmed: "yes"
      })
    ).toBe(true);
    // The robot's call alone sets claim_state, the portal never showed the claim.
    expect(
      shouldSendStreetAddressFollowUp({
        ...base,
        claimed_agent: "none",
        claim_state: HOMELIGHT_CLAIM_CONFIRMED
      })
    ).toBe(false);
    expect(shouldSendStreetAddressFollowUp({ ...base, lead_address: COARSE, __owner_alert_address: "" })).toBe(
      false
    );
    expect(shouldSendStreetAddressFollowUp({ ...base, lead_address: "", city: "" })).toBe(false);
    expect(shouldSendStreetAddressFollowUp({ ...base, __owner_alert_address: STREET })).toBe(false);
    expect(
      shouldSendStreetAddressFollowUp({ ...base, __owner_alert_address: "9 Other Rd, Mesa AZ 85209" })
    ).toBe(true);
    expect(shouldSendStreetAddressFollowUp({ ...base, __owner_street_followup_sent: STREET })).toBe(false);
    expect(
      shouldSendStreetAddressFollowUp({ ...base, __owner_street_followup_sent: "9 Other Rd" })
    ).toBe(true);
    expect(shouldSendStreetAddressFollowUp({ ...base, __owner_alert_address: undefined })).toBe(true);

    const text = streetAddressFollowUpText({ lead_type: "seller", lead_address: STREET });
    expect(text.startsWith("The claim is confirmed and the full property address is available.")).toBe(true);
    expect(text).toContain("Lead type: Seller");
    expect(text).toContain(`Address: ${STREET}`);

    const key = streetFollowUpIdempotencyKey("run:1", STREET);
    expect(key).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(key).not.toContain(":");
    expect(streetFollowUpIdempotencyKey("run:1", "9 Other Rd")).not.toBe(key);
  });

  it("restores the address shown before a failed follow-up so the next pass retries", () => {
    const vars: Record<string, unknown> = {
      __owner_alert_sent: "yes",
      claimed_agent: "Jane",
      lead_address: STREET,
      __owner_alert_address: COARSE
    };
    expect(shouldSendStreetAddressFollowUp(vars)).toBe(true);
    stampOwnerAlert(vars, streetAddressFollowUpText(vars));
    expect(vars.__owner_alert_address).toBe(STREET);
    expect(shouldSendStreetAddressFollowUp(vars)).toBe(false);
    restoreShownOwnerAddress(vars, COARSE);
    expect(vars.__owner_alert_address).toBe(COARSE);
    expect(shouldSendStreetAddressFollowUp(vars)).toBe(true);

    const fresh: Record<string, unknown> = { __owner_alert_address: STREET };
    restoreShownOwnerAddress(fresh, undefined);
    expect(fresh.__owner_alert_address).toBeUndefined();
    restoreShownOwnerAddress(fresh, 12);
    expect(Object.prototype.hasOwnProperty.call(fresh, "__owner_alert_address")).toBe(false);
  });
});
