/**
 * guardedFetch: fetch an owner-supplied URL with SSRF guardrails.
 *
 * Per hop, in order:
 *  1. The URL is parsed with parsePublicUrl (https only by default,
 *     no userinfo, no blocked hostname, no bare IP host).
 *  2. The hostname is resolved exactly once (dns.lookup all:true) and
 *     the whole answer is vetted: any blocked address refuses the hop.
 *  3. The connection is pinned to the vetted addresses with an undici
 *     Agent whose lookup returns only those addresses, so a second
 *     resolution cannot smuggle in a different (private) address
 *     between the check and the connect. SNI and Host stay the
 *     hostname.
 *  4. Redirects are followed manually (maxRedirects, default 5) and
 *     every Location is re-validated and re-resolved the same way.
 *     301/302/303 downgrade a POST to GET with no body; a 303 leaves a
 *     HEAD request as HEAD. A downgrade also strips the headers that
 *     describe the body (content-type, content-length and the rest),
 *     so the next hop never carries a content-length with no body.
 *     307/308 keep method and body.
 *     Pass manualRedirects to get 3xx responses back instead of
 *     following them (fetch's `redirect: "manual"`), for callers that
 *     re-validate the Location and rebuild per-hop headers themselves.
 *
 * The response body is buffered as raw bytes and returned as a standard
 * Response, so binary bodies come back intact. Bodies are capped by
 * maxBytes (default 5 MB); a larger body stops reading and rejects with
 * a body_too_large error. No Accept-Encoding header is ever sent, so
 * servers answer with an unencoded body. `lookup` and `dispatcher` are
 * injectable for tests; the timeout is one overall deadline for the whole
 * call, and an external signal is forwarded (an already-aborted signal
 * rejects before any lookup).
 *
 * On abort or error, the agents guardedFetch built are destroyed (not
 * closed: close would wait out a pending connect), which also aborts a
 * request still in its connect phase, before onRequestStart ever runs.
 * A redirect that changes origin drops Authorization, Proxy-Authorization
 * and Cookie from the next hop, the way standard fetch does.
 */

import dns from "node:dns";
import { Agent, type Dispatcher } from "undici";
import {
  isBlockedAddress,
  parsePublicUrl
} from "../../../supabase/functions/_shared/net/outbound_url";

export type LookupAddress = { address: string; family: number };

export type DnsLookupFn = (
  hostname: string,
  options: { all: true }
) => Promise<LookupAddress[]>;

export type GuardedFetchInit = {
  method?: string;
  headers?: Record<string, string> | [string, string][] | Headers;
  body?: string | Uint8Array | null;
  signal?: AbortSignal;
};

export type GuardedFetchOptions = {
  lookup?: DnsLookupFn;
  dispatcher?: Dispatcher;
  allowHttp?: boolean;
  maxRedirects?: number;
  timeoutMs?: number;
  maxBytes?: number;
  /**
   * Hand 3xx responses back to the caller instead of following them,
   * like fetch with `redirect: "manual"`. For callers that re-validate
   * the Location and rebuild per-hop headers themselves: following a
   * redirect here would strip Authorization on an origin change, which
   * is wrong when the caller must authenticate every hop (CalDAV's
   * outer redirect loop, iCloud's cross-origin pNN-caldav hop).
   * The other sites keep the default follow behavior.
   */
  manualRedirects?: boolean;
};

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_BYTES = 5_000_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Statuses that must carry a null body: the Response constructor throws
 * a TypeError on any body for these, even an empty one. 101 is not a
 * valid Response status (only 200-599), so it is not listed.
 */
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * Headers that describe a request body. When a redirect drops the body,
 * these must go with it: a leftover content-length with no body can make
 * the next hop fail, and the rest describe a body that is no longer
 * there. This is the fetch spec's removal set (content-encoding,
 * content-language, content-location, content-type) plus content-length.
 */
const BODY_HEADERS = [
  "content-encoding",
  "content-language",
  "content-length",
  "content-location",
  "content-type",
];

/** Headers that must not travel to a different origin on a redirect. */
const CROSS_ORIGIN_STRIP_HEADERS = [
  "authorization",
  "proxy-authorization",
  "cookie"
];

/**
 * Destroy agents without waiting for their pending work. Agent.close()
 * waits out a pending connect (up to the undici connect timeout), so a
 * timed-out fetch would only settle long after its deadline; destroy
 * tears the connection down at once. Never rejects.
 */
function destroyAgents(agents: Agent[]): Promise<PromiseSettledResult<void>[]> {
  return Promise.allSettled(agents.map((agent) => agent.destroy()));
}

/**
 * Race a promise against an AbortSignal: when the signal aborts, the
 * race rejects with the signal's reason. The listener is removed when
 * the promise settles, so a promise that outlives the call (a hanging
 * DNS lookup cannot be cancelled) cannot leak listeners. A rejection of
 * the raced promise after the race already settled is still handled by
 * the attached handlers, so no unhandled rejection escapes.
 */
