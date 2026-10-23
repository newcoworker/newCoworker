/**
 * Pure booking-attendance rules.
 *
 * A Zoom meeting.ended delivery names a meeting. The past-participant list
 * says who was actually in it. This module turns that list into attended
 * or no_show, and names the contact tag each result adds. No DB, no clock,
 * no env: the webhook and the dashboard override both call these.
 */

/** Zoom granular scope for GET /past_meetings/{uuid}/participants. */
export const ZOOM_PAST_PARTICIPANT_SCOPE = "meeting:read:list_past_participants";

/** Dashboard notification when that scope is missing from the owner's token. */
export const ZOOM_ATTENDANCE_SCOPE_KIND = "zoom_attendance_scope";

/** Guest time below this counts as a no-show. Three minutes. */
const MIN_GUEST_ATTENDANCE_SECONDS = 180;

const ATTENDANCE_TAG_NO_SHOW = "No-show";
const ATTENDANCE_TAG_CALL_DONE = "Call Done";

export type AttendanceStatus = "attended" | "no_show" | "unknown";
export type AttendanceSource = "zoom" | "manual";

/** One row from Zoom's past-meeting participant list, already normalized. */
export type PastMeetingParticipant = {
  id: string | null;
  userId: string | null;
  email: string | null;
  name: string | null;
  /** Seconds in the meeting. Waiting-room time is not included by the caller. */
  durationSeconds: number;
  /** Zoom's status: in_meeting, in_waiting_room, or null when absent. */
  status: string | null;
};

/**
 * What the participant list is allowed to decide.
 *
 * `not_ready` means Zoom returned nothing usable yet (an empty list right
 * after the meeting ends is common). The webhook answers 5xx so Zoom
 * redelivers. `unknown` means the list is real but the host cannot be
 * picked out of several people, so we do not guess a tag.
 */
export type GuestAttendanceDecision = AttendanceStatus | "not_ready";

export function tagForAttendance(status: AttendanceStatus): string | null {
  if (status === "attended") return ATTENDANCE_TAG_CALL_DONE;
  if (status === "no_show") return ATTENDANCE_TAG_NO_SHOW;
  return null;
}

export function parseAttendanceStatus(value: unknown): AttendanceStatus | null {
  return value === "attended" || value === "no_show" || value === "unknown" ? value : null;
}

export function parseAttendanceSource(value: unknown): AttendanceSource | null {
  return value === "zoom" || value === "manual" ? value : null;
}

/**
 * A booking row the attendance pass is allowed to write.
 *
 * Confirmed rows only (the caller filters `event_id`). Several rows can
 * share one Zoom meeting id when a recurring link is reused. The closest
 * start to the meeting that just ended is the one that ended.
 */
export type AttendanceBookingCandidate = {
  id: string;
  attendeeKey: string;
  startAt: string;
  attendanceStatus: AttendanceStatus | null;
  attendanceSource: AttendanceSource | null;
  attendanceZoomUuid: string | null;
};

export function pickAttendanceBooking(
  rows: readonly AttendanceBookingCandidate[],
  meetingStartIso: string | null
): AttendanceBookingCandidate | null {
  if (rows.length === 0) return null;
  if (rows.length === 1) return rows[0];
  const target = meetingStartIso ? Date.parse(meetingStartIso) : Number.NaN;
  const ranked = [...rows].sort((a, b) => {
    if (!Number.isFinite(target)) {
      return Date.parse(b.startAt) - Date.parse(a.startAt);
    }
    const da = Math.abs(Date.parse(a.startAt) - target);
    const db = Math.abs(Date.parse(b.startAt) - target);
    const aOk = Number.isFinite(da);
    const bOk = Number.isFinite(db);
    if (aOk && bOk) return da - db;
    if (aOk) return -1;
    if (bOk) return 1;
    return 0;
  });
  // rows.length > 1, so the sort has a first element.
  return ranked[0] as AttendanceBookingCandidate;
}

function identityKey(participant: PastMeetingParticipant, index: number): string {
  const email = (participant.email ?? "").trim().toLowerCase();
  if (email) return `email:${email}`;
  const userId = (participant.userId ?? "").trim();
  if (userId) return `user:${userId}`;
  const name = (participant.name ?? "").trim().toLowerCase();
  if (name) return `name:${name}`;
  const id = (participant.id ?? "").trim();
  if (id) return `id:${id}`;
  return `row:${index}`;
}

function isHost(participant: PastMeetingParticipant, hostId: string): boolean {
  if (!hostId) return false;
  return participant.userId === hostId || participant.id === hostId;
}

/**
 * Attended when any non-host person was in the meeting for at least three
 * minutes (rejoins add up). No-show when nobody but the host joined, or
 * every guest's total time is under three minutes.
 */
export function decideGuestAttendance(
  participants: readonly PastMeetingParticipant[],
  hostId: string | null
): GuestAttendanceDecision {
  if (participants.length === 0) return "not_ready";
  const joined = participants.filter((participant) => participant.status !== "in_waiting_room");
  if (joined.length === 0) return "no_show";

  const host = (hostId ?? "").trim();
  const hostRows = joined.filter((participant) => isHost(participant, host));
  const guests = joined.filter((participant) => !isHost(participant, host));

  if (hostRows.length === 0) {
    const identities = new Set(joined.map((participant, index) => identityKey(participant, index)));
    // One person and we cannot see the host id on them: that person is the
    // host who waited. Several people and no host match: do not guess.
    return identities.size <= 1 ? "no_show" : "unknown";
  }

  if (guests.length === 0) return "no_show";

  const totals = new Map<string, number>();
  guests.forEach((guest, index) => {
    const key = identityKey(guest, index);
    const seconds = Number.isFinite(guest.durationSeconds) ? Math.max(0, guest.durationSeconds) : 0;
    totals.set(key, (totals.get(key) ?? 0) + seconds);
  });
  let longest = 0;
  for (const seconds of totals.values()) {
    if (seconds > longest) longest = seconds;
  }
  return longest >= MIN_GUEST_ATTENDANCE_SECONDS ? "attended" : "no_show";
}

/**
 * Zoom's missing-scope failures. Code 4711 is the documented one. The
 * message check covers the same refusal when the code is absent, and does
 * not treat a plain 401 (revoked token, no scope sentence) as this case.
 */
export function zoomErrorIsMissingScope(
  status: number,
  body: { code?: number | null; message?: string | null }
): boolean {
  if (body.code === 4711) return true;
  const message = (body.message ?? "").toLowerCase();
  if (message.includes("scope")) return true;
  return status === 400 && message.includes("does not contain");
}

/**
 * True when a token response listed scopes and omitted the past-participant
 * read. A missing or blank scope string is not evidence: Zoom omits the
 * field on some refreshes, and a refresh must not warn on that alone.
 * The admin variant is a different scope and does not count.
 */
export function zoomTokenLacksPastParticipantScope(scope: string | null | undefined): boolean {
  if (typeof scope !== "string") return false;
  const trimmed = scope.trim();
  if (!trimmed) return false;
  const tokens = trimmed.split(/[\s,]+/);
  return !tokens.includes(ZOOM_PAST_PARTICIPANT_SCOPE);
}
