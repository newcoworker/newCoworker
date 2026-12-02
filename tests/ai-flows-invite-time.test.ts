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

  it("detects a GMT offset in the body even without an invite subject", () => {
    expect(
      parseInviteStart({
        subject: "KYP strategy call",
        bodyText: "When: Wed 25 Nov 2026 00:00 to 00:30 (GMT+8)"
      })?.status
    ).toBe("parsed");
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