function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * A dns.lookup-shaped function that always answers with the vetted
 * addresses, whatever the hostname, and never consults DNS again.
 * Honors the `all` option (array) and the single-address form, and
 * filters by `family` when one is requested.
 */
export function createPinnedLookup(addresses: LookupAddress[]): typeof dns.lookup {
  const pinned = addresses.map((a) => ({ address: a.address, family: a.family }));
  const lookup = ((hostname: string, options: unknown, callback?: unknown) => {
    const cb =
      typeof callback === "function"
        ? (callback as (...args: unknown[]) => void)
        : (options as (...args: unknown[]) => void);
    const opts =
      typeof options === "object" && options !== null
        ? (options as { all?: boolean; family?: number })
        : {};
    if (typeof cb !== "function") {
      throw new Error("pinned lookup requires a callback");
    }
    let list = pinned;
    if (opts.family === 4 || opts.family === 6) {
      list = pinned.filter((a) => a.family === opts.family);
    }
    if (list.length === 0) {
      const err = new Error(`ENOTFOUND ${hostname}`) as NodeJS.ErrnoException;
      err.code = "ENOTFOUND";
      cb(err);
    } else if (opts.all) {
      cb(null, list.map((a) => ({ ...a })));
    } else {
      cb(null, list[0].address, list[0].family);
    }
  }) as typeof dns.lookup;
  return lookup;
}

/** An undici Agent pinned to the vetted addresses (see module docs). */
export function buildPinnedAgent(addresses: LookupAddress[]): Agent {
  return new Agent({ connect: { lookup: createPinnedLookup(addresses) } });
}

function toHeaders(raw: unknown): Headers {
  const headers = new Headers();
  if (raw instanceof Headers) {
    raw.forEach((value, name) => headers.append(name, value));
  } else if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      headers.append(String(raw[i]), String(raw[i + 1]));
    }
  } else if (raw && typeof raw === "object") {
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
      if (Array.isArray(value)) {
        for (const item of value) headers.append(name, String(item));
      } else if (value !== undefined) {
        headers.append(name, String(value));
      }
    }
  }
  return headers;
}

type RawHopResponse = { statusCode: number; headers: unknown; body: Buffer };

/**
 * A standard Response for one hop: the raw body bytes verbatim, with a
 * null body for statuses the Response constructor forbids one on. A
 * plain Uint8Array copy: Buffer itself is not a BodyInit in the DOM
 * types, and the copy keeps the raw bytes intact. Null-body statuses
 * get a null body: the constructor throws a TypeError on any body for
 * 204/205/304, even an empty one.
 */
function buildResponse(hop: RawHopResponse, headers: Headers): Response {
  return new Response(
    NULL_BODY_STATUSES.has(hop.statusCode) ? null : new Uint8Array(hop.body),
    {
      status: hop.statusCode,
      headers,
    },
  );
}

/**
 * One request through a dispatcher, driving the low-level dispatch
 * handler directly so the body is passed through verbatim (undici's
 * web fetch would stream it) and an abort is honored even by a
 * dispatcher whose controller ignores aborts. The body is kept as raw
 * bytes, never decoded as text, and capped at maxBytes: once the cap
 * is passed the request is aborted and the call rejects with
 * body_too_large.
 */
function dispatchRequest(
  dispatcher: Dispatcher,
  input: {
    origin: string;
    path: string;
    method: string;
    headers?: Record<string, string> | [string, string][] | Headers;
    body?: string | Uint8Array | null;
    signal?: AbortSignal;
    maxBytes: number;
  }
): Promise<RawHopResponse> {
  return new Promise((resolve, reject) => {
    let statusCode = 0;
    let headers: unknown = {};
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let controller: Dispatcher.DispatchController | null = null;
    let done = false;
    const signal = input.signal;
    const fail = (err: unknown) => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", onAbort);
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onAbort = () => {
      const reason = signal?.reason;
      controller?.abort(reason);
      fail(reason);
    };
    // No already-aborted pre-check here: guardedFetch races the lookup
    // against this same signal before dispatching, so a call that
    // reaches dispatchRequest with an aborted signal cannot happen;
    // an abort mid-flight is handled by onAbort above.
    signal?.addEventListener("abort", onAbort, { once: true });
    const handler: Dispatcher.DispatchHandler = {
      onRequestStart(c) {
        controller = c;
      },
      onResponseStart(_c, status, responseHeaders) {
        statusCode = status;
        headers = responseHeaders;
      },
      onResponseData(_c, chunk) {
        if (done) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        chunks.push(buffer);
        totalBytes += buffer.length;
        if (totalBytes > input.maxBytes) {
          controller?.abort(new Error("body_too_large"));
          fail(new Error("body_too_large"));
        }
      },
      onResponseEnd() {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        resolve({ statusCode, headers, body: Buffer.concat(chunks) });
      },
      onResponseError(_c, err) {
        fail(err);
      }
    };
    try {
      dispatcher.dispatch(
        {
          origin: input.origin,
          path: input.path,
          method: input.method,
          headers: input.headers,
          body: input.body ?? undefined
        },
        handler
      );
    } catch (err) {
      fail(err);
    }
  });
}

