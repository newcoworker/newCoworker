/**
 * The SMS turn speaks on the texter's own clock.
 *
 * Recipient turns (a customer or lead texting in) resolve contact, then
 * location, then business. Staff turns (the owner or a team member)
 * resolve team member, then location, then business. A teammate zone
 * never decides a recipient clock, and a contact zone never decides a
 * staff clock. Nothing resolved means the UTC date line, never a guess.
 */
import { describe, expect, it } from "vitest";
import { currentDateTimeLine } from "../supabase/functions/_shared/datetime_line.ts";
import { resolveSmsTurnTimezone } from "../supabase/functions/_shared/sms_turn_timezone.ts";

const CONTACT = "America/Chicago";
const LOCATION = "America/Los_Angeles";
const BUSINESS = "America/New_York";
const MEMBER = "America/Phoenix";

// 2026-06-11 23:30 UTC is 6:30 PM in Chicago, 7:30 PM in New York,
// and 4:30 PM in Phoenix and Los Angeles.
const AT = new Date("2026-06-11T23:30:00.000Z");

describe("resolveSmsTurnTimezone", () => {
  it("uses the contact zone for a recipient turn when one is present", () => {
    expect(
      resolveSmsTurnTimezone({
        isStaff: false,
        contactTimezone: CONTACT,
        teamMemberTimezone: MEMBER,
        locationTimezone: LOCATION,
        businessTimezone: BUSINESS
      })
    ).toBe(CONTACT);
  });

  it("falls back through location then business for a recipient turn", () => {
    const base = {
      isStaff: false,
      teamMemberTimezone: MEMBER,
      locationTimezone: LOCATION,
      businessTimezone: BUSINESS
    };
    expect(resolveSmsTurnTimezone({ ...base, contactTimezone: "Not/AZone" })).toBe(
      LOCATION
    );
    expect(
      resolveSmsTurnTimezone({ ...base, contactTimezone: null, locationTimezone: "  " })
    ).toBe(BUSINESS);
    expect(
      resolveSmsTurnTimezone({ ...base, contactTimezone: null, locationTimezone: null })
    ).toBe(BUSINESS);
  });

  it("never lets a teammate zone decide a recipient clock", () => {
    expect(
      resolveSmsTurnTimezone({
        isStaff: false,
        teamMemberTimezone: MEMBER,
        businessTimezone: null
      })
    ).toBeNull();
  });

  it("uses the team member zone for a staff turn and ignores the contact", () => {
    expect(
      resolveSmsTurnTimezone({
        isStaff: true,
        contactTimezone: CONTACT,
        teamMemberTimezone: MEMBER,
        locationTimezone: LOCATION,
        businessTimezone: BUSINESS
      })
    ).toBe(MEMBER);
  });

  it("falls back through location then business for a staff turn", () => {
    const base = {
      isStaff: true,
      contactTimezone: CONTACT,
      locationTimezone: LOCATION,
      businessTimezone: BUSINESS
    };
    expect(resolveSmsTurnTimezone({ ...base, teamMemberTimezone: "nope" })).toBe(
      LOCATION
    );
    expect(
      resolveSmsTurnTimezone({
        ...base,
        teamMemberTimezone: undefined,
        locationTimezone: ""
      })
    ).toBe(BUSINESS);
  });

  it("resolves to null when nothing usable is on file", () => {
    expect(resolveSmsTurnTimezone({ isStaff: false })).toBeNull();
    expect(
      resolveSmsTurnTimezone({ isStaff: true, contactTimezone: CONTACT })
    ).toBeNull();
  });
});

describe("SMS datetime line on the resolved turn clock", () => {
  it("renders the contact zone's local time for a recipient turn", () => {
    const zone = resolveSmsTurnTimezone({
      isStaff: false,
      contactTimezone: CONTACT,
      locationTimezone: LOCATION,
      businessTimezone: BUSINESS
    });
    const line = currentDateTimeLine(AT, zone);
    expect(line).toContain("timezone: America/Chicago");
    expect(line).toContain("6:30");
    expect(line).not.toContain("America/New_York");
  });

  it("renders the location zone when the recipient has no contact zone", () => {
    const zone = resolveSmsTurnTimezone({
      isStaff: false,
      contactTimezone: null,
      locationTimezone: LOCATION,
      businessTimezone: BUSINESS
    });
    const line = currentDateTimeLine(AT, zone);
    expect(line).toContain("timezone: America/Los_Angeles");
    expect(line).toContain("4:30");
  });

  it("renders the business zone when the recipient has neither contact nor location", () => {
    const zone = resolveSmsTurnTimezone({
      isStaff: false,
      contactTimezone: null,
      locationTimezone: null,
      businessTimezone: BUSINESS
    });
    const line = currentDateTimeLine(AT, zone);
    expect(line).toContain("timezone: America/New_York");
    expect(line).toContain("7:30");
  });

  it("renders the team member zone's local time for a staff turn", () => {
    const zone = resolveSmsTurnTimezone({
      isStaff: true,
      contactTimezone: CONTACT,
      teamMemberTimezone: MEMBER,
      locationTimezone: LOCATION,
      businessTimezone: BUSINESS
    });
    const line = currentDateTimeLine(AT, zone);
    expect(line).toContain("timezone: America/Phoenix");
    expect(line).toContain("4:30");
    expect(line).not.toContain("America/Chicago");
  });

  it("falls back to the UTC wording when nothing resolves", () => {
    const zone = resolveSmsTurnTimezone({ isStaff: false });
    expect(zone).toBeNull();
    expect(currentDateTimeLine(AT, zone)).toContain(
      "Current date/time: 2026-06-11T23:30:00.000Z (Thursday, UTC)."
    );
  });
});
