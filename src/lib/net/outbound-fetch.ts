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
 *     301/302/303 downgrade a POST to GET with no body; 307/308 keep
 *     method and body.
 *
 * The response body is buffered and returned as a standard Response.
 * `lookup` and `dispatcher` are injectable for tests; the timeout is
 * one overall deadline for the whole call, and an external signal is
 * forwarded (an already-aborted signal rejects before any lookup).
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
};

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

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
  if (Array.isArray(raw)) {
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

type RawHopResponse = { statusCode: number; headers: unknown; text: string };

/**
 * One request through a dispatcher, driving the low-level dispatch
 * handler directly so the body is passed through verbatim (undici's
 * web fetch would stream it) and an abort is honored even by a
 * dispatcher whose controller ignores aborts.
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
  }
): Promise<RawHopResponse> {
  return new Promise((resolve, reject) => {
    let statusCode = 0;
    let headers: unknown = {};
    const chunks: Buffer[] = [];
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
    if (signal && signal.aborted) {
      fail(signal.reason);
      return;
    }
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
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      },
      onResponseEnd() {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        resolve({ statusCode, headers, text: Buffer.concat(chunks).toString("utf8") });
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
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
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
  try {
    let current = parsePublicUrl(typeof input === "string" ? input : input.toString(), {
      allowHttp
    });
    if (!current) throw new Error("invalid_url");
    let method = (init.method ?? "GET").toUpperCase();
    let body: string | Uint8Array | null = init.body ?? null;
    const headers = init.headers;
    let redirectsUsed = 0;

    while (true) {
      aborter.signal.throwIfAborted();
      let answers: LookupAddress[];
      try {
        answers = await lookup(current.hostname, { all: true });
      } catch {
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
        signal: aborter.signal
      });
      const responseHeaders = toHeaders(hop.headers);
      const location = responseHeaders.get("location");
      if (REDIRECT_STATUSES.has(hop.statusCode) && location) {
        if (redirectsUsed >= maxRedirects) throw new Error("too_many_redirects");
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, current);
        } catch {
          throw new Error("invalid_url");
        }
        const next = parsePublicUrl(nextUrl.toString(), { allowHttp });
        if (!next) throw new Error("invalid_url");
        if (
          hop.statusCode === 303 ||
          ((hop.statusCode === 301 || hop.statusCode === 302) && method === "POST")
        ) {
          method = "GET";
          body = null;
        }
        current = next;
        redirectsUsed += 1;
        continue;
      }
      return new Response(hop.text, { status: hop.statusCode, headers: responseHeaders });
    }
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", onExternalAbort);
    await Promise.allSettled(agents.map((a) => a.close()));
  }
}
