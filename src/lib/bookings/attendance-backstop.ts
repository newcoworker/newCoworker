/**
 * Booking attendance backstop.
 *
 * Zoom's meeting.ended webhook is the fast path. This sweep runs when that
 * delivery never arrived. About 20 minutes after a booking's scheduled end,
 * if attendance is still unset and the row has a Zoom meeting id, it reads
 * the past meeting and then the participant list and applies the same tags
 * as the webhook.
 *
 * A meeting Zoom has no past record for (the host never started it) is left
 * unmarked: no tag and no flow. An empty participant list is the same. Tag
 * only when a past meeting exists and the list shows the booked contact
 * joined (Call Done, at least three minutes) or the meeting happened
 * without that contact (No-show). A note-taker in the room is not the
 * contact. Email is matched first, then the display name. A Zoom label
 * such as "Fred's iPhone" still matches Fred.
 *
 * Quiet hours stay in the flow engine. This sweep only tags.
 * fireTagChangeEvents starts a flow that is watching the tag, and send_sms
 * in supabase/functions/_shared/ai_flows/quiet_hours.ts holds the text until
 * the business is open. This file does not send a message.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { recordSystemLog } from "@/lib/db/system-logs";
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
  type AttendanceStatus
} from "@/lib/bookings/attendance-core";
import { quoteFilterLiteral } from "@/lib/dashboard/keyset";
import { fetchPastMeetingParticipants } from "@/lib/zoom/participants";
import { fetchPastMeetingReport, type PastMeetingReport } from "@/lib/zoom/attendance-report";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const GRACE_MS = 20 * 60 * 1000;
const LOOKBACK_MS = 48 * 60 * 60 * 1000;
const DEFAULT_DURATION_MIN = 30;
const MAX_DURATION_MIN = 480;
const INSTANCE_WINDOW_MS = 3 * 60 * 60 * 1000;
const BATCH = 20;
/** One page of the due scan. A full page means keep reading. */
const PAGE = 100;
/** Stop walking once this many ledger rows have been examined. */
const MAX_EXAMINED = 500;
/** A positive duration shorter than this is not a real booking length. */
const MIN_DURATION_MS = 60 * 1000;
/** Leave a still-unmarked row alone for this long before trying it again. */
const RECHECK_MS = 30 * 60 * 1000;
const REPAIR_MS = 2 * 60 * 60 * 1000;
const REPAIR_LIMIT = 40;
/** Extra start-time pad so an 8 hour meeting is still inside the scan. */
const SCAN_PAD_MS = 8 * 60 * 60 * 1000;
const ERROR_TEXT_MAX = 500;

const DUE_COLUMNS =
  "id, business_id, attendee_key, start_at, duration_minutes, zoom_meeting_id";
const REPAIR_COLUMNS = "id, business_id, attendee_key, attendance_status";

type AttendanceBackstopSummary = {
  checked: number;
  applied: number;
  attended: number;
  noShow: number;
  skipped: number;
  scopeMissing: number;
  unavailable: number;
  repaired: number;
  errors: string[];
};

type BackstopDeps = {
  client?: SupabaseClient;
  now?: number;
  findTarget?: typeof findAttendanceTarget;
  fetchReport?: typeof fetchPastMeetingReport;
  fetchParticipants?: typeof fetchPastMeetingParticipants;
  commit?: typeof commitZoomAttendance;
  addTag?: typeof addAttendanceTag;
  warnScope?: typeof warnMissingParticipantScope;
  logSystem?: typeof recordSystemLog;
};

type DueRow = {
  id: string;
  businessId: string;
  attendeeKey: string;
  startAt: string;
  durationMin: number;
  zoomMeetingId: string;
};

type RepairRow = {
  id: string;
  businessId: string;
  attendeeKey: string;
  status: "attended" | "no_show";
};

type QueryResult = { data: unknown; error: { message: string } | null };

function emptySummary(): AttendanceBackstopSummary {
  return {
    checked: 0,
    applied: 0,
    attended: 0,
    noShow: 0,
    skipped: 0,
    scopeMissing: 0,
    unavailable: 0,
    repaired: 0,
    errors: []
  };
}

function pushError(errors: string[], id: string, message: string): void {
  errors.push(`${id}: ${message}`.slice(0, ERROR_TEXT_MAX));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function durationMinutes(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.min(value, MAX_DURATION_MIN);
  }
  return DEFAULT_DURATION_MIN;
}

