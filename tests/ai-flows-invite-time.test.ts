/**
 * Fail-first pins for the HQ triage invite-time fix.
 *
 * Bug (HQ New Coworker, Nov 20 2026, 4:52 PM MST): a triage text said the
 * KYP strategy call was "Wednesday 25 Nov 2026". The invite email read
 * "Wed 25 Nov 2026 00:00 to 00:30 (GMT+8)", which is Tue Nov 24 9:00 AM
 * MST. Triage copied the invite's own wall time.
 *
 * The fix parses the invite start with its zone and renders it in the
 * business timezone in the alert. If the time cannot be parsed, the alert
 * quotes it with its zone label, never a bare day name.
 */
import { describe, expect, it } from "vitest";

import {
  formatInviteStartLocal,
  inviteStartLocalText,
  parseInviteStart
} from "@/lib/ai-flows/invite-time";

const PHOENIX = "America/Phoenix";

const NOV_20 = {
  subject: "Invitation: KYP strategy call",
  bodyText:
    "Hi Brian,\n\nYou are invited to the KYP strategy call.\n\n" +
    "When: Wed 25 Nov 2026 00:00 to 00:30 (GMT+8)\n\nWhere: Google Meet"
};

describe("parseInviteStart: the Nov 20 invite", () => {
  it("parses the GMT+8 wall time to the UTC instant", () => {
    const parsed = parseInviteStart(NOV_20);
    expect(parsed?.status).toBe("parsed");
    if (parsed?.status === "parsed") {
      // 00:00 at GMT+8 is 16:00 UTC the day before.
      expect(parsed.startUtc.toISOString()).toBe("2026-11-24T16:00:00.000Z");
      expect(parsed.zoneLabel).toBe("GMT+8");
    }
  });

  it("renders Tue Nov 24, 9:00 AM MST in America/Phoenix", () => {
    expect(inviteStartLocalText(NOV_20, PHOENIX)).toBe("Invite: Tue Nov 24, 9:00 AM MST");
  });
});

describe("parseInviteStart: ICS invites", () => {
  it("parses a UTC DTSTART from the ICS part", () => {
    const parsed = parseInviteStart({
      subject: "Invitation: KYP strategy call",
      bodyText: "See the attached invite.",
      icsText:
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\n" +
        "DTSTART:20261125T000000Z\r\nDTEND:20261125T003000Z\r\n" +
        "SUMMARY:KYP strategy call\r\nEND:VEVENT\r\nEND:VCALENDAR"
    });
    expect(parsed?.status).toBe("parsed");
    if (parsed?.status === "parsed") {
      expect(parsed.startUtc.toISOString()).toBe("2026-11-25T00:00:00.000Z");
    }
    expect(inviteStartLocalText(
      {
        subject: "Invitation: KYP strategy call",
        bodyText: "See the attached invite.",
        icsText:
          "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\n" +
          "DTSTART:20261125T000000Z\r\nDTEND:20261125T003000Z\r\n" +
          "SUMMARY:KYP strategy call\r\nEND:VEVENT\r\nEND:VCALENDAR"
      },
      PHOENIX
    )).toBe("Invite: Tue Nov 24, 5:00 PM MST");
  });

  it("parses a TZID DTSTART in the named zone", () => {
    const parsed = parseInviteStart({
      subject: "Invitation: KYP strategy call",
      bodyText: "See the attached invite.",
      icsText:
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\n" +
        "DTSTART;TZID=Asia/Manila:20261125T000000\r\nDTEND;TZID=Asia/Manila:20261125T003000\r\n" +
        "SUMMARY:KYP strategy call\r\nEND:VEVENT\r\nEND:VCALENDAR"
    });
    expect(parsed?.status).toBe("parsed");
    if (parsed?.status === "parsed") {
      // 00:00 in Manila (UTC+8) is 16:00 UTC the day before.
      expect(parsed.startUtc.toISOString()).toBe("2026-11-24T16:00:00.000Z");
      expect(parsed.zoneLabel).toBe("Asia/Manila");
    }
  });

  it("parses a DTSTART inlined in the body text", () => {
    const parsed = parseInviteStart({
      subject: "Invitation: KYP strategy call",
      bodyText: "BEGIN:VCALENDAR\nDTSTART:20261125T000000Z\nEND:VCALENDAR"
    });
    expect(parsed?.status).toBe("parsed");
  });
});

