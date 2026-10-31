/**
 * The direct (first-party OAuth) half of the workspace proxy.
 *
 * Given a base URL, a bearer token, and the workspace request shape, this
 * calls the provider itself. It is provider-agnostic: the Microsoft client
 * supplies `https://graph.microsoft.com` and the Google client supplies
 * `https://www.googleapis.com`.
 *
 * Callers cannot tell which provider served them. Four details are easy to
 * get subtly wrong, carried over from the old broker's HTTP client:
 *
 * 1. QUERY MERGING. Params are merged onto the endpoint with
 *    `URL.searchParams.set`, so an endpoint that ALREADY carries a query
 *    string keeps it, matching the previous client. Several callers build
 *    their own (`?$select=...`) and then pass `params` too.
 * 2. HEADERS ARRIVE BARE. There is no middleman, so
 *    `Prefer: outlook.timezone="UTC"` must be sent as-is.
 * 3. `data: {}` STILL SENDS A BODY. axios serializes an empty object to `{}`;
 *    treating it as "no body" makes Graph reject the call.
 * 4. AN EMPTY 204 BODY IS `""`, NOT `null`. That is axios's default
 *    `transformResponse`, and Graph 204s on event delete.
 *
 * Deliberately built on `fetch`. The error thrown here carries
 * `.response.status` and `.response.data`, which is what
 * `directErrorResponse` in ./proxy.ts reads.
 */

import type { WorkspaceProxyResponse } from "./types";

/** Outbound budget per provider call when the caller does not set a shorter one. */
export const DIRECT_TRANSPORT_TIMEOUT_MS = 20_000;

/** A positive finite budget, or the default. Zero, NaN, and negatives do not abort immediately. */
function directTransportBudgetMs(timeoutMs: number | undefined): number {
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) return timeoutMs;
  return DIRECT_TRANSPORT_TIMEOUT_MS;
}

export type DirectRequestSpec = {
  /** Provider-relative path, e.g. "/v1.0/me/sendMail". May carry its own query. */
  endpoint: string;
  method?: string;
  data?: unknown;
  params?: Record<string, string | number | boolean>;
  headers?: Record<string, string>;
  /** Abort after this many milliseconds when `signal` is omitted. */
  timeoutMs?: number;
  /** When set, this aborts the fetch. No second timer is started. */
  signal?: AbortSignal;
};

/**
 * A non-2xx provider response. The proxy throws on those, and this error is
 * the shape that throw uses.
 *
 * `response` is the axios-shaped payload `proxyErrorResponse` destructures, so
 * `workspaceProxyStatusForBusiness` can turn a 403 back into `{ status, data }`
 * for callers that branch on the code.
 */
export class DirectTransportError extends Error {
  public readonly response: { status: number; data: unknown };

  constructor(
    status: number,
    data: unknown,
    public readonly code:
      | "request_failed"
      | "upstream_timeout"
      | "upstream_unreachable" = "request_failed"
  ) {
    super(`Provider request failed (${status})`);
    this.name = "DirectTransportError";
    this.response = { status, data };
  }
}

/** A transport failure with no HTTP response at all (DNS, timeout, reset). */
export class DirectTransportUnreachable extends Error {
  constructor(
    public readonly code: "upstream_timeout" | "upstream_unreachable",
    message: string
  ) {
    super(message);
    this.name = "DirectTransportUnreachable";
  }
}

function buildUrl(
  baseUrl: string,
  endpoint: string,
  params: DirectRequestSpec["params"]
): string {
  // `endpoint` may already carry a query string; URL keeps it and
  // searchParams.set merges on top, matching the previous client.
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}${endpoint}`);
  for (const [key, value] of Object.entries(params ?? {})) {
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

/**
 * Parses the body the way axios does by default: JSON when it parses, the raw
 * text otherwise, and `""` for an empty body (notably a 204).
 */
function abortError(): Error {
  const err = new Error("aborted");
  err.name = "AbortError";
  return err;
}

/**
 * Reads the body while `signal` is still armed. A slow body must not outlive
 * the same timer that aborted the headers.
 */
async function readBody(res: Response, signal: AbortSignal): Promise<unknown> {
  let text = "";
  try {
    text = await new Promise<string>((resolve, reject) => {
      const fail = () => reject(abortError());
      if (signal.aborted) {
        fail();
        return;
      }
      const onAbort = () => fail();
      signal.addEventListener("abort", onAbort, { once: true });
      res.text().then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        }
      );
    });
  } catch (err) {
    if ((err as Error)?.name === "AbortError") throw err;
    return "";
  }
  if (text.length === 0) return "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Performs one authenticated provider request.
 *
 * Returns `{ status, data }` on 2xx. Throws `DirectTransportError` on any
 * other status (a non-2xx is a failure, not a returned body) and
 * `DirectTransportUnreachable` when no response arrived at all.
 */
export async function directProviderRequest(
  baseUrl: string,
  accessToken: string,
  spec: DirectRequestSpec
): Promise<WorkspaceProxyResponse> {
  const method = (spec.method ?? "GET").toUpperCase();
  const url = buildUrl(baseUrl, spec.endpoint, spec.params);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    // Custom headers land unprefixed; see the module doc.
    ...(spec.headers ?? {})
  };

  // `data: {}` is a real body. Only an absent/undefined `data` means no body.
  const hasBody = spec.data !== undefined && method !== "GET" && method !== "HEAD";
  if (hasBody) headers["Content-Type"] = "application/json";

  const ac = new AbortController();
  const follow = spec.signal;
  if (follow?.aborted) {
    throw new DirectTransportUnreachable("upstream_timeout", "Provider request timed out");
  }
  const onAbort = () => ac.abort();
  if (follow) follow.addEventListener("abort", onAbort, { once: true });
  // A caller-supplied signal is the deadline. A fresh timer here would
  // start only once fetch begins, after token refresh, and outlive it.
  const timeout = follow
    ? null
    : setTimeout(() => ac.abort(), directTransportBudgetMs(spec.timeoutMs));
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: hasBody ? JSON.stringify(spec.data) : undefined,
      signal: ac.signal
    });
    const data = await readBody(res, ac.signal);
    if (!res.ok) throw new DirectTransportError(res.status, data);
    return { status: res.status, data };
  } catch (err) {
    if (err instanceof DirectTransportError) throw err;
    const aborted = (err as Error)?.name === "AbortError" || ac.signal.aborted;
    throw new DirectTransportUnreachable(
      aborted ? "upstream_timeout" : "upstream_unreachable",
      aborted ? "Provider request timed out" : "Provider unreachable"
    );
  } finally {
    if (timeout) clearTimeout(timeout);
    follow?.removeEventListener("abort", onAbort);
  }
}
