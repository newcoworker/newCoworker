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
  it("uses an explicit IANA name and does not fall through when that name is junk", () => {
    expect(
      resolveTimezone({
        audience: "recipient",
        explicit: " America/Denver ",
        contactTimezone: CONTACT,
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
    ).toEqual({ zone: null, source: "unresolved" });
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

describe("timezone module lockstep", () => {
  it("keeps the voice-bridge copy byte-identical", () => {
    const edge = readFileSync("supabase/functions/_shared/timezone.ts", "utf8");
    const bridge = readFileSync("vps/voice-bridge/src/timezone.ts", "utf8");
    expect(bridge).toBe(edge);
  });
});
