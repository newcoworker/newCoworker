/**
 * Recipient clocks are contact, then location, then business.
 * Staff clocks are team member, then location, then business.
 * A teammate zone never decides when a customer is contacted.
 * A step literal is the location-level default, below the contact.
 * A name that is not a zone does not fall through to a different
 * clock, unless a known contact zone exists.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  isValidIanaTimezone,
  normalizeIanaTimezone,
  resolveTimezone
} from "../supabase/functions/_shared/timezone.ts";
import {
  inferContactTimezone,
  leadAddressFromVars,
  NANP_AREA_CODE_TIMEZONES,
  persistInferredContactTimezone,
  zonesForAddress,
  zonesForNanpPhone,
  zonesForUsState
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

  it("never lets a junk literal fall through on a staff clock", () => {
    expect(
      resolveTimezone({
        audience: "staff",
        explicit: "Not/AZone",
        teamMemberTimezone: MEMBER,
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
  it("maps 701 to Chicago and Denver, never one guess (southwestern ND is Mountain)", () => {
    expect(zonesForNanpPhone("+17015550100")).toEqual([
      "America/Chicago",
      "America/Denver"
    ]);
    expect(zonesForNanpPhone("7015550100")).toEqual(["America/Chicago", "America/Denver"]);
    expect(zonesForNanpPhone("1-701-555-0100")).toEqual([
      "America/Chicago",
      "America/Denver"
    ]);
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
    expect(zonesForNanpPhone("+14165550100")).toEqual(["America/Toronto"]);
  });

  it("returns [] for unknown, toll-free, short, and non-NANP numbers", () => {
    expect(zonesForNanpPhone("+18005550100")).toEqual([]);
    expect(zonesForNanpPhone("+442071234567")).toEqual([]);
    expect(zonesForNanpPhone("5550100")).toEqual([]);
    // An 11-digit number not starting with 1 is not NANP dialing.
    expect(zonesForNanpPhone("44207123456")).toEqual([]);
    // A 10-digit number whose area code is not in the table (toll-free 800).
    expect(zonesForNanpPhone("8005550100")).toEqual([]);
    expect(zonesForNanpPhone("")).toEqual([]);
    expect(zonesForNanpPhone(null)).toEqual([]);
  });

  it("accepts '+' only as '+1' plus 10 digits, and ignores 'email:' keys", () => {
    // A non-NANP country code behind '+' must never map onto a US area code:
    // Norway +47 looks like Arkansas, Singapore +65 like Jamaica, Denmark
    // +45 like Oregon.
    expect(zonesForNanpPhone("+4791234567")).toEqual([]);
    expect(zonesForNanpPhone("+6581234567")).toEqual([]);
    expect(zonesForNanpPhone("+4581234567")).toEqual([]);
    // An email key whose local part holds digits is not a phone number.
    expect(zonesForNanpPhone("email:4155550100@example.com")).toEqual([]);
    // Pins: a real +1 number still resolves, separators included.
    expect(zonesForNanpPhone("+14155551234")).toEqual(["America/Los_Angeles"]);
    expect(zonesForNanpPhone("+1 (701) 555-0100")).toEqual([
      "America/Chicago",
      "America/Denver"
    ]);
  });
});

/**
 * Every split NPA in the table, per the NANPA NPA report (11/21/2026).
 * This table is the source of truth for the split list: a code added to
 * or dropped from the table without updating this list fails CI, and a
 * zone change on any split code fails here too.
 */
