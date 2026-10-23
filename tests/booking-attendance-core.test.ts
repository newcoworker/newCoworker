import { describe, expect, it } from "vitest";
import {
  attendanceContactFromBooking,
  decideGuestAttendance,
  parseAttendanceSource,
  parseAttendanceStatus,
  pickAttendanceBooking,
  tagForAttendance,
  zoomErrorIsMissingScope,
  zoomTokenLacksPastParticipantScope,
  type AttendanceBookingCandidate,
  type AttendanceContact,
  type PastMeetingParticipant
} from "@/lib/bookings/attendance-core";

function person(
  over: Partial<PastMeetingParticipant> & { name: string }
): PastMeetingParticipant {
  return {
    id: null,
    userId: null,
    email: null,
    durationSeconds: 0,
    status: "in_meeting",
    ...over
  };
}

function row(
  id: string,
  startAt: string,
  over: Partial<AttendanceBookingCandidate> = {}
): AttendanceBookingCandidate {
  return {
    id,
    attendeeKey: `phone:+1480555000${id}`,
    startAt,
    attendanceStatus: null,
    attendanceSource: null,
    attendanceZoomUuid: null,
    ...over
  };
}

describe("tag and parsers", () => {
  it("names the contact tag for a decided status and none for unknown", () => {
    expect(tagForAttendance("attended")).toBe("Call Done");
    expect(tagForAttendance("no_show")).toBe("No-show");
    expect(tagForAttendance("unknown")).toBeNull();
  });

  it("accepts only the stored attendance values", () => {
    expect(parseAttendanceStatus("attended")).toBe("attended");
    expect(parseAttendanceStatus("no_show")).toBe("no_show");
    expect(parseAttendanceStatus("unknown")).toBe("unknown");
    expect(parseAttendanceStatus("left")).toBeNull();
    expect(parseAttendanceStatus(1)).toBeNull();
    expect(parseAttendanceSource("zoom")).toBe("zoom");
    expect(parseAttendanceSource("manual")).toBe("manual");
    expect(parseAttendanceSource("")).toBeNull();
  });
});

describe("pickAttendanceBooking", () => {
  it("returns nothing for an empty list and the only row as-is", () => {
    expect(pickAttendanceBooking([], "2026-10-22T15:00:00Z")).toBeNull();
    const only = row("1", "not-a-date");
    expect(pickAttendanceBooking([only], "2026-10-22T15:00:00Z")).toBe(only);
  });

  it("picks the start closest to the meeting, and the newest when the meeting time is unusable", () => {
    const early = row("early", "2026-10-22T14:00:00Z");
    const close = row("close", "2026-10-22T15:05:00Z");
    const late = row("late", "2026-10-22T18:00:00Z");
    expect(pickAttendanceBooking([early, late, close], "2026-10-22T15:00:00Z")?.id).toBe("close");
    expect(pickAttendanceBooking([early, late, close], null)?.id).toBe("late");
    expect(pickAttendanceBooking([early, late], "nope")?.id).toBe("late");
  });

  it("sorts an unreadable start after a real one, and keeps order when both are unreadable", () => {
    const bad = row("bad", "nope");
    const good = row("good", "2026-10-22T15:00:00Z");
    expect(pickAttendanceBooking([bad, good], "2026-10-22T15:00:00Z")?.id).toBe("good");
    expect(pickAttendanceBooking([good, bad], "2026-10-22T15:00:00Z")?.id).toBe("good");
    const other = row("other", "also-nope");
    expect(pickAttendanceBooking([bad, other], "2026-10-22T15:00:00Z")?.id).toBe("bad");
  });
});

