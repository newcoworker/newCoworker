import { describe, expect, it } from "vitest";
import en from "../messages/en.json";
import { GATEWAY_TIMEOUT_ERROR_CODE } from "../src/lib/client/api-envelope";
import {
  LATE_REPLY_ABSENT_CONFIRM_MS,
  LATE_REPLY_CHECK_AGAIN_LABEL,
  LATE_REPLY_PENDING_MESSAGE,
  LATE_REPLY_POLL_INTERVAL_MS,
  LATE_REPLY_POLL_TIMEOUT_MS,
  isChatGatewayTimeout,
  loadLateReplySnapshot,
  pollForLateAssistantReply,
  type LateReplyLoadResult,
  type LateReplyMessage
} from "../src/lib/client/chat-late-reply";

const LATE_REPLY_TIMEOUT_MESSAGE = "Your message was saved. The reply has not come back yet.";
const LATE_REPLY_NOT_SAVED_MESSAGE =
  "That message did not reach your coworker. Please try again.";

/**
 * Gateway timeouts on POST /api/dashboard/chat (Cloudflare 524 after ~100s,
 * Oct 8 2026, BA Fitness). The route saves the user message before the long
 * inline turn, then the gateway returns an HTML 5xx. The client used to drop
 * the bubble and put the text back in the composer, so the owner re-sent and
 * created a second overlapping turn. These tests pin the opposite: keep the
 * turn, watch for the late assistant row, and only hand the text back when a
 * successful read proves it was never saved.
 */

function msg(
  id: number | string,
  role: LateReplyMessage["role"],
  content: string
): LateReplyMessage {
  return { id, role, content, createdAt: "2026-10-08T12:00:00.000Z" };
}

function clock(start = 1_000) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    }
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

describe("isChatGatewayTimeout", () => {
  it("is true only for a 5xx whose envelope code is the synthesized gateway timeout", () => {
    expect(isChatGatewayTimeout(524, GATEWAY_TIMEOUT_ERROR_CODE)).toBe(true);
    expect(isChatGatewayTimeout(502, GATEWAY_TIMEOUT_ERROR_CODE)).toBe(true);
    expect(isChatGatewayTimeout(500, GATEWAY_TIMEOUT_ERROR_CODE)).toBe(true);
  });

  it("is false for a JSON 5xx from our own route, and for any 4xx", () => {
    // A parsed JSON 500 is an explicit route failure. It is not the HTML
    // gateway page, so the composer-restore path stays correct.
    expect(isChatGatewayTimeout(500, "INTERNAL_SERVER_ERROR")).toBe(false);
    expect(isChatGatewayTimeout(429, GATEWAY_TIMEOUT_ERROR_CODE)).toBe(false);
    expect(isChatGatewayTimeout(409, "CONFLICT")).toBe(false);
  });
});

