/**
 * Write booking attendance and the contact tag that goes with it.
 *
 * The Zoom meeting.ended path and the dashboard override share this. A tag
 * add goes through fireTagChangeEvents, the same diff the dashboard tag
 * editor uses, so a flow watching "No-show" or "Call Done" starts. Adding
 * a tag the contact already has fires nothing, which is what makes a
 * webhook retry safe.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { fireTagChangeEvents } from "@/lib/contacts/edit-events";
import { getCustomerMemory } from "@/lib/customer-memory/db";
import { normalizeContactTags } from "@/lib/customer-memory/types";
import { contactKeyFromAttendeeKey } from "@/lib/meetings/resolve-contact";
import { logger } from "@/lib/logger";
import { getNotifications, insertNotification } from "@/lib/db/notifications";
import { recordSystemLog } from "@/lib/db/system-logs";
import {
  parseAttendanceSource,
  parseAttendanceStatus,
  pickAttendanceBooking,
  tagForAttendance,
  ZOOM_ATTENDANCE_SCOPE_KIND,
  ZOOM_PAST_PARTICIPANT_SCOPE,
  zoomTokenLacksPastParticipantScope,
  type AttendanceBookingCandidate,
  type AttendanceSource,
  type AttendanceStatus
} from "@/lib/bookings/attendance-core";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const BOOKING_COLUMNS =
  "id, attendee_key, attendee_email, attendee_name, start_at, attendance_status, attendance_source, attendance_zoom_uuid";

/** One warning per business per day. Zoom retries must not fill the bell. */
const SCOPE_WARNING_WINDOW_MS = 24 * 60 * 60 * 1000;

const ZOOM_ATTENDANCE_SCOPE_SUMMARY =
  "Zoom needs permission to mark booking attendance. Reconnect Zoom on Integrations so past-meeting participants can be read. Until then, attendance stays unmarked.";

export type AttendanceTarget =
  | { kind: "no_booking" }
  | { kind: "manual_kept"; row: AttendanceBookingCandidate }
  | { kind: "duplicate"; row: AttendanceBookingCandidate }
  | { kind: "ready"; row: AttendanceBookingCandidate }
  | { kind: "error" };

type TagAttempt = "tagged" | "already" | "no_contact" | "cap" | "failed";

function optionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function rowFromDb(raw: Record<string, unknown>): AttendanceBookingCandidate | null {
  const id = typeof raw.id === "string" ? raw.id : "";
  const attendeeKey = typeof raw.attendee_key === "string" ? raw.attendee_key.trim() : "";
  const startAt = typeof raw.start_at === "string" ? raw.start_at : "";
  if (!id || !attendeeKey || attendeeKey === "anonymous" || !startAt) return null;
  return {
    id,
    attendeeKey,
    attendeeEmail: optionalText(raw.attendee_email),
    attendeeName: optionalText(raw.attendee_name),
    startAt,
    attendanceStatus: parseAttendanceStatus(raw.attendance_status),
    attendanceSource: parseAttendanceSource(raw.attendance_source),
    attendanceZoomUuid:
      typeof raw.attendance_zoom_uuid === "string" && raw.attendance_zoom_uuid.trim().length > 0
        ? raw.attendance_zoom_uuid.trim()
        : null
  };
}

async function clientOr(
  client: SupabaseClient | undefined
): Promise<SupabaseClient> {
  /* c8 ignore next -- production default; tests and the itest pass a client */
  return client ?? (await createSupabaseServiceClient());
}

/**
 * The confirmed booking a meeting.ended delivery should update.
 *
 * Manual overrides are reported without being writable. Any attendance
 * status already stored is terminal: the first writer wins, whether that
 * was the webhook or the backstop. The caller may still add the tag if
 * that write landed and the tag did not.
 */