describe("parseInviteStart: invite signals", () => {
  it("detects an Updated invitation subject", () => {
    expect(
      parseInviteStart({
        subject: "Updated invitation: KYP strategy call",
        bodyText: "When: Wed 25 Nov 2026 00:00 to 00:30 (GMT+8)"
      })?.status
    ).toBe("parsed");
  });

  it("returns null for a GMT offset in the body without an invite subject or ICS", () => {
    // A date and time in the body alone is not an invite: without an
    // invite subject or an ICS part the prose fallback does not run, so
    // a newsletter that mentions a webinar time renders no invite line.
    expect(
      parseInviteStart({
        subject: "KYP strategy call",
        bodyText: "When: Wed 25 Nov 2026 00:00 to 00:30 (GMT+8)"
      })
    ).toBeNull();
  });

  it("converts a GMT-7 wall time", () => {
    expect(
      inviteStartLocalText(
        {
          subject: "Invitation: KYP strategy call",
          bodyText: "When: Tue 24 Nov 2026 09:00 to 09:30 (GMT-7)"
        },
        PHOENIX
      )
    ).toBe("Invite: Tue Nov 24, 9:00 AM MST");
  });

  it("returns null for ordinary mail", () => {
    expect(
      parseInviteStart({ subject: "Re: pricing", bodyText: "Let's chat tomorrow." })
    ).toBeNull();
    expect(
      inviteStartLocalText({ subject: "Re: pricing", bodyText: "Let's chat tomorrow." }, PHOENIX)
    ).toBeNull();
  });
});

describe("parseInviteStart: the prose fallback needs an invite signal", () => {
  it("returns null for a newsletter that merely mentions a date and time", () => {
    const msg = {
      subject: "Your weekly digest",
      bodyText: "Join our webinar Thu 3 Dec 2026 11:00 AM (EST) register now"
    };
    expect(parseInviteStart(msg)).toBeNull();
    expect(inviteStartLocalText(msg, PHOENIX)).toBeNull();
  });

  it("still renders the same prose with an invitation subject", () => {
    expect(
      inviteStartLocalText(
        {
          subject: "Invitation: Webinar",
          bodyText: "Join our webinar Thu 3 Dec 2026 11:00 AM (EST) register now"
        },
        PHOENIX
      )
    ).toBe("Invite: Thu Dec 3, 9:00 AM MST");
  });

  it("still renders an ICS-only mail with an unrelated subject", () => {
    const msg = {
      subject: "Your weekly digest",
      bodyText: "See the attached invite.",
      icsText:
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\n" +
        "DTSTART:20261125T000000Z\r\nDTEND:20261125T003000Z\r\n" +
        "SUMMARY:KYP strategy call\r\nEND:VEVENT\r\nEND:VCALENDAR"
    };
    expect(parseInviteStart(msg)?.status).toBe("parsed");
    expect(inviteStartLocalText(msg, PHOENIX)).toBe("Invite: Tue Nov 24, 5:00 PM MST");
  });
});

describe("parseInviteStart: unparseable keeps its zone label", () => {
  it("quotes the raw time with its zone label, never a bare day name", () => {
    const text = inviteStartLocalText(
      {
        subject: "Invitation: Team sync",
        bodyText: "Let's meet Wed 25 Nov 2026 at 25:99 (GMT+8) if that works."
      },
      PHOENIX
    );
    expect(text).toBe('Invite: "Wed 25 Nov 2026 at 25:99 (GMT+8)"');
    expect(text).toContain("GMT+8");
  });

  it("quotes an unknown zone label rather than converting", () => {
    const text = inviteStartLocalText(
      {
        subject: "Invitation: Team sync",
        bodyText: "When: Wed 25 Nov 2026 00:00 to 00:30 (XYZ)"
      },
      PHOENIX
    );
    expect(text).toBe('Invite: "Wed 25 Nov 2026 00:00 to 00:30 (XYZ)"');
  });
});

