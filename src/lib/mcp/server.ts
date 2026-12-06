/**
 * The MCP route handlers, built once per client.
 *
 * This used to live inline in src/app/api/mcp/route.ts. It moved here for two
 * reasons: a second client is coming and the glue should not be copy-pasted,
 * and `src/app/**` is outside the coverage gate while `src/lib/**` is at 100%.
 * The auth wrapper and the 401 shaping are exactly the code where a silent
 * failure is most expensive, and until now none of it was covered.
 */

import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { logger } from "@/lib/logger";
import { verifySupabaseAccessToken } from "@/lib/mcp/auth";
import { verifyIssuedMcpAccessToken } from "@/lib/mcp/oauth-tokens";
import { mcpResourceMetadataPath, type McpClient } from "@/lib/mcp/routes";
import { registerMcpTools } from "@/lib/mcp/registry";

/**
 * Both assistants cap a tool call around 300s; let long ones finish.
 *
 * Each route file must repeat this as a LITERAL in its `maxDuration` export.
 * Next reads route segment config statically and rejects an imported value
 * ("Invalid segment configuration export detected"), a failure that appears
 * only in `next build`, not in tsc or the unit tests. This stays the source of
 * truth and tests/mcp-server.test.ts reads the route files to catch drift.
 */
export const MCP_MAX_DURATION_SECONDS = 300;

/**
 * How long a POST body gets to arrive before the request is answered 408.
 *
 * A POST whose body never finishes is the hang behind the /api/mcp 300s
 * timeouts: the SDK's body read awaits the stream with no timeout, and
 * nothing logs until the body parses, so the platform kills the request at
 * maxDuration with only the timeout line. Ten seconds is far past any real
 * client (a JSON-RPC body arrives with the request), and far short of the
 * 300s platform kill. Only the body-read phase is bounded; a tool call
 * that legitimately runs long is untouched.
 */
export const MCP_BODY_READ_TIMEOUT_MS = 10_000;

/**
 * The largest POST body accepted, matching the SDK's
 * DEFAULT_MAX_REQUEST_BODY_SIZE (4 MiB). A body past this is answered 413
 * instead of being buffered without bound.
 */
export const MCP_MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

/**
 * A request still open after this long gets one warn, well before the
 * platform kills it at 300s. The per-request info line fires at
 * completion; this is the early warning for a tool that is running long.
 */
export const MCP_SLOW_REQUEST_WARN_MS = 60_000;

/**
 * Server-level guidance ChatGPT reads on `initialize`.
 *
 * Only the first 512 characters are prioritized, so the load-bearing parts
 * come first: what this is, that it acts as the signed-in owner within their
 * role, and the confirmation rule. The last one is not decoration. Several
 * tools here reach real customers (a text goes out, a call is placed, a
 * booking is made, an automation starts), and the behavior annotations tell
 * a client that a tool call is consequential without telling it to ask first.
 *
 * Product term is "AI coworker", never "AI receptionist" (product-terminology rule).
 */
export const CHATGPT_MCP_INSTRUCTIONS = [
  "New Coworker is an AI coworker for businesses.",
  "Use these tools to look up customers, read text conversations and call summaries, check the day's tasks, send a text, place a call, and book appointments, always on behalf of the signed-in owner and limited to their team role.",
  "Confirm with the user before anything that reaches a customer: sending a text or WhatsApp message, placing a call, booking an appointment, or starting an automation.",
  "If a tool reports that the account has multiple businesses, call list_businesses and pass business_id explicitly.",
  "The platform admin finds any business with search_platform_businesses and passes that business_id. Omitting business_id never selects a business this account does not belong to.",
  "Times in messages always carry a named timezone, never a bare clock time."
].join(" ");

export type McpRouteHandlers = {
  GET: (req: Request) => Promise<Response>;
  POST: (req: Request) => Promise<Response>;
  DELETE: (req: Request) => Promise<Response>;
};

