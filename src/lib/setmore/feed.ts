/**
 * Fetch a Setmore iCal feed without following it onto a private network.
 *
 * The owner pastes the URL. We resolve the host, refuse private and
 * link-local answers, and re-check every redirect. A redirect to metadata
 * or localhost is an error, not a calendar.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import type { Dispatcher } from "undici";
import { guardedFetch, type DnsLookupFn } from "@/lib/net/outbound-fetch";
import { isBlockedIp, normalizeSetmoreUrl } from "@/lib/setmore/urls";

const SETMORE_FEED_MAX_BYTES = 2_000_000;
const SETMORE_FEED_MAX_REDIRECTS = 3;
const FEED_TIMEOUT_MS = 10_000;

export type FeedLookup = (hostname: string) => Promise<string[]>;

async function defaultFeedLookup(hostname: string): Promise<string[]> {
  const records = await dnsLookup(hostname, { all: true });
  return records.map((record) => record.address);
}

/**
 * Adapt a feed lookup (string addresses) to the guardedFetch lookup
 * shape (address + family). The family comes from `net.isIP`; an
 * unparseable address still reaches guardedFetch, which treats it as
 * blocked before any connection is built.
 */
function toGuardedLookup(lookup: FeedLookup): DnsLookupFn {
  return async (hostname: string, _options: { all: true }) => {
    const addresses = await lookup(hostname);
    return addresses.map((address) => ({ address, family: net.isIP(address) }));
  };
}

export async function assertPublicFeedUrl(
  raw: string,
  lookup: FeedLookup = defaultFeedLookup
): Promise<string> {
  const normalized = normalizeSetmoreUrl(raw, { allowWebcal: true, label: "Calendar feed" });
  if (!normalized) {
    throw new Error("Calendar feed is empty.");
  }
  const url = new URL(normalized);
  const bare = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = bare.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(bare) ? [bare] : await lookup(url.hostname);
  if (addresses.length === 0 || addresses.some((address) => isBlockedIp(address))) {
    throw new Error("Calendar feed must be a public address.");
  }
  return normalized;
}

type FeedFetchResult =
  | { kind: "not_modified" }
  | { kind: "ok"; body: string; etag: string | null; url: string }
  | { kind: "error"; detail: string };

type FetchImpl = (input: string, init: RequestInit) => Promise<Response>;

export async function fetchIcsFeed(
  startUrl: string,
  opts: {
    etag?: string | null;
    fetchImpl?: FetchImpl;
    lookup?: FeedLookup;
    dispatcher?: Dispatcher;
  } = {}
): Promise<FeedFetchResult> {
  // The default fetch goes through guardedFetch, which resolves the host
  // once, refuses any private answer, and pins the connection to the
  // vetted address. The injected fetchImpl path (tests, and callers that
  // supply their own transport) keeps the manual redirect loop below.
  // The timeout is enforced by guardedFetch's own deadline (FEED_TIMEOUT_MS),
  // the same budget the AbortSignal.timeout in the init below carries.
  const lookup = opts.lookup ?? defaultFeedLookup;
  const fetchImpl =
    opts.fetchImpl ??
    ((input: string, init: RequestInit) =>
      guardedFetch(
        input,
        { method: init.method, headers: init.headers },
        {
          lookup: toGuardedLookup(lookup),
          dispatcher: opts.dispatcher,
          maxRedirects: SETMORE_FEED_MAX_REDIRECTS,
          timeoutMs: FEED_TIMEOUT_MS
        }
      ));
  let current: string;
  try {
    current = await assertPublicFeedUrl(startUrl, lookup);
  } catch (err) {
    return { kind: "error", detail: err instanceof Error ? err.message : String(err) };
  }

  const tooMany: FeedFetchResult = {
    kind: "error",
    detail: "calendar feed redirected too many times"
  };
  for (let hop = 0; hop <= SETMORE_FEED_MAX_REDIRECTS; hop += 1) {
    let res: Response;
    try {
      res = await fetchImpl(current, {
        method: "GET",
        redirect: "manual",
        headers: {
          accept: "text/calendar, text/plain",
          ...(opts.etag ? { "if-none-match": opts.etag } : {})
        },
        signal: AbortSignal.timeout(FEED_TIMEOUT_MS)
      });
    } catch (err) {
      return { kind: "error", detail: err instanceof Error ? err.message : "feed fetch failed" };
    }

    if (res.status === 304) return { kind: "not_modified" };
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location || hop === SETMORE_FEED_MAX_REDIRECTS) break;
      let next: string;
      try {
        next = await assertPublicFeedUrl(new URL(location, current).toString(), lookup);
      } catch (err) {
        return { kind: "error", detail: err instanceof Error ? err.message : String(err) };
      }
      current = next;
      continue;
    }
    if (!res.ok) return { kind: "error", detail: `calendar feed returned ${res.status}` };

    const declared = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > SETMORE_FEED_MAX_BYTES) {
      return { kind: "error", detail: "calendar feed is too large" };
    }
    const body = await res.text();
    if (body.length > SETMORE_FEED_MAX_BYTES) {
      return { kind: "error", detail: "calendar feed is too large" };
    }
    return { kind: "ok", body, etag: res.headers.get("etag"), url: current };
  }
  return tooMany;
}
