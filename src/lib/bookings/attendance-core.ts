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
  /** Booked email, when the ledger stored one. */
  attendeeEmail?: string | null;
  /** Booked name, when the ledger stored one. */
  attendeeName?: string | null;
};

/** The person the booking was for. Email is tried before the display name. */
export type AttendanceContact = {
  email: string | null;
  name: string | null;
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
 * Recorder and note-taker display names. Matched on whole words so "Aiden"
 * and "Abbot" stay people. Bare "Fred" is the person: Fireflies labels its
 * bot "Fred's Notetaker" or includes "Fireflies". "Jamie" alone is the
 * Jamie product; "Jamie Smith" is a person.
 *
 * Role words stay on display names. An email is checked only for a product
 * name, because redacted12@example.com and redacted02@example.com are real people. A
 * display name that is itself an address follows the email rule.
 */
const BOT_ROLE =
  /\b(?:notetakers?|note takers?|notes|recorders?|assistants?|ai|bots?)\b/;
const BOT_VENDOR =
  /\b(?:otters?|fireflies|fathom|avoma|gongs?|chorus|grains?|notta|supernormal|krisp|tactiq|meet ?geeks?|sembly|read ai|tl ?dv|zoom ai companion)\b/;

function botPlain(raw: string | null | undefined): string {
  return (raw ?? "")
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[^a-z0-9']+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function textIsAttendanceBot(text: string): boolean {
  if (!text) return false;
  if (BOT_ROLE.test(text)) return true;
  if (BOT_VENDOR.test(text)) return true;
  return text === "jamie";
}

function vendorTextIsBot(text: string): boolean {
  return text.length > 0 && BOT_VENDOR.test(text);
}

function looksLikeEmail(raw: string | null | undefined): boolean {
  return typeof raw === "string" && raw.includes("@");
}

function isAttendanceBot(participant: PastMeetingParticipant): boolean {
  const nameText = botPlain(participant.name);
  if (looksLikeEmail(participant.name)) {
    if (vendorTextIsBot(nameText)) return true;
  } else if (textIsAttendanceBot(nameText)) {
    return true;
  }
  return vendorTextIsBot(botPlain(participant.email));
}

function cleanEmail(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return email.length > 0 ? email : null;
}

function cleanDisplayName(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name.length > 0 ? name : null;
}

function prefixedKey(attendeeKey: string, prefix: string): string | null {
  if (!attendeeKey.toLowerCase().startsWith(prefix)) return null;
  const value = attendeeKey.slice(prefix.length).trim();
  return value.length > 0 ? value : null;
}

/** Email and name the attendance decision should look for. */
export function attendanceContactFromBooking(row: {
  attendeeKey: string;
  attendeeEmail?: string | null;
  attendeeName?: string | null;
}): AttendanceContact {
  return {
    email: cleanEmail(row.attendeeEmail) ?? cleanEmail(prefixedKey(row.attendeeKey, "email:")),
    name: cleanDisplayName(row.attendeeName) ?? cleanDisplayName(prefixedKey(row.attendeeKey, "name:"))
  };
}

/** Trailing device label Zoom puts on a person: "Fred's iPhone", "Fred iPhone 14". */
const DEVICE_SUFFIX =
  /(?:'s\s+|\s+)(?:iphones?|ipads?|ipods?|androids?|galaxys?|pixels?|phones?|mobiles?)(?:\s+\d{1,2})?$/;

function personName(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  let name = raw
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9'\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!name) return null;
  name = name.replace(DEVICE_SUFFIX, "").trim();
  return name.length > 0 ? name : null;
}

function participantEmails(participant: PastMeetingParticipant): string[] {
  const found: string[] = [];
  const email = cleanEmail(participant.email);
  if (email) found.push(email);
  const named = cleanEmail(participant.name);
  if (named?.includes("@")) found.push(named);
  return found;
}

function namesReferToSamePerson(contactName: string, participantName: string | null): boolean {
  const participant = personName(participantName);
  if (!participant) return false;
  if (contactName === participant) return true;
  const contactWords = contactName.split(" ");
  const participantWords = participant.split(" ");
  // "Fred" matches "Fred Garcia", and a Zoom label of "Fred" matches "Fred Garcia".
  if (contactWords.length === 1 && participantWords[0] === contactWords[0]) return true;
  if (participantWords.length === 1 && contactWords[0] === participantWords[0]) return true;
  return false;
}

/**
 * Guests who count as the booked contact.
 *
 * With no email and no name (a phone-only booking Zoom cannot identify),
 * any non-bot guest still counts. Otherwise email wins, then the display
 * name. A bot is already gone, so it cannot match either one.
 */
function guestsForContact(
  guests: readonly PastMeetingParticipant[],
  contact: AttendanceContact | null | undefined
): PastMeetingParticipant[] {
  const email = cleanEmail(contact?.email);
  const name = personName(contact?.name);
  if (!email && !name) return [...guests];
  if (email) {
    const byEmail = guests.filter((guest) => participantEmails(guest).includes(email));
    if (byEmail.length > 0) return byEmail;
  }
  if (name) {
    const byName = guests.filter((guest) => namesReferToSamePerson(name, guest.name));
    if (byName.length > 0) return byName;
  }
  return [];
}

/**
 * Attended when the booked contact was in the meeting for at least three
 * minutes (rejoins add up). A note-taker does not count as that contact.
 * No-show when the meeting happened and the contact was absent, including
 * a room that held only the host and recorder bots.
 */
export function decideGuestAttendance(
  participants: readonly PastMeetingParticipant[],
  hostId: string | null,
  contact?: AttendanceContact | null
): GuestAttendanceDecision {
  if (participants.length === 0) return "not_ready";
  const joined = participants.filter((participant) => participant.status !== "in_waiting_room");
  if (joined.length === 0) return "no_show";

  const host = (hostId ?? "").trim();
  // The host stays even when their display name looks like a product.
  const present = joined.filter(
    (participant) => isHost(participant, host) || !isAttendanceBot(participant)
  );
  if (present.length === 0) return "no_show";

  const hostRows = present.filter((participant) => isHost(participant, host));
  const guests = present.filter((participant) => !isHost(participant, host));

  if (hostRows.length === 0) {
    const identities = new Set(present.map((participant, index) => identityKey(participant, index)));
    // One person and we cannot see the host id on them: that person is the
    // host who waited. Several people and no host match: do not guess.
    return identities.size <= 1 ? "no_show" : "unknown";
  }

  if (guests.length === 0) return "no_show";

  const counted = guestsForContact(guests, contact);
  const totals = new Map<string, number>();
  counted.forEach((guest, index) => {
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
