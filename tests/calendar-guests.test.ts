import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/contact-emails", () => ({
  findContactsByEmails: vi.fn()
}));

import { findContactsByEmails } from "@/lib/db/contact-emails";
import { calendarGuestDedupeKey, resolveCalendarGuests } from "@/lib/ai-flows/calendar-guests";

describe("resolveCalendarGuests", () => {
  beforeEach(() => {
    vi.mocked(findContactsByEmails).mockReset();
  });

  it("reads Name <email> and a bare address, and skips a name with no address", async () => {
    const findByEmails = vi.fn(async () => new Map());
    const guests = await resolveCalendarGuests({
      businessId: "biz-1",
      attendees: ["Pat   Client <Pat@Example.com>", "solo@example.com", "Conference room", ""],
      findByEmails
    });
    expect(guests).toEqual([
      { email: "pat@example.com", name: "Pat Client", phone: "none" },
      { email: "solo@example.com", name: "", phone: "none" }
    ]);
  });

  it("drops the organizer, the business's own accounts, and duplicate addresses", async () => {
    const findByEmails = vi.fn(async () => new Map());
    const guests = await resolveCalendarGuests({
      businessId: "biz-1",
      attendees: [
        "Brett Owner <redacted05@example.com>",
        "Marketing <redacted03@example.com>",
        "Pat Client <pat@example.com>",
        "Pat again <PAT@example.com>",
        "No address",
        "Alex <alex@example.com>"
      ],
      organizerEmail: "redacted05@example.com",
      ownEmails: ["redacted03@example.com", "not-an-email", ""],
      findByEmails
    });
    expect(guests.map((guest) => guest.email)).toEqual(["pat@example.com", "alex@example.com"]);
  });

  it("keeps every addressed attendee when nothing is excluded", async () => {
    const findByEmails = vi.fn(async () => new Map());
    const guests = await resolveCalendarGuests({
      businessId: "biz-1",
      attendees: ["a@example.com"],
      organizerEmail: "not-an-email",
      findByEmails
    });
    expect(guests).toEqual([{ email: "a@example.com", name: "", phone: "none" }]);
  });

  it("does not query when the invite has no guests", async () => {
    const findByEmails = vi.fn();
    await expect(resolveCalendarGuests({ businessId: "biz-1", findByEmails })).resolves.toEqual([]);
    await expect(
      resolveCalendarGuests({
        businessId: "biz-1",
        attendees: ["Brett <redacted05@example.com>"],
        organizerEmail: "redacted05@example.com",
        findByEmails
      })
    ).resolves.toEqual([]);
    expect(findByEmails).not.toHaveBeenCalled();
  });

  it("keeps a dialable number, answers none otherwise, and prefers the contact name", async () => {
    const longName = "P".repeat(210);
    const findByEmails = vi.fn(
      async () =>
        new Map([
          ["pat@example.com", { customerE164: "+16025551212", displayName: longName }],
          ["alex@example.com", { customerE164: "email:alex@example.com", displayName: null }],
          ["short@example.com", { customerE164: "73339", displayName: "  " }],
          ["blank@example.com", { customerE164: "  ", displayName: "" }]
        ])
    );
    const guests = await resolveCalendarGuests({
      businessId: "biz-1",
      attendees: [
        "Pat Invite <pat@example.com>",
        "Alex <alex@example.com>",
        "Short <short@example.com>",
        "Blank <blank@example.com>",
        "Missing <missing@example.com>"
      ],
      findByEmails
    });
    expect(findByEmails).toHaveBeenCalledWith("biz-1", [
      "pat@example.com",
      "alex@example.com",
      "short@example.com",
      "blank@example.com",
      "missing@example.com"
    ]);
    expect(guests).toEqual([
      { email: "pat@example.com", name: longName.slice(0, 200), phone: "+16025551212" },
      { email: "alex@example.com", name: "Alex", phone: "none" },
      { email: "short@example.com", name: "Short", phone: "none" },
      { email: "blank@example.com", name: "Blank", phone: "none" },
      { email: "missing@example.com", name: "Missing", phone: "none" }
    ]);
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
