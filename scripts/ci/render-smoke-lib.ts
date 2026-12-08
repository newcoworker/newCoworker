/**
 * Pure helpers for the CI render-smoke check (scripts/ci/render-smoke.ts).
 *
 * The check builds the app, starts it against a local Supabase, signs in as
 * a Starter / Standard / Enterprise fixture user, and fetches every dashboard
 * route, failing on any server render error. These helpers are pure so the
 * unit suite can cover them without a running stack; the job itself is the
 * integration test.
 *
 * Cookie format (verified against @supabase/ssr 0.12.7, the version the app
 * uses): the session cookie is named `sb-<project-ref>-auth-token` where the
 * ref is the first label of the Supabase URL hostname, its value is
 * `base64-` + base64url(JSON session), and values longer than 3180 encoded
 * chars are split into numbered `key.0`, `key.1`, ... chunks on
 * percent-escape boundaries. buildSsrSessionCookies reproduces that
 * encoding exactly so the app reads the cookie back through its own
 * createServerClient.
 */

export type RenderSmokeRoute = {
  /** Path to fetch, e.g. "/dashboard/webchat". */
  path: string;
  /** True for pages that render without a session (pricing). */
  public?: boolean;
};

/** Every route the check fetches, per tier. See docs/render-smoke.md. */
export const RENDER_SMOKE_ROUTES: RenderSmokeRoute[] = [
  { path: "/dashboard" },
  { path: "/dashboard/webchat" },
  { path: "/dashboard/messenger" },
  { path: "/dashboard/whatsapp" },
  { path: "/dashboard/messages" },
  { path: "/dashboard/customers" },
  { path: "/dashboard/calls" },
  { path: "/dashboard/agents" },
  { path: "/dashboard/aiflows" },
  { path: "/dashboard/analytics" },
  { path: "/dashboard/bookings" },
  { path: "/dashboard/billing" },
  { path: "/dashboard/settings" },
  { path: "/dashboard/settings/account" },
  { path: "/dashboard/settings/business" },
  { path: "/dashboard/settings/channels" },
  { path: "/dashboard/settings/coworker" },
  { path: "/dashboard/settings/number" },
  { path: "/dashboard/settings/sidebar" },
  { path: "/dashboard/settings/team" },
  { path: "/dashboard/notifications" },
  { path: "/dashboard/memory" },
  { path: "/dashboard/tasks" },
  { path: "/pricing", public: true },
  { path: "/es/pricing", public: true }
];

/**
 * Strings whose presence in a fetched body means the Next.js error boundary
 * rendered instead of the page. These are matched as RENDERED markup, not
 * bare substrings: the `errorPage` messages ship to the client on every page
 * (GLOBAL_CLIENT_MESSAGE_PATHS in src/i18n/client-messages.ts), so the bare
 * heading and digest label appear in the client messages bundle of a healthy
 * page too. The heading is therefore matched only as h1 content, and the
 * digest label only when followed by a real digest value (the bundle carries
 * the "{digest}" placeholder, never a value). The bare word "digest" is
 * deliberately NOT a marker: it appears in normal content (calls "AI
 * digest", aiflows portal digest, notification digest labels).
 */
export const RENDER_ERROR_MARKERS: string[] = [
  "Something went wrong on our side",
  "Algo salió mal de nuestro lado",
  "Application error",
  "Error reference:",
  "Referencia del error:",
  "passed directly to Client Components"
];

/** Rendered-markup patterns for the markers above, in the same order. */
const RENDER_ERROR_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: "Something went wrong on our side", pattern: /<h1[^>]*>Something went wrong on our side<\/h1>/ },
  { label: "Algo salió mal de nuestro lado", pattern: /<h1[^>]*>Algo salió mal de nuestro lado<\/h1>/ },
  // Next.js default error text; not in the client messages, so a plain match is safe.
  { label: "Application error", pattern: /Application error/ },
  // A real digest value (alphanumeric), never the "{digest}" placeholder the bundle carries.
  { label: "Error reference:", pattern: /Error reference: [A-Za-z0-9_-]{4,}/ },
  { label: "Referencia del error:", pattern: /Referencia del error: [A-Za-z0-9_-]{4,}/ },
  // React rejects a function passed from a server component to a client
  // component (#2412: hrefFor). The HTML render succeeds (SSR calls the
  // function fine), so no error boundary appears in the visible HTML; the
  // rejection surfaces in the RSC payload embedded in the page, which is
  // why this marker is matched against the whole body. A plain match is
  // safe: this is a React error string, never normal page content.
  { label: "passed directly to Client Components", pattern: /passed directly to Client Components/ }
];

/** Markers from RENDER_ERROR_MARKERS present in `body` as rendered markup, in marker order. */
export function findRenderErrorMarkers(body: string): string[] {
  return RENDER_ERROR_PATTERNS.filter(({ pattern }) => pattern.test(body)).map(
    ({ label }) => label
  );
}

/** Loopback hostnames a local URL may use. */
const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1"]);

/** True only for a local URL: plain http on a loopback host. */
function isLocalHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" && LOCAL_HOSTNAMES.has(parsed.hostname);
  } catch {
    return false;
  }
}

