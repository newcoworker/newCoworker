import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPastMeetingParticipants } from "@/lib/zoom/participants";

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

describe("fetchPastMeetingParticipants", () => {
  it("refuses an empty uuid and a missing or broken token before calling Zoom", async () => {
    const fetchImpl = vi.fn();
    expect(
      await fetchPastMeetingParticipants(BIZ, "  ", {
        getToken: async () => "t",
        fetchImpl
      })
    ).toEqual({ ok: false, error: "request_failed" });
    expect(fetchImpl).not.toHaveBeenCalled();

    expect(
      await fetchPastMeetingParticipants(BIZ, "uuid", {
        getToken: async () => null,
        fetchImpl
      })
    ).toEqual({ ok: false, error: "not_connected" });

    expect(
      await fetchPastMeetingParticipants(BIZ, "uuid", {
        getToken: async () => {
          throw new Error("vault");
        },
        fetchImpl
      })
    ).toEqual({ ok: false, error: "request_failed" });
    expect(
      await fetchPastMeetingParticipants(BIZ, "uuid", {
        getToken: async () => {
          throw "vault";
        },
        fetchImpl
      })
    ).toEqual({ ok: false, error: "request_failed" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("double-encodes a uuid that starts with a slash and reads duration from several shapes", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        participants: [
          { user_id: "h", name: "Host", duration: 10, status: "in_meeting" },
          { participant_user_id: "g", user_email: "a@b.co", duration: "180" },
          { name: "Neg", duration: -4 },
          { name: "BadNum", duration: Number.NaN, join_time: "2026-10-22T15:00:00Z", leave_time: "2026-10-22T15:03:00Z" },
          { name: "Text", duration: "nope", join_time: "2026-10-22T15:00:00Z", leave_time: "2026-10-22T14:00:00Z" },
          { name: "None" },
          null,
          "skip",
          []
        ]
      })
    );
    const result = await fetchPastMeetingParticipants(BIZ, "/abc//def", {
      getToken: async () => "tok",
      fetchImpl
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.participants.map((p) => p.durationSeconds)).toEqual([10, 180, 0, 180, 0, 0]);
    expect(result.participants[1]?.userId).toBe("g");
    expect(result.participants[1]?.email).toBe("a@b.co");
    const url = String((fetchImpl.mock.calls as unknown as Array<[string]>)[0]?.[0]);
    expect(url).toContain("/past_meetings/");
    expect(url).toContain(encodeURIComponent(encodeURIComponent("/abc//def")));
    expect(url).toContain("page_size=300");
    expect(url).not.toContain("next_page_token");
  });

  it("follows pages and stops at five", async () => {
    let page = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      page += 1;
      expect(url).toContain(page === 1 ? "page_size=300" : `next_page_token=p${page - 1}`);
      return jsonResponse(200, {
        participants: [{ id: `p${page}`, name: `N${page}`, duration: 1 }],
        next_page_token: page < 6 ? `p${page}` : ""
      });
    });
    const result = await fetchPastMeetingParticipants(BIZ, "plain-uuid", {
      getToken: async () => "tok",
      fetchImpl: fetchImpl as typeof fetch
    });
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    expect(result).toEqual({
      ok: true,
      participants: [1, 2, 3, 4, 5].map((n) => ({
        id: `p${n}`,
        userId: null,
        email: null,
        name: `N${n}`,
        durationSeconds: 1,
        status: null
      }))
    });
  });

  it("stops when the next token is blank and treats an empty report as not ready", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { participants: [{ name: "A", duration: 1 }], next_page_token: "  " })
    );
    const one = await fetchPastMeetingParticipants(BIZ, "u", {
      getToken: async () => "tok",
      fetchImpl
    });
    expect(one.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    expect(
      await fetchPastMeetingParticipants(BIZ, "u", {
        getToken: async () => "tok",
        fetchImpl: async () => jsonResponse(200, { participants: [] })
      })
    ).toEqual({ ok: false, error: "not_ready" });
    expect(
      await fetchPastMeetingParticipants(BIZ, "u", {
        getToken: async () => "tok",
        fetchImpl: async () => jsonResponse(200, {})
      })
    ).toEqual({ ok: false, error: "not_ready" });
    expect(
      await fetchPastMeetingParticipants(BIZ, "u", {
        getToken: async () => "tok",
        fetchImpl: async () => new Response("not-json", { status: 200 })
      })
    ).toEqual({ ok: false, error: "request_failed" });
  });

  it("classifies scope, auth, and not-ready failures, and keeps rows already collected", async () => {
    expect(
      await fetchPastMeetingParticipants(BIZ, "u", {
        getToken: async () => "tok",
        fetchImpl: async () => jsonResponse(400, { code: 4711, message: "no" })
      })
    ).toEqual({ ok: false, error: "scope_missing" });
    expect(
      await fetchPastMeetingParticipants(BIZ, "u", {
        getToken: async () => "tok",
        fetchImpl: async () => jsonResponse(401, { message: "missing scope" })
      })
    ).toEqual({ ok: false, error: "scope_missing" });
    expect(
      await fetchPastMeetingParticipants(BIZ, "u", {
        getToken: async () => "tok",
        fetchImpl: async () => jsonResponse(401, { message: "Invalid access token" })
      })
    ).toEqual({ ok: false, error: "not_connected" });
    expect(
      await fetchPastMeetingParticipants(BIZ, "u", {
        getToken: async () => "tok",
        fetchImpl: async () => new Response("nope", { status: 403 })
      })
    ).toEqual({ ok: false, error: "not_connected" });
    expect(
      await fetchPastMeetingParticipants(BIZ, "u", {
        getToken: async () => "tok",
        fetchImpl: async () => jsonResponse(404, { code: "x", message: 1 })
      })
    ).toEqual({ ok: false, error: "not_ready" });
    expect(
      await fetchPastMeetingParticipants(BIZ, "u", {
        getToken: async () => "tok",
        fetchImpl: async () => jsonResponse(400, { code: 3001, message: "Meeting does not exist" })
      })
    ).toEqual({ ok: false, error: "not_ready" });
    expect(
      await fetchPastMeetingParticipants(BIZ, "u", {
        getToken: async () => "tok",
        fetchImpl: async () => jsonResponse(500, { message: "down" })
      })
    ).toEqual({ ok: false, error: "request_failed" });

    let call = 0;
    const kept = await fetchPastMeetingParticipants(BIZ, "u", {
      getToken: async () => "tok",
      fetchImpl: async () => {
        call += 1;
        if (call === 1) {
          return jsonResponse(200, {
            participants: [{ name: "A", duration: 5 }],
            next_page_token: "more"
          });
        }
        return jsonResponse(500, { message: "down" });
      }
    });
    expect(kept.ok).toBe(true);
    if (kept.ok) expect(kept.participants).toHaveLength(1);

    keptJsonCalls = 0;
    const keptJson = await fetchPastMeetingParticipants(BIZ, "u", {
      getToken: async () => "tok",
      fetchImpl: async () => {
        if (keptJsonCalls === 0) {
          keptJsonCalls += 1;
          return jsonResponse(200, {
            participants: [{ name: "A", duration: 5 }],
            next_page_token: "more"
          });
        }
        return new Response("not-json", { status: 200 });
      }
    });
    expect(keptJson.ok).toBe(true);
  });

  it("keeps the first page when a later request throws, and fails when the first one throws", async () => {
    let call = 0;
    const kept = await fetchPastMeetingParticipants(BIZ, "u", {
      getToken: async () => "tok",
      fetchImpl: async () => {
        call += 1;
        if (call === 1) {
          return jsonResponse(200, {
            participants: [{ name: "A", duration: 5 }],
            next_page_token: "more"
          });
        }
        throw new Error("reset");
      }
    });
    expect(kept.ok).toBe(true);

    expect(
      await fetchPastMeetingParticipants(BIZ, "u", {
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
    const pending = fetchPastMeetingParticipants(BIZ, "u", {
      getToken: async () => "tok",
      fetchImpl: fetchImpl as typeof fetch
    });
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(pending).resolves.toEqual({ ok: false, error: "request_failed" });
  });
});

let keptJsonCalls = 0;