export async function guardedFetch(
  input: string | URL,
  init: GuardedFetchInit = {},
  opts: GuardedFetchOptions = {}
): Promise<Response> {
  const allowHttp = opts.allowHttp ?? false;
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const manualRedirects = opts.manualRedirects ?? false;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const lookup: DnsLookupFn =
    opts.lookup ??
    ((hostname: string, options: { all: true }) =>
      dns.promises.lookup(hostname, options) as Promise<LookupAddress[]>);

  // An already-aborted signal rejects before any lookup runs.
  init.signal?.throwIfAborted();

  const aborter = new AbortController();
  const timer = setTimeout(
    () => aborter.abort(new DOMException("guardedFetch timed out", "TimeoutError")),
    timeoutMs
  );
  const onExternalAbort = () => aborter.abort(init.signal?.reason);
  init.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const agents: Agent[] = [];
  // On abort, destroy the agents built so far at once: that aborts a
  // request still in its connect phase, before onRequestStart ever runs
  // and hands dispatchRequest a controller to abort with. The finally
  // below destroys them again on every exit path.
  const onAbortDestroy = () => {
    void destroyAgents(agents);
  };
  aborter.signal.addEventListener("abort", onAbortDestroy, { once: true });

  try {
    let current = parsePublicUrl(typeof input === "string" ? input : input.toString(), {
      allowHttp
    });
    if (!current) throw new Error("invalid_url");
    let method = (init.method ?? "GET").toUpperCase();
    let body: string | Uint8Array | null = init.body ?? null;
    // One owned copy of the request headers, so a redirect can drop
    // sensitive headers without touching the caller's object. No
    // Accept-Encoding is ever sent, so servers answer unencoded.
    const headers = toHeaders(init.headers);
    headers.delete("accept-encoding");
    let redirectsUsed = 0;

    while (true) {
      aborter.signal.throwIfAborted();
      let answers: LookupAddress[];
      try {
        // Race the lookup against the deadline: a hanging lookup must
        // not keep the call pending past timeoutMs (or past a caller
        // abort). The abort reason is the contract when it fires, so
        // it is rethrown here rather than folded into dns_failure.
        answers = await raceWithSignal(
          lookup(current.hostname, { all: true }),
          aborter.signal,
        );
      } catch {
        if (aborter.signal.aborted) throw aborter.signal.reason;
        throw new Error("dns_failure");
      }
      if (answers.length === 0) throw new Error("dns_failure");
      if (answers.some((a) => isBlockedAddress(a.address))) {
        throw new Error("private_address");
      }

      const dispatcher: Dispatcher =
        opts.dispatcher ?? buildPinnedAgent(answers);
      if (!opts.dispatcher) agents.push(dispatcher as Agent);
      const hop = await dispatchRequest(dispatcher, {
        origin: current.origin,
        path: current.pathname + current.search,
        method,
        headers,
        body,
        signal: aborter.signal,
        maxBytes
      });
      const responseHeaders = toHeaders(hop.headers);
      const location = responseHeaders.get("location");
      if (REDIRECT_STATUSES.has(hop.statusCode) && location) {
        if (manualRedirects) {
          // Hand the 3xx back: the caller re-validates the Location
          // and decides the next hop itself. Following it here would
          // strip Authorization on an origin change.
          return buildResponse(hop, responseHeaders);
        }
        if (redirectsUsed >= maxRedirects) throw new Error("too_many_redirects");
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, current);
        } catch {
          throw new Error("invalid_url");
        }
        const next = parsePublicUrl(nextUrl.toString(), { allowHttp });
        if (!next) throw new Error("invalid_url");
        if (next.origin !== current.origin) {
          for (const name of CROSS_ORIGIN_STRIP_HEADERS) headers.delete(name);
        }
        if (
          hop.statusCode === 303 ||
          ((hop.statusCode === 301 || hop.statusCode === 302) && method === "POST")
        ) {
          // A 303 leaves HEAD alone (it has no body to drop); every
          // other method becomes GET. The body is dropped, so the
          // headers that describe it go too, or the next hop would
          // carry a content-length with no body.
          if (method !== "HEAD") {
            method = "GET";
          }
          body = null;
          for (const name of BODY_HEADERS) headers.delete(name);
        }
        current = next;
        redirectsUsed += 1;
        continue;
      }
      return buildResponse(hop, responseHeaders);
    }
  } catch (err) {
    // Destroying the agents on abort errors a pending request with
    // ClientDestroyedError, which would mask why the call ended. When
    // the abort fired, the abort reason is the contract: TimeoutError
    // for the deadline, the caller's reason for an external abort.
    if (aborter.signal.aborted) throw aborter.signal.reason;
    throw err;
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", onExternalAbort);
    aborter.signal.removeEventListener("abort", onAbortDestroy);
    await destroyAgents(agents);
  }
}