const SPLIT_NPAS: ReadonlyArray<readonly [string, readonly string[]]> = [
  // US, Eastern plus Central.
  ["219", ["America/New_York", "America/Chicago"]],
  ["270", ["America/New_York", "America/Chicago"]],
  ["364", ["America/New_York", "America/Chicago"]],
  ["423", ["America/New_York", "America/Chicago"]],
  ["448", ["America/New_York", "America/Chicago"]],
  ["574", ["America/New_York", "America/Chicago"]],
  ["606", ["America/New_York", "America/Chicago"]],
  ["729", ["America/New_York", "America/Chicago"]],
  ["812", ["America/New_York", "America/Chicago"]],
  ["850", ["America/New_York", "America/Chicago"]],
  ["906", ["America/New_York", "America/Chicago"]],
  ["930", ["America/New_York", "America/Chicago"]],
  ["931", ["America/New_York", "America/Chicago"]],
  // US, Central plus Mountain.
  ["308", ["America/Denver", "America/Chicago"]],
  ["580", ["America/Chicago", "America/Denver"]],
  ["605", ["America/Chicago", "America/Denver"]],
  ["620", ["America/Chicago", "America/Denver"]],
  ["701", ["America/Chicago", "America/Denver"]],
  ["785", ["America/Chicago", "America/Denver"]],
  ["915", ["America/Chicago", "America/Denver"]],
  // US, Pacific plus Mountain (208/986 use America/Boise for Mountain).
  ["208", ["America/Los_Angeles", "America/Boise"]],
  ["458", ["America/Los_Angeles", "America/Denver"]],
  ["541", ["America/Los_Angeles", "America/Denver"]],
  ["775", ["America/Los_Angeles", "America/Denver"]],
  ["986", ["America/Los_Angeles", "America/Boise"]],
  // Alaska and the Arizona Navajo Nation pocket.
  ["907", ["America/Anchorage", "America/Adak"]],
  ["928", ["America/Phoenix", "America/Denver"]],
  // Canada: Ontario northwest, Newfoundland and Labrador, and the North.
  ["807", ["America/Toronto", "America/Winnipeg"]],
  ["709", ["America/St_Johns", "America/Goose_Bay"]],
  ["879", ["America/St_Johns", "America/Goose_Bay"]],
  // Canada: British Columbia. 250 covers the Peace River (Dawson Creek,
  // Fort St John) and Creston Mountain-time pockets, and 236/778/257/672
  // overlay it, so all five are multi-zone; 604 stays unique Vancouver.
  ["236", ["America/Vancouver", "America/Dawson_Creek", "America/Creston"]],
  ["250", ["America/Vancouver", "America/Dawson_Creek", "America/Creston"]],
  ["257", ["America/Vancouver", "America/Dawson_Creek", "America/Creston"]],
  ["672", ["America/Vancouver", "America/Dawson_Creek", "America/Creston"]],
  ["778", ["America/Vancouver", "America/Dawson_Creek", "America/Creston"]],
  [
    "867",
    [
      "America/Whitehorse",
      "America/Yellowknife",
      "America/Iqaluit",
      "America/Rankin_Inlet",
      "America/Cambridge_Bay"
    ]
  ]
];

describe("NANPA split area codes", () => {
  it("maps every split NPA to all of its zones, never one guess", () => {
    for (const [npa, zones] of SPLIT_NPAS) {
      expect(zonesForNanpPhone(`+1${npa}5550100`)).toEqual([...zones]);
    }
  });

  it("keeps the split list complete: no multi-zone code outside the table", () => {
    const inTable = Object.entries(NANP_AREA_CODE_TIMEZONES)
      .filter(([, zones]) => zones.length > 1)
      .map(([npa]) => npa)
      .sort();
    const inTest = SPLIT_NPAS.map(([npa]) => npa).sort();
    expect(inTable).toEqual(inTest);
  });

  it("never persists a zone from a split area code alone", () => {
    for (const [npa] of SPLIT_NPAS) {
      expect(inferContactTimezone({ phone: `+1${npa}5550100` }).persist).toBeNull();
    }
  });
});

