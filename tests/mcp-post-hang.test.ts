/**
 * BRIEF C: POST /api/mcp requests that run until the 300 second limit.
 *
 * Diagnosis harness, driven through the real mcp-handler stack over real
 * Request objects: each shape from the brief is sent through
 * createMcpRouteHandlers with a short timeout race, so a shape that never
 * completes fails fast instead of hanging the suite. A shape that hangs
 * locally is a shape that runs until Vercel kills it at maxDuration in prod.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const verifySupabaseAccessToken = vi.hoisted(() => vi.fn());
const recordMcpConnectorSeen = vi.hoisted(() => vi.fn());

vi.mock("@/lib/mcp/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mcp/auth")>()),
  verifySupabaseAccessToken
}));

vi.mock("@/lib/mcp/connector-status", () => ({
  recordMcpConnectorSeen
}));

import { createMcpRouteHandlers, MCP_BODY_READ_TIMEOUT_MS, MCP_MAX_REQUEST_BODY_BYTES, MCP_SLOW_REQUEST_WARN_MS, mcpRequestMethod, mcpUserAgentFamily, withMcpExchangeCompletion } from "@/lib/mcp/server";
import { logger } from "@/lib/logger";
import { signMcpAccessToken } from "@/lib/mcp/oauth-tokens";

const CALLER = { userId: "user-123", email: "owner@example.com" };

/** How long a shape gets to settle before it counts as a hang. */
const SHAPE_TIMEOUT_MS = 5000;

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" }
  }
};

const TOOLS_LIST = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };

const INITIALIZED_NOTIFICATION = {
  jsonrpc: "2.0",
  method: "notifications/initialized"
};

function issuedToken(): string {
  process.env.INTEGRATIONS_ENCRYPTION_KEY = "mcp-oauth-server-test-key";
  const token = signMcpAccessToken(
    {
      issuer: "https://app.example",
      userId: CALLER.userId,
      email: CALLER.email,
      aud: "https://app.example/api/mcp",
      scope: "openid email"
    },
    Date.now()
  );
  delete process.env.INTEGRATIONS_ENCRYPTION_KEY;
  return token as string;
}

function post(body: unknown, options?: { accept?: string; token?: string }): Request {
  return new Request("https://www.newcoworker.com/api/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: options?.accept ?? "application/json, text/event-stream",
      ...(options?.token ? { authorization: `Bearer ${options.token}` } : {})
    },
    body: JSON.stringify(body)
  });
}

/**
 * Race a promise against a timer. Resolves to the promise's value, or to
 * the string "TIMEOUT" when the timer wins. The underlying handler keeps
 * running in the background when it loses, which is exactly the point: a
 * shape that loses this race is a shape that never completes.
 */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | "TIMEOUT"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"TIMEOUT">((resolve) => {
    timer = setTimeout(() => resolve("TIMEOUT"), ms);
  });
  const result = await Promise.race([promise, timeout]);
  if (timer !== undefined) clearTimeout(timer);
  return result;
}

/** Read a response body to completion, or report a timeout. */
async function readFully(res: Response): Promise<string | "TIMEOUT"> {
  return withTimeout(res.text(), SHAPE_TIMEOUT_MS);
}

beforeEach(() => {
  vi.clearAllMocks();
  verifySupabaseAccessToken.mockResolvedValue(CALLER);
  recordMcpConnectorSeen.mockResolvedValue(undefined);
});