/**
 * A bearer that cannot possibly be a Supabase JWT, rejected before we spend a
 * network round trip on it.
 *
 * Not premature optimization: the WAF rule in front of these routes skips bot
 * protection (the vendors' egress ranges are large and rotate, so path-scoped
 * skipping is what is maintainable), which means an unauthenticated flood
 * reaches the origin. Without this check each junk request costs a Supabase
 * verification call, and that is the cheapest way to hurt us here.
 */
function looksLikeJwt(token: string): boolean {
  const parts = token.split(".");
  return parts.length === 3 && parts.every((p) => p.length > 0);
}

/**
 * Add the MCP-shaped pointer to an auth failure.
 *
 * `mcp-handler` answers a failed bearer with a bare OAuth error object and a
 * `WWW-Authenticate` header. ChatGPT additionally looks for the same challenge
 * inside the JSON body at `_meta["mcp/www_authenticate"]`, and without it the
 * client can show a dead "couldn't connect" instead of offering to
 * re-authorize. Claude reads the header and is unaffected either way.
 */
export async function withMcpAuthMeta(res: Response): Promise<Response> {
  const challenge = res.headers.get("www-authenticate");
  if (res.status !== 401 || !challenge) return res;

  const body = await res.clone().text();
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(body) as Record<string, unknown>;
  } catch {
    // Not JSON (a proxy's HTML error page). Pass it through untouched rather
    // than inventing a body the client did not get from us.
    return res;
  }

  const meta = { ...(payload._meta as Record<string, unknown> | undefined) };
  // A value the library one day supplies itself wins, so this never
  // double-writes a future SDK's own field.
  meta["mcp/www_authenticate"] ??= challenge;

  return Response.json(
    { ...payload, _meta: meta },
    { status: res.status, headers: res.headers }
  );
}

/**
 * The client family from a User-Agent, for the per-request log line. The
 * raw header is never logged (it can carry version strings and client
 * details that do not belong in a log).
 */
export function mcpUserAgentFamily(userAgent: string | null): string {
  if (!userAgent) return "unknown";
  const lower = userAgent.toLowerCase();
  if (lower.includes("claude")) return "claude";
  if (lower.includes("chatgpt") || lower.includes("openai")) return "chatgpt";
  if (lower.includes("curl")) return "curl";
  return "other";
}

/**
 * The JSON-RPC method from a buffered request body, for the per-request log
 * line. A batch reports its first request's method. Anything unparseable
 * or without a string method is "unknown"; params and bodies are never
 * logged.
 */
export function mcpRequestMethod(bodyText: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return "unknown";
  }
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  if (first && typeof first === "object") {
    const method = (first as { method?: unknown }).method;
    if (typeof method === "string") return method;
  }
  return "unknown";
}

type McpBodyRead =
  | { ok: true; text: string }
  | {
      ok: false;
      status: 400 | 408 | 413;
      reason: "body-unreadable" | "body-read-timeout" | "body-too-large";
      message: string;
    };

/**
 * Read a POST body through a clone, bounded by time and size.
 *
 * The clone is read so the original request still carries its body for the
 * inner handler (the tee buffers the bytes for the original branch). A body
 * that never finishes, or one past the size cap, is answered here instead
 * of running to maxDuration with no log line at all.
 */
