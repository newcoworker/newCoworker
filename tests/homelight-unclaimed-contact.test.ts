import { describe, expect, it } from "vitest";
import {
  HOMELIGHT_LEAD_FULL_NAME_VAR,
  homeLightContactEmailFullName,
  homeLightLeadFullName,
  isHomeLightReferralRun,
  reconcileHomeLightPendingContact,
  seedHomeLightLeadFullName,
  shouldRefreshHomeLightContact
} from "../supabase/functions/_shared/ai_flows/homelight_contact_retry";

describe("homeLightContactEmailFullName", () => {
  it("reads the whole name from the contact email subject", () => {
    expect(
      homeLightContactEmailFullName("Contact information for  Jane Doe \u2014 HomeLight", "Jane")
    ).toBe("Jane Doe");
    expect(homeLightContactEmailFullName("Contact information for Jane Doe - HomeLight", "jane")).toBe(
      "Jane Doe"
    );
    expect(homeLightContactEmailFullName("Contact information for Mary-Kate O'Neil", "Mary-Kate")).toBe(
      "Mary-Kate O'Neil"
    );
  });

  it("refuses a subject that is not this lead's contact email", () => {
    expect(homeLightContactEmailFullName("Contact information for Janet Doe \u2014 HomeLight", "Jane")).toBe("");
    expect(homeLightContactEmailFullName("New HomeLight referral: Jane Doe", "Jane")).toBe("");
    expect(homeLightContactEmailFullName("Contact information for Jane \u2014 HomeLight", "Jane")).toBe("");
    expect(homeLightContactEmailFullName("Contact information for Jane Doe \u2014 HomeLight", "")).toBe("");
    expect(homeLightContactEmailFullName("Contact information for Jane Doe 99 \u2014 HomeLight", "Jane")).toBe("");
    expect(homeLightContactEmailFullName(null, "Jane")).toBe("");
  });
});

describe("seedHomeLightLeadFullName", () => {
  const base = { leadUrl: "https://hmlt.co/abc123", lead_first_name: "Jane", lead_name: "Jane D." };

  it("falls back to HomeLight's own label, then the first name", () => {
    const vars: Record<string, unknown> = { ...base };
    seedHomeLightLeadFullName(vars);
    expect(vars[HOMELIGHT_LEAD_FULL_NAME_VAR]).toBe("Jane D.");
    const noLabel: Record<string, unknown> = { leadUrl: base.leadUrl, lead_first_name: "Jane" };
    seedHomeLightLeadFullName(noLabel);
    expect(noLabel[HOMELIGHT_LEAD_FULL_NAME_VAR]).toBe("Jane");
  });

  it("never replaces a name already there and ignores non-HomeLight runs", () => {
    const vars: Record<string, unknown> = { ...base, lead_full_name: "Jane Doe" };
    seedHomeLightLeadFullName(vars);
    expect(vars.lead_full_name).toBe("Jane Doe");
    const other: Record<string, unknown> = { lead_first_name: "Jane", lead_name: "Jane D." };
    seedHomeLightLeadFullName(other);
    expect(other.lead_full_name).toBeUndefined();
  });

  it("reads the full name back only when one is set", () => {
    expect(homeLightLeadFullName({ lead_full_name: " Jane Doe " })).toBe("Jane Doe");
    expect(homeLightLeadFullName({ lead_full_name: "none" })).toBe("");
    expect(homeLightLeadFullName(undefined)).toBe("");
  });
});

describe("shouldRefreshHomeLightContact", () => {
  const run = { leadUrl: "https://hmlt.co/abc123", lead_first_name: "Jane" };

  it("is true for a HomeLight run still missing phone, email, or street", () => {
    expect(isHomeLightReferralRun(run)).toBe(true);
    expect(shouldRefreshHomeLightContact({ ...run, lead_phone: "none" })).toBe(true);
    expect(
      shouldRefreshHomeLightContact({
        ...run,
        lead_phone: "+14805550100",
        lead_email: "jane@example.com",
        lead_address: "Mesa, AZ"
      })
    ).toBe(true);
  });

  it("is false once the contact is complete, without a first name, or off HomeLight", () => {
    expect(
      shouldRefreshHomeLightContact({
        ...run,
        lead_phone: "+14805550100",
        lead_email: "jane@example.com",
        lead_address: "12 Main St, Mesa, AZ 85201"
      })
    ).toBe(false);
    expect(shouldRefreshHomeLightContact({ leadUrl: run.leadUrl })).toBe(false);
    expect(shouldRefreshHomeLightContact({ lead_first_name: "Jane" })).toBe(false);
    expect(isHomeLightReferralRun({ leadUrl: "https://nothomelight.com.evil.example/x" })).toBe(false);
  });
});

