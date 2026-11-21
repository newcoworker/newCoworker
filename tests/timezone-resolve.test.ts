/**
 * Recipient clocks are contact, then location, then business.
 * Staff clocks are team member, then location, then business.
 * A teammate zone never decides when a customer is contacted.
 * An explicit IANA name wins. A name that is not a zone does not
 * fall through to a different clock.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  isValidIanaTimezone,
  normalizeIanaTimezone,
  resolveTimezone
} from "../supabase/functions/_shared/timezone.ts";
import {
  inferContactTimezone,
  leadAddressFromVars,
  zonesForAddress,
  zonesForNanpPhone
} from "../supabase/functions/_shared/ai_flows/contact_timezone.ts";

const CONTACT = "America/Chicago";
const LOCATION = "America/Los_Angeles";
const BUSINESS = "America/New_York";
const MEMBER = "America/Phoenix";

describe("isValidIanaTimezone", () => {
  it("accepts a real IANA name and rejects junk, blank, and a non-string", () => {
    expect(isValidIanaTimezone("America/Phoenix")).toBe(true);
    expect(isValidIanaTimezone("UTC")).toBe(true);
    expect(isValidIanaTimezone("Not/AZone")).toBe(false);
    expect(isValidIanaTimezone("")).toBe(false);
    expect(isValidIanaTimezone(" America/Phoenix ")).toBe(false);
    expect(isValidIanaTimezone(null as unknown as string)).toBe(false);
  });
});

describe("normalizeIanaTimezone", () => {
  it("trims a real zone and rejects blank, recipient, and junk", () => {
    expect(normalizeIanaTimezone("  America/Phoenix  ")).toBe("America/Phoenix");
    expect(normalizeIanaTimezone("America/Phoenix")).toBe("America/Phoenix");
    expect(normalizeIanaTimezone(null)).toBeNull();
    expect(normalizeIanaTimezone(undefined)).toBeNull();
    expect(normalizeIanaTimezone("   ")).toBeNull();
    expect(normalizeIanaTimezone("recipient")).toBeNull();
    expect(normalizeIanaTimezone("  RECIPIENT ")).toBeNull();
    expect(normalizeIanaTimezone("Not/AZone")).toBeNull();
    expect(normalizeIanaTimezone(1 as unknown as string)).toBeNull();
  });
});

describe("resolveTimezone", () => {
  it("treats an explicit IANA name as the location-level default, below the contact", () => {
    expect(
      resolveTimezone({
        audience: "recipient",
        explicit: " America/Denver ",
        contactTimezone: CONTACT,
        businessTimezone: BUSINESS
      })
    ).toEqual({ zone: CONTACT, source: "contact" });
    expect(
      resolveTimezone({
        audience: "recipient",
        explicit: "America/Denver",
        businessTimezone: BUSINESS
      })
    ).toEqual({ zone: "America/Denver", source: "explicit" });
    expect(
      resolveTimezone({
        audience: "recipient",
        explicit: "Not/AZone",
        contactTimezone: CONTACT,
        businessTimezone: BUSINESS
      })
    ).toEqual({ zone: CONTACT, source: "contact" });
    expect(
      resolveTimezone({
        audience: "recipient",
        explicit: "Not/AZone",
        businessTimezone: BUSINESS
      })
    ).toEqual({ zone: null, source: "unresolved" });
  });

  it("lets an opt-in author lock restore the literal-wins order", () => {
    expect(
      resolveTimezone({
        audience: "recipient",
        explicit: "America/Denver",
        explicitLocked: true,
        contactTimezone: CONTACT,
        businessTimezone: BUSINESS
      })
    ).toEqual({ zone: "America/Denver", source: "explicit" });
    expect(
      resolveTimezone({
        audience: "recipient",
        explicit: "America/Denver",
        explicitLocked: false,
        contactTimezone: CONTACT
      })
    ).toEqual({ zone: CONTACT, source: "contact" });
  });

  it("resolves a recipient as contact, then location, then business", () => {
    const full = {
      audience: "recipient" as const,
      explicit: "recipient",
      contactTimezone: CONTACT,
      teamMemberTimezone: MEMBER,
      locationTimezone: LOCATION,
      businessTimezone: BUSINESS
    };
    expect(resolveTimezone(full)).toEqual({ zone: CONTACT, source: "contact" });
    expect(resolveTimezone({ ...full, contactTimezone: "Not/AZone" })).toEqual({
      zone: LOCATION,
      source: "location"
    });
    expect(
      resolveTimezone({ ...full, contactTimezone: null, locationTimezone: "  " })
    ).toEqual({ zone: BUSINESS, source: "business" });
  });

  it("never lets a teammate zone decide a recipient clock", () => {
    expect(
      resolveTimezone({
        audience: "recipient",
        explicit: null,
        teamMemberTimezone: MEMBER
      })
    ).toEqual({ zone: null, source: "unresolved" });
    expect(
      resolveTimezone({
        audience: "recipient",
        explicit: "  ",
        contactTimezone: "bogus",
        teamMemberTimezone: MEMBER,
        locationTimezone: null,
        businessTimezone: null
      })
    ).toEqual({ zone: null, source: "unresolved" });
  });

  it("resolves staff as team member, then location, then business, ignoring the contact", () => {
    const full = {
      audience: "staff" as const,
      contactTimezone: CONTACT,
      teamMemberTimezone: MEMBER,
      locationTimezone: LOCATION,
      businessTimezone: BUSINESS
    };
    expect(resolveTimezone(full)).toEqual({ zone: MEMBER, source: "team_member" });
    expect(resolveTimezone({ ...full, teamMemberTimezone: "nope" })).toEqual({
      zone: LOCATION,
      source: "location"
    });
    expect(
      resolveTimezone({ ...full, teamMemberTimezone: undefined, locationTimezone: "" })
    ).toEqual({ zone: BUSINESS, source: "business" });
    expect(
      resolveTimezone({
        audience: "staff",
        contactTimezone: CONTACT
      })
    ).toEqual({ zone: null, source: "unresolved" });
  });

  it("treats a missing explicit zone as a request to resolve", () => {
    expect(
      resolveTimezone({ audience: "recipient", businessTimezone: BUSINESS })
    ).toEqual({ zone: BUSINESS, source: "business" });
    expect(
      resolveTimezone({
        audience: "staff",
        explicit: " Recipient ",
        businessTimezone: `  ${BUSINESS}  `
      })
    ).toEqual({ zone: BUSINESS, source: "business" });
  });
});

describe("zonesForNanpPhone", () => {
  it("maps 701 to America/Chicago", () => {
    expect(zonesForNanpPhone("+17015550100")).toEqual(["America/Chicago"]);
    expect(zonesForNanpPhone("7015550100")).toEqual(["America/Chicago"]);
    expect(zonesForNanpPhone("1-701-555-0100")).toEqual(["America/Chicago"]);
  });

  it("maps a split code to every candidate zone, never one guess", () => {
    expect(zonesForNanpPhone("+18125550100")).toEqual([
      "America/New_York",
      "America/Chicago"
    ]);
    expect(zonesForNanpPhone("+16055550100")).toEqual([
      "America/Chicago",
      "America/Denver"
    ]);
    expect(zonesForNanpPhone("+19075550100")).toEqual([
      "America/Anchorage",
      "America/Adak"
    ]);
  });

  it("maps familiar single-zone codes", () => {
    expect(zonesForNanpPhone("+12125550100")).toEqual(["America/New_York"]);
    expect(zonesForNanpPhone("+13125550100")).toEqual(["America/Chicago"]);
    expect(zonesForNanpPhone("+14155550100")).toEqual(["America/Los_Angeles"]);
    expect(zonesForNanpPhone("+16025550100")).toEqual(["America/Phoenix"]);
    expect(zonesForNanpPhone("+13035550100")).toEqual(["America/Denver"]);
    expect(zonesForNanpPhone("+18085550100")).toEqual(["Pacific/Honolulu"]);
    expect(zonesForNanpPhone("+19155550100")).toEqual(["America/Denver"]);
    expect(zonesForNanpPhone("+14165550100")).toEqual(["America/Toronto"]);
  });

  it("returns [] for unknown, toll-free, short, and non-NANP numbers", () => {
    expect(zonesForNanpPhone("+18005550100")).toEqual([]);
    expect(zonesForNanpPhone("+442071234567")).toEqual([]);
    expect(zonesForNanpPhone("5550100")).toEqual([]);
    expect(zonesForNanpPhone("")).toEqual([]);
    expect(zonesForNanpPhone(null)).toEqual([]);
  });
});

describe("zonesForAddress", () => {
  it("reads a state abbreviation anchored to a ZIP code or a trailing comma", () => {
    expect(zonesForAddress("123 Main St, Fargo, ND 58102")).toEqual(["America/Chicago"]);
    expect(zonesForAddress("123 Main St, Fargo, ND")).toEqual(["America/Chicago"]);
    expect(zonesForAddress("45 Ocean Dr, Miami, FL 33139")).toEqual([
      "America/New_York",
      "America/Chicago"
    ]);
  });

  it("reads a spelled-out state name", () => {
    expect(zonesForAddress("123 Main St, Fargo, North Dakota")).toEqual(["America/Chicago"]);
    expect(zonesForAddress("9 Elm St, Austin, Texas 78701")).toEqual([
      "America/Chicago",
      "America/Denver"
    ]);
  });

  it("returns [] when no state is present, and never reads a street suffix as a state", () => {
    expect(zonesForAddress("100 Center Ct")).toEqual([]);
    expect(zonesForAddress("123 Main St")).toEqual([]);
    expect(zonesForAddress("")).toEqual([]);
    expect(zonesForAddress(null)).toEqual([]);
  });
});

describe("inferContactTimezone", () => {
  it("keeps a stored owner or contact_said zone and never overwrites it", () => {
    for (const source of ["owner", "contact_said"] as const) {
      expect(
        inferContactTimezone({
          storedZone: "America/Phoenix",
          storedSource: source,
          address: "123 Main St, Fargo, ND 58102",
          phone: "+17015550100"
        })
      ).toEqual({ kind: "stored", zone: "America/Phoenix", source, persist: null });
    }
  });

  it("infers a unique zone from the address first, and persists it", () => {
    expect(
      inferContactTimezone({
        address: "123 Main St, Fargo, ND 58102",
        phone: "+12125550100"
      })
    ).toEqual({
      kind: "unique",
      zone: "America/Chicago",
      source: "address",
      persist: { zone: "America/Chicago", source: "address" }
    });
  });

  it("infers a unique zone from the area code and persists it", () => {
    expect(inferContactTimezone({ phone: "+17015550100" })).toEqual({
      kind: "unique",
      zone: "America/Chicago",
      source: "area_code",
      persist: { zone: "America/Chicago", source: "area_code" }
    });
  });

  it("does not persist when the row already says the same thing", () => {
    expect(
      inferContactTimezone({
        storedZone: "America/Chicago",
        storedSource: "area_code",
        phone: "+17015550100"
      }).persist
    ).toBeNull();
  });

  it("lets a fresh inference overwrite a weaker stored zone", () => {
    expect(
      inferContactTimezone({
        storedZone: "America/Denver",
        storedSource: "location",
        phone: "+17015550100"
      })
    ).toEqual({
      kind: "unique",
      zone: "America/Chicago",
      source: "area_code",
      persist: { zone: "America/Chicago", source: "area_code" }
    });
  });

  it("returns every candidate zone for a split area code and persists nothing", () => {
    expect(inferContactTimezone({ phone: "+18125550100" })).toEqual({
      kind: "ambiguous",
      zones: ["America/New_York", "America/Chicago"],
      source: "area_code",
      persist: null
    });
  });

  it("narrows two ambiguous signals to their shared zone", () => {
    expect(
      inferContactTimezone({ address: "Bloomington, IN", phone: "+16055550100" })
    ).toEqual({
      kind: "unique",
      zone: "America/Chicago",
      source: "area_code",
      persist: { zone: "America/Chicago", source: "area_code" }
    });
  });

  it("keeps a stored zone when nothing can be inferred", () => {
    expect(
      inferContactTimezone({
        storedZone: "America/Denver",
        storedSource: "import",
        phone: "+18005550100"
      })
    ).toEqual({ kind: "stored", zone: "America/Denver", source: "import", persist: null });
  });

  it("returns unknown when nothing is known", () => {
    expect(inferContactTimezone({})).toEqual({ kind: "unknown", persist: null });
    expect(
      inferContactTimezone({ storedZone: "Not/AZone", phone: "+18005550100" })
    ).toEqual({ kind: "unknown", persist: null });
  });
});

describe("leadAddressFromVars", () => {
  it("reads the first known address var", () => {
    expect(leadAddressFromVars({ lead_address: "123 Main St, Fargo, ND" })).toBe(
      "123 Main St, Fargo, ND"
    );
    expect(
      leadAddressFromVars({ property_address: "9 Elm St, Austin, TX", lead_address: "" })
    ).toBe("9 Elm St, Austin, TX");
    expect(leadAddressFromVars({ address: "1 Way, Reno, NV" })).toBe("1 Way, Reno, NV");
  });

  it("returns null when no address var is set", () => {
    expect(leadAddressFromVars({})).toBeNull();
    expect(leadAddressFromVars(undefined)).toBeNull();
    expect(leadAddressFromVars({ lead_address: "   " })).toBeNull();
  });
});

describe("timezone module lockstep", () => {
  it("keeps the voice-bridge copy byte-identical", () => {
    const edge = readFileSync("supabase/functions/_shared/timezone.ts", "utf8");
    const bridge = readFileSync("vps/voice-bridge/src/timezone.ts", "utf8");
    expect(bridge).toBe(edge);
  });
});
