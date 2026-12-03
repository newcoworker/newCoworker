/**
 * Pure helpers for the CI render-smoke check (scripts/ci/render-smoke.ts).
 *
 * The check builds the app, starts it against a local Supabase, signs in as
 * a Starter / Standard / Enterprise fixture user, and fetches every dashboard
 * route, failing on any server render error. These helpers are pure so the
 * unit suite can cover them without a running stack; the job itself is the
 * integration test.
 *
 * STUB: the detection / guard / cookie functions below are placeholders.
 * They return the "safe" wrong answer on purpose so the fail-first tests in
 * tests/render-smoke.test.ts fail for the right reason. The real
 * implementation lands in the next commit.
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
 * rendered instead of the page. The bare word "digest" is deliberately NOT
 * here: it appears in normal content (calls "AI digest", aiflows portal
 * digest, notification digest labels), so the digest is detected by its
 * full label ("Error reference:" / "Referencia del error:") instead.
 */
export const RENDER_ERROR_MARKERS: string[] = [
  "Something went wrong on our side",
  "Algo salió mal de nuestro lado",
  "Application error",
  "Error reference:",
  "Referencia del error:"
];

/** Markers from RENDER_ERROR_MARKERS present in `body`, in marker order. */
export function findRenderErrorMarkers(_body: string): string[] {
  return [];
}

/** True only for a local Supabase URL (http on loopback). Anything else is a refusal. */
export function isLocalSupabaseUrl(_url: string): boolean {
  return true;
}

/** True only for a local app URL (http on loopback). Anything else is a refusal. */
export function isLocalAppUrl(_url: string): boolean {
  return true;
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
export function ssrStorageKey(_supabaseUrl: string): string {
  return "";
}

/**
 * Encode a session into the @supabase/ssr session cookie(s): the value is
 * `base64-` + base64url(JSON session), chunked at 3180 encoded chars the
 * same way @supabase/ssr does (numbered `key.0`, `key.1`, ...).
 */
export function buildSsrSessionCookies(
  _session: SsrSession,
  _supabaseUrl: string
): Array<{ name: string; value: string }> {
  return [];
}

/**
 * Split a cookie value the @supabase/ssr way: URI-encode it, and if it is
 * longer than `maxChunkSize` (3180 by default) split it into numbered
 * chunks on percent-escape boundaries, each chunk holding the decoded piece.
 */
export function chunkCookieValue(
  _name: string,
  _value: string,
  _maxChunkSize = 3180
): Array<{ name: string; value: string }> {
  return [];
}

/** Lines of a server log that report a render error ("Error: ..."). */
export function findServerLogErrors(_log: string): string[] {
  return [];
}
