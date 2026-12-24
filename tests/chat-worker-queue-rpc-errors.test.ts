import { describe, expect, it } from "vitest";
import {
  QUEUE_RPC_ERROR_AFTER,
  QUEUE_RPC_RETRY_MS,
  buildQueueRpcDiagnostics,
  classifyQueueRpcFailure,
  createQueueRpcDiagnosticsCapture,
  createQueueRpcFailureTracker,
  describeQueueRpcError,
  isTransientRpcError,
  queueRpcNameFromUrl,
  queueRpcRecoveredEvent,
  runQueueRpcWithTransientRetry
} from "../vps/chat-worker/queue-rpc-errors.mjs";

/**
 * The chat-worker's sweep RPCs fail for two very different reasons and the
 * admin System Errors feed only wants to hear about one of them. See the
 * header comment in queue-rpc-errors.mjs for the policy; these tests pin the
 * classification, which used to be a regex over the error prose and so missed
 * every proxy-generated failure.
 */

/**
 * The literal body Supabase's edge gateway (Envoy) returned to Scar Fairy's
 * box on 2026-08-14, which surfaced as a red `reclaim_failed`. 111 is
 * ECONNREFUSED: the gateway could not reach PostgREST behind it.
 */
const ENVOY_503_BODY =
  "upstream connect error or disconnect/reset before headers. retried and the " +
  "latest reset reason: remote connection failure, transport failure reason: " +
  "delayed connect error: 111";

/** postgrest-js hands back the raw body as `message` when it is not JSON. */
const envoyResult = {
  error: { message: ENVOY_503_BODY },
  status: 503,
  statusText: "Service Unavailable"
};

describe("classifyQueueRpcFailure", () => {
  it("treats the gateway's 503 as transient (the 2026-08-14 regression)", () => {
    expect(classifyQueueRpcFailure(envoyResult)).toBe("transient");
  });

  it("treats a 502 with an HTML body and no code as transient", () => {
    expect(
      classifyQueueRpcFailure({
        error: { message: "<html><body><h1>502 Bad Gateway</h1></body></html>" },
        status: 502,
        statusText: "Bad Gateway"
      })
    ).toBe("transient");
  });

  it("treats a 504 as transient", () => {
    expect(
      classifyQueueRpcFailure({ error: { message: "gateway timeout" }, status: 504 })
    ).toBe("transient");
  });

  it("treats an undici throw (status 0) as transient", () => {
    expect(
      classifyQueueRpcFailure({
        error: { message: "TypeError: fetch failed (ETIMEDOUT)", code: "" },
        status: 0,
        statusText: ""
      })
    ).toBe("transient");
  });

  it("treats an aborted request (status 0, empty code) as transient", () => {
    expect(
      classifyQueueRpcFailure({
        error: { message: "AbortError: The user aborted a request.", code: "" },
        status: 0
      })
    ).toBe("transient");
  });

  it("treats a missing RPC as a defect so it goes red immediately", () => {
    expect(
      classifyQueueRpcFailure({
        error: {
          code: "PGRST202",
          message: "Could not find the function public.reclaim_stale_chat_jobs"
        },
        status: 404,
        statusText: "Not Found"
      })
    ).toBe("defect");
  });

  it("treats permission denied as a defect", () => {
    expect(
      classifyQueueRpcFailure({
        error: { code: "42501", message: "permission denied for function" },
        status: 403
      })
    ).toBe("defect");
  });

  it("treats an undefined-function SQLSTATE as a defect", () => {
    expect(
      classifyQueueRpcFailure({
        error: { code: "42883", message: "function does not exist" },
        status: 404
      })
    ).toBe("defect");
  });

  it("treats a 4xx with neither code nor network wording as a defect", () => {
    // A bad service-role key is an auth problem, not weather.
    expect(
      classifyQueueRpcFailure({
        error: { message: "Invalid API key" },
        status: 401,
        statusText: "Unauthorized"
      })
    ).toBe("defect");
  });

  it("falls back to the message when no status is present", () => {
    expect(classifyQueueRpcFailure({ error: { message: "TypeError: fetch failed" } })).toBe(
      "transient"
    );
    expect(classifyQueueRpcFailure({ error: { message: ENVOY_503_BODY } })).toBe("transient");
    expect(classifyQueueRpcFailure({ error: { message: "row-level security violation" } })).toBe(
      "defect"
    );
  });

  it("survives a missing or malformed result", () => {
    expect(classifyQueueRpcFailure(null)).toBe("defect");
    expect(classifyQueueRpcFailure(undefined)).toBe("defect");
    expect(classifyQueueRpcFailure({})).toBe("defect");
    expect(classifyQueueRpcFailure({ error: "socket hang up" })).toBe("transient");
    expect(classifyQueueRpcFailure({ error: { message: "x", code: null } })).toBe("defect");
  });
});

