import { describe, expect, it } from "vitest";
import {
  decideGuestAttendance,
  parseAttendanceSource,
  parseAttendanceStatus,
  pickAttendanceBooking,
  tagForAttendance,
  zoomErrorIsMissingScope,
  zoomTokenLacksPastParticipantScope,
  type AttendanceBookingCandidate,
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