describe("pollForLateAssistantReply", () => {
  const sent = "Please change the follow-up cadence";

  async function poll(opts: {
    loads: LateReplyLoadResult[];
    baselineIds?: string[];
    excludedThreadId?: string | null;
    timeoutMs?: number;
    absentConfirmMs?: number;
    intervalMs?: number;
    signal?: AbortSignal;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    now?: () => number;
    onProgress?: (progress: { threadId: string; messages: LateReplyMessage[] }) => void;
  }) {
    const time = clock();
    let i = 0;
    return pollForLateAssistantReply({
      sentText: sent,
      baselineIds: new Set(opts.baselineIds ?? []),
      excludedThreadId: opts.excludedThreadId ?? null,
      signal: opts.signal ?? new AbortController().signal,
      load: async () => {
        const next = opts.loads[Math.min(i, opts.loads.length - 1)];
        i += 1;
        return next;
      },
      sleep: opts.sleep ?? time.sleep,
      now: opts.now ?? time.now,
      intervalMs: opts.intervalMs ?? 1_000,
      timeoutMs: opts.timeoutMs ?? 10_000,
      absentConfirmMs: opts.absentConfirmMs ?? 3_000,
      onProgress: opts.onProgress
    });
  }

  it("renders the late assistant reply and does not ask the composer to restore", async () => {
    const progress: string[] = [];
    const result = await poll({
      loads: [
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [msg(1, "user", sent), msg(2, "assistant", "Done, the cadence is updated.")]
        }
      ],
      onProgress: (p) => progress.push(p.messages.map((m) => m.role).join(","))
    });
    expect(result).toMatchObject({
      status: "reply",
      threadId: "thread-1",
      restoreInput: false
    });
    if (result.status !== "reply") return;
    expect(result.messages.map((m) => m.content)).toEqual([
      sent,
      "Done, the cadence is updated."
    ]);
    // The canonical list, including the reply, is what the shell renders.
    expect(progress).toEqual(["user,assistant"]);
  });

  it("keeps waiting while only the saved user message is visible, then renders the reply", async () => {
    const progress: number[] = [];
    const result = await poll({
      loads: [
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [msg(1, "user", sent)]
        },
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [msg(1, "user", sent)]
        },
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [msg(1, "user", sent), msg(9, "system", "note"), msg(2, "assistant", "Applied.")]
        }
      ],
      onProgress: () => progress.push(1)
    });
    expect(result.status).toBe("reply");
    // First sight of the saved user row announces once; later polls stay quiet.
    expect(progress).toEqual([1]);
  });

  it("does not treat a broken attachment marker or a different attachment body as this send", async () => {
    const result = await poll({
      absentConfirmMs: 0,
      loads: [
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [
            msg(1, "system", sent),
            msg(2, "user", "[Attached: no-closer"),
            msg(3, "user", "[Attached: other.pdf] a different sentence")
          ]
        }
      ]
    });
    expect(result.status).toBe("not-saved");
    expect(result.restoreInput).toBe(true);
  });

  it("matches the attachment marker the server stores in front of the owner text", async () => {
    const result = await poll({
      loads: [
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [
            msg(4, "user", "[Attached: price-list.pdf] Please change the follow-up cadence"),
            msg(5, "assistant", "I read the price list.")
          ]
        }
      ]
    });
    expect(result.status).toBe("reply");
    expect(result.restoreInput).toBe(false);
  });

  it("does not treat a user message that was already on screen as this send", async () => {
    const result = await poll({
      baselineIds: ["1"],
      absentConfirmMs: 0,
      loads: [
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [msg(1, "user", sent), msg(2, "assistant", "already there")]
        }
      ]
    });
    expect(result).toMatchObject({ status: "not-saved", restoreInput: true });
  });

  it("ignores an older identical user message that was already on screen", async () => {
    const result = await poll({
      baselineIds: ["1", "2"],
      loads: [
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [
            msg(1, "user", sent),
            msg(2, "assistant", "Older reply"),
            msg(3, "user", sent),
            msg(4, "assistant", "New reply")
          ]
        }
      ]
    });
    expect(result.status).toBe("reply");
    if (result.status !== "reply") return;
    expect(result.messages[result.messages.length - 1].content).toBe("New reply");
  });

  it("does not treat an assistant reply that follows a later user message as ours", async () => {
    const result = await poll({
      timeoutMs: 1_000,
      intervalMs: 1_000,
      absentConfirmMs: 60_000,
      loads: [
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [
            msg(3, "user", sent),
            msg(4, "user", "a different follow-up"),
            msg(5, "assistant", "That was for the other message.")
          ]
        }
      ]
    });
    expect(result).toMatchObject({
      status: "timeout",
      restoreInput: false,
      canCheckAgain: true,
      error: LATE_REPLY_TIMEOUT_MESSAGE,
      threadId: "thread-1"
    });
  });

  it("hands off to the in-flight job when that job is for this user message", async () => {
    const result = await poll({
      loads: [
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: { id: "job-9", userMessageId: 3 },
          messages: [msg(3, "user", sent)]
        }
      ]
    });
    expect(result).toMatchObject({
      status: "pending-job",
      jobId: "job-9",
      threadId: "thread-1",
      restoreInput: false
    });
  });

  it("ignores a pending job for a different user message and still waits for our reply", async () => {
    const result = await poll({
      loads: [
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: { id: "old-job", userMessageId: 1 },
          messages: [msg(1, "user", "earlier"), msg(3, "user", sent)]
        },
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: { id: "old-job", userMessageId: 1 },
          messages: [
            msg(1, "user", "earlier"),
            msg(2, "assistant", "old"),
            msg(3, "user", sent),
            msg(4, "assistant", "ours")
          ]
        }
      ]
    });
    expect(result.status).toBe("reply");
  });

  it("does not adopt the previous active thread while a fresh send is minting a new one", async () => {
    const result = await poll({
      excludedThreadId: "old-thread",
      loads: [
        {
          ok: true,
          threadId: "old-thread",
          pendingJob: null,
          messages: [msg(1, "user", sent), msg(2, "assistant", "stale reply")]
        },
        {
          ok: true,
          threadId: "new-thread",
          pendingJob: null,
          messages: [msg(10, "user", sent), msg(11, "assistant", "fresh reply")]
        }
      ]
    });
    expect(result).toMatchObject({ status: "reply", threadId: "new-thread", restoreInput: false });
  });

  it("counts repeated reads of the previous active thread as the fresh send never being saved", async () => {
    let calls = 0;
    const time = clock();
    const result = await pollForLateAssistantReply({
      sentText: sent,
      baselineIds: new Set(),
      excludedThreadId: "old-thread",
      signal: new AbortController().signal,
      load: async () => {
        calls += 1;
        return {
          ok: true,
          threadId: "old-thread",
          pendingJob: null,
          messages: [msg(1, "user", sent), msg(2, "assistant", "stale reply")]
        };
      },
      sleep: time.sleep,
      now: time.now,
      intervalMs: 1_000,
      timeoutMs: 60_000,
      absentConfirmMs: 2_000
    });
    expect(result).toEqual({
      status: "not-saved",
      error: LATE_REPLY_NOT_SAVED_MESSAGE,
      restoreInput: true
    });
    // Reads at t=1000, 2000, and 3000. The third is 2000ms after the first
    // excluded snapshot, which is the confirm window. A timeout would have
    // kept polling until 60s and left the composer empty.
    expect(calls).toBe(3);
  });

  it("counts a thread that does not exist yet as not saved", async () => {
    const result = await poll({
      excludedThreadId: "old-thread",
      absentConfirmMs: 2_000,
      intervalMs: 1_000,
      loads: [
        {
          ok: true,
          threadId: "old-thread",
          pendingJob: null,
          messages: [msg(1, "user", sent), msg(2, "assistant", "stale")]
        },
        { ok: true, threadId: null, pendingJob: null, messages: [] },
        { ok: true, threadId: null, pendingJob: null, messages: [] },
        { ok: true, threadId: null, pendingJob: null, messages: [] }
      ]
    });
    expect(result).toEqual({
      status: "not-saved",
      error: LATE_REPLY_NOT_SAVED_MESSAGE,
      restoreInput: true
    });
  });

  it("returns not-saved only after successful reads miss the user message for the confirm window", async () => {
    const result = await poll({
      absentConfirmMs: 2_000,
      intervalMs: 1_000,
      loads: [
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [msg(1, "user", "something else")]
        },
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [msg(1, "user", "something else")]
        },
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [msg(1, "user", "something else")]
        }
      ]
    });
    expect(result.restoreInput).toBe(true);
    expect(result.status).toBe("not-saved");
  });

  it("does not treat a failed read as proof the message is missing", async () => {
    let calls = 0;
    const time = clock();
    const result = await pollForLateAssistantReply({
      sentText: sent,
      baselineIds: new Set(),
      excludedThreadId: null,
      signal: new AbortController().signal,
      load: async () => {
        calls += 1;
        if (calls === 1) throw new Error("network");
        return {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [msg(3, "user", sent), msg(4, "assistant", "back")]
        };
      },
      sleep: time.sleep,
      now: time.now,
      intervalMs: 1_000,
      timeoutMs: 10_000,
      // Zero would not-save on the first SUCCESSFUL absence. The thrown
      // read must not count, so the next successful read can still resolve.
      absentConfirmMs: 0
    });
    expect(result.status).toBe("reply");
  });

  it("times out with the saved messages when the reply never arrives, and does not restore the composer", async () => {
    const result = await poll({
      timeoutMs: 1_500,
      intervalMs: 1_000,
      absentConfirmMs: 60_000,
      loads: [
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [msg(3, "user", sent)]
        }
      ]
    });
    expect(result).toMatchObject({
      status: "timeout",
      threadId: "thread-1",
      restoreInput: false,
      canCheckAgain: true,
      error: LATE_REPLY_TIMEOUT_MESSAGE
    });
    if (result.status !== "timeout") return;
    expect(result.messages?.[0].content).toBe(sent);
  });

  it("times out without messages when every read fails, still without restoring the composer", async () => {
    const result = await poll({
      timeoutMs: 1_000,
      intervalMs: 1_000,
      loads: [{ ok: false }]
    });
    expect(result).toMatchObject({
      status: "timeout",
      threadId: null,
      messages: null,
      restoreInput: false,
      canCheckAgain: true
    });
  });

  it("stops when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await poll({
      signal: controller.signal,
      loads: [{ ok: false }]
    });
    expect(result).toEqual({ status: "aborted", restoreInput: false });
  });

  it("stops when a load throws after the signal aborts", async () => {
    const controller = new AbortController();
    const result = await pollForLateAssistantReply({
      sentText: sent,
      baselineIds: new Set(),
      excludedThreadId: null,
      signal: controller.signal,
      load: async () => {
        controller.abort();
        throw new Error("aborted");
      },
      sleep: async () => undefined,
      now: () => 0,
      intervalMs: 1_000,
      timeoutMs: 10_000,
      absentConfirmMs: 10_000
    });
    expect(result).toEqual({ status: "aborted", restoreInput: false });
  });

  it("stops when the signal aborts during the load", async () => {
    const controller = new AbortController();
    const result = await pollForLateAssistantReply({
      sentText: sent,
      baselineIds: new Set(),
      excludedThreadId: null,
      signal: controller.signal,
      load: async () => {
        controller.abort();
        return { ok: false };
      },
      sleep: async () => undefined,
      now: () => 0,
      intervalMs: 1_000,
      timeoutMs: 10_000,
      absentConfirmMs: 10_000
    });
    expect(result.status).toBe("aborted");
    expect(result.restoreInput).toBe(false);
  });

  it("stops when the signal aborts during the wait between polls", async () => {
    const controller = new AbortController();
    const result = await poll({
      signal: controller.signal,
      timeoutMs: 10_000,
      absentConfirmMs: 60_000,
      loads: [
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [msg(3, "user", sent)]
        }
      ],
      sleep: async () => {
        controller.abort();
      }
    });
    expect(result).toEqual({ status: "aborted", restoreInput: false });
  });

  it("omitting the progress callback still returns the reply", async () => {
    const result = await poll({
      loads: [
        {
          ok: true,
          threadId: "thread-1",
          pendingJob: null,
          messages: [msg(3, "user", sent), msg(4, "assistant", "ok")]
        }
      ]
    });
    expect(result.status).toBe("reply");
  });
});