describe("isTransientRpcError", () => {
  it("matches the socket-level failures undici throws", () => {
    for (const message of [
      "TypeError: fetch failed",
      "read ECONNRESET",
      "connect ETIMEDOUT 1.2.3.4:443",
      "connect ECONNREFUSED",
      "getaddrinfo EAI_AGAIN db.supabase.co",
      "getaddrinfo ENOTFOUND db.supabase.co",
      "connect ENETUNREACH",
      "connect EHOSTUNREACH",
      "write EPIPE",
      "UND_ERR_SOCKET",
      "socket hang up",
      "network error",
      "The operation was aborted"
    ]) {
      expect(isTransientRpcError(message), message).toBe(true);
    }
  });

  it("matches the proxy-generated failures the old regex missed", () => {
    for (const message of [
      ENVOY_503_BODY,
      "upstream connect error",
      "delayed connect error: 111",
      "disconnect/reset before headers",
      "no healthy upstream",
      "upstream request timeout",
      "connection refused",
      "remote connection failure",
      "connection reset by peer",
      "connection timed out"
    ]) {
      expect(isTransientRpcError(message), message).toBe(true);
    }
  });

  it("does not match a real database error", () => {
    for (const message of [
      "Could not find the function public.reclaim_stale_chat_jobs",
      "permission denied for function reclaim_stale_chat_jobs",
      "new row violates row-level security policy",
      "",
      null,
      undefined
    ]) {
      expect(isTransientRpcError(message), String(message)).toBe(false);
    }
  });
});

describe("describeQueueRpcError", () => {
  it("prefers the error message", () => {
    expect(describeQueueRpcError({ error: { message: "boom" }, statusText: "Bad" })).toBe("boom");
  });

  it("accepts a bare string error", () => {
    expect(describeQueueRpcError({ error: "boom" })).toBe("boom");
  });

  it("falls back to statusText, then to a placeholder", () => {
    expect(describeQueueRpcError({ error: {}, statusText: "Service Unavailable" })).toBe(
      "Service Unavailable"
    );
    expect(describeQueueRpcError(null)).toBe("unknown error");
  });
});