describe("decideGuestAttendance", () => {
  const host = person({
    name: "Owner",
    userId: "host-1",
    id: "p-host",
    durationSeconds: 900
  });

  it("waits when the report is empty, and no-shows a waiting room with nobody in the meeting", () => {
    expect(decideGuestAttendance([], "host-1")).toBe("not_ready");
    expect(
      decideGuestAttendance(
        [person({ name: "Guest", status: "in_waiting_room", durationSeconds: 600 })],
        "host-1"
      )
    ).toBe("no_show");
  });

  it("no-shows when only the host joined, including a host matched by participant id", () => {
    expect(decideGuestAttendance([host], "host-1")).toBe("no_show");
    expect(
      decideGuestAttendance([person({ name: "Owner", id: "host-1", durationSeconds: 900 })], "host-1")
    ).toBe("no_show");
  });

  it("no-shows a guest under three minutes and attends at three minutes, summing rejoins", () => {
    expect(
      decideGuestAttendance(
        [host, person({ name: "Guest", email: "a@b.co", durationSeconds: 179 })],
        "host-1"
      )
    ).toBe("no_show");
    expect(
      decideGuestAttendance(
        [host, person({ name: "Guest", email: "a@b.co", durationSeconds: 180 })],
        "host-1"
      )
    ).toBe("attended");
    expect(
      decideGuestAttendance(
        [
          host,
          person({ name: "Guest", userId: "g-1", durationSeconds: 100 }),
          person({ name: "Guest", userId: "g-1", durationSeconds: 80 })
        ],
        "host-1"
      )
    ).toBe("attended");
    expect(
      decideGuestAttendance(
        [
          host,
          person({ name: "Short", email: "s@b.co", durationSeconds: 10 }),
          person({ name: "Long", email: "l@b.co", durationSeconds: 400 })
        ],
        "host-1"
      )
    ).toBe("attended");
  });

  it("treats a non-finite or negative guest duration as zero", () => {
    expect(
      decideGuestAttendance(
        [host, person({ name: "Guest", email: "a@b.co", durationSeconds: Number.NaN })],
        "host-1"
      )
    ).toBe("no_show");
    expect(
      decideGuestAttendance(
        [host, person({ name: "Guest", email: "a@b.co", durationSeconds: -5 })],
        "host-1"
      )
    ).toBe("no_show");
  });

  it("no-shows one unidentified person and refuses to guess among several", () => {
    expect(
      decideGuestAttendance([person({ name: "Owner", durationSeconds: 900 })], null)
    ).toBe("no_show");
    expect(
      decideGuestAttendance([person({ name: "Owner", durationSeconds: 900 })], "   ")
    ).toBe("no_show");
    expect(
      decideGuestAttendance(
        [
          person({ name: "One", durationSeconds: 900 }),
          person({ name: "Two", durationSeconds: 900 })
        ],
        "missing-host"
      )
    ).toBe("unknown");
  });

  it("counts a nameless guest by id, and a blank row as its own person", () => {
    expect(
      decideGuestAttendance(
        [
          host,
          person({ name: "", id: "part-9", durationSeconds: 200 }),
          person({ name: "", id: "part-9", durationSeconds: 10 })
        ],
        "host-1"
      )
    ).toBe("attended");
    const blank = person({ name: "", durationSeconds: 100 });
    blank.id = null;
    // Blank rows do not share an identity, so two short visits stay a no-show.
    expect(decideGuestAttendance([host, blank, { ...blank }], "host-1")).toBe("no_show");
    expect(
      decideGuestAttendance([host, { ...blank, durationSeconds: 200 }], "host-1")
    ).toBe("attended");
    expect(
      decideGuestAttendance(
        [
          host,
          {
            id: "g",
            userId: null,
            email: null,
            name: null,
            durationSeconds: 200,
            status: "in_meeting"
          }
        ],
        "host-1"
      )
    ).toBe("attended");
  });

  const fred = { email: "fred@example.com", name: "Fred" };

  it("does not count a note-taker as the contact, including Fred's Notetaker", () => {
    const bot = person({ name: "Fred's Notetaker", durationSeconds: 900 });
    expect(decideGuestAttendance([host, bot], "host-1", fred)).toBe("no_show");
    expect(decideGuestAttendance([bot], "host-1", fred)).toBe("no_show");
    expect(
      decideGuestAttendance([host, person({ name: "Fred’s Notetaker", durationSeconds: 900 })], "host-1", fred)
    ).toBe("no_show");
    expect(
      decideGuestAttendance(
        [host, bot, person({ name: "Fred", email: "fred@example.com", durationSeconds: 200 })],
        "host-1",
        fred
      )
    ).toBe("attended");
    expect(
      decideGuestAttendance(
        [host, person({ name: "FRED'S NOTE TAKER", durationSeconds: 900 })],
        "host-1",
        fred
      )
    ).toBe("no_show");
  });

  it("no-shows when the only other participants are recorder bots", () => {
    const bots = [
      "Otter.ai",
      "Fireflies.ai Notetaker",
      "Fathom",
      "Read.ai",
      "tl;dv",
      "Avoma",
      "Gong",
      "Chorus",
      "Grain",
      "Notta",
      "Supernormal",
      "Krisp",
      "Tactiq",
      "Jamie",
      "MeetGeek",
      "Sembly",
      "Zoom AI Companion",
      "Meeting Notes",
      "Screen Recorder",
      "AI Assistant",
      "Recording Bot",
      "Pat's Otter"
    ];
    for (const name of bots) {
      expect(
        decideGuestAttendance([host, person({ name, durationSeconds: 900 })], "host-1", fred),
        name
      ).toBe("no_show");
    }
    expect(
      decideGuestAttendance(
        [host, person({ name: "Colleague", email: "notes@fireflies.ai", durationSeconds: 900 })],
        "host-1",
        fred
      )
    ).toBe("no_show");
    expect(
      decideGuestAttendance(
        [host, person({ name: "notetaker@fireflies.ai", durationSeconds: 900 })],
        "host-1",
        fred
      )
    ).toBe("no_show");
  });

  it("does not treat a real .ai or role-word address as a recorder", () => {
    expect(
      decideGuestAttendance(
        [host, person({ name: "Jane", email: "redacted12@example.com", durationSeconds: 600 })],
        "host-1",
        { email: "redacted12@example.com", name: "Jane" }
      )
    ).toBe("attended");
    expect(
      decideGuestAttendance(
        [host, person({ name: "Pat", email: "redacted02@example.com", durationSeconds: 600 })],
        "host-1",
        { email: "redacted02@example.com", name: "Pat" }
      )
    ).toBe("attended");
    expect(
      decideGuestAttendance(
        [host, person({ name: "ai.smith@gmail.com", durationSeconds: 600 })],
        "host-1",
        { email: "ai.smith@gmail.com", name: null }
      )
    ).toBe("attended");
  });

  it("still counts a real person whose name merely resembles a bot word", () => {
    const contact = { email: null, name: "Jamie Smith" };
    expect(
      decideGuestAttendance(
        [host, person({ name: "Jamie Smith", durationSeconds: 200 })],
        "host-1",
        contact
      )
    ).toBe("attended");
    expect(
      decideGuestAttendance(
        [host, person({ name: "Fred", email: "fred@example.com", durationSeconds: 200 })],
        "host-1",
        fred
      )
    ).toBe("attended");
    expect(
      decideGuestAttendance(
        [host, person({ name: "Aiden Abbot", email: "aiden@example.com", durationSeconds: 200 })],
        "host-1",
        { email: "aiden@example.com", name: "Aiden Abbot" }
      )
    ).toBe("attended");
  });

  it("matches the contact by email first, then by name, and never matches a bot", () => {
    const other = person({ name: "Someone Else", email: "else@example.com", durationSeconds: 900 });
    const fredShort = person({ name: "Fred", email: "fred@example.com", durationSeconds: 60 });
    expect(decideGuestAttendance([host, other, fredShort], "host-1", fred)).toBe("no_show");

    const fredLong = person({ name: "Frederick", email: "fred@example.com", durationSeconds: 400 });
    expect(decideGuestAttendance([host, other, fredLong], "host-1", fred)).toBe("attended");

    const byName = person({ name: "Fred Garcia", durationSeconds: 200 });
    expect(
      decideGuestAttendance([host, other, byName], "host-1", { email: "fred@example.com", name: "Fred" })
    ).toBe("attended");
    expect(
      decideGuestAttendance([host, other, person({ name: "Fred", durationSeconds: 200 })], "host-1", {
        email: null,
        name: "Fred Garcia"
      })
    ).toBe("attended");
    expect(
      decideGuestAttendance(
        [host, person({ name: "Fred (mobile)", durationSeconds: 200 })],
        "host-1",
        { email: null, name: "Fred Garcia" }
      )
    ).toBe("attended");
    expect(
      decideGuestAttendance(
        [host, person({ name: "Fred's iPhone", durationSeconds: 200 })],
        "host-1",
        { email: null, name: "Fred" }
      )
    ).toBe("attended");
    expect(
      decideGuestAttendance(
        [host, person({ name: "Fred’s iPhone 14", durationSeconds: 200 })],
        "host-1",
        { email: null, name: "Fred Garcia" }
      )
    ).toBe("attended");
    expect(
      decideGuestAttendance(
        [host, person({ name: "Fred iPhone", durationSeconds: 200 })],
        "host-1",
        { email: null, name: "Fred Garcia" }
      )
    ).toBe("attended");
    expect(
      decideGuestAttendance(
        [host, person({ name: "Pat's iPhone", durationSeconds: 900 })],
        "host-1",
        { email: null, name: "Fred" }
      )
    ).toBe("no_show");
    expect(
      decideGuestAttendance(
        [host, person({ name: "'s iPhone", durationSeconds: 900 })],
        "host-1",
        { email: null, name: "Fred" }
      )
    ).toBe("no_show");

    const botWithFredsEmail = person({
      name: "Fred's Notetaker",
      email: "fred@example.com",
      durationSeconds: 900
    });
    expect(decideGuestAttendance([host, botWithFredsEmail], "host-1", fred)).toBe("no_show");
    expect(
      decideGuestAttendance([host, other], "host-1", { email: "missing@example.com", name: "Nobody" })
    ).toBe("no_show");
    expect(
      decideGuestAttendance(
        [host, person({ name: "Frederick", durationSeconds: 900 })],
        "host-1",
        { email: null, name: "Fred" }
      )
    ).toBe("no_show");
    expect(
      decideGuestAttendance(
        [host, person({ name: "fred@example.com", durationSeconds: 200 })],
        "host-1",
        fred
      )
    ).toBe("attended");
    expect(
      decideGuestAttendance(
        [
          host,
          {
            id: "g",
            userId: null,
            email: null,
            name: null,
            durationSeconds: 200,
            status: "in_meeting"
          }
        ],
        "host-1",
        { email: null, name: "Fred" }
      )
    ).toBe("no_show");
    expect(
      decideGuestAttendance(
        [host, person({ name: "Someone Else", email: "else@example.com", durationSeconds: 900 })],
        "host-1",
        { email: "fred@example.com", name: null }
      )
    ).toBe("no_show");
    expect(
      decideGuestAttendance(
        [host, person({ name: "Guest", email: "g@example.com", durationSeconds: 200 })],
        "host-1",
        { email: null, name: "(zoom)" }
      )
    ).toBe("attended");
  });

  it("keeps any non-bot guest when the booking has no email and no name", () => {
    const nameless: AttendanceContact = { email: null, name: null };
    expect(
      decideGuestAttendance(
        [
          host,
          person({ name: "Fred's Notetaker", durationSeconds: 900 }),
          person({ name: "Guest", email: "g@example.com", durationSeconds: 200 })
        ],
        "host-1",
        nameless
      )
    ).toBe("attended");
    expect(
      decideGuestAttendance(
        [host, person({ name: "Fred's Notetaker", durationSeconds: 900 })],
        "host-1"
      )
    ).toBe("no_show");
  });

  it("drops bots before guessing who the host was", () => {
    expect(
      decideGuestAttendance(
        [
          person({ name: "Fred's Notetaker", durationSeconds: 900 }),
          person({ name: "Owner", durationSeconds: 900 })
        ],
        null
      )
    ).toBe("no_show");
    expect(
      decideGuestAttendance(
        [
          person({ name: "Otter.ai", durationSeconds: 900 }),
          person({ name: "One", durationSeconds: 900 }),
          person({ name: "Two", durationSeconds: 900 })
        ],
        "missing-host"
      )
    ).toBe("unknown");
  });

  it("keeps a host whose display name looks like a bot", () => {
    const otterHost = person({
      name: "Otter.ai",
      userId: "host-1",
      id: "p-host",
      durationSeconds: 900
    });
    expect(
      decideGuestAttendance(
        [otterHost, person({ name: "Fred", email: "fred@example.com", durationSeconds: 200 })],
        "host-1",
        fred
      )
    ).toBe("attended");
  });
});

