/**
 * GET /past_meetings/{meetingId}.
 *
 * Scope: meeting:read:past_meeting, already granted for transcripts.
 * A 3001 or 404 means Zoom has no past instance, which is what a meeting
 * the host never started looks like. Callers leave that booking unmarked.
 * This is not the participant list: a scope error here is a different
 * permission and must not raise the participant-scope warning.
 */
import { logger } from "@/lib/logger";
import { getZoomAccessToken } from "@/lib/zoom/client";
import { ZOOM_API_BASE_URL, ZOOM_REQUEST_TIMEOUT_MS } from "@/lib/zoom/oauth";
import { zoomErrorIsMissingScope } from "@/lib/bookings/attendance-core";

export type PastMeetingReport =
  | { ok: true; uuid: string; hostId: string | null; startTime: string | null }
  | {
      ok: false;
      error: "scope_missing" | "not_connected" | "never_started" | "request_failed";
    };

type ReportDeps = {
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

function numericMeetingId(meetingId: string): string | null {
  const compact = meetingId.replace(/\s+/g, "");
  return /^[0-9]+$/.test(compact) ? compact : null;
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

/** One past-meeting report. Never throws. */
export async function fetchPastMeetingReport(
  businessId: string,
  meetingId: string,
  deps: ReportDeps = {}
): Promise<PastMeetingReport> {
  /* c8 ignore start -- production defaults; tests inject */
  const getToken = deps.getToken ?? getZoomAccessToken;
  const fetchImpl = deps.fetchImpl ?? fetch;
  /* c8 ignore stop */

  const id = numericMeetingId(meetingId);
  if (!id) return { ok: false, error: "request_failed" };

  let token: string | null;
  try {
    token = await getToken(businessId);
  } catch (err) {
    logger.warn("zoom past meeting: token resolution failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { ok: false, error: "request_failed" };
  }
  if (!token) return { ok: false, error: "not_connected" };

  const url = `${ZOOM_API_BASE_URL}/past_meetings/${encodeURIComponent(id)}`;
  let res: Response;
  try {
    res = await timedFetch(fetchImpl, url, token);
  } catch (err) {
    logger.warn("zoom past meeting: request failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { ok: false, error: "request_failed" };
  }

  if (!res.ok) {
    const body = await readErrorBody(res);
    if (zoomErrorIsMissingScope(res.status, body)) return { ok: false, error: "scope_missing" };
    if (res.status === 404 || body.code === 3001) return { ok: false, error: "never_started" };
    if (res.status === 401 || res.status === 403) return { ok: false, error: "not_connected" };
    logger.warn("zoom past meeting: lookup failed", {
      businessId,
      status: res.status,
      code: body.code
    });
    return { ok: false, error: "request_failed" };
  }

  const json = (await res.json().catch(() => null)) as {
    uuid?: unknown;
    host_id?: unknown;
    start_time?: unknown;
  } | null;
  if (!json) return { ok: false, error: "request_failed" };
  const uuid = asString(json.uuid);
  if (!uuid) return { ok: false, error: "request_failed" };
  return {
    ok: true,
    uuid,
    hostId: asString(json.host_id),
    startTime: asString(json.start_time)
  };
}
