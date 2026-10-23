/**
 * Zoom `meeting.ended`: mark the matching booking attended or no-show.
 *
 * Match is the booking ledger's zoom_meeting_id. Participants come from
 * GET /past_meetings/{uuid}/participants. A missing scope logs and warns
 * the owner, and does not tag anyone. The same meeting uuid applied twice
 * does not add the tag twice.
 */
import { logger } from "@/lib/logger";
import { recordSystemLog } from "@/lib/db/system-logs";
import {
  getActiveZoomConnectionSummariesByZoomUserId,
  type ZoomConnectionSummary
} from "@/lib/db/zoom-connections";
import {
  addAttendanceTag,
  commitZoomAttendance,
  findAttendanceTarget,
  warnMissingParticipantScope,
  type AttendanceTarget
} from "@/lib/bookings/attendance";
import {
  attendanceContactFromBooking,
  decideGuestAttendance,
  type AttendanceStatus,
  type GuestAttendanceDecision
} from "@/lib/bookings/attendance-core";
import { fetchPastMeetingParticipants, type PastParticipantsResult } from "@/lib/zoom/participants";

/** The slice of a webhook delivery this handler reads. */
type MeetingEndedEvent = { payload: Record<string, unknown> };

export type MeetingEndedOutcome =
  | "applied"
  | "duplicate"
  | "manual_kept"
  | "no_booking"
  | "no_connection"
  | "scope_missing"
  | "unavailable"
  | "unusable"
  | "retry";

type MeetingEndedResult = {
  outcome: MeetingEndedOutcome;
  businessId: string | null;
  /** True once a booking row was found, including when no tag was written. */
  bookingMatched: boolean;
};

function endedResult(
  outcome: MeetingEndedOutcome,
  businessId: string | null,
  bookingMatched: boolean
): MeetingEndedResult {
  return { outcome, businessId, bookingMatched };
}