describe("loadLateReplySnapshot", () => {
  const businessId = "d2d421a8-47ef-4a1d-b8af-7e86a02a95f1";
  const signal = new AbortController().signal;

  function fetchMock(
    handler: (url: string, init?: RequestInit) => Response | Promise<Response> | Error | string
  ) {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      const result = await handler(url, init);
      if (result instanceof Error || typeof result === "string") throw result;
      return result;
    }) as typeof fetch;
    return { fetchImpl, urls };
  }

  it("reads a known thread and the in-flight job when that job belongs to the thread", async () => {
    const { fetchImpl, urls } = fetchMock((url) => {
      if (url.includes("/messages")) {
        return jsonResponse({
          ok: true,
          data: {
            threadId: "thread-1",
            messages: [msg(3, "user", "hello")]
          }
        });
      }
      if (url.includes("/jobs/")) {
        return jsonResponse({
          ok: true,
          data: { id: "job-9", threadId: "thread-1", userMessageId: 3, status: "processing" }
        });
      }
      return jsonResponse({
        ok: true,
        data: {
          threadId: "thread-1",
          messages: [],
          pendingJob: { id: "job-9", threadId: "thread-1" }
        }
      });
    });
    const snap = await loadLateReplySnapshot({
      businessId,
      threadId: "thread-1",
      signal,
      fetchImpl
    });
    expect(snap).toEqual({
      ok: true,
      threadId: "thread-1",
      messages: [msg(3, "user", "hello")],
      pendingJob: { id: "job-9", userMessageId: 3 }
    });
    expect(urls.some((u) => u.includes("/threads/thread-1/messages"))).toBe(true);
    expect(urls.some((u) => u.includes(`/jobs/job-9?businessId=${businessId}`))).toBe(true);
  });

  it("returns the thread even when the active-thread read fails, with no pending job", async () => {
    const { fetchImpl } = fetchMock((url, init) => {
      if (url.includes("/messages")) {
        expect(init?.cache).toBe("no-store");
        expect(init?.signal).toBe(signal);
        return jsonResponse({
          ok: true,
          data: { threadId: "thread-1", messages: [msg(3, "user", "hello")] }
        });
      }
      // A non-Error throw still must not drop the messages we already read.
      return "active down";
    });
    const snap = await loadLateReplySnapshot({
      businessId,
      threadId: "thread-1",
      signal,
      fetchImpl
    });
    expect(snap).toEqual({
      ok: true,
      threadId: "thread-1",
      messages: [msg(3, "user", "hello")],
      pendingJob: null
    });
  });

  it("skips the job read when the active thread reports no pending job", async () => {
    const { fetchImpl, urls } = fetchMock((url) => {
      if (url.includes("/messages")) {
        return jsonResponse({
          ok: true,
          data: { threadId: "thread-1", messages: [msg(3, "user", "hello")] }
        });
      }
      return jsonResponse({
        ok: false,
        error: { code: "INTERNAL_SERVER_ERROR", message: "nope" }
      }, 500);
    });
    const snap = await loadLateReplySnapshot({
      businessId,
      threadId: "thread-1",
      signal,
      fetchImpl
    });
    expect(snap).toEqual({
      ok: true,
      threadId: "thread-1",
      messages: [msg(3, "user", "hello")],
      pendingJob: null
    });
    expect(urls.some((u) => u.includes("/jobs/"))).toBe(false);
  });

  it("skips the job read when the active thread's pending job is for a different thread", async () => {
    const { fetchImpl, urls } = fetchMock((url) => {
      if (url.includes("/messages")) {
        return jsonResponse({
          ok: true,
          data: { threadId: "thread-1", messages: [] }
        });
      }
      return jsonResponse({
        ok: true,
        data: {
          threadId: "other",
          messages: [],
          pendingJob: { id: "job-other", threadId: "other" }
        }
      });
    });
    const snap = await loadLateReplySnapshot({
      businessId,
      threadId: "thread-1",
      signal,
      fetchImpl
    });
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    expect(snap.pendingJob).toBeNull();
    expect(urls.some((u) => u.includes("/jobs/"))).toBe(false);
  });

  it("returns not ok when the thread read itself fails", async () => {
    const { fetchImpl } = fetchMock(() =>
      jsonResponse({ ok: false, error: { code: "NOT_FOUND", message: "missing" } }, 404)
    );
    const snap = await loadLateReplySnapshot({
      businessId,
      threadId: "thread-1",
      signal,
      fetchImpl
    });
    expect(snap).toEqual({ ok: false });
  });

  it("returns not ok when the active read for a known thread is aborted", async () => {
    const { fetchImpl } = fetchMock((url) => {
      if (url.includes("/messages")) {
        return jsonResponse({
          ok: true,
          data: { threadId: "thread-1", messages: [] }
        });
      }
      const err = new Error("aborted");
      err.name = "AbortError";
      return err;
    });
    const snap = await loadLateReplySnapshot({
      businessId,
      threadId: "thread-1",
      signal,
      fetchImpl
    });
    expect(snap).toEqual({ ok: false });
  });

  it("returns not ok when the thread read throws", async () => {
    const { fetchImpl } = fetchMock(() => new Error("socket"));
    const snap = await loadLateReplySnapshot({
      businessId,
      threadId: "thread-1",
      signal,
      fetchImpl
    });
    expect(snap).toEqual({ ok: false });
  });

  it("reads the active thread when no thread id is known yet", async () => {
    const { fetchImpl, urls } = fetchMock((url) => {
      if (url.includes("/jobs/")) {
        return jsonResponse({
          ok: true,
          data: { id: "job-2", threadId: "new-thread", userMessageId: 8, status: "queued" }
        });
      }
      return jsonResponse({
        ok: true,
        data: {
          threadId: "new-thread",
          messages: [msg(8, "user", "hello")],
          pendingJob: { id: "job-2", threadId: "new-thread" }
        }
      });
    });
    const snap = await loadLateReplySnapshot({
      businessId,
      threadId: null,
      signal,
      fetchImpl
    });
    expect(snap).toEqual({
      ok: true,
      threadId: "new-thread",
      messages: [msg(8, "user", "hello")],
      pendingJob: { id: "job-2", userMessageId: 8 }
    });
    expect(urls[0]).toContain(`/api/dashboard/chat?businessId=${businessId}`);
  });

  it("returns an empty active thread without fetching a job", async () => {
    const { fetchImpl, urls } = fetchMock(() =>
      jsonResponse({
        ok: true,
        data: { threadId: null, messages: [], pendingJob: null }
      })
    );
    const snap = await loadLateReplySnapshot({
      businessId,
      threadId: null,
      signal,
      fetchImpl
    });
    expect(snap).toEqual({
      ok: true,
      threadId: null,
      messages: [],
      pendingJob: null
    });
    expect(urls).toHaveLength(1);
  });

  it("returns not ok when the active read fails", async () => {
    const { fetchImpl } = fetchMock(() =>
      jsonResponse({ ok: false, error: { code: "UNAUTHORIZED", message: "no" } }, 401)
    );
    const snap = await loadLateReplySnapshot({
      businessId,
      threadId: null,
      signal,
      fetchImpl
    });
    expect(snap).toEqual({ ok: false });
  });

  it("drops a pending job whose status read fails and still returns the messages", async () => {
    const { fetchImpl } = fetchMock((url) => {
      if (url.includes("/jobs/")) {
        return jsonResponse({ ok: false, error: { code: "NOT_FOUND", message: "gone" } }, 404);
      }
      return jsonResponse({
        ok: true,
        data: {
          threadId: "thread-1",
          messages: [msg(3, "user", "hello")],
          pendingJob: { id: "job-9", threadId: "thread-1" }
        }
      });
    });
    const snap = await loadLateReplySnapshot({
      businessId,
      threadId: null,
      signal,
      fetchImpl
    });
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    expect(snap.messages).toHaveLength(1);
    expect(snap.pendingJob).toBeNull();
  });

  it("drops a pending job when the status read throws a non-abort error", async () => {
    const { fetchImpl } = fetchMock((url) => {
      if (url.includes("/jobs/")) return new Error("job down");
      return jsonResponse({
        ok: true,
        data: {
          threadId: "thread-1",
          messages: [msg(3, "user", "hello")],
          pendingJob: { id: "job-9", threadId: "thread-1" }
        }
      });
    });
    const snap = await loadLateReplySnapshot({
      businessId,
      threadId: null,
      signal,
      fetchImpl
    });
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    expect(snap.pendingJob).toBeNull();
  });

  it("returns not ok when the job read is aborted", async () => {
    const { fetchImpl } = fetchMock((url) => {
      if (url.includes("/jobs/")) {
        const err = new Error("aborted");
        err.name = "AbortError";
        return err;
      }
      return jsonResponse({
        ok: true,
        data: {
          threadId: "thread-1",
          messages: [],
          pendingJob: { id: "job-9", threadId: "thread-1" }
        }
      });
    });
    const snap = await loadLateReplySnapshot({
      businessId,
      threadId: null,
      signal,
      fetchImpl
    });
    expect(snap).toEqual({ ok: false });
  });

  it("ignores a pending job whose thread id does not match the active thread", async () => {
    const { fetchImpl, urls } = fetchMock(() =>
      jsonResponse({
        ok: true,
        data: {
          threadId: "thread-1",
          messages: [msg(1, "user", "hello")],
          pendingJob: { id: "job-x", threadId: "somewhere-else" }
        }
      })
    );
    const snap = await loadLateReplySnapshot({
      businessId,
      threadId: null,
      signal,
      fetchImpl
    });
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;
    expect(snap.pendingJob).toBeNull();
    expect(urls.some((u) => u.includes("/jobs/"))).toBe(false);
  });
});