describe("POST /api/mcp shapes (BRIEF C diagnosis)", () => {
  it("valid initialize completes", async () => {
    const { POST } = createMcpRouteHandlers({ client: "claude" });
    const res = await withTimeout(POST(post(INITIALIZE, { token: issuedToken() })), SHAPE_TIMEOUT_MS);
    expect(res).not.toBe("TIMEOUT");
    expect((res as Response).status).toBe(200);
    const body = await readFully(res as Response);
    expect(body).not.toBe("TIMEOUT");
  }, 15000);

  it("tools/list completes", async () => {
    const { POST } = createMcpRouteHandlers({ client: "claude" });
    const res = await withTimeout(POST(post(TOOLS_LIST, { token: issuedToken() })), SHAPE_TIMEOUT_MS);
    expect(res).not.toBe("TIMEOUT");
    expect((res as Response).status).toBe(200);
    const body = await readFully(res as Response);
    expect(body).not.toBe("TIMEOUT");
  }, 15000);

  it("a JSON-RPC notification answers 202", async () => {
    const { POST } = createMcpRouteHandlers({ client: "claude" });
    const res = await withTimeout(
      POST(post(INITIALIZED_NOTIFICATION, { token: issuedToken() })),
      SHAPE_TIMEOUT_MS
    );
    expect(res).not.toBe("TIMEOUT");
    expect((res as Response).status).toBe(202);
  }, 15000);

  it("a batch of two requests completes", async () => {
    const { POST } = createMcpRouteHandlers({ client: "claude" });
    const res = await withTimeout(
      POST(post([TOOLS_LIST, { ...TOOLS_LIST, id: 3 }], { token: issuedToken() })),
      SHAPE_TIMEOUT_MS
    );
    expect(res).not.toBe("TIMEOUT");
    expect((res as Response).status).toBe(200);
    const body = await readFully(res as Response);
    expect(body).not.toBe("TIMEOUT");
  }, 15000);

  /**
   * The SDK enforces the Streamable HTTP rule that a client must accept
   * both application/json and text/event-stream, so this is a fast terminal
   * 406, not a hang. It is a rejection, not the defect: a conformant client
   * always sends both.
   */
  it("a request whose Accept lacks text/event-stream is rejected fast with 406", async () => {
    const { POST } = createMcpRouteHandlers({ client: "claude" });
    const res = await withTimeout(
      POST(post(INITIALIZE, { token: issuedToken(), accept: "application/json" })),
      SHAPE_TIMEOUT_MS
    );
    expect(res).not.toBe("TIMEOUT");
    expect((res as Response).status).toBe(406);
    const body = await readFully(res as Response);
    expect(body).not.toBe("TIMEOUT");
  }, 15000);

  it("an unauthenticated request fails fast with 401", async () => {
    const { POST } = createMcpRouteHandlers({ client: "claude" });
    const res = await withTimeout(POST(post(INITIALIZE)), SHAPE_TIMEOUT_MS);
    expect(res).not.toBe("TIMEOUT");
    expect((res as Response).status).toBe(401);
  }, 15000);

  it("a request whose body never finishes is answered quickly, not left to run", async () => {
    const { POST } = createMcpRouteHandlers({ client: "claude" });
    const stalled = new Request("https://www.newcoworker.com/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "content-length": "100",
        authorization: `Bearer ${issuedToken()}`
      },
      // A body stream that never yields a chunk and never closes.
      body: new ReadableStream({ start() {} }),
      duplex: "half"
    } as RequestInit);
    // The fix answers 408 at MCP_BODY_READ_TIMEOUT_MS; the race must outlive it.
    const res = await withTimeout(POST(stalled), MCP_BODY_READ_TIMEOUT_MS + 2000);
    expect(res).not.toBe("TIMEOUT");
    expect((res as Response).status).toBe(408);
    const body = await readFully(res as Response);
    expect(body).not.toBe("TIMEOUT");
    expect(JSON.parse(body as string)).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32000 }
    });
  }, MCP_BODY_READ_TIMEOUT_MS + 10000);
});

describe("mcpUserAgentFamily", () => {
  it("returns unknown for a missing header", () => {
    expect(mcpUserAgentFamily(null)).toBe("unknown");
    expect(mcpUserAgentFamily("")).toBe("unknown");
  });

  it("recognizes Claude, ChatGPT/OpenAI, and curl families", () => {
    expect(mcpUserAgentFamily("Claude/1.0")).toBe("claude");
    expect(mcpUserAgentFamily("ChatGPT/2.0")).toBe("chatgpt");
    expect(mcpUserAgentFamily("OpenAI-Client/1.0")).toBe("chatgpt");
    expect(mcpUserAgentFamily("curl/8.0")).toBe("curl");
  });

  it("returns other for an unrecognized agent", () => {
    expect(mcpUserAgentFamily("Mozilla/5.0")).toBe("other");
  });
});