describe("createQueueRpcFailureTracker", () => {
  it("holds a transient failure at warn until it has failed ERROR_AFTER times", () => {
    const tracker = createQueueRpcFailureTracker();
    expect(QUEUE_RPC_ERROR_AFTER).toBe(3);

    const first = tracker.record("reclaim_failed", envoyResult);
    expect(first).toEqual({
      level: "warn",
      event: "reclaim_failed_transient",
      data: { error: ENVOY_503_BODY, consecutiveFailures: 1 }
    });

    expect(tracker.record("reclaim_failed", envoyResult).level).toBe("warn");

    // Third strike: escalate under the original event name so the existing
    // System Errors alerting still fires on sustained connectivity loss.
    expect(tracker.record("reclaim_failed", envoyResult)).toEqual({
      level: "error",
      event: "reclaim_failed",
      data: { error: ENVOY_503_BODY, consecutiveFailures: 3 }
    });
  });

  it("resets the streak when the RPC succeeds", () => {
    const tracker = createQueueRpcFailureTracker();
    tracker.record("reclaim_failed", envoyResult);
    tracker.record("reclaim_failed", envoyResult);
    tracker.clear("reclaim_failed");
    expect(tracker.record("reclaim_failed", envoyResult).level).toBe("warn");
  });

  it("counts each RPC separately", () => {
    const tracker = createQueueRpcFailureTracker();
    tracker.record("reclaim_failed", envoyResult);
    tracker.record("reclaim_failed", envoyResult);
    expect(tracker.record("claim_failed", envoyResult).data.consecutiveFailures).toBe(1);
  });

  it("logs a defect at error on the very first failure, and clears the streak", () => {
    const tracker = createQueueRpcFailureTracker();
    const defect = {
      error: { code: "PGRST202", message: "Could not find the function" },
      status: 404
    };
    tracker.record("reclaim_failed", envoyResult);
    expect(tracker.record("reclaim_failed", defect)).toEqual({
      level: "error",
      event: "reclaim_failed",
      data: { error: "Could not find the function" }
    });
    // The defect reset the counter, so the next transient starts over at warn.
    expect(tracker.record("reclaim_failed", envoyResult).data.consecutiveFailures).toBe(1);
  });

  it("honors nonTransientLevel, which the webchat RPCs set to warn", () => {
    const tracker = createQueueRpcFailureTracker();
    const missingRpc = {
      error: { code: "PGRST202", message: "Could not find the function" },
      status: 404
    };
    expect(
      tracker.record("webchat_claim_failed", missingRpc, { nonTransientLevel: "warn" })
    ).toEqual({
      level: "warn",
      event: "webchat_claim_failed",
      data: { error: "Could not find the function" }
    });
  });

  it("takes a custom escalation threshold", () => {
    const tracker = createQueueRpcFailureTracker({ errorAfter: 1 });
    expect(tracker.record("reclaim_failed", envoyResult).level).toBe("error");
  });
});

describe("queue RPC retry pacing", () => {
  it("keeps the inline retry short enough to stay inside one sweep", () => {
    // WORKER_SWEEP_INTERVAL_MS defaults to 30s; the single retry must not
    // stretch a sweep into the next one.
    expect(QUEUE_RPC_RETRY_MS).toBe(2000);
    expect(QUEUE_RPC_RETRY_MS).toBeLessThan(30_000);
  });
});

/**
 * The 2026-12-23 incident: claim_webchat_job got a Cloudflare 502 page, the
 * request never reached Supabase's API logs, and the system_logs payload was
 * only { worker, consecutiveFailures }. These tests pin the diagnostics that
 * now ride along: status, RPC name, sanitized URL, the cf-ray /
 * cf-cache-status / server headers, and elapsed time -- and that nothing
 * else (auth, query string, body) can leak into the payload.
 */
const CF_502_URL =
  "https://abc123.supabase.co/rest/v1/rpc/claim_webchat_job?apikey=should-not-appear";
const cf502Diagnostics = {
  httpStatus: 502,
  rpc: "claim_webchat_job",
  requestUrl: "https://abc123.supabase.co/rest/v1/rpc/claim_webchat_job",
  cfRay: "9f00example-SJC",
  cfCacheStatus: "DYNAMIC",
  server: "cloudflare",
  elapsedMs: 123
};