describe("British Columbia overlay complex", () => {
  it("maps 250 and its overlays to Vancouver plus the Mountain pockets, never one guess", () => {
    const pockets = ["America/Vancouver", "America/Dawson_Creek", "America/Creston"];
    for (const npa of ["236", "250", "257", "672", "778"]) {
      expect(zonesForNanpPhone(`+1${npa}5550100`)).toEqual(pockets);
      expect(inferContactTimezone({ phone: `+1${npa}5550100` }).kind).toBe("ambiguous");
    }
  });

  it("keeps 604 unique Vancouver and leaves 474 and 879 alone", () => {
    expect(zonesForNanpPhone("+16045550100")).toEqual(["America/Vancouver"]);
    expect(zonesForNanpPhone("+14745550100")).toEqual(["America/Regina"]);
    expect(zonesForNanpPhone("+18795550100")).toEqual([
      "America/St_Johns",
      "America/Goose_Bay"
    ]);
  });
});

describe("zonesForUsState", () => {
  it("maps an abbreviation to its zones, case-insensitively", () => {
    expect(zonesForUsState("ND")).toEqual(["America/Chicago", "America/Denver"]);
    expect(zonesForUsState("nd")).toEqual(["America/Chicago", "America/Denver"]);
    expect(zonesForUsState("IN")).toEqual(["America/New_York", "America/Chicago"]);
  });

  it("returns [] for an unknown abbreviation and for a non-string", () => {
    expect(zonesForUsState("XX")).toEqual([]);
    expect(zonesForUsState(null)).toEqual([]);
    expect(zonesForUsState(undefined)).toEqual([]);
  });
});

