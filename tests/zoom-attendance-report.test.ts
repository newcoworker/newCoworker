import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPastMeetingReport } from "@/lib/zoom/attendance-report";
import { ZOOM_REQUEST_TIMEOUT_MS } from "@/lib/zoom/oauth";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/zoom/client", () => ({ getZoomAccessToken: vi.fn() }));

const BIZ = "11111111-1111-4111-8111-111111111111";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("fetchPastMeetingReport", () => {
  it("refuses a non-numeric id and a missing or broken token before calling Zoom", async () => {
    const fetchImpl = vi.fn();
    for (const meetingId of ["", "  ", "abc", "12a"]) {
      expect(
        await fetchPastMeetingReport(BIZ, meetingId, { getToken: async () => "t", fetchImpl })
      ).toEqual({ ok: false, error: "request_failed" });
    }
    expect(fetchImpl).not.toHaveBeenCalled();

    expect(
      await fetchPastMeetingReport(BIZ, "898155", { getToken: async () => null, fetchImpl })
    ).toEqual({ ok: false, error: "not_connected" });

    expect(
      await fetchPastMeetingReport(BIZ, "898155", {
        getToken: async () => {
          throw new Error("vault");
        },
        fetchImpl
      })
    ).toEqual({ ok: false, error: "request_failed" });
    expect(
      await fetchPastMeetingReport(BIZ, "898155", {
        getToken: async () => {
          throw "vault";
        },
        fetchImpl
      })
    ).toEqual({ ok: false, error: "request_failed" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reads uuid, host, and start from a past meeting", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        uuid: "uuid-1",
        host_id: "host-1",
        start_time: "2026-10-23T16:00:00Z"
      })
    );
    expect(
      await fetchPastMeetingReport(BIZ, "898 155", { getToken: async () => "tok", fetchImpl })
    ).toEqual({
      ok: true,
      uuid: "uuid-1",
      hostId: "host-1",
      startTime: "2026-10-23T16:00:00Z"
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.zoom.us/v2/past_meetings/898155",
      expect.objectContaining({
        headers: { Authorization: "Bearer tok", Accept: "application/json" }
      })
    );

    expect(
      await fetchPastMeetingReport(BIZ, "1", {
        getToken: async () => "tok",
        fetchImpl: async () => jsonResponse(200, { uuid: "u", host_id: 4, start_time: "" })
      })
    ).toEqual({ ok: true, uuid: "u", hostId: null, startTime: null });
  });

  it("treats a body without a uuid, or a non-json 200, as a failed request", async () => {
    expect(
      await fetchPastMeetingReport(BIZ, "1", {
        getToken: async () => "tok",
        fetchImpl: async () => jsonResponse(200, { topic: "Standup" })
      })
    ).toEqual({ ok: false, error: "request_failed" });
    expect(
      await fetchPastMeetingReport(BIZ, "1", {
        getToken: async () => "tok",
        fetchImpl: async () => new Response("not-json", { status: 200 })
      })
    ).toEqual({ ok: false, error: "request_failed" });
  });

  it("classifies scope, auth, never-started, and other failures", async () => {
    expect(
      await fetchPastMeetingReport(BIZ, "1", {
        getToken: async () => "tok",
        fetchImpl: async () => jsonResponse(400, { code: 4711, message: "no" })
      })
    ).toEqual({ ok: false, error: "scope_missing" });
    expect(
      await fetchPastMeetingReport(BIZ, "1", {
        getToken: async () => "tok",
        fetchImpl: async () => jsonResponse(401, { message: "missing scope" })
      })
    ).toEqual({ ok: false, error: "scope_missing" });
    expect(
      await fetchPastMeetingReport(BIZ, "1", {
        getToken: async () => "tok",
        fetchImpl: async () => jsonResponse(401, { message: "Invalid access token" })
      })
    ).toEqual({ ok: false, error: "not_connected" });
    expect(
      await fetchPastMeetingReport(BIZ, "1", {
        getToken: async () => "tok",
        fetchImpl: async () => new Response("nope", { status: 403 })
      })
    ).toEqual({ ok: false, error: "not_connected" });
    expect(
      await fetchPastMeetingReport(BIZ, "1", {
        getToken: async () => "tok",
        fetchImpl: async () => new Response("missing", { status: 404 })
      })
    ).toEqual({ ok: false, error: "never_started" });
    expect(
      await fetchPastMeetingReport(BIZ, "1", {
        getToken: async () => "tok",
        fetchImpl: async () => jsonResponse(400, { code: 3001, message: "Meeting does not exist" })
      })
    ).toEqual({ ok: false, error: "never_started" });
    expect(
      await fetchPastMeetingReport(BIZ, "1", {
        getToken: async () => "tok",
        fetchImpl: async () => jsonResponse(500, { message: "down" })
      })
    ).toEqual({ ok: false, error: "request_failed" });
  });

  it("fails when the request throws, including a string", async () => {
    expect(
      await fetchPastMeetingReport(BIZ, "1", {
        getToken: async () => "tok",
        fetchImpl: async () => {
          throw new Error("reset");
        }
      })
    ).toEqual({ ok: false, error: "request_failed" });
    expect(
      await fetchPastMeetingReport(BIZ, "1", {
        getToken: async () => "tok",
        fetchImpl: async () => {
          throw "reset";
        }
      })
    ).toEqual({ ok: false, error: "request_failed" });
  });

  it("aborts a hung read at the Zoom timeout", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        })
    );
    const pending = fetchPastMeetingReport(BIZ, "1", {
      getToken: async () => "tok",
      fetchImpl: fetchImpl as typeof fetch
    });
    await vi.advanceTimersByTimeAsync(ZOOM_REQUEST_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({ ok: false, error: "request_failed" });
  });
});