async function readMcpRequestBody(req: Request): Promise<McpBodyRead> {
  const body = req.clone().body;
  if (!body) return { ok: true, text: "" };
  // The clone tees the body, so the original carries a body exactly when
  // the clone does; the early return above is the only null case.
  const originalBody = req.body as ReadableStream<Uint8Array>;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), MCP_BODY_READ_TIMEOUT_MS);
  });
  // Release both tee branches (the clone being read here, and the original
  // request body) so a stalled or oversized body does not keep the incoming
  // connection referenced after the 408/413 is sent. Cancelling only the
  // clone branch hangs: the tee cancels the source only once both branches
  // are cancelled, and the original branch is never read on this path.
  // allSettled, not awaited, so a slow or failing source cancel cannot
  // delay the error response. The pending read, if any, is rejected by the
  // cancel; its rejection is swallowed where the read is created.
  const releaseBody = (reason: string): void => {
    void Promise.allSettled([reader.cancel(reason), originalBody.cancel(reason)]);
  };
  try {
    for (;;) {
      const readPromise = reader.read();
      // The release above cancels the reader while a read may be pending;
      // that rejects the read. Swallow it here so it never surfaces as an
      // unhandled rejection; the race below still observes the rejection.
      void readPromise.catch(() => undefined);
      const read = await Promise.race([readPromise, timeout]);
      if (read === "timeout") {
        // Do NOT await the release: awaiting cancel on one tee branch
        // hangs because the other branch is never read, and the release
        // above cancels both branches without waiting. The clone is
        // discarded and the connection is released once both branches
        // are cancelled.
        releaseBody("body-read-timeout");
        return {
          ok: false,
          status: 408,
          reason: "body-read-timeout",
          message: `Request Timeout: request body did not arrive within ${MCP_BODY_READ_TIMEOUT_MS}ms`
        };
      }
      const { done, value } = read;
      if (done) break;
      received += value.byteLength;
      if (received > MCP_MAX_REQUEST_BODY_BYTES) {
        releaseBody("body-too-large");
        return {
          ok: false,
          status: 413,
          reason: "body-too-large",
          message: `Payload Too Large: Request body must not exceed ${MCP_MAX_REQUEST_BODY_BYTES} bytes`
        };
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    // The stream errored (client disconnected mid-body). Same shape as the
    // SDK's unreadable-body 400.
    return {
      ok: false,
      status: 400,
      reason: "body-unreadable",
      message: "Parse error: the request body could not be read"
    };
  } finally {
    // The timer is always set: the promise executor above runs
    // synchronously when the promise is created, so there is no branch here.
    clearTimeout(timer);
  }
  return { ok: true, text: text + decoder.decode() };
}

/**
 * A JSON-RPC error response for a request answered before the inner handler
 * ran (stalled body, oversized body, unreadable body). Same error shape
 * the SDK uses for its own body errors.
 */
function mcpJsonErrorResponse(status: number, message: string): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message }, id: null },
    { status }
  );
}

/**
 * Wrap a response so `onComplete` runs exactly once when the client has
 * consumed the body, cancelled it, or it errored. The SSE stream stays
 * open until the single reply is done, so completion here is the only
 * accurate end of the exchange for the duration log and the slow-request
 * warn. A body-less response completes immediately.
 */
export function withMcpExchangeCompletion(
  res: Response,
  onComplete: () => void
): Response {
  if (!res.body) {
    onComplete();
    return res;
  }
  const reader = res.body.getReader();
  // onComplete runs exactly once in practice: the stream machinery calls
  // exactly one of pull-done, pull-error, or cancel for a given exchange
  // (a pull that is pending when the body is cancelled does not resume in
  // Node's stream implementation, and cancel on a closed or errored
  // stream does not invoke the source). There is no guard here because a
  // guard's second-call branch is unreachable and would fail the 100%
  // coverage gate.
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          onComplete();
          controller.close();
          return;
        }
        // When done is false, value is always the chunk; no guard here.
        controller.enqueue(value);
      } catch (error) {
        onComplete();
        controller.error(error);
      }
    },
    cancel(reason) {
      onComplete();
      return reader.cancel(reason).catch(() => undefined);
    }
  });
  return new Response(stream, { status: res.status, headers: res.headers });
}

/**
 * Build the GET/POST/DELETE handlers for one client's MCP endpoint.
 *
 * `instructions` is the server-level guidance a client reads on `initialize`;
 * only the first 512 characters are prioritized, so lead with the important
 * part.
 */
