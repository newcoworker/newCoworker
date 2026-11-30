/**
 * The voice call speaks on the caller's own clock.
 *
 * Recipient calls (a customer or lead calling in) resolve contact, then
 * location, then business. Staff calls (the owner or a team member)
 * resolve team member, then location, then business. A teammate zone
 * never decides a recipient clock, and a contact zone never decides a
 * staff clock. Nothing resolved means the UTC date line, never a guess.
 *
 * No location is known on a voice call yet, so the call sites pass null
 * there and the chain falls through to the business zone, the same
 * posture as the SMS turn helper. Area-code inference is not built yet
 * and plays no part here.
 */
import { describe, expect, it } from "vitest";
import { currentDateTimeLine } from "../vps/voice-bridge/src/datetime-line";
import { resolveVoiceTurnTimezone } from "../vps/voice-bridge/src/voice-turn-timezone";

const CONTACT = "America/Chicago";
const LOCATION = "America/Los_Angeles";
const BUSINESS = "America/New_York";
const MEMBER = "America/Phoenix";

// 2026-06-11 23:30 UTC is 6:30 PM in Chicago, 7:30 PM in New York,
// and 4:30 PM in Phoenix and Los Angeles.
const AT = new Date("2026-06-11T23:30:00.000Z");

describe("resolveVoiceTurnTimezone", () => {
  it("uses the contact zone for a recipient call when one is present", () => {
    expect(
      resolveVoiceTurnTimezone({
        isStaff: false,
        contactTimezone: CONTACT,
        teamMemberTimezone: MEMBER,
        locationTimezone: LOCATION,
        businessTimezone: BUSINESS
      })
    ).toBe(CONTACT);
  });

  it("falls back through location then business for a recipient call", () => {
    const base = {
      isStaff: false,
      teamMemberTimezone: MEMBER,
      locationTimezone: LOCATION,
      businessTimezone: BUSINESS
    };
    expect(resolveVoiceTurnTimezone({ ...base, contactTimezone: "Not/AZone" })).toBe(
      LOCATION
    );
    expect(
      resolveVoiceTurnTimezone({ ...base, contactTimezone: null, locationTimezone: "  " })
    ).toBe(BUSINESS);
    expect(
      resolveVoiceTurnTimezone({ ...base, contactTimezone: null, locationTimezone: null })
    ).toBe(BUSINESS);
  });

  it("never lets a teammate zone decide a recipient clock", () => {
    expect(
      resolveVoiceTurnTimezone({
        isStaff: false,
        teamMemberTimezone: MEMBER,
        businessTimezone: null
      })
    ).toBeNull();
  });

  it("uses the team member zone for a staff call and ignores the contact", () => {
    expect(
      resolveVoiceTurnTimezone({
        isStaff: true,
        contactTimezone: CONTACT,
        teamMemberTimezone: MEMBER,
        locationTimezone: LOCATION,
        businessTimezone: BUSINESS
      })
    ).toBe(MEMBER);
  });

  it("falls back through location then business for a staff call", () => {
    const base = {
      isStaff: true,
      contactTimezone: CONTACT,
      locationTimezone: LOCATION,
      businessTimezone: BUSINESS
    };
    expect(resolveVoiceTurnTimezone({ ...base, teamMemberTimezone: "nope" })).toBe(
      LOCATION
    );
    expect(
      resolveVoiceTurnTimezone({
        ...base,
        teamMemberTimezone: undefined,
        locationTimezone: ""
      })
    ).toBe(BUSINESS);
  });

  it("keeps the UTC wording when nothing resolves", () => {
    expect(
      resolveVoiceTurnTimezone({
        isStaff: false,
        contactTimezone: null,
        locationTimezone: null,
        businessTimezone: null
      })
    ).toBeNull();
    expect(
      resolveVoiceTurnTimezone({
        isStaff: true,
        teamMemberTimezone: null,
        locationTimezone: null,
        businessTimezone: "Not/AZone"
      })
    ).toBeNull();
  });

  it("treats the recipient sentinel as no zone at all", () => {
    expect(
      resolveVoiceTurnTimezone({
        isStaff: false,
        contactTimezone: "recipient",
        businessTimezone: BUSINESS
      })
    ).toBe(BUSINESS);
  });
});

describe("the voice datetime line on the resolved clock", () => {
  it("renders the contact zone's local time, not the business zone's", () => {
    const zone = resolveVoiceTurnTimezone({
      isStaff: false,
      contactTimezone: CONTACT,
      businessTimezone: BUSINESS
    });
    const line = currentDateTimeLine(AT, zone);
    expect(line).toContain("timezone: America/Chicago");
    expect(line).toContain("6:30");
    expect(line).not.toContain("7:30");
  });

  it("renders the business zone when no contact zone exists", () => {
    const zone = resolveVoiceTurnTimezone({
      isStaff: false,
      contactTimezone: null,
      businessTimezone: BUSINESS
    });
    expect(currentDateTimeLine(AT, zone)).toContain("7:30");
  });

  it("keeps the UTC wording when nothing resolves", () => {
    const zone = resolveVoiceTurnTimezone({
      isStaff: false,
      contactTimezone: null,
      businessTimezone: null
    });
    const line = currentDateTimeLine(AT, zone);
    expect(line).toContain("Current date/time: 2026-06-11T23:30:00.000Z (Thursday, UTC).");
    expect(line).not.toContain("for this business");
  });
});
