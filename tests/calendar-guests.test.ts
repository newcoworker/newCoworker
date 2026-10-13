import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/contact-emails", () => ({
  findContactsByEmails: vi.fn()
}));

import { findContactsByEmails } from "@/lib/db/contact-emails";
import {
  calendarGuestDedupeKey,
  guestDisplayName,
  guestPhoneFromContact,
  parseCalendarAttendee,
  resolveCalendarGuests,
  selectCalendarGuests
} from "@/lib/ai-flows/calendar-guests";

describe("parseCalendarAttendee", () => {
  it("reads Name <email> and a bare address", () => {
    expect(parseCalendarAttendee("Pat Client <Pat@Example.com>")).toEqual({
      email: "pat@example.com",
      displayName: "Pat Client"
    });
    expect(parseCalendarAttendee("solo@example.com")).toEqual({
      email: "solo@example.com",
      displayName: ""
    });
  });

  it("skips a name with no address", () => {
    expect(parseCalendarAttendee("Conference room")).toBeNull();
    expect(parseCalendarAttendee("")).toBeNull();
  });
});

describe("selectCalendarGuests", () => {
  const attendees = [
    "Brett Owner <brett@t3body.com>",
    "Marketing <bafitnessmarketing@gmail.com>",
    "Pat Client <pat@example.com>",
    "Pat again <PAT@example.com>",
    "No address",
    "Alex <alex@example.com>"
  ];

  it("drops the organizer, the business's own accounts, and duplicate addresses", () => {
    expect(
      selectCalendarGuests({
        attendees,
        organizerEmail: "Brett@t3body.com",
        ownEmails: ["bafitnessmarketing@gmail.com", "not-an-email", ""]
      }).map((guest) => guest.email)
    ).toEqual(["pat@example.com", "alex@example.com"]);
  });

  it("keeps every addressed attendee when nothing is excluded", () => {
    expect(selectCalendarGuests({ attendees: ["a@example.com"] })).toEqual([
      { email: "a@example.com", displayName: "" }
    ]);
  });

  it("returns nothing for an empty invite", () => {
    expect(selectCalendarGuests({})).toEqual([]);
  });
});

describe("guestPhoneFromContact / guestDisplayName", () => {
  it("keeps a dialable number and answers none otherwise", () => {
    expect(guestPhoneFromContact("+16025551212")).toBe("+16025551212");
    expect(guestPhoneFromContact("email:pat@example.com")).toBe("none");
    expect(guestPhoneFromContact("73339")).toBe("none");
    expect(guestPhoneFromContact(null)).toBe("none");
    expect(guestPhoneFromContact("  ")).toBe("none");
  });

  it("prefers the contact's name, then the invite name", () => {
    expect(guestDisplayName("Pat Contact", "Pat Invite")).toBe("Pat Contact");
    expect(guestDisplayName("  ", "Pat Invite")).toBe("Pat Invite");
    expect(guestDisplayName(null, "")).toBe("");
  });
});

describe("resolveCalendarGuests", () => {
  beforeEach(() => {
    vi.mocked(findContactsByEmails).mockReset();
  });

  it("returns phone and name from the contact, and none when there is no phone", async () => {
    const findByEmails = vi.fn(async () =>
      new Map([
        ["pat@example.com", { customerE164: "+16025551212", displayName: "Pat" }],
        ["alex@example.com", { customerE164: "email:alex@example.com", displayName: null }]
      ])
    );
    const guests = await resolveCalendarGuests({
      businessId: "biz-1",
      attendees: ["Pat Invite <pat@example.com>", "Alex <alex@example.com>"],
      organizerEmail: "brett@t3body.com",
      ownEmails: ["bafitnessmarketing@gmail.com"],
      findByEmails
    });
    expect(findByEmails).toHaveBeenCalledWith("biz-1", ["pat@example.com", "alex@example.com"]);
    expect(guests).toEqual([
      { email: "pat@example.com", name: "Pat", phone: "+16025551212" },
      { email: "alex@example.com", name: "Alex", phone: "none" }
    ]);
  });

  it("does not query when every attendee was excluded", async () => {
    const findByEmails = vi.fn();
    await expect(
      resolveCalendarGuests({
        businessId: "biz-1",
        attendees: ["Brett <brett@t3body.com>"],
        organizerEmail: "brett@t3body.com",
        findByEmails
      })
    ).resolves.toEqual([]);
    expect(findByEmails).not.toHaveBeenCalled();
  });

  it("uses the shared contact lookup when no finder is injected", async () => {
    vi.mocked(findContactsByEmails).mockResolvedValue(
      new Map([["pat@example.com", { customerE164: "+16025551212", displayName: "Pat" }]])
    );
    const guests = await resolveCalendarGuests({
      businessId: "biz-1",
      attendees: ["pat@example.com"]
    });
    expect(findContactsByEmails).toHaveBeenCalledWith("biz-1", ["pat@example.com"]);
    expect(guests).toEqual([{ email: "pat@example.com", name: "Pat", phone: "+16025551212" }]);
  });
});

describe("calendarGuestDedupeKey", () => {
  it("keeps each guest's run distinct from the event's own run", () => {
    expect(calendarGuestDedupeKey("cal:ev1", "pat@example.com")).toBe(
      "cal:ev1:guest:pat@example.com"
    );
  });
});