describe("late reply copy", () => {
  it("keeps the English companion strings locked to the transport copy, with no em dash", () => {
    expect(en.dashboard.companion.panel.savedWaiting).toBe(LATE_REPLY_PENDING_MESSAGE);
    expect(en.dashboard.companion.panel.checkAgain).toBe(LATE_REPLY_CHECK_AGAIN_LABEL);
    for (const line of [
      LATE_REPLY_PENDING_MESSAGE,
      LATE_REPLY_TIMEOUT_MESSAGE,
      LATE_REPLY_NOT_SAVED_MESSAGE,
      LATE_REPLY_CHECK_AGAIN_LABEL
    ]) {
      expect(line).not.toContain("\u2014");
      expect(line.toLowerCase()).not.toContain("enquir");
    }
  });

  it("uses a multi-minute watch, long enough to cover the rest of a 300s function after a ~100s gateway timeout", () => {
    expect(LATE_REPLY_POLL_TIMEOUT_MS).toBeGreaterThanOrEqual(240_000);
    expect(LATE_REPLY_POLL_INTERVAL_MS).toBeGreaterThan(0);
    expect(LATE_REPLY_POLL_INTERVAL_MS).toBeLessThan(LATE_REPLY_ABSENT_CONFIRM_MS);
    expect(LATE_REPLY_ABSENT_CONFIRM_MS).toBeLessThan(LATE_REPLY_POLL_TIMEOUT_MS);
  });
});