export async function findAttendanceTarget(
  businessId: string,
  zoomMeetingId: string,
  meetingUuid: string,
  meetingStartIso: string | null,
  client?: SupabaseClient
): Promise<AttendanceTarget> {
  const meetingId = zoomMeetingId.trim();
  if (!meetingId) return { kind: "no_booking" };
  const db = await clientOr(client);
  const { data, error } = await db
    .from("calendar_booking_dedupe")
    .select(BOOKING_COLUMNS)
    .eq("business_id", businessId)
    .eq("zoom_meeting_id", meetingId)
    .not("event_id", "is", null)
    .is("cancelled_at", null);
  if (error) {
    logger.warn("booking attendance: ledger read failed", {
      businessId,
      error: error.message
    });
    return { kind: "error" };
  }
  const rows = ((data ?? []) as Record<string, unknown>[])
    .map(rowFromDb)
    .filter((row): row is AttendanceBookingCandidate => row !== null);
  const row = pickAttendanceBooking(rows, meetingStartIso);
  if (!row) return { kind: "no_booking" };
  if (row.attendanceSource === "manual") return { kind: "manual_kept", row };
  if (row.attendanceStatus !== null) return { kind: "duplicate", row };
  return { kind: "ready", row };
}

/**
 * Add the attendance tag if the contact does not already have it.
 *
 * `failed` is the only result a webhook should retry. The others are
 * terminal: there is nobody to tag, the tag is already there, or the
 * contact is at the tag cap.
 */