describe("buildQueueRpcDiagnostics", () => {
  it("captures status, rpc, sanitized URL, allowlisted headers and elapsed", () => {
    const headers = new Headers({
      "cf-ray": "9f00example-SJC",
      "cf-cache-status": "DYNAMIC",
      server: "cloudflare",
      authorization: "Bearer should-not-appear",
      apikey: "should-not-appear"
    });
    const diagnostics = buildQueueRpcDiagnostics({
      url: CF_502_URL,
      status: 502,
      headers,
      elapsedMs: 123.4
    });
    expect(diagnostics).toEqual(cf502Diagnostics);
    expect(JSON.stringify(diagnostics)).not.toContain("should-not-appear");
  });

  it("reads plain-object headers case-insensitively and omits absent ones", () => {
    expect(
      buildQueueRpcDiagnostics({
        url: CF_502_URL,
        status: 503,
        headers: { "CF-Ray": "ray-1", "x-other": "nope" },
        elapsedMs: 5
      })
    ).toEqual({
      httpStatus: 503,
      rpc: "claim_webchat_job",
      requestUrl: "https://abc123.supabase.co/rest/v1/rpc/claim_webchat_job",
      cfRay: "ray-1",
      elapsedMs: 5
    });
  });

  it("records a thrown fetch as status 0 with no headers", () => {
    expect(
      buildQueueRpcDiagnostics({ url: CF_502_URL, status: 0, elapsedMs: 30_000 })
    ).toEqual({
      httpStatus: 0,
      rpc: "claim_webchat_job",
      requestUrl: "https://abc123.supabase.co/rest/v1/rpc/claim_webchat_job",
      elapsedMs: 30_000
    });
  });

  it("survives a missing or unparseable URL", () => {
    expect(buildQueueRpcDiagnostics({ status: 502, elapsedMs: 1 })).toEqual({
      httpStatus: 502,
      elapsedMs: 1
    });
    expect(buildQueueRpcDiagnostics({ url: "not a url", status: 502 })).toEqual({
      httpStatus: 502
    });
    expect(buildQueueRpcDiagnostics()).toEqual({});
  });
});

describe("queueRpcNameFromUrl", () => {
  it("extracts the function name from a PostgREST RPC URL", () => {
    expect(queueRpcNameFromUrl(CF_502_URL)).toBe("claim_webchat_job");
    expect(queueRpcNameFromUrl("https://x.supabase.co/rest/v1/rpc/claim_chat_job/")).toBe(
      "claim_chat_job"
    );
  });

  it("returns null for table URLs and garbage", () => {
    expect(
      queueRpcNameFromUrl("https://x.supabase.co/rest/v1/webchat_jobs?status=eq.queued")
    ).toBeNull();
    expect(queueRpcNameFromUrl("not a url")).toBeNull();
    expect(queueRpcNameFromUrl(undefined)).toBeNull();
  });
});

describe("createQueueRpcDiagnosticsCapture", () => {
  it("hands the latest failure for an RPC to take(), exactly once", () => {
    const capture = createQueueRpcDiagnosticsCapture();
    capture.record({
      url: CF_502_URL,
      status: 502,
      headers: { "cf-ray": "ray-1", server: "cloudflare" },
      elapsedMs: 123,
      nowMs: 1_000
    });
    expect(capture.take("claim_webchat_job", 1_100)).toEqual({
      httpStatus: 502,
      rpc: "claim_webchat_job",
      requestUrl: "https://abc123.supabase.co/rest/v1/rpc/claim_webchat_job",
      cfRay: "ray-1",
      server: "cloudflare",
      elapsedMs: 123
    });
    expect(capture.take("claim_webchat_job", 1_200)).toBeNull();
    expect(capture.take("claim_chat_job", 1_200)).toBeNull();
  });

  it("ignores non-RPC requests so table writes cannot pollute a claim row", () => {
    const capture = createQueueRpcDiagnosticsCapture();
    expect(
      capture.record({
        url: "https://abc123.supabase.co/rest/v1/system_logs",
        status: 502,
        headers: { "cf-ray": "ray-1" },
        elapsedMs: 10,
        nowMs: 1_000
      })
    ).toBeNull();
    expect(capture.take("claim_webchat_job", 1_100)).toBeNull();
  });

  it("drops a stale capture instead of misattributing it to a later call", () => {
    const capture = createQueueRpcDiagnosticsCapture({ maxAgeMs: 60_000 });
    capture.record({ url: CF_502_URL, status: 502, elapsedMs: 10, nowMs: 1_000 });
    expect(capture.take("claim_webchat_job", 1_000 + 60_001)).toBeNull();
  });
});