describe("reconcileHomeLightPendingContact on the owner handover", () => {
  it("says pending, never none, while the contact is still missing", () => {
    const text = "Phone: none\nEmail: none\nAddress: 85213, AZ";
    expect(reconcileHomeLightPendingContact(text, { contact_details_missing: "yes" })).toBe(
      "Phone: pending from HomeLight\nEmail: pending from HomeLight\nAddress: 85213, AZ"
    );
  });
});

describe("Bugbot follow-ups on #2492", () => {
  it("reads a full name when the lead's first name has several words", () => {
    expect(
      homeLightContactEmailFullName("Contact information for Mary Jane Watson \u2014 HomeLight", "Mary Jane")
    ).toBe("Mary Jane Watson");
    expect(
      homeLightContactEmailFullName("Contact information for Mary Watson \u2014 HomeLight", "Mary Jane")
    ).toBe("");
  });

  it("upgrades a first-name-only seed once the portal label arrives", () => {
    const vars: Record<string, unknown> = { leadUrl: "https://hmlt.co/abc123", lead_first_name: "Jane" };
    seedHomeLightLeadFullName(vars);
    expect(vars.lead_full_name).toBe("Jane");
    vars.lead_name = "Jane D.";
    seedHomeLightLeadFullName(vars);
    expect(vars.lead_full_name).toBe("Jane D.");
  });

  it("never downgrades a name taken from the contact email", () => {
    const vars: Record<string, unknown> = {
      leadUrl: "https://hmlt.co/abc123",
      lead_first_name: "Jane",
      lead_name: "Jane D.",
      lead_full_name: "Jane Doe",
      __lead_full_name_from_email: "yes"
    };
    seedHomeLightLeadFullName(vars);
    expect(vars.lead_full_name).toBe("Jane Doe");
  });

  it("does not replace a stored label with an unrelated name", () => {
    const vars: Record<string, unknown> = {
      leadUrl: "https://hmlt.co/abc123",
      lead_full_name: "Jane D.",
      lead_name: "Janet Q."
    };
    seedHomeLightLeadFullName(vars);
    expect(vars.lead_full_name).toBe("Jane D.");
  });

  it("handles null vars and runs with no name at all", () => {
    seedHomeLightLeadFullName(null);
    const vars: Record<string, unknown> = { leadUrl: "https://hmlt.co/abc123" };
    seedHomeLightLeadFullName(vars);
    expect(vars.lead_full_name).toBeUndefined();
  });
});

describe("coverage for the full-name helpers", () => {
  it("returns empty when the first name is missing", () => {
    expect(homeLightContactEmailFullName("Contact information for Jane Doe \u2014 HomeLight", null)).toBe("");
    expect(homeLightContactEmailFullName("Contact information for Jane Doe \u2014 HomeLight", undefined)).toBe("");
  });

  it("rejects a subject that names the lead but does not start with the first name", () => {
    expect(homeLightContactEmailFullName("Contact information for Doe Jane \u2014 HomeLight", "Jane")).toBe("");
  });

  it("detects a HomeLight run from the contact retry markers when there is no portal link", () => {
    expect(isHomeLightReferralRun(null)).toBe(false);
    expect(isHomeLightReferralRun({ contact_details_missing: "yes" })).toBe(true);
    expect(isHomeLightReferralRun({ __hl_contact_retry_started_at: "2026-12-08T00:00:00Z" })).toBe(true);
  });
});

describe("refresh gate ignores sentinel first names", () => {
  it("does not refresh when the first name is a sentinel", () => {
    expect(shouldRefreshHomeLightContact({ leadUrl: "https://hmlt.co/abc", lead_first_name: "none" })).toBe(false);
    expect(shouldRefreshHomeLightContact({ leadUrl: "https://hmlt.co/abc", lead_first_name: "Jane" })).toBe(true);
  });
});