export async function addAttendanceTag(
  businessId: string,
  attendeeKey: string,
  status: AttendanceStatus,
  client?: SupabaseClient
): Promise<TagAttempt> {
  const tag = tagForAttendance(status);
  if (!tag) return "already";
  const contactKey = contactKeyFromAttendeeKey(attendeeKey);
  if (!contactKey) return "no_contact";
  const db = await clientOr(client);
  let contact: Awaited<ReturnType<typeof getCustomerMemory>>;
  try {
    contact = await getCustomerMemory(businessId, contactKey, db);
  } catch (err) {
    logger.warn("booking attendance: contact read failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return "failed";
  }
  if (!contact) return "no_contact";
  const previous = contact.tags ?? [];
  if (previous.some((existing) => existing.toLowerCase() === tag.toLowerCase())) {
    return "already";
  }
  const next = normalizeContactTags([...previous, tag]);
  if (!next.some((existing) => existing.toLowerCase() === tag.toLowerCase())) {
    logger.warn("booking attendance: tag cap reached, attendance saved without a tag", {
      businessId,
      contact: contact.customer_e164
    });
    return "cap";
  }
  const { data, error } = await db
    .from("contacts")
    .update({ tags: next, updated_at: new Date().toISOString() })
    .eq("business_id", businessId)
    .eq("customer_e164", contact.customer_e164)
    .select("customer_e164");
  if (error) {
    logger.warn("booking attendance: tag write failed", {
      businessId,
      error: error.message
    });
    return "failed";
  }
  if (!Array.isArray(data) || data.length === 0) {
    logger.warn("booking attendance: tag write matched no contact", { businessId });
    return "failed";
  }
  await fireTagChangeEvents(businessId, {
    canonicalE164: contact.customer_e164,
    aliasE164s: contact.alias_e164s ?? [],
    previousTags: previous,
    nextTags: next
  });
  return "tagged";
}

type CommitResult = "applied" | "manual_kept" | "retry";

/**
 * Stamp attendance from Zoom. Refuses to overwrite a manual value that
 * landed between the read and the write. Returns retry when the write
 * itself failed, so Zoom redelivers.
 */
export async function commitZoomAttendance(
  businessId: string,
  row: AttendanceBookingCandidate,
  decision: AttendanceStatus,
  meetingUuid: string,
  client?: SupabaseClient
): Promise<CommitResult> {
  const db = await clientOr(client);
  const { data, error } = await db
    .from("calendar_booking_dedupe")
    .update({
      attendance_status: decision,
      attendance_source: "zoom" satisfies AttendanceSource,
      attendance_zoom_uuid: meetingUuid,
      attendance_updated_at: new Date().toISOString()
    })
    .eq("id", row.id)
    .eq("business_id", businessId)
    .is("cancelled_at", null)
    .or("attendance_source.is.null,attendance_source.eq.zoom")
    .is("attendance_status", null)
    .select("id");
  if (error) {
    logger.warn("booking attendance: status write failed", {
      businessId,
      error: error.message
    });
    return "retry";
  }
  if (!Array.isArray(data) || data.length === 0) return "manual_kept";
  if (decision === "attended" || decision === "no_show") {
    const tag = await addAttendanceTag(businessId, row.attendeeKey, decision, db);
    if (tag === "failed") return "retry";
  }
  return "applied";
}

type ManualAttendanceResult = { ok: true } | { ok: false; reason: "not_found" };

/** Owner override. Sticks: later meeting.ended deliveries will not replace it. */
export async function setBookingAttendanceManual(
  businessId: string,
  bookingId: string,
  status: AttendanceStatus,
  client?: SupabaseClient
): Promise<ManualAttendanceResult> {
  const db = await clientOr(client);
  const { data, error } = await db
    .from("calendar_booking_dedupe")
    .update({
      attendance_status: status,
      attendance_source: "manual" satisfies AttendanceSource,
      attendance_updated_at: new Date().toISOString()
    })
    .eq("id", bookingId)
    .eq("business_id", businessId)
    // A cancelled booking is not actionable: attendance cannot be marked.
    .is("cancelled_at", null)
    .select("id, attendee_key");
  if (error) throw new Error(`setBookingAttendanceManual: ${error.message}`);
  const rows = (data ?? []) as Array<{ id?: string; attendee_key?: string }>;
  const row = rows[0];
  if (!row?.id) return { ok: false, reason: "not_found" };
  const attendeeKey = typeof row.attendee_key === "string" ? row.attendee_key : "";
  if (attendeeKey && (status === "attended" || status === "no_show")) {
    await addAttendanceTag(businessId, attendeeKey, status, db);
  }
  return { ok: true };
}

type ScopeWarningDeps = {
  logSystem?: typeof recordSystemLog;
  listNotifications?: typeof getNotifications;
  insertNotification?: typeof insertNotification;
  now?: number;
  /** system_logs source. The webhook, the cron, and a token refresh differ. */
  source?: string;
};

/**
 * Log the missing scope and, at most once a day, put a dashboard warning
 * where the owner will see it. Never tags anyone.
 */
export async function warnMissingParticipantScope(
  businessId: string,
  deps: ScopeWarningDeps = {}
): Promise<void> {
  /* c8 ignore start -- production defaults; tests inject */
  const logSystem = deps.logSystem ?? recordSystemLog;
  const listNotifications = deps.listNotifications ?? getNotifications;
  const insert = deps.insertNotification ?? insertNotification;
  /* c8 ignore stop */
  const now = deps.now ?? Date.now();
  const source = deps.source ?? "zoom-webhook";

  let recent = false;
  try {
    const rows = await listNotifications(businessId, { limit: 50 });
    recent = rows.some((row) => {
      if (row.kind !== ZOOM_ATTENDANCE_SCOPE_KIND) return false;
      const at = Date.parse(row.created_at);
      return Number.isFinite(at) && now - at < SCOPE_WARNING_WINDOW_MS;
    });
  } catch (err) {
    logger.warn("booking attendance: scope-warning lookup failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  // A ten-minute cron must not write a system_logs row on every pass.
  if (recent) return;

  await logSystem({
    businessId,
    source,
    event: "zoom_attendance_scope_missing",
    level: "warn",
    message:
      "Zoom refused the past-participant read (missing meeting:read:list_past_participants). Attendance was not marked. Reconnect Zoom after the scope is added.",
    payload: { scope: ZOOM_PAST_PARTICIPANT_SCOPE }
  });

  try {
    await insert({
      id: crypto.randomUUID(),
      business_id: businessId,
      delivery_channel: "dashboard",
      status: "sent",
      kind: ZOOM_ATTENDANCE_SCOPE_KIND,
      summary: ZOOM_ATTENDANCE_SCOPE_SUMMARY,
      payload: { scope: ZOOM_PAST_PARTICIPANT_SCOPE }
    });
  } catch (err) {
    logger.warn("booking attendance: scope warning notification failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * Warn when a freshly issued Zoom token lists scopes and lacks the
 * past-participant read. No-ops when the scope string is absent: a refresh
 * that omits the field is not proof the grant is missing it.
 */
export async function noteZoomTokenScopes(
  businessId: string,
  scope: string | null | undefined,
  deps: ScopeWarningDeps = {}
): Promise<void> {
  if (!zoomTokenLacksPastParticipantScope(scope)) return;
  await warnMissingParticipantScope(businessId, { ...deps, source: "zoom-connection" });
}