describe("tracker diagnostics payload", () => {
  it("flattens diagnostics into the transient and escalated payloads", () => {
    const tracker = createQueueRpcFailureTracker();
    const result = {
      error: { message: "<html><body><h1>502 Bad Gateway</h1></body></html>" },
      status: 502,
      statusText: "Bad Gateway",
      diagnostics: cf502Diagnostics
    };
    expect(tracker.record("webchat_claim_failed", result, { nowMs: 1_000 })).toEqual({
      level: "warn",
      event: "webchat_claim_failed_transient",
      data: {
        error: "<html><body><h1>502 Bad Gateway</h1></body></html>",
        consecutiveFailures: 1,
        ...cf502Diagnostics
      }
    });
    tracker.record("webchat_claim_failed", result, { nowMs: 31_000 });
    const escalated = tracker.record("webchat_claim_failed", result, { nowMs: 61_000 });
    expect(escalated.level).toBe("error");
    expect(escalated.event).toBe("webchat_claim_failed");
    expect(escalated.data).toMatchObject({ consecutiveFailures: 3, ...cf502Diagnostics });
  });

  it("flattens diagnostics into a defect payload too", () => {
    const tracker = createQueueRpcFailureTracker();
    const line = tracker.record("webchat_claim_failed", {
      error: { code: "PGRST202", message: "Could not find the function" },
      status: 404,
      diagnostics: { ...cf502Diagnostics, httpStatus: 404 }
    });
    expect(line.data).toEqual({
      error: "Could not find the function",
      ...cf502Diagnostics,
      httpStatus: 404
    });
  });

  it("only copies allowlisted diagnostic fields into the payload", () => {
    const tracker = createQueueRpcFailureTracker();
    const line = tracker.record("claim_failed", {
      error: { message: "fetch failed" },
      status: 0,
      diagnostics: {
        httpStatus: 0,
        rpc: "claim_chat_job",
        elapsedMs: 9,
        authorization: "Bearer should-not-appear",
        body: "visitor message contents"
      } as never
    });
    expect(line.data).toEqual({
      error: "fetch failed",
      consecutiveFailures: 1,
      httpStatus: 0,
      rpc: "claim_chat_job",
      elapsedMs: 9
    });
    expect(JSON.stringify(line.data)).not.toContain("should-not-appear");
  });

  it("carries attempts and the first attempt's diagnostics on a double failure", () => {
    const tracker = createQueueRpcFailureTracker();
    const line = tracker.record("webchat_claim_failed", {
      error: { message: "502 Bad Gateway" },
      status: 502,
      diagnostics: { ...cf502Diagnostics, cfRay: "ray-second" },
      attempts: 2,
      previousAttempt: { ...cf502Diagnostics, cfRay: "ray-first" }
    });
    expect(line.data.attempts).toBe(2);
    expect(line.data.cfRay).toBe("ray-second");
    expect(line.data.previousAttempt).toEqual({ ...cf502Diagnostics, cfRay: "ray-first" });
  });
});