function isDue(startAt: string, durationMin: number, now: number): boolean {
  const start = Date.parse(startAt);
  if (!Number.isFinite(start)) return false;
  const end = start + durationMin * 60_000;
  return now >= end + GRACE_MS && end >= now - LOOKBACK_MS;
}

function numericMeetingId(raw: string): string | null {
  const compact = raw.replace(/\s+/g, "");
  return /^[0-9]+$/.test(compact) ? compact : null;
}

function reportMatchesBooking(bookingStartMs: number, reportStart: string | null): boolean {
  if (!reportStart) return true;
  const reportMs = Date.parse(reportStart);
  if (!Number.isFinite(reportMs)) return true;
  return Math.abs(bookingStartMs - reportMs) <= INSTANCE_WINDOW_MS;
}

function readDueRow(raw: unknown): DueRow | null {
  if (raw === null || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const id = typeof row.id === "string" ? row.id : "";
  const businessId = typeof row.business_id === "string" ? row.business_id : "";
  const attendeeKey = typeof row.attendee_key === "string" ? row.attendee_key : "";
  const startAt = typeof row.start_at === "string" ? row.start_at : "";
  const zoomMeetingId = typeof row.zoom_meeting_id === "string" ? row.zoom_meeting_id : "";
  if (!id || !businessId || !attendeeKey || !startAt || !zoomMeetingId) return null;
  return {
    id,
    businessId,
    attendeeKey,
    startAt,
    durationMin: durationMinutes(row.duration_minutes),
    zoomMeetingId
  };
}

function readRepairRow(raw: unknown): RepairRow | null {
  if (raw === null || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const id = typeof row.id === "string" ? row.id : "";
  const businessId = typeof row.business_id === "string" ? row.business_id : "";
  const attendeeKey = typeof row.attendee_key === "string" ? row.attendee_key : "";
  const status =
    row.attendance_status === "attended" || row.attendance_status === "no_show"
      ? row.attendance_status
      : null;
  if (!id || !businessId || !attendeeKey || !status) return null;
  return { id, businessId, attendeeKey, status };
}

async function readQuery(builder: PromiseLike<QueryResult>): Promise<QueryResult> {
  return builder;
}

/**
 * Mark bookings the webhook missed.
 *
 * The due query is a snapshot. Rows this run writes are not in the repair
 * set, so a tag added here is not added again until a later run, and only
 * if it is still missing. addAttendanceTag does not fire when the tag is
 * already on the contact.
 */
export async function runAttendanceBackstop(
  deps: BackstopDeps = {}
): Promise<AttendanceBackstopSummary> {
  /* c8 ignore start -- production defaults; tests inject */
  const client = deps.client ?? (await createSupabaseServiceClient());
  const now = deps.now ?? Date.now();
  const findTarget = deps.findTarget ?? findAttendanceTarget;
  const fetchReport = deps.fetchReport ?? fetchPastMeetingReport;
  const fetchParticipants = deps.fetchParticipants ?? fetchPastMeetingParticipants;
  const commit = deps.commit ?? commitZoomAttendance;
  const addTag = deps.addTag ?? addAttendanceTag;
  const warnScope = deps.warnScope ?? warnMissingParticipantScope;
  const logSystem = deps.logSystem ?? recordSystemLog;
  /* c8 ignore stop */

  const summary = emptySummary();
  const startFloor = new Date(now - LOOKBACK_MS - SCAN_PAD_MS).toISOString();
  // A meeting cannot be due until its shortest possible length plus the grace
  // has passed. In-progress and still-in-grace rows stay out of the scan.
  const startCeil = new Date(now - GRACE_MS - MIN_DURATION_MS).toISOString();
  const recheckBefore = new Date(now - RECHECK_MS).toISOString();

  const dueRows: DueRow[] = [];
  let offset = 0;
  let examined = 0;
  while (dueRows.length < BATCH && examined < MAX_EXAMINED) {
    let dueResult: QueryResult;
    try {
      dueResult = await readQuery(
        client
          .from("calendar_booking_dedupe")
          .select(DUE_COLUMNS)
          .not("zoom_meeting_id", "is", null)
          .not("event_id", "is", null)
          .is("cancelled_at", null)
          .is("attendance_status", null)
          .gte("start_at", startFloor)
          .lte("start_at", startCeil)
          // Quoted: "." and ":" in a timestamp split an or() filter.
          .or(
            `attendance_checked_at.is.null,attendance_checked_at.lte.${quoteFilterLiteral(recheckBefore)}`
          )
          // Unchecked rows first, newest start among them. A row checked
          // recently is already excluded, so a never-started meeting cannot
          // sit in front of one that has not been tried.
          .order("attendance_checked_at", { ascending: true, nullsFirst: true })
          .order("start_at", { ascending: false })
          .range(offset, offset + PAGE - 1)
      );
    } catch (err) {
      pushError(summary.errors, "due", errorText(err));
      if (dueRows.length === 0 && offset === 0) return summary;
      break;
    }
    if (dueResult.error) {
      pushError(summary.errors, "due", dueResult.error.message);
      if (dueRows.length === 0 && offset === 0) return summary;
      break;
    }
    const raw = Array.isArray(dueResult.data) ? dueResult.data : [];
    if (raw.length === 0) break;
    examined += raw.length;
    for (const item of raw) {
      const row = readDueRow(item);
      if (row && isDue(row.startAt, row.durationMin, now)) dueRows.push(row);
      if (dueRows.length >= BATCH) break;
    }
    if (raw.length < PAGE) break;
    offset += raw.length;
  }

  let repairResult: QueryResult = { data: [], error: null };
  try {
    repairResult = await readQuery(
      client
        .from("calendar_booking_dedupe")
        .select(REPAIR_COLUMNS)
        .is("cancelled_at", null)
        .eq("attendance_source", "zoom")
        .in("attendance_status", ["attended", "no_show"])
        .gte("attendance_updated_at", new Date(now - REPAIR_MS).toISOString())
        .limit(REPAIR_LIMIT)
    );
  } catch (err) {
    pushError(summary.errors, "repair", errorText(err));
  }
  if (repairResult.error) {
    pushError(summary.errors, "repair", repairResult.error.message);
    repairResult = { data: [], error: null };
  }

  const warned = new Set<string>();
  for (const row of dueRows) {
    summary.checked += 1;
    await considerDue(row, {
      now,
      client,
      findTarget,
      fetchReport,
      fetchParticipants,
      commit,
      addTag,
      warnScope,
      logSystem,
      warned,
      summary
    });
  }

  const repairRows = (Array.isArray(repairResult.data) ? repairResult.data : [])
    .map(readRepairRow)
    .filter((row): row is RepairRow => row !== null);
  for (const row of repairRows) {
    await repairTag(row.id, row.businessId, row.attendeeKey, row.status, client, addTag, summary);
  }

  return summary;
}

type ConsiderDeps = {
  now: number;
  client: SupabaseClient;
  findTarget: typeof findAttendanceTarget;
  fetchReport: typeof fetchPastMeetingReport;
  fetchParticipants: typeof fetchPastMeetingParticipants;
  commit: typeof commitZoomAttendance;
  addTag: typeof addAttendanceTag;
  warnScope: typeof warnMissingParticipantScope;
  logSystem: typeof recordSystemLog;
  warned: Set<string>;
  summary: AttendanceBackstopSummary;
};

async function markChecked(deps: ConsiderDeps, id: string): Promise<void> {
  try {
    const result = await deps.client
      .from("calendar_booking_dedupe")
      .update({ attendance_checked_at: new Date(deps.now).toISOString() })
      .eq("id", id)
      .is("cancelled_at", null)
      .is("attendance_status", null);
    if (result.error) pushError(deps.summary.errors, id, result.error.message);
  } catch (err) {
    pushError(deps.summary.errors, id, errorText(err));
  }
}

async function considerDue(row: DueRow, deps: ConsiderDeps): Promise<void> {
  const meetingId = numericMeetingId(row.zoomMeetingId);
  if (!meetingId) {
    deps.summary.skipped += 1;
    await markChecked(deps, row.id);
    return;
  }

  let target: AttendanceTarget;
  try {
    target = await deps.findTarget(row.businessId, meetingId, meetingId, row.startAt, deps.client);
  } catch (err) {
    pushError(deps.summary.errors, row.id, errorText(err));
    return;
  }
  if (target.kind === "no_booking" || target.kind === "manual_kept") {
    deps.summary.skipped += 1;
    if (target.kind === "no_booking") await markChecked(deps, row.id);
    return;
  }
  if (target.kind === "error") {
    pushError(deps.summary.errors, row.id, "attendance lookup failed");
    return;
  }
  if (target.kind === "duplicate") {
    await repairTag(
      row.id,
      row.businessId,
      target.row.attendeeKey,
      target.row.attendanceStatus,
      deps.client,
      deps.addTag,
      deps.summary
    );
    return;
  }

  let report: PastMeetingReport;
  try {
    report = await deps.fetchReport(row.businessId, meetingId);
  } catch (err) {
    pushError(deps.summary.errors, row.id, errorText(err));
    return;
  }
  if (!report.ok) {
    if (report.error === "never_started" || report.error === "scope_missing") {
      deps.summary.skipped += 1;
      await markChecked(deps, row.id);
      return;
    }
    if (report.error === "not_connected") {
      deps.summary.unavailable += 1;
      await markChecked(deps, row.id);
      return;
    }
    pushError(deps.summary.errors, row.id, report.error);
    return;
  }

  const startMs = Date.parse(row.startAt);
  if (!reportMatchesBooking(startMs, report.startTime)) {
    deps.summary.skipped += 1;
    await markChecked(deps, row.id);
    return;
  }

  let participants: Awaited<ReturnType<typeof fetchPastMeetingParticipants>>;
  try {
    participants = await deps.fetchParticipants(row.businessId, report.uuid);
  } catch (err) {
    pushError(deps.summary.errors, row.id, errorText(err));
    return;
  }
  if (!participants.ok) {
    if (participants.error === "scope_missing") {
      deps.summary.scopeMissing += 1;
      if (!deps.warned.has(row.businessId)) {
        deps.warned.add(row.businessId);
        try {
          await deps.warnScope(row.businessId, { source: "zoom-attendance-backstop" });
        } catch (err) {
          pushError(deps.summary.errors, row.id, errorText(err));
        }
      }
      await markChecked(deps, row.id);
      return;
    }
    if (participants.error === "not_connected") {
      deps.summary.unavailable += 1;
      await markChecked(deps, row.id);
      return;
    }
    if (participants.error === "not_ready") {
      deps.summary.skipped += 1;
      return;
    }
    pushError(deps.summary.errors, row.id, participants.error);
    return;
  }

  const decision = decideGuestAttendance(
    participants.participants,
    report.hostId,
    attendanceContactFromBooking(target.row)
  );
  if (decision === "not_ready") {
    deps.summary.skipped += 1;
    return;
  }

  let committed: "applied" | "manual_kept" | "retry";
  try {
    committed = await deps.commit(
      row.businessId,
      target.row,
      decision,
      report.uuid,
      deps.client
    );
  } catch (err) {
    pushError(deps.summary.errors, row.id, errorText(err));
    return;
  }
  if (committed === "retry") {
    pushError(deps.summary.errors, row.id, "attendance write needs another pass");
    return;
  }
  if (committed === "manual_kept") {
    await repairAfterRace(row, meetingId, report.uuid, deps);
    return;
  }

  if (decision === "attended") deps.summary.attended += 1;
  else if (decision === "no_show") deps.summary.noShow += 1;
  deps.summary.applied += 1;
  try {
    await deps.logSystem({
      businessId: row.businessId,
      source: "zoom-attendance-backstop",
      event: "zoom_attendance_applied",
      level: "info",
      message: `Booking attendance set to ${decision} from the Zoom backstop`,
      payload: { bookingId: row.id, meetingId, attendanceStatus: decision }
    });
  } catch (err) {
    pushError(deps.summary.errors, row.id, errorText(err));
  }
}

async function repairAfterRace(
  row: DueRow,
  meetingId: string,
  meetingUuid: string,
  deps: ConsiderDeps
): Promise<void> {
  let again: AttendanceTarget;
  try {
    again = await deps.findTarget(row.businessId, meetingId, meetingUuid, row.startAt, deps.client);
  } catch (err) {
    pushError(deps.summary.errors, row.id, errorText(err));
    return;
  }
  if (again.kind === "error") {
    pushError(deps.summary.errors, row.id, "attendance reread failed");
    return;
  }
  if (again.kind !== "duplicate" && again.kind !== "manual_kept") return;
  await repairTag(
    row.id,
    row.businessId,
    again.row.attendeeKey,
    again.row.attendanceStatus,
    deps.client,
    deps.addTag,
    deps.summary
  );
}

async function repairTag(
  bookingId: string,
  businessId: string,
  attendeeKey: string,
  status: AttendanceStatus | null,
  client: SupabaseClient,
  addTag: typeof addAttendanceTag,
  summary: AttendanceBackstopSummary
): Promise<void> {
  if (status !== "attended" && status !== "no_show") return;
  let tag: Awaited<ReturnType<typeof addAttendanceTag>>;
  try {
    tag = await addTag(businessId, attendeeKey, status, client);
  } catch (err) {
    pushError(summary.errors, bookingId, errorText(err));
    return;
  }
  if (tag === "tagged") summary.repaired += 1;
  else if (tag === "failed") pushError(summary.errors, bookingId, "tag failed");
}