/** True only for a local Supabase URL (http on loopback). Anything else is a refusal. */
export function isLocalSupabaseUrl(url: string): boolean {
  return isLocalHttpUrl(url);
}

/** True only for a local app URL (http on loopback). Anything else is a refusal. */
export function isLocalAppUrl(url: string): boolean {
  return isLocalHttpUrl(url);
}

/** The session shape signInWithPassword returns (the part the cookie carries). */
export type SsrSession = {
  access_token: string;
  refresh_token: string;
  token_type?: string;
  expires_in?: number;
  expires_at?: number;
  user?: unknown;
};

/**
 * The @supabase/ssr storage key for a Supabase URL:
 * `sb-<hostname first label>-auth-token`. For the local stack
 * (http://127.0.0.1:54321) that is `sb-127-auth-token`.
 */
export function ssrStorageKey(supabaseUrl: string): string {
  const hostname = new URL(supabaseUrl).hostname;
  return `sb-${hostname.split(".")[0]}-auth-token`;
}

/**
 * Encode a session into the @supabase/ssr session cookie(s): the value is
 * `base64-` + base64url(JSON session), chunked at 3180 encoded chars the
 * same way @supabase/ssr does (numbered `key.0`, `key.1`, ...).
 */
export function buildSsrSessionCookies(
  session: SsrSession,
  supabaseUrl: string
): Array<{ name: string; value: string }> {
  const key = ssrStorageKey(supabaseUrl);
  const value = `base64-${Buffer.from(JSON.stringify(session), "utf8").toString("base64url")}`;
  return chunkCookieValue(key, value);
}

/**
 * Split a cookie value the @supabase/ssr way: URI-encode it, and if it is
 * longer than `maxChunkSize` (3180 by default) split it into numbered
 * chunks on percent-escape boundaries, each chunk holding the decoded piece.
 * Mirrors @supabase/ssr's createChunks so the app's combineChunks reads
 * the pieces back exactly.
 */
export function chunkCookieValue(
  name: string,
  value: string,
  maxChunkSize = 3180
): Array<{ name: string; value: string }> {
  const resolvedChunkSize = maxChunkSize;
  let encodedValue = encodeURIComponent(value);
  if (encodedValue.length <= resolvedChunkSize) {
    return [{ name, value }];
  }
  const chunks: string[] = [];
  while (encodedValue.length > 0) {
    let encodedChunkHead = encodedValue.slice(0, resolvedChunkSize);
    // Do not cut inside a %XX escape.
    const lastEscapePos = encodedChunkHead.lastIndexOf("%");
    if (lastEscapePos > resolvedChunkSize - 3) {
      encodedChunkHead = encodedChunkHead.slice(0, lastEscapePos);
    }
    let valueHead = "";
    // Do not split along a multi-byte UTF-8 boundary: keep trimming the
    // last escape until the head decodes cleanly.
    while (encodedChunkHead.length > 0) {
      try {
        valueHead = decodeURIComponent(encodedChunkHead);
        break;
      } catch (error) {
        if (
          error instanceof URIError &&
          encodedChunkHead[encodedChunkHead.length - 3] === "%" &&
          encodedChunkHead.length > 3
        ) {
          encodedChunkHead = encodedChunkHead.slice(0, encodedChunkHead.length - 3);
        } else {
          throw error;
        }
      }
    }
    chunks.push(valueHead);
    encodedValue = encodedValue.slice(encodedChunkHead.length);
  }
  return chunks.map((chunkValue, i) => ({ name: `${name}.${i}`, value: chunkValue }));
}

/** Lines of a server log that report a render error ("Error: ..."). */
export function findServerLogErrors(log: string): string[] {
  if (!log) return [];
  return log.split("\n").filter((line) => line.includes("Error:"));
}

/**
 * Server-log Error lines written at or after a byte `baseline` (the byte
 * offset logBaseline records). The baseline is a BYTE count, so the log must
 * be sliced as a Buffer first and decoded after: slicing the decoded string
 * by a byte offset drops the "Error:" prefix of later lines whenever
 * non-ASCII text before the baseline makes byte and char counts differ.
 * The baseline always falls on a character boundary (it was the end of the
 * file at an earlier read), so decoding the sliced Buffer is exact.
 */
export function findServerLogErrorsSince(log: Buffer, baseline: number): string[] {
  return findServerLogErrors(log.subarray(baseline).toString("utf8"));
}

/**
 * True when a redirect Location is a bounce back to /login, meaning the
 * session was not accepted. The proxy builds the unauthenticated redirect
 * with NextResponse.redirect on a cloned nextUrl (src/proxy.ts), so the
 * Location is absolute (http://localhost:3000/login?redirectTo=...); a bare
 * startsWith("/login") never matches it and the bounce counts as a pass.
 * Resolve against the app URL and compare the pathname. A null or
 * unparseable Location is not a login bounce.
 */
export function isLoginRedirect(location: string | null, appUrl: string): boolean {
  if (location === null) return false;
  try {
    return new URL(location, appUrl).pathname === "/login";
  } catch {
    return false;
  }
}