describe("zonesForAddress", () => {
  it("reads a state abbreviation anchored to a ZIP code or a trailing comma", () => {
    expect(zonesForAddress("123 Main St, Fargo, ND 58102")).toEqual([
      "America/Chicago",
      "America/Denver"
    ]);
    expect(zonesForAddress("123 Main St, Fargo, ND")).toEqual([
      "America/Chicago",
      "America/Denver"
    ]);
    expect(zonesForAddress("45 Ocean Dr, Miami, FL 33139")).toEqual([
      "America/New_York",
      "America/Chicago"
    ]);
  });

  it("reads a spelled-out state name", () => {
    expect(zonesForAddress("123 Main St, Fargo, North Dakota")).toEqual([
      "America/Chicago",
      "America/Denver"
    ]);
    expect(zonesForAddress("9 Elm St, Austin, Texas 78701")).toEqual([
      "America/Chicago",
      "America/Denver"
    ]);
  });

  it("reads the ZIP-anchored state only from the last address segment", () => {
    // A two-letter token plus five digits earlier in the address (a street
    // number like "OR 97201" or "NE 12345") must not beat the real trailing
    // state.
    expect(zonesForAddress("12 OR 97201 Way, Columbus, OH 43215")).toEqual([
      "America/New_York"
    ]);
    expect(zonesForAddress("500 NE 12345 St, Miami, FL 33101")).toEqual([
      "America/New_York",
      "America/Chicago"
    ]);
    // Pin: the trailing segment is the whole address here.
    expect(zonesForAddress("Fargo, ND 58102")).toEqual([
      "America/Chicago",
      "America/Denver"
    ]);
  });

  it("returns [] when no state is present, and never reads a street suffix as a state", () => {
    expect(zonesForAddress("100 Center Ct")).toEqual([]);
    expect(zonesForAddress("123 Main St")).toEqual([]);
    expect(zonesForAddress("")).toEqual([]);
    expect(zonesForAddress(null)).toEqual([]);
    // Degenerate inputs that are only a suffix: nothing left to match.
    expect(zonesForAddress(".")).toEqual([]);
    expect(zonesForAddress(", USA")).toEqual([]);
    expect(zonesForAddress(",")).toEqual([]);
  });

  it("never reads a state name in the street part; only the trailing city/state position counts", () => {
    // A bare spelled-out state-name match catches street names, so the
    // trailing state must win: Washington Blvd is a street in Denver,
    // Colorado, not the state of Washington.
    expect(zonesForAddress("123 Washington Blvd, Denver, Colorado")).toEqual([
      "America/Denver"
    ]);
    expect(zonesForAddress("456 Georgia Ave, Chicago, Illinois")).toEqual([
      "America/Chicago"
    ]);
    expect(zonesForAddress("789 Indiana Ave, Columbus, Ohio")).toEqual([
      "America/New_York"
    ]);
    // No trailing state at all: the street name alone must not resolve.
    expect(zonesForAddress("100 Washington Blvd, Springfield")).toEqual([]);
    expect(zonesForAddress("200 Virginia Dr, Springfield")).toEqual([]);
    // Correct trailing-state cases, including two-word states.
    expect(zonesForAddress("123 Main St, Albany, New York")).toEqual([
      "America/New_York"
    ]);
    expect(zonesForAddress("456 Oak St, Raleigh, North Carolina")).toEqual([
      "America/New_York"
    ]);
    expect(zonesForAddress("789 Pine St, Charlotte, North Carolina 28202")).toEqual([
      "America/New_York"
    ]);
  });

  it("ignores a trailing country or period before matching the state", () => {
    // A trailing ", USA", ", United States" or period carries no state:
    // the same address without the suffix must resolve the same way.
    expect(zonesForAddress("123 Main St, Fargo, North Dakota, USA")).toEqual([
      "America/Chicago",
      "America/Denver"
    ]);
    expect(
      zonesForAddress("123 Main St, Fargo, North Dakota, United States")
    ).toEqual(["America/Chicago", "America/Denver"]);
    expect(zonesForAddress("123 Main St, Fargo, North Dakota.")).toEqual([
      "America/Chicago",
      "America/Denver"
    ]);
    expect(zonesForAddress("123 Main St, Fargo, ND, USA")).toEqual([
      "America/Chicago",
      "America/Denver"
    ]);
    // The ZIP-anchored read never needed the suffix stripped.
    expect(zonesForAddress("123 Main St, Fargo, ND 58102, USA")).toEqual([
      "America/Chicago",
      "America/Denver"
    ]);
  });

  it("a bare state name with no city is ambiguous: Washington alone is the state or the District", () => {
    // After the country is stripped, "Washington" alone names either the
    // state (Pacific) or the District (Eastern); with no city to
    // disambiguate, both zones. With a city before it the state read stands.
    expect(zonesForAddress("Washington, USA")).toEqual([
      "America/Los_Angeles",
      "America/New_York"
    ]);
    expect(zonesForAddress("Washington")).toEqual([
      "America/Los_Angeles",
      "America/New_York"
    ]);
    expect(zonesForAddress("Seattle, Washington, USA")).toEqual([
      "America/Los_Angeles"
    ]);
  });

  it("a street address ending in a bare 'Washington' is ambiguous", () => {
    // With a street address before it there is no city to disambiguate:
    // "Washington" is the state or the District, so both zones.
    expect(zonesForAddress("1600 Pennsylvania Ave NW, Washington")).toEqual([
      "America/Los_Angeles",
      "America/New_York"
    ]);
    // Pin: a city before the bare name still reads as the state.
    expect(zonesForAddress("Seattle, Washington")).toEqual(["America/Los_Angeles"]);
  });

  it("a city before a bare Washington reads as the state, even when the street has a number", () => {
    // Round 15 widened the bare-Washington branch to any digit before
    // the last comma, so a street number in an earlier segment counted
    // as a street-only address. Only the segment just before the bare
    // name decides: a city there disambiguates to the state, a street
    // (a digit) does not.
    expect(zonesForAddress("123 Main St, Seattle, Washington")).toEqual([
      "America/Los_Angeles"
    ]);
    expect(zonesForAddress("Apt 4, Spokane, Washington")).toEqual([
      "America/Los_Angeles"
    ]);
    // Pins: a street just before the bare name stays ambiguous, and the
    // bare name alone stays ambiguous.
    expect(zonesForAddress("1600 Pennsylvania Ave NW, Washington")).toEqual([
      "America/Los_Angeles",
      "America/New_York"
    ]);
    expect(zonesForAddress("Washington")).toEqual([
      "America/Los_Angeles",
      "America/New_York"
    ]);
    // Pins: the DC forms stay Eastern, and a ZIP or WA abbreviation stays Pacific.
    expect(zonesForAddress("123 Main St, Washington, DC")).toEqual(["America/New_York"]);
    expect(zonesForAddress("Washington DC 20001")).toEqual(["America/New_York"]);
    expect(zonesForAddress("Washington, DC")).toEqual(["America/New_York"]);
    expect(zonesForAddress("Seattle, Washington")).toEqual(["America/Los_Angeles"]);
    expect(zonesForAddress("Washington 98101")).toEqual(["America/Los_Angeles"]);
    expect(zonesForAddress("Seattle, WA")).toEqual(["America/Los_Angeles"]);
  });

  it("strips US, U.S.A. and United States of America as a trailing country", () => {
    expect(zonesForAddress("Chicago, IL, US")).toEqual(["America/Chicago"]);
    expect(zonesForAddress("Chicago, IL, U.S.A.")).toEqual(["America/Chicago"]);
    expect(zonesForAddress("Chicago, Illinois, US")).toEqual(["America/Chicago"]);
    expect(zonesForAddress("Fargo, ND, United States of America")).toEqual([
      "America/Chicago",
      "America/Denver"
    ]);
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
        address: "123 Main St, Chicago, IL 60601",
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
    expect(inferContactTimezone({ phone: "+13125550100" })).toEqual({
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
        phone: "+13125550100"
      }).persist
    ).toBeNull();
  });

  it("lets a fresh inference overwrite a weaker stored zone", () => {
    expect(
      inferContactTimezone({
        storedZone: "America/Denver",
        storedSource: "location",
        phone: "+13125550100"
      })
    ).toEqual({
      kind: "unique",
      zone: "America/Chicago",
      source: "area_code",
      persist: { zone: "America/Chicago", source: "area_code" }
    });
  });

  it("returns every candidate zone for a 701 phone and persists nothing", () => {
    expect(inferContactTimezone({ phone: "+17015550100" })).toEqual({
      kind: "ambiguous",
      zones: ["America/Chicago", "America/Denver"],
      source: "area_code",
      persist: null
    });
  });

  it("returns every candidate zone for a North Dakota address and persists nothing", () => {
    expect(inferContactTimezone({ address: "123 Main St, Fargo, ND 58102" })).toEqual({
      kind: "ambiguous",
      zones: ["America/Chicago", "America/Denver"],
      source: "address",
      persist: null
    });
  });

  it("keeps both candidates when a 701 phone and a North Dakota address agree on the pair", () => {
    expect(
      inferContactTimezone({
        address: "123 Main St, Fargo, ND 58102",
        phone: "+17015550100"
      })
    ).toEqual({
      kind: "ambiguous",
      zones: ["America/Chicago", "America/Denver"],
      source: "area_code",
      persist: null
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

  it("keeps every candidate when two ambiguous signals share more than one zone", () => {
    expect(
      inferContactTimezone({ address: "Bloomington, IN", phone: "+18125550100" })
    ).toEqual({
      kind: "ambiguous",
      zones: ["America/New_York", "America/Chicago"],
      source: "area_code",
      persist: null
    });
  });

  it("keeps the union when two ambiguous signals contradict each other", () => {
    expect(
      inferContactTimezone({ address: "Bloomington, IN", phone: "+19075550100" })
    ).toEqual({
      kind: "ambiguous",
      zones: [
        "America/New_York",
        "America/Chicago",
        "America/Anchorage",
        "America/Adak"
      ],
      source: "area_code",
      persist: null
    });
  });

  it("a unique area code wins over a multi-zone address only when it is one of the address zones", () => {
    // Fargo, ND spans Chicago/Denver; a 212 New York code contradicts it,
    // so the union is ambiguous and nothing is saved.
    expect(
      inferContactTimezone({ address: "Fargo, ND", phone: "+12125550100" })
    ).toEqual({
      kind: "ambiguous",
      zones: ["America/Chicago", "America/Denver", "America/New_York"],
      source: "area_code",
      persist: null
    });
    // Portland, Oregon spans Los Angeles/Denver; a 503 Los Angeles code is
    // one of the address zones, so it wins and is saved.
    expect(
      inferContactTimezone({ address: "Portland, Oregon", phone: "+15035550100" })
    ).toEqual({
      kind: "unique",
      zone: "America/Los_Angeles",
      source: "area_code",
      persist: { zone: "America/Los_Angeles", source: "area_code" }
    });
  });

  it("keeps every candidate from a split-state address with no area-code signal", () => {
    expect(
      inferContactTimezone({ address: "45 Ocean Dr, Miami, FL 33139", phone: "+15555550100" })
    ).toEqual({
      kind: "ambiguous",
      zones: ["America/New_York", "America/Chicago"],
      source: "address",
      persist: null
    });
  });

  it("treats an unrecognized stored source as import, never as a strong source", () => {
    expect(
      inferContactTimezone({
        storedZone: "America/Denver",
        storedSource: "bogus",
        phone: "+18005550100"
      })
    ).toEqual({ kind: "stored", zone: "America/Denver", source: "import", persist: null });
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

  it("skips extractor sentinels and reads the next real address", () => {
    expect(
      leadAddressFromVars({ lead_address: "none", property_address: "Seattle, WA" })
    ).toBe("Seattle, WA");
    expect(
      leadAddressFromVars({
        lead_address: "n/a",
        property_address: "na",
        full_address: "null",
        address: "unknown"
      })
    ).toBeNull();
    expect(
      leadAddressFromVars({ lead_address: "NONE", property_address: "9 Elm St, Austin, TX" })
    ).toBe("9 Elm St, Austin, TX");
  });
});

describe("persistInferredContactTimezone", () => {
  type Call = {
    op: "update" | "insert";
    row?: Record<string, unknown>;
    obj?: Record<string, unknown>;
    eqs?: Array<[string, unknown]>;
    or?: string;
  };
  /** The write guard: a zone write never touches a row whose zone came from the owner or the contact. */
  const SOURCE_GUARD = "timezone_source.is.null,timezone_source.not.in.(owner,contact_said)";
  function fakeSupabase(opts: { insertError?: { message: string } | null; throwFrom?: boolean } = {}) {
    const calls: Call[] = [];
    return {
      calls,
      from(_table: string) {
        if (opts.throwFrom) throw new Error("db down");
        return {
          update: (row: Record<string, unknown>) => {
            const eqs: Array<[string, unknown]> = [];
            // The guard filter is chained after the key eqs, so the promise
            // the last eq returns carries .or(); the recorded call is the
            // same object, so the filter lands on it before the test reads it.
            const call: Call = { op: "update", row, eqs };
            const second = {
              eq: (col: string, val: unknown) => {
                eqs.push([col, val]);
                calls.push(call);
                const done = Promise.resolve({}) as Promise<Record<string, unknown>> & {
                  or: (filter: string) => Promise<Record<string, unknown>>;
                };
                done.or = (filter: string) => {
                  call.or = filter;
                  return done;
                };
                return done;
              }
            };
            return {
              eq: (col: string, val: unknown) => {
                eqs.push([col, val]);
                return second;
              }
            };
          },
          insert: (obj: Record<string, unknown>) => {
            calls.push({ op: "insert", obj });
            return Promise.resolve({ error: opts.insertError ?? null });
          }
        };
      }
    };
  }

  const PATCH = { zone: "America/Chicago", source: "area_code" } as const;
  const ROW = { timezone: "America/Chicago", timezone_source: "area_code" };

  it("updates the existing row on the stored primary key", async () => {
    const db = fakeSupabase();
    await persistInferredContactTimezone(db, "biz-1", "+17015550100", PATCH, {
      exists: true,
      primaryE164: "+17015550101"
    });
    expect(db.calls).toEqual([
      {
        op: "update",
        row: ROW,
        eqs: [
          ["business_id", "biz-1"],
          ["customer_e164", "+17015550101"]
        ],
        or: SOURCE_GUARD
      }
    ]);
  });

  it("falls back to the passed key when no primary is stored", async () => {
    const db = fakeSupabase();
    await persistInferredContactTimezone(db, "biz-1", "+17015550100", PATCH, {
      exists: true,
      primaryE164: null
    });
    expect(db.calls).toEqual([
      {
        op: "update",
        row: ROW,
        eqs: [
          ["business_id", "biz-1"],
          ["customer_e164", "+17015550100"]
        ],
        or: SOURCE_GUARD
      }
    ]);
  });

  it("inserts a new row when none exists, without an email for a phone key", async () => {
    const db = fakeSupabase();
    await persistInferredContactTimezone(db, "biz-1", "+17015550100", PATCH, {
      exists: false,
      primaryE164: null
    });
    expect(db.calls).toEqual([
      {
        op: "insert",
        obj: {
          business_id: "biz-1",
          customer_e164: "+17015550100",
          timezone: "America/Chicago",
          timezone_source: "area_code"
        }
      }
    ]);
  });

  it("stores the email on the row for an email key", async () => {
    const db = fakeSupabase();
    await persistInferredContactTimezone(
      db,
      "biz-1",
      "email:val@example.com",
      { zone: "America/New_York", source: "address" },
      { exists: false, primaryE164: null }
    );
    expect(db.calls).toEqual([
      {
        op: "insert",
        obj: {
          business_id: "biz-1",
          customer_e164: "email:val@example.com",
          email: "val@example.com",
          timezone: "America/New_York",
          timezone_source: "address"
        }
      }
    ]);
  });

  it("falls back to an update when the insert fails", async () => {
    const db = fakeSupabase({ insertError: { message: "boom" } });
    await persistInferredContactTimezone(db, "biz-1", "+17015550100", PATCH, {
      exists: false,
      primaryE164: null
    });
    expect(db.calls).toEqual([
      {
        op: "insert",
        obj: {
          business_id: "biz-1",
          customer_e164: "+17015550100",
          timezone: "America/Chicago",
          timezone_source: "area_code"
        }
      },
      {
        op: "update",
        row: ROW,
        eqs: [
          ["business_id", "biz-1"],
          ["customer_e164", "+17015550100"]
        ],
        or: SOURCE_GUARD
      }
    ]);
  });

  it("guards both zone writes so they never touch an owner or contact_said row", async () => {
    const db = fakeSupabase();
    await persistInferredContactTimezone(db, "biz-1", "+17015550100", PATCH, {
      exists: true,
      primaryE164: null
    });
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].or).toBe(SOURCE_GUARD);
    // The insert-fallback update carries the same guard.
    const raced = fakeSupabase({ insertError: { message: "boom" } });
    await persistInferredContactTimezone(raced, "biz-1", "+17015550100", PATCH, {
      exists: false,
      primaryE164: null
    });
    expect(raced.calls).toHaveLength(2);
    expect(raced.calls[1].or).toBe(SOURCE_GUARD);
  });

  it("sends no write at all when the contact read failed", async () => {
    const db = fakeSupabase();
    await persistInferredContactTimezone(db, "biz-1", "+17015550100", PATCH, {
      exists: true,
      primaryE164: null,
      readError: true
    });
    expect(db.calls).toEqual([]);
    await persistInferredContactTimezone(db, "biz-1", "+17015550100", PATCH, {
      exists: false,
      primaryE164: null,
      readError: true
    });
    expect(db.calls).toEqual([]);
  });

  it("never throws when the client fails", async () => {
    const db = fakeSupabase({ throwFrom: true });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      persistInferredContactTimezone(db, "biz-1", "+17015550100", PATCH, {
        exists: true,
        primaryE164: null
      })
    ).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("timezone module lockstep", () => {
  it("keeps the voice-bridge copy byte-identical", () => {
    const edge = readFileSync("supabase/functions/_shared/timezone.ts", "utf8");
    const bridge = readFileSync("vps/voice-bridge/src/timezone.ts", "utf8");
    expect(bridge).toBe(edge);
  });
});
