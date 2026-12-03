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

import { createMcpRouteHandlers } from "@/lib/mcp/server";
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
    const res = await withTimeout(POST(stalled), SHAPE_TIMEOUT_MS);
    expect(res).not.toBe("TIMEOUT");
    // Any terminal status is a fix: the request must not run to maxDuration.
    expect([400, 408, 413, 500].includes((res as Response).status)).toBe(true);
  }, 15000);
});