type MeetingEndedFields = {
  hostId: string;
  /** Numeric Zoom meeting id, the booking ledger join key. */
  meetingId: string;
  /** Raw past-meeting instance UUID. */
  meetingUuid: string;
  startTime: string | null;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Pull host, meeting id, and instance uuid out of a meeting.ended payload. */
function extractMeetingEnded(event: MeetingEndedEvent): MeetingEndedFields | null {
  const object = asRecord(event.payload.object);
  const hostId = asString(object.host_id);
  const meetingUuid = asString(object.uuid);
  const id = object.id;
  const meetingId =
    typeof id === "number" && Number.isFinite(id)
      ? String(id)
      : (asString(id)?.replace(/\s+/g, "") ?? null);
  if (!hostId || !meetingUuid || !meetingId) return null;
  return {
    hostId,
    meetingId,
    meetingUuid,
    startTime: asString(object.start_time)
  };
}

type MeetingEndedDeps = {
  connectionsByZoomUserId?: typeof getActiveZoomConnectionSummariesByZoomUserId;
  findTarget?: typeof findAttendanceTarget;
  fetchParticipants?: typeof fetchPastMeetingParticipants;
  commit?: typeof commitZoomAttendance;
  addTag?: typeof addAttendanceTag;
  warnScope?: typeof warnMissingParticipantScope;
  logSystem?: typeof recordSystemLog;
};

const RETRY_RANK: Record<MeetingEndedOutcome, number> = {
  retry: 5,
  applied: 4,
  duplicate: 3,
  scope_missing: 2,
  manual_kept: 1,
  unavailable: 1,
  no_booking: 0,
  no_connection: 0,
  unusable: 0
};

function prefer(current: MeetingEndedResult | null, next: MeetingEndedResult): MeetingEndedResult {
  if (!current) return next;
  const winner = RETRY_RANK[next.outcome] > RETRY_RANK[current.outcome] ? next : current;
  return {
    ...winner,
    bookingMatched: current.bookingMatched || next.bookingMatched
  };
}

async function handleOneBusiness(
  businessId: string,
  fields: MeetingEndedFields,
  deps: Required<
    Pick<
      MeetingEndedDeps,
      "findTarget" | "fetchParticipants" | "commit" | "addTag" | "warnScope" | "logSystem"
    >
  >
): Promise<MeetingEndedResult> {
  let target: AttendanceTarget;
  try {
    target = await deps.findTarget(
      businessId,
      fields.meetingId,
      fields.meetingUuid,
      fields.startTime
    );
  } catch (err) {
    logger.warn("zoom meeting.ended: attendance lookup threw", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return endedResult("retry", businessId, false);
  }
  if (target.kind === "error") return endedResult("retry", businessId, false);
  if (target.kind === "no_booking") return endedResult("no_booking", businessId, false);
  if (target.kind === "manual_kept") return endedResult("manual_kept", businessId, true);
  if (target.kind === "duplicate") {
    if (target.row.attendanceStatus === "attended" || target.row.attendanceStatus === "no_show") {
      const tag = await deps.addTag(businessId, target.row.attendeeKey, target.row.attendanceStatus);
      if (tag === "failed") return endedResult("retry", businessId, true);
    }
    return endedResult("duplicate", businessId, true);
  }

  let fetched: PastParticipantsResult;
  try {
    fetched = await deps.fetchParticipants(businessId, fields.meetingUuid);
  } catch (err) {
    logger.warn("zoom meeting.ended: participant fetch threw", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return endedResult("retry", businessId, true);
  }
  if (!fetched.ok) {
    if (fetched.error === "scope_missing") {
      await deps.warnScope(businessId);
      return endedResult("scope_missing", businessId, true);
    }
    if (fetched.error === "not_connected") {
      await deps.logSystem({
        businessId,
        source: "zoom-webhook",
        event: "zoom_attendance_unavailable",
        level: "warn",
        message:
          "Zoom refused the past-participant read. Attendance was not marked. Reconnect Zoom if the connection is no longer active.",
        payload: { meetingUuid: fields.meetingUuid }
      });
      return endedResult("unavailable", businessId, true);
    }
    return endedResult("retry", businessId, true);
  }

  const decision: GuestAttendanceDecision = decideGuestAttendance(
    fetched.participants,
    fields.hostId,
    attendanceContactFromBooking(target.row)
  );
  if (decision === "not_ready") return endedResult("retry", businessId, true);

  const status: AttendanceStatus = decision;
  let committed: "applied" | "manual_kept" | "retry";
  try {
    committed = await deps.commit(businessId, target.row, status, fields.meetingUuid);
  } catch (err) {
    logger.warn("zoom meeting.ended: attendance write threw", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return endedResult("retry", businessId, true);
  }
  if (committed === "retry") return endedResult("retry", businessId, true);
  if (committed === "manual_kept") return endedResult("manual_kept", businessId, true);

  await deps.logSystem({
    businessId,
    source: "zoom-webhook",
    event: "zoom_attendance_applied",
    level: "info",
    message: `Booking attendance set to ${status} from Zoom`,
    payload: {
      meetingUuid: fields.meetingUuid,
      meetingId: fields.meetingId,
      bookingId: target.row.id,
      attendanceStatus: status
    }
  });
  return endedResult("applied", businessId, true);
}

/**
 * Dispatch one meeting.ended delivery. Never throws. `retry` is the only
 * outcome the route turns into a non-2xx, so Zoom redelivers a report that
 * was not ready yet.
 */
export async function handleZoomMeetingEnded(
  event: MeetingEndedEvent,
  deps: MeetingEndedDeps = {}
): Promise<MeetingEndedResult> {
  /* c8 ignore start -- production defaults; tests inject */
  const connectionsByZoomUserId =
    deps.connectionsByZoomUserId ?? getActiveZoomConnectionSummariesByZoomUserId;
  const findTarget = deps.findTarget ?? findAttendanceTarget;
  const fetchParticipants = deps.fetchParticipants ?? fetchPastMeetingParticipants;
  const commit = deps.commit ?? commitZoomAttendance;
  const addTag = deps.addTag ?? addAttendanceTag;
  const warnScope = deps.warnScope ?? warnMissingParticipantScope;
  const logSystem = deps.logSystem ?? recordSystemLog;
  /* c8 ignore stop */

  const fields = extractMeetingEnded(event);
  if (!fields) return endedResult("unusable", null, false);

  let conns: ZoomConnectionSummary[];
  try {
    conns = await connectionsByZoomUserId(fields.hostId);
  } catch (err) {
    logger.warn("zoom meeting.ended: connection lookup threw", {
      error: err instanceof Error ? err.message : String(err)
    });
    return endedResult("retry", null, false);
  }
  if (conns.length === 0) return endedResult("no_connection", null, false);

  const bound = { findTarget, fetchParticipants, commit, addTag, warnScope, logSystem };
  let loudest: MeetingEndedResult | null = null;
  for (const conn of conns) {
    loudest = prefer(loudest, await handleOneBusiness(conn.business_id, fields, bound));
  }
  /* c8 ignore next -- conns is non-empty, the loop always sets loudest */
  return loudest ?? endedResult("no_connection", null, false);
}