export function createMcpRouteHandlers(options: {
  client: McpClient;
  instructions?: string;
}): McpRouteHandlers {
  const handler = createMcpHandler((server) => registerMcpTools(server), {
    serverInfo: { name: "new-coworker", version: "1.0.0" },
    ...(options.instructions ? { instructions: options.instructions } : {})
  });

  const verifyToken = async (
    _req: Request,
    bearerToken?: string
  ): Promise<AuthInfo | undefined> => {
    if (!bearerToken || !looksLikeJwt(bearerToken)) return undefined;
    // Our own access tokens first (local HMAC, no network). A Supabase Auth
    // JWT falls through so a connector that signed in before this app was
    // the authorization server keeps working until it signs in again.
    const issued = verifyIssuedMcpAccessToken(bearerToken);
    const user = issued
      ? {
          userId: issued.userId,
          email: issued.email,
          oauthClientId: issued.clientId,
          aal: issued.aal
        }
      : await verifySupabaseAccessToken(bearerToken);
    if (!user) return undefined;
    // No connection-status stamp here. This point knows the user and the
    // client but NOT the business, and a status row without one is what
    // painted an admin's own connector onto every tenant's dashboard tile.
    // The stamp lives in mcpBusinessRoleOutcome (src/lib/mcp/auth.ts), where
    // the business is resolved and the call is authorized.
    return {
      token: bearerToken,
      clientId: user.userId,
      scopes: [],
      extra: {
        userId: user.userId,
        email: user.email,
        client: options.client,
        // Null (token without cid, or a Supabase JWT) stays off the extra
        // object so tools do not invent a client.
        ...(user.oauthClientId ? { oauthClientId: user.oauthClientId } : {}),
        // Absent on tokens issued before the claim, and on sessions with
        // no level. Tools treat that as not MFA.
        ...(user.aal ? { aal: user.aal } : {})
      }
    };
  };

  const authHandler = withMcpAuth(handler, verifyToken, {
    required: true,
    // The PATH-INSERTED metadata document, RFC 9728's canonical form for a
    // resource that lives at a path, and per client so each endpoint points
    // at the document that names it.
    resourceMetadataPath: mcpResourceMetadataPath(options.client)
  });

  const wrapped = async (req: Request): Promise<Response> => {
    const startedAt = Date.now();
    const client = mcpUserAgentFamily(req.headers.get("user-agent"));
    // A POST body that never finishes is answered here, in seconds, instead
    // of running to the platform's 300s kill with no log line at all. Only
    // JSON bodies are pre-read, the same condition the inner handler parses
    // on; anything else (a GET, a DELETE, a non-JSON POST the SDK 415s)
    // passes through untouched. A well-formed unauthenticated request still
    // gets its fast 401 below; only a body that never arrives is answered
    // 408 first, which is the bounded behavior this fix exists for.
    let method: string | undefined;
    if (
      req.method === "POST" &&
      (req.headers.get("content-type") || "").includes("application/json")
    ) {
      const read = await readMcpRequestBody(req);
      if (!read.ok) {
        logger.info("mcp request", {
          method: "unknown",
          client,
          durationMs: Date.now() - startedAt,
          status: read.status,
          reason: read.reason
        });
        return mcpJsonErrorResponse(read.status, read.message);
      }
      method = mcpRequestMethod(read.text);
    }

    // One warn if the exchange is still open after a minute, well before
    // the platform kills it. Unref'd so the timer alone can never hold a
    // function open; it fires only while the exchange keeps the invocation
    // alive. Cleared on completion, so it only ever fires while the
    // exchange is still open; no guard is needed inside it. Completion is
    // logged exactly once because the exchange wrapper calls onComplete
    // exactly once.
    const warnTimer = setTimeout(() => {
      logger.warn("mcp request slow", {
        method: method ?? "unknown",
        client,
        elapsedMs: Date.now() - startedAt
      });
    }, MCP_SLOW_REQUEST_WARN_MS);
    warnTimer.unref?.();
    const complete = (status: number): void => {
      clearTimeout(warnTimer);
      logger.info("mcp request", {
        method: method ?? "unknown",
        client,
        durationMs: Date.now() - startedAt,
        status
      });
    };

    const res = await withMcpAuthMeta(await authHandler(req));
    return withMcpExchangeCompletion(res, () => complete(res.status));
  };

  return { GET: wrapped, POST: wrapped, DELETE: wrapped };
}