describe("mcpRequestMethod", () => {
  it("returns unknown for unparseable or method-less bodies", () => {
    expect(mcpRequestMethod("")).toBe("unknown");
    expect(mcpRequestMethod("not json")).toBe("unknown");
    expect(mcpRequestMethod("42")).toBe("unknown");
    expect(mcpRequestMethod(JSON.stringify({ jsonrpc: "2.0", id: 1 }))).toBe("unknown");
    expect(mcpRequestMethod(JSON.stringify({ jsonrpc: "2.0", id: 1, method: 42 }))).toBe("unknown");
  });

  it("returns the method of a single request", () => {
    expect(mcpRequestMethod(JSON.stringify(TOOLS_LIST))).toBe("tools/list");
  });

  it("returns the first request's method for a batch", () => {
    expect(mcpRequestMethod(JSON.stringify([TOOLS_LIST, INITIALIZE]))).toBe("tools/list");
    expect(mcpRequestMethod(JSON.stringify([]))).toBe("unknown");
  });
});

describe("withMcpExchangeCompletion", () => {
  it("completes immediately for a body-less response", () => {
    const onComplete = vi.fn();
    const res = withMcpExchangeCompletion(new Response(null, { status: 204 }), onComplete);
    expect(res.status).toBe(204);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("completes once when the body is consumed, and passes the bytes through", async () => {
    const onComplete = vi.fn();
    const res = withMcpExchangeCompletion(
      new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("hello"));
          controller.close();
        }
      })),
      onComplete
    );
    expect(await res.text()).toBe("hello");
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("completes once when the body errors", async () => {
    const onComplete = vi.fn();
    const res = withMcpExchangeCompletion(
      new Response(new ReadableStream({
        start(controller) {
          controller.error(new Error("boom"));
        }
      })),
      onComplete
    );
    await expect(res.text()).rejects.toThrow("boom");
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("completes once when the body is cancelled", async () => {
    const onComplete = vi.fn();
    const res = withMcpExchangeCompletion(
      new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("hello"));
        }
      })),
      onComplete
    );
    await res.body?.cancel();
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("completes once when cancelled while a read is pending", async () => {
    const onComplete = vi.fn();
    // An inner stream that never yields, so the wrapper's pull stays
    // pending on its read when the outer body is cancelled. The cancel
    // resolves that pending read with done, so pull runs finish a second
    // time; the guard must keep onComplete to exactly one call.
    const res = withMcpExchangeCompletion(
      new Response(new ReadableStream({ start() {} })),
      onComplete
    );
    const outerReader = res.body!.getReader();
    const readPromise = outerReader.read();
    await outerReader.cancel();
    const result = await readPromise;
    expect(result.done).toBe(true);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("still completes when the inner cancel rejects", async () => {
    const onComplete = vi.fn();
    const res = withMcpExchangeCompletion(
      new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("hello"));
        },
        cancel() {
          return Promise.reject(new Error("cancel failed"));
        }
      })),
      onComplete
    );
    // The wrapper swallows the inner cancel rejection; the exchange still
    // completes exactly once.
    await res.body?.cancel();
    expect(onComplete).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/mcp body-read bounds and observability (BRIEF C fix)", () => {
  it("a body past the size cap is answered 413", async () => {
    const { POST } = createMcpRouteHandlers({ client: "claude" });
    const big = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { pad: "x".repeat(MCP_MAX_REQUEST_BODY_BYTES) }
    });
    const oversized = new Request("https://www.newcoworker.com/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${issuedToken()}`
      },
      body: big
    });
    const res = await withTimeout(POST(oversized), SHAPE_TIMEOUT_MS);
    expect(res).not.toBe("TIMEOUT");
    expect((res as Response).status).toBe(413);
    const body = await readFully(res as Response);
    expect(body).not.toBe("TIMEOUT");
    expect(JSON.parse(body as string)).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32000 }
    });
  }, 15000);

  it("a never-finishing POST body is answered 408 and its body streams are released", async () => {
    const { POST } = createMcpRouteHandlers({ client: "claude" });
    let resolveSourceCancelled: () => void = () => undefined;
    const sourceCancelled = new Promise<void>((resolve) => {
      resolveSourceCancelled = resolve;
    });
    const stalled = new Request("https://www.newcoworker.com/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "content-length": "100",
        authorization: `Bearer ${issuedToken()}`
      },
      // A body stream that never yields a chunk and never closes.
      body: new ReadableStream({
        start() {},
        cancel() {
          resolveSourceCancelled();
        }
      }),
      duplex: "half"
    } as RequestInit);
    // The fix answers 408 at MCP_BODY_READ_TIMEOUT_MS; the race must outlive it.
    const res = await withTimeout(POST(stalled), MCP_BODY_READ_TIMEOUT_MS + 2000);
    expect(res).not.toBe("TIMEOUT");
    expect((res as Response).status).toBe(408);
    const body = await readFully(res as Response);
    expect(body).not.toBe("TIMEOUT");
    expect(JSON.parse(body as string)).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32000 }
    });
    // The release: the original branch is cancelled, so reading it ends
    // instead of hanging on the tee, and the tee released the source, so
    // the source's cancel ran. On the unfixed code the read times out and
    // the source is never cancelled.
    expect(stalled.body).not.toBeNull();
    const original = stalled.body as ReadableStream<Uint8Array>;
    const read = await withTimeout(original.getReader().read(), 2000);
    expect(read).not.toBe("TIMEOUT");
    expect((read as ReadableStreamReadResult<Uint8Array>).done).toBe(true);
    const cancelled = await withTimeout(sourceCancelled, 2000);
    expect(cancelled).not.toBe("TIMEOUT");
  }, MCP_BODY_READ_TIMEOUT_MS + 10000);

  it("an oversized body is answered 413 and its body streams are released", async () => {
    const { POST } = createMcpRouteHandlers({ client: "claude" });
    let resolveSourceCancelled: () => void = () => undefined;
    const sourceCancelled = new Promise<void>((resolve) => {
      resolveSourceCancelled = resolve;
    });
    const oversized = new Request("https://www.newcoworker.com/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${issuedToken()}`
      },
      // One chunk past the size cap, then a stall: the handler answers
      // 413 on the first chunk, and the release must still land even
      // though the source never closes.
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode("x".repeat(MCP_MAX_REQUEST_BODY_BYTES + 1))
          );
        },
        cancel() {
          resolveSourceCancelled();
        }
      }),
      duplex: "half"
    } as RequestInit);
    const res = await withTimeout(POST(oversized), SHAPE_TIMEOUT_MS);
    expect(res).not.toBe("TIMEOUT");
    expect((res as Response).status).toBe(413);
    const body = await readFully(res as Response);
    expect(body).not.toBe("TIMEOUT");
    expect(JSON.parse(body as string)).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32000 }
    });
    // The release: drain the chunk the tee buffered for the original
    // branch, then the next read ends instead of hanging, and the source
    // was cancelled. On the unfixed code the drain's final read hangs.
    expect(oversized.body).not.toBeNull();
    const original = oversized.body as ReadableStream<Uint8Array>;
    const drained = await withTimeout(
      (async () => {
        const reader = original.getReader();
        try {
          for (;;) {
            const { done } = await reader.read();
            if (done) return "done";
          }
        } finally {
          reader.releaseLock();
        }
      })(),
      SHAPE_TIMEOUT_MS
    );
    expect(drained).toBe("done");
    const cancelled = await withTimeout(sourceCancelled, 2000);
    expect(cancelled).not.toBe("TIMEOUT");
  }, 15000);

  it("a body whose stream errors is answered 400", async () => {
    const { POST } = createMcpRouteHandlers({ client: "claude" });
    const erroring = new Request("https://www.newcoworker.com/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${issuedToken()}`
      },
      body: new ReadableStream({
        start(controller) {
          controller.error(new Error("connection reset"));
        }
      }),
      duplex: "half"
    } as RequestInit);
    const res = await withTimeout(POST(erroring), SHAPE_TIMEOUT_MS);
    expect(res).not.toBe("TIMEOUT");
    expect((res as Response).status).toBe(400);
  }, 15000);

  it("a POST with no body reaches the inner handler (400, not a hang)", async () => {
    const { POST } = createMcpRouteHandlers({ client: "claude" });
    const noBody = new Request("https://www.newcoworker.com/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${issuedToken()}`
      }
    });
    const res = await withTimeout(POST(noBody), SHAPE_TIMEOUT_MS);
    expect(res).not.toBe("TIMEOUT");
    expect((res as Response).status).toBe(400);
  }, 15000);

  it("logs one info line per request with method, client family, and status", async () => {
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    try {
      const { POST } = createMcpRouteHandlers({ client: "claude" });
      const res = await withTimeout(
        POST(post(TOOLS_LIST, { token: issuedToken() })),
        SHAPE_TIMEOUT_MS
      );
      expect(res).not.toBe("TIMEOUT");
      expect((res as Response).status).toBe(200);
      await readFully(res as Response);
      expect(infoSpy).toHaveBeenCalledWith(
        "mcp request",
        expect.objectContaining({ method: "tools/list", client: "unknown", status: 200 })
      );
    } finally {
      infoSpy.mockRestore();
    }
  }, 15000);

  it("logs a warn when a request is still open after 60 seconds", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    try {
      const { POST } = createMcpRouteHandlers({ client: "claude" });
      // Hold the body unread so the exchange stays open past the threshold.
      const res = await POST(post(TOOLS_LIST, { token: issuedToken() }));
      expect(res.status).toBe(200);
      await vi.advanceTimersByTimeAsync(MCP_SLOW_REQUEST_WARN_MS);
      expect(warnSpy).toHaveBeenCalledWith(
        "mcp request slow",
        expect.objectContaining({ method: "tools/list" })
      );
      // Finish the exchange so the info line fires and the timer is cleared.
      const body = await res.text();
      expect(body).not.toBe("");
      expect(infoSpy).toHaveBeenCalledWith(
        "mcp request",
        expect.objectContaining({ method: "tools/list", status: 200 })
      );
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }
  }, 20000);

  it("a GET skips the body pre-read and logs with method unknown", async () => {
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    try {
      const { GET } = createMcpRouteHandlers({ client: "claude" });
      const req = new Request("https://www.newcoworker.com/api/mcp", {
        method: "GET",
        headers: {
          accept: "text/event-stream",
          authorization: `Bearer ${issuedToken()}`
        }
      });
      const res = await withTimeout(GET(req), SHAPE_TIMEOUT_MS);
      expect(res).not.toBe("TIMEOUT");
      // A GET never carries a JSON-RPC body, so there is no method to log.
      await readFully(res as Response);
      expect(infoSpy).toHaveBeenCalledWith(
        "mcp request",
        expect.objectContaining({ method: "unknown" })
      );
    } finally {
      infoSpy.mockRestore();
    }
  }, 15000);

  it("a POST with a non-JSON content type skips the body pre-read", async () => {
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    try {
      const { POST } = createMcpRouteHandlers({ client: "claude" });
      const req = new Request("https://www.newcoworker.com/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${issuedToken()}`
        },
        body: "not json"
      });
      const res = await withTimeout(POST(req), SHAPE_TIMEOUT_MS);
      expect(res).not.toBe("TIMEOUT");
      // The SDK rejects a non-JSON POST without reading the body.
      expect((res as Response).status).toBe(415);
      await readFully(res as Response);
      expect(infoSpy).toHaveBeenCalledWith(
        "mcp request",
        expect.objectContaining({ method: "unknown", status: 415 })
      );
    } finally {
      infoSpy.mockRestore();
    }
  }, 15000);

  it("a POST with no content type skips the body pre-read", async () => {
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    try {
      const { POST } = createMcpRouteHandlers({ client: "claude" });
      // A stream body gets no default content type from undici (a string
      // body would be given text/plain), so the header is genuinely absent
      // and the pre-read's content-type check falls through to "".
      const bodyText = JSON.stringify(TOOLS_LIST);
      const req = new Request("https://www.newcoworker.com/api/mcp", {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${issuedToken()}`
        },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(bodyText));
            controller.close();
          }
        }),
        duplex: "half"
      } as RequestInit);
      const res = await withTimeout(POST(req), SHAPE_TIMEOUT_MS);
      expect(res).not.toBe("TIMEOUT");
      // No content type means the SDK rejects it without reading the body.
      expect((res as Response).status).toBe(415);
      await readFully(res as Response);
      expect(infoSpy).toHaveBeenCalledWith(
        "mcp request",
        expect.objectContaining({ method: "unknown", status: 415 })
      );
    } finally {
      infoSpy.mockRestore();
    }
  }, 15000);

  it("a GET held open past 60 seconds warns with method unknown", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      const { GET } = createMcpRouteHandlers({ client: "claude" });
      const req = new Request("https://www.newcoworker.com/api/mcp", {
        method: "GET",
        headers: {
          accept: "text/event-stream",
          authorization: `Bearer ${issuedToken()}`
        }
      });
      const res = await GET(req);
      await vi.advanceTimersByTimeAsync(MCP_SLOW_REQUEST_WARN_MS);
      expect(warnSpy).toHaveBeenCalledWith(
        "mcp request slow",
        expect.objectContaining({ method: "unknown" })
      );
      await res.text();
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
    }
  }, 20000);
});