describe("attendanceContactFromBooking", () => {
  it("prefers the ledger columns and falls back to the attendee key", () => {
    expect(
      attendanceContactFromBooking({
        attendeeKey: "email:other@example.com",
        attendeeEmail: " Fred@Example.com ",
        attendeeName: " Fred "
      })
    ).toEqual({ email: "fred@example.com", name: "Fred" });
    expect(
      attendanceContactFromBooking({
        attendeeKey: "email:fred@example.com",
        attendeeEmail: null,
        attendeeName: "  "
      })
    ).toEqual({ email: "fred@example.com", name: null });
    expect(
      attendanceContactFromBooking({
        attendeeKey: "name:Fred Garcia",
        attendeeEmail: "",
        attendeeName: null
      })
    ).toEqual({ email: null, name: "Fred Garcia" });
    expect(
      attendanceContactFromBooking({
        attendeeKey: "phone:+14805550123",
        attendeeEmail: null,
        attendeeName: null
      })
    ).toEqual({ email: null, name: null });
    expect(
      attendanceContactFromBooking({ attendeeKey: "email:   ", attendeeEmail: null, attendeeName: null })
    ).toEqual({ email: null, name: null });
    expect(
      attendanceContactFromBooking({ attendeeKey: "name:   ", attendeeEmail: null, attendeeName: null })
    ).toEqual({ email: null, name: null });
  });
});