describe("recovery logging data", () => {
  it("names the recovered event by stripping the _failed suffix", () => {
    expect(queueRpcRecoveredEvent("webchat_claim_failed")).toBe("webchat_claim_recovered");
    expect(queueRpcRecoveredEvent("claim_failed")).toBe("claim_recovered");
    expect(queueRpcRecoveredEvent("webchat_reclaim_failed")).toBe("webchat_reclaim_recovered");
    expect(queueRpcRecoveredEvent("reclaim_failed")).toBe("reclaim_recovered");
  });

  it("reports count and duration when a recorded streak succeeds", () => {
    const tracker = createQueueRpcFailureTracker();
    tracker.record("webchat_claim_failed", envoyResult, { nowMs: 1_000 });
    tracker.record("webchat_claim_failed", envoyResult, { nowMs: 31_000 });
    expect(tracker.clear("webchat_claim_failed", { nowMs: 61_500 })).toEqual({
      failureCount: 2,
      durationMs: 60_500
    });
    // And the streak is gone: the next success is steady-state silent.
    expect(tracker.clear("webchat_claim_failed", { nowMs: 62_000 })).toBeNull();
  });

  it("reports a single inline-retry blip even with no recorded streak", () => {
    const tracker = createQueueRpcFailureTracker();
    expect(
      tracker.clear("webchat_claim_failed", {
        nowMs: 5_000,
        inlineFailureCount: 1,
        inlineDurationMs: 2_123,
        diagnostics: cf502Diagnostics
      })
    ).toEqual({ failureCount: 1, durationMs: 2_123, diagnostics: cf502Diagnostics });
  });

  it("merges a recorded streak with the inline failure that preceded success", () => {
    const tracker = createQueueRpcFailureTracker();
    tracker.record("claim_failed", envoyResult, { nowMs: 1_000 });
    expect(
      tracker.clear("claim_failed", {
        nowMs: 33_000,
        inlineFailureCount: 1,
        inlineDurationMs: 2_100,
        diagnostics: cf502Diagnostics
      })
    ).toEqual({ failureCount: 2, durationMs: 32_000, diagnostics: cf502Diagnostics });
  });

  it("stays silent on a success with no preceding temporary failure", () => {
    const tracker = createQueueRpcFailureTracker();
    expect(tracker.clear("claim_failed", { nowMs: 1_000 })).toBeNull();
    expect(tracker.clear("claim_failed")).toBeNull();
  });

  it("does not call a defect a recovery", () => {
    const tracker = createQueueRpcFailureTracker();
    tracker.record("webchat_claim_failed", envoyResult, { nowMs: 1_000 });
    tracker.record(
      "webchat_claim_failed",
      { error: { code: "PGRST202", message: "Could not find the function" }, status: 404 },
      { nowMs: 2_000 }
    );
    expect(tracker.clear("webchat_claim_failed", { nowMs: 3_000 })).toBeNull();
  });
});

describe("runQueueRpcWithTransientRetry", () => {
  const okResult = { data: [{ id: "job-1" }], error: null, status: 200 };
  const transientResult = {
    data: null,
    error: { message: "<html>502 Bad Gateway</html>" },
    status: 502,
    diagnostics: cf502Diagnostics
  };

  it("returns a first-attempt success without sleeping", async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    const res = await runQueueRpcWithTransientRetry(
      async () => {
        attempts += 1;
        return okResult;
      },
      { sleep: async (ms) => void sleeps.push(ms) }
    );
    expect(res).toBe(okResult);
    expect(attempts).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("retries a transient claim failure once after 2s and reports the recovery", async () => {
    const sleeps: number[] = [];
    const results: Array<typeof transientResult | typeof okResult> = [transientResult, okResult];
    let clock = 10_000;
    const res = await runQueueRpcWithTransientRetry(
      async () => results.shift()!,
      {
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
        now: () => clock
      }
    );
    expect(sleeps).toEqual([QUEUE_RPC_RETRY_MS]);
    expect(res.data).toEqual([{ id: "job-1" }]);
    expect(res.recoveredFrom).toEqual({
      failureCount: 1,
      durationMs: QUEUE_RPC_RETRY_MS,
      diagnostics: cf502Diagnostics
    });
  });

  it("does not retry a defect", async () => {
    const defect = {
      data: null,
      error: { code: "PGRST202", message: "Could not find the function" },
      status: 404
    };
    let attempts = 0;
    const res = await runQueueRpcWithTransientRetry(
      async () => {
        attempts += 1;
        return defect;
      },
      {
        sleep: async () => {
          throw new Error("must not sleep");
        }
      }
    );
    expect(res).toBe(defect);
    expect(attempts).toBe(1);
  });

  it("retries only once, keeping both attempts' diagnostics on double failure", async () => {
    const second = {
      ...transientResult,
      diagnostics: { ...cf502Diagnostics, cfRay: "ray-second" }
    };
    const results: Array<typeof transientResult | typeof okResult> = [transientResult, second, okResult];
    let attempts = 0;
    const res = await runQueueRpcWithTransientRetry(
      async () => {
        attempts += 1;
        return results.shift()!;
      },
      { sleep: async () => {} }
    );
    expect(attempts).toBe(2);
    expect(res.error).toEqual(transientResult.error);
    expect(res.attempts).toBe(2);
    expect(res.diagnostics?.cfRay).toBe("ray-second");
    expect(res.previousAttempt).toEqual(cf502Diagnostics);
  });
});
