/**
 * GET /past_meetings/{uuid}/participants.
 *
 * Scope: meeting:read:list_past_participants. Tokens minted before that
 * scope was added answer 400/401 with a scope error. Callers leave
 * attendance unmarked and warn the owner. They do not invent a tag.
 */
import { logger } from "@/lib/logger";
import { getZoomAccessToken } from "@/lib/zoom/client";
import { ZOOM_API_BASE_URL, ZOOM_REQUEST_TIMEOUT_MS } from "@/lib/zoom/oauth";
import { encodeZoomUuidPathSegment } from "@/lib/zoom/transcript";
import {
  zoomErrorIsMissingScope,
  type PastMeetingParticipant
} from "@/lib/bookings/attendance-core";

/** Pages to follow. A booking never needs more than this. */
const MAX_PARTICIPANT_PAGES = 5;
const PAGE_SIZE = 300;

export type PastParticipantsResult =
  | { ok: true; participants: PastMeetingParticipant[] }
  | {
      ok: false;
      error: "scope_missing" | "not_connected" | "not_ready" | "request_failed";
    };

type ParticipantDeps = {
  getToken?: (businessId: string) => Promise<string | null>;
  fetchImpl?: typeof fetch;
};

type ZoomErrorBody = { code: number | null; message: string | null };

async function readErrorBody(res: Response): Promise<ZoomErrorBody> {
  const json = (await res.json().catch(() => null)) as {
    code?: unknown;
    message?: unknown;
  } | null;
  const code = typeof json?.code === "number" ? json.code : null;
  const message = typeof json?.message === "string" ? json.message : null;
  return { code, message };
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Seconds in the meeting. Prefer Zoom's duration, else join/leave. */
function participantDurationSeconds(raw: Record<string, unknown>): number {
  const duration = raw.duration;
  if (typeof duration === "number" && Number.isFinite(duration)) return Math.max(0, duration);
  if (typeof duration === "string" && duration.trim().length > 0) {
    const parsed = Number(duration);
    if (Number.isFinite(parsed)) return Math.max(0, parsed);
  }
  const join = Date.parse(asString(raw.join_time) ?? "");
  const leave = Date.parse(asString(raw.leave_time) ?? "");
  if (Number.isFinite(join) && Number.isFinite(leave) && leave >= join) {
    return Math.round((leave - join) / 1000);
  }
  return 0;
}

function parsePastParticipant(raw: unknown): PastMeetingParticipant | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  return {
    id: asString(record.id),
    userId: asString(record.user_id) ?? asString(record.participant_user_id),
    email: asString(record.user_email),
    name: asString(record.name),
    durationSeconds: participantDurationSeconds(record),
    status: asString(record.status)
  };
}

async function timedFetch(
  fetchImpl: typeof fetch,
  url: string,
  token: string
): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ZOOM_REQUEST_TIMEOUT_MS);
  try {
    return await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: ac.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Participants of one past-meeting instance. Never throws.
 *
 * An empty 200 is `not_ready`: Zoom often has no rows in the first seconds
 * after meeting.ended, and an empty list is not evidence the guest skipped.
 */
export async function fetchPastMeetingParticipants(
  businessId: string,
  meetingUuid: string,
  deps: ParticipantDeps = {}
): Promise<PastParticipantsResult> {
  /* c8 ignore start -- production defaults; tests inject */
  const getToken = deps.getToken ?? getZoomAccessToken;
  const fetchImpl = deps.fetchImpl ?? fetch;
  /* c8 ignore stop */

  const uuid = meetingUuid.trim();
  if (!uuid) return { ok: false, error: "request_failed" };

  let token: string | null;
  try {
    token = await getToken(businessId);
  } catch (err) {
    logger.warn("zoom participants: token resolution failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { ok: false, error: "request_failed" };
  }
  if (!token) return { ok: false, error: "not_connected" };

  const participants: PastMeetingParticipant[] = [];
  let pageToken = "";
  for (let page = 0; page < MAX_PARTICIPANT_PAGES; page += 1) {
    const url = new URL(
      `${ZOOM_API_BASE_URL}/past_meetings/${encodeZoomUuidPathSegment(uuid)}/participants`
    );
    url.searchParams.set("page_size", String(PAGE_SIZE));
    if (pageToken) url.searchParams.set("next_page_token", pageToken);

    let res: Response;
    try {
      res = await timedFetch(fetchImpl, url.toString(), token);
    } catch (err) {
      logger.warn("zoom participants: request failed", {
        businessId,
        error: err instanceof Error ? err.message : String(err)
      });
      return participants.length > 0
        ? { ok: true, participants }
        : { ok: false, error: "request_failed" };
    }

    if (!res.ok) {
      const body = await readErrorBody(res);
      if (zoomErrorIsMissingScope(res.status, body)) {
        return { ok: false, error: "scope_missing" };
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, error: "not_connected" };
      }
      // 404 / 3001: the instance is not in the past-meeting report yet.
      if (res.status === 404 || body.code === 3001) {
        return { ok: false, error: "not_ready" };
      }
      logger.warn("zoom participants: lookup failed", {
        businessId,
        status: res.status,
        code: body.code
      });
      return participants.length > 0
        ? { ok: true, participants }
        : { ok: false, error: "request_failed" };
    }

    const json = (await res.json().catch(() => null)) as {
      participants?: unknown;
      next_page_token?: unknown;
    } | null;
    if (!json) {
      return participants.length > 0
        ? { ok: true, participants }
        : { ok: false, error: "request_failed" };
    }
    const rows = Array.isArray(json.participants) ? json.participants : [];
    for (const row of rows) {
      const parsed = parsePastParticipant(row);
      if (parsed) participants.push(parsed);
    }
    pageToken = asString(json.next_page_token) ?? "";
    if (!pageToken) break;
  }

  if (participants.length === 0) return { ok: false, error: "not_ready" };
  return { ok: true, participants };
}