describe("inviteStartLocalText: business timezone", () => {
  it("returns null when the business timezone is unknown", () => {
    expect(inviteStartLocalText(NOV_20, null)).toBeNull();
    expect(inviteStartLocalText(NOV_20, undefined)).toBeNull();
  });

  it("returns null for a timezone Intl cannot use", () => {
    expect(inviteStartLocalText(NOV_20, "Not/AZone")).toBeNull();
  });

  it("renders in a non-Phoenix business timezone", () => {
    expect(inviteStartLocalText(NOV_20, "America/New_York")).toBe(
      "Invite: Tue Nov 24, 11:00 AM EST"
    );
  });

  it("formatInviteStartLocal returns null for an unusable zone", () => {
    const parsed = parseInviteStart(NOV_20);
    expect(parsed?.status).toBe("parsed");
    if (parsed?.status === "parsed") {
      expect(formatInviteStartLocal(parsed, "Not/AZone")).toBeNull();
    }
  });
});

describe("parseInviteStart edge cases", () => {
  it("renders a 2:30 PM prose time as 11:30 PM Phoenix the day before", () => {
    expect(
      inviteStartLocalText(
        {
          subject: "Invitation: KYP Ads Free Strategy Call",
          bodyText: "When: Wed 25 Nov 2026 2:30 PM to 3:00 PM (GMT+8)"
        },
        PHOENIX
      )
    ).toBe("Invite: Tue Nov 24, 11:30 PM MST");
  });

  it("renders a 2:30 AM prose time as 11:30 AM Phoenix the day before", () => {
    expect(
      inviteStartLocalText(
        {
          subject: "Invitation: KYP Ads Free Strategy Call",
          bodyText: "When: Wed 25 Nov 2026 2:30 AM to 3:00 AM (GMT+8)"
        },
        PHOENIX
      )
    ).toBe("Invite: Tue Nov 24, 11:30 AM MST");
  });

  it("renders noon prose as 9:00 PM Phoenix the day before", () => {
    expect(
      inviteStartLocalText(
        {
          subject: "Invitation: KYP Ads Free Strategy Call",
          bodyText: "When: Wed 25 Nov 2026 12:00 PM to 12:30 PM (GMT+8)"
        },
        PHOENIX
      )
    ).toBe("Invite: Tue Nov 24, 9:00 PM MST");
  });

  it("renders midnight prose as 9:00 AM Phoenix the day before", () => {
    expect(
      inviteStartLocalText(
        {
          subject: "Invitation: KYP Ads Free Strategy Call",
          bodyText: "When: Wed 25 Nov 2026 12:00 AM to 12:30 AM (GMT+8)"
        },
        PHOENIX
      )
    ).toBe("Invite: Tue Nov 24, 9:00 AM MST");
  });

  it("leaves a GMT offset past +14 unparseable", () => {
    const parsed = parseInviteStart({
      subject: "Invitation: KYP Ads Free Strategy Call",
      bodyText: "When: Wed 25 Nov 2026 00:00 (GMT+15)"
    });
    expect(parsed).toEqual({
      status: "unparseable",
      raw: "Wed 25 Nov 2026 00:00 (GMT+15)"
    });
  });

  it("leaves a GMT offset with minutes past 59 unparseable", () => {
    const parsed = parseInviteStart({
      subject: "Invitation: KYP Ads Free Strategy Call",
      bodyText: "When: Wed 25 Nov 2026 00:00 (GMT+8:99)"
    });
    expect(parsed).toEqual({
      status: "unparseable",
      raw: "Wed 25 Nov 2026 00:00 (GMT+8:99)"
    });
  });

  it("renders a US abbreviation prose time in Phoenix time", () => {
    expect(
      inviteStartLocalText(
        {
          subject: "Invitation: KYP Ads Free Strategy Call",
          bodyText: "When: Wed 25 Nov 2026 00:00 (EST)"
        },
        PHOENIX
      )
    ).toBe("Invite: Tue Nov 24, 10:00 PM MST");
  });

  it("renders a prose time in a named IANA zone in Phoenix time", () => {
    const parsed = parseInviteStart({
      subject: "Invitation: KYP Ads Free Strategy Call",
      bodyText: "When: Wed 25 Nov 2026 00:00 (America/New_York)"
    });
    expect(parsed).toEqual({
      status: "parsed",
      startUtc: new Date("2026-11-25T05:00:00.000Z"),
      zoneLabel: "America/New_York"
    });
    expect(
      inviteStartLocalText(
        {
          subject: "Invitation: KYP Ads Free Strategy Call",
          bodyText: "When: Wed 25 Nov 2026 00:00 (America/New_York)"
        },
        PHOENIX
      )
    ).toBe("Invite: Tue Nov 24, 10:00 PM MST");
  });

  it("leaves a DTSTART with an impossible hour unparseable", () => {
    const parsed = parseInviteStart({
      subject: "Invitation: KYP Ads Free Strategy Call",
      bodyText: "See the attached invite.",
      icsText: "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:20261125T250000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    });
    expect(parsed).toEqual({
      status: "unparseable",
      raw: "25 Nov 2026 25:00:00"
    });
  });

  it("leaves a DTSTART with an impossible month unparseable", () => {
    const parsed = parseInviteStart({
      subject: "Invitation: KYP Ads Free Strategy Call",
      bodyText: "See the attached invite.",
      icsText: "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:20261325T000000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    });
    expect(parsed).toEqual({
      status: "unparseable",
      raw: "25  2026 00:00:00"
    });
  });

  it("leaves a DTSTART with a bogus TZID unparseable", () => {
    const parsed = parseInviteStart({
      subject: "Invitation: KYP Ads Free Strategy Call",
      bodyText: "See the attached invite.",
      icsText: "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART;TZID=Bogus/Zone:20261125T000000\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    });
    expect(parsed).toEqual({
      status: "unparseable",
      raw: "25 Nov 2026 00:00 (Bogus/Zone)"
    });
  });

  it("leaves a floating DTSTART with no zone unparseable", () => {
    const parsed = parseInviteStart({
      subject: "Invitation: KYP Ads Free Strategy Call",
      bodyText: "See the attached invite.",
      icsText: "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:20261125T000000\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    });
    expect(parsed).toEqual({
      status: "unparseable",
      raw: "25 Nov 2026 00:00"
    });
  });

  it("returns null for an invite with no parseable time anywhere", () => {
    const msg = {
      subject: "Invitation: Team sync",
      bodyText: "Hi, let's find a time next week."
    };
    expect(parseInviteStart(msg)).toBeNull();
    expect(inviteStartLocalText(msg, PHOENIX)).toBeNull();
  });
});

describe("parseInviteStart: a leading VTIMEZONE must not win the DTSTART", () => {
  // A VTIMEZONE block carries its own DTSTART anchor (16010101T000000).
  // parseDtstart must scope to the VEVENT, so an invite whose ICS opens
  // with a VTIMEZONE renders the event start, never "1 Jan 1601 00:00".
  const VTIMEZONE =
    "BEGIN:VTIMEZONE\r\nTZID:Asia/Manila\r\nBEGIN:STANDARD\r\n" +
    "DTSTART:16010101T000000\r\nTZOFFSETFROM:+0800\r\nTZOFFSETTO:+0800\r\n" +
    "END:STANDARD\r\nEND:VTIMEZONE\r\n";
  const vevent = (lines: string) =>
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n" + VTIMEZONE + lines + "END:VCALENDAR";
  const ics = (subject: string, icsText: string, bodyText = "See the attached invite.") => ({
    subject,
    bodyText,
    icsText
  });

  it("ignores the VTIMEZONE DTSTART for a TZID event start", () => {
    const parsed = parseInviteStart(
      ics(
        "Invitation: KYP strategy call",
        vevent(
          "BEGIN:VEVENT\r\nDTSTART;TZID=Asia/Manila:20261125T000000\r\n" +
            "DTEND;TZID=Asia/Manila:20261125T003000\r\nSUMMARY:KYP strategy call\r\nEND:VEVENT\r\n"
        )
      )
    );
    expect(parsed?.status).toBe("parsed");
    if (parsed?.status === "parsed") {
      expect(parsed.startUtc.toISOString()).toBe("2026-11-24T16:00:00.000Z");
      expect(parsed.zoneLabel).toBe("Asia/Manila");
    }
  });

  it("ignores the VTIMEZONE DTSTART for a UTC event start", () => {
    expect(
      inviteStartLocalText(
        ics(
          "Invitation: KYP strategy call",
          vevent(
            "BEGIN:VEVENT\r\nDTSTART:20261125T000000Z\r\n" +
              "DTEND:20261125T003000Z\r\nSUMMARY:KYP strategy call\r\nEND:VEVENT\r\n"
          )
        ),
        PHOENIX
      )
    ).toBe("Invite: Tue Nov 24, 5:00 PM MST");
  });

  it("ignores the VTIMEZONE DTSTART for a floating event start", () => {
    const parsed = parseInviteStart(
      ics(
        "Invitation: KYP strategy call",
        vevent("BEGIN:VEVENT\r\nDTSTART:20261125T000000\r\nEND:VEVENT\r\n")
      )
    );
    expect(parsed).toEqual({ status: "unparseable", raw: "25 Nov 2026 00:00" });
  });

  it("takes the first VEVENT when there are two", () => {
    expect(
      inviteStartLocalText(
        ics(
          "Invitation: KYP strategy call",
          vevent(
            "BEGIN:VEVENT\r\nDTSTART:20261125T000000Z\r\nEND:VEVENT\r\n" +
              "BEGIN:VEVENT\r\nDTSTART:20261126T000000Z\r\nEND:VEVENT\r\n"
          )
        ),
        PHOENIX
      )
    ).toBe("Invite: Tue Nov 24, 5:00 PM MST");
  });

  it("falls back to prose when there is no VEVENT", () => {
    expect(
      inviteStartLocalText(
        {
          subject: "Invitation: KYP strategy call",
          bodyText: "When: Wed 25 Nov 2026 00:00 to 00:30 (GMT+8)",
          icsText:
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n" + VTIMEZONE + "END:VCALENDAR"
        },
        PHOENIX
      )
    ).toBe("Invite: Tue Nov 24, 9:00 AM MST");
  });

  it("reads a folded DTSTART inside the VEVENT", () => {
    const parsed = parseInviteStart(
      ics(
        "Invitation: KYP strategy call",
        vevent(
          "BEGIN:VEVENT\r\nDTSTART;TZID=Asia/Manila:20261125T00\r\n 0000\r\n" +
            "END:VEVENT\r\n"
        )
      )
    );
    expect(parsed?.status).toBe("parsed");
    if (parsed?.status === "parsed") {
      expect(parsed.startUtc.toISOString()).toBe("2026-11-24T16:00:00.000Z");
    }
  });

  it("skips a RECURRENCE-ID-only VEVENT for the next one with a DTSTART", () => {
    expect(
      inviteStartLocalText(
        ics(
          "Invitation: KYP strategy call",
          vevent(
            "BEGIN:VEVENT\r\nRECURRENCE-ID;TZID=Asia/Manila:20261125T000000\r\n" +
              "END:VEVENT\r\n" +
              "BEGIN:VEVENT\r\nDTSTART;TZID=Asia/Manila:20261126T000000\r\nEND:VEVENT\r\n"
          )
        ),
        PHOENIX
      )
    ).toBe("Invite: Wed Nov 25, 9:00 AM MST");
  });

  it("falls back to prose when the VEVENT has no DTSTART at all", () => {
    expect(
      inviteStartLocalText(
        {
          subject: "Invitation: KYP strategy call",
          bodyText: "When: Wed 25 Nov 2026 00:00 to 00:30 (GMT+8)",
          icsText: vevent("BEGIN:VEVENT\r\nSUMMARY:KYP strategy call\r\nEND:VEVENT\r\n")
        },
        PHOENIX
      )
    ).toBe("Invite: Tue Nov 24, 9:00 AM MST");
  });
});