describe("zoomTokenLacksPastParticipantScope", () => {
  it("is false when the scope string is missing or already includes the read", () => {
    expect(zoomTokenLacksPastParticipantScope(null)).toBe(false);
    expect(zoomTokenLacksPastParticipantScope(undefined)).toBe(false);
    expect(zoomTokenLacksPastParticipantScope("")).toBe(false);
    expect(zoomTokenLacksPastParticipantScope("   ")).toBe(false);
    expect(
      zoomTokenLacksPastParticipantScope(
        "meeting:read:list_meetings meeting:read:list_past_participants"
      )
    ).toBe(false);
    expect(
      zoomTokenLacksPastParticipantScope(
        "meeting:read:list_meetings,meeting:read:list_past_participants"
      )
    ).toBe(false);
  });

  it("is true when the listed scopes omit the read, including the admin variant", () => {
    expect(zoomTokenLacksPastParticipantScope("meeting:read:list_meetings")).toBe(true);
    expect(
      zoomTokenLacksPastParticipantScope("meeting:read:list_past_participants:admin")
    ).toBe(true);
  });
});

describe("zoomErrorIsMissingScope", () => {
  it("recognizes the documented code and the scope sentence, not a plain 401", () => {
    expect(zoomErrorIsMissingScope(400, { code: 4711, message: null })).toBe(true);
    expect(zoomErrorIsMissingScope(401, { code: null, message: "Invalid scope" })).toBe(true);
    expect(
      zoomErrorIsMissingScope(400, { code: null, message: "token does not contain required" })
    ).toBe(true);
    expect(zoomErrorIsMissingScope(401, { code: null, message: "Invalid access token" })).toBe(
      false
    );
    expect(zoomErrorIsMissingScope(500, { code: null, message: null })).toBe(false);
    expect(zoomErrorIsMissingScope(400, { message: "Meeting does not exist" })).toBe(false);
  });
});
