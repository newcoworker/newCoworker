/**
 * First-party Zoom OAuth (authorization-code flow), the primary
 * path for Zoom. This module owns everything that talks to zoom.us/oauth:
 *
 *   - the signed `state` parameter binding an authorize redirect to a
 *     business (HMAC, 10-minute expiry, no server-side session storage);
 *   - the authorize-URL builder for /api/integrations/zoom/connect;
 *   - code exchange, refresh (Zoom ROTATES refresh tokens), and revoke;
 *   - the users/me profile fetch used to label the dashboard card.
 *
 * Credentials come from ZOOM_CLIENT_ID / ZOOM_CLIENT_SECRET (the published
 * "New Coworker OAuth" Marketplace app); the redirect URI is derived from
 * NEXT_PUBLIC_APP_URL. The production and development clients each register
 * their own callback path (/api/integrations/zoom/callback and
 * /api/integrations/zoom/dev/callback).
 *
 * DUAL CLIENT. The same Marketplace app carries two credential pairs, and a
 * pending UPDATE (a new scope, a new event subscription) exists only on the
 * DEVELOPMENT client until Zoom approves it. So a Zoom reviewer testing the
 * update has to authorize against the development client id, while every real
 * tenant keeps using production. `resolveZoomClientEnvForBusiness` picks per
 * business, the choice rides inside the signed state, and it is persisted on
 * the connection: refresh and revoke MUST present the same pair that minted
 * the grant or Zoom answers invalid_client.
 */
import { createOAuthStateCodec } from "@/lib/oauth/state";

export const ZOOM_OAUTH_BASE_URL = "https://zoom.us/oauth";
export const ZOOM_API_BASE_URL = "https://api.zoom.us/v2";
/** Outbound budget per OAuth/API call: fail fast on a stuck upstream. */
export const ZOOM_REQUEST_TIMEOUT_MS = 15_000;
/** Authorize round-trips older than this are refused. */
export const ZOOM_STATE_TTL_MS = 10 * 60 * 1000;

export class ZoomOAuthError extends Error {
  constructor(
    public readonly code:
      | "not_configured"
      | "invalid_grant"
      | "request_failed"
      | "upstream_timeout"
      | "upstream_unreachable",
    message: string,
    public readonly status?: number
  ) {
    super(message);
    this.name = "ZoomOAuthError";
  }
}

/**
 * Which Marketplace credential pair to present. Never defaulted: passing it
 * explicitly at every call site is the whole point, since "we used the wrong
 * client id" is exactly the failure this type exists to prevent.
 */
export type ZoomClientEnv = "production" | "development";

export type ZoomOAuthConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};

/** Production callback path, registered on the Marketplace Production tab. */
export const ZOOM_PRODUCTION_CALLBACK_PATH = "/api/integrations/zoom/callback";
/** Development callback path, registered on the Marketplace Development tab. */
export const ZOOM_DEVELOPMENT_CALLBACK_PATH = "/api/integrations/zoom/dev/callback";

/** The callback path a client env's authorize redirect and code exchange use. */
export function zoomCallbackPath(clientEnv: ZoomClientEnv): string {
  return clientEnv === "development"
    ? ZOOM_DEVELOPMENT_CALLBACK_PATH
    : ZOOM_PRODUCTION_CALLBACK_PATH;
}

/** Env-derived OAuth config; throws `not_configured` when incomplete. */
export function getZoomOAuthConfig(clientEnv: ZoomClientEnv): ZoomOAuthConfig {
  const development = clientEnv === "development";
  const clientId = development ? process.env.ZOOM_DEV_CLIENT_ID : process.env.ZOOM_CLIENT_ID;
  const clientSecret = development
    ? process.env.ZOOM_DEV_CLIENT_SECRET
    : process.env.ZOOM_CLIENT_SECRET;
  const appUrl = process.env.NEXT_PUBLIC_APP_URL;
  if (!clientId || !clientSecret || !appUrl) {
    // Name the pair that is missing: a half-configured dev client is
    // otherwise indistinguishable from a broken production deploy in the log.
    throw new ZoomOAuthError(
      "not_configured",
      development
        ? "Zoom development OAuth is not configured (ZOOM_DEV_CLIENT_ID / ZOOM_DEV_CLIENT_SECRET / NEXT_PUBLIC_APP_URL)"
        : "Zoom OAuth is not configured (ZOOM_CLIENT_ID / ZOOM_CLIENT_SECRET / NEXT_PUBLIC_APP_URL)"
    );
  }
  return {
    clientId,
    clientSecret,
    // Each client registers its OWN callback. Zoom's update review requires
    // the development client to use a redirect URL separate from production
    // (Nov 9 2026 reviewer note), so the reviewer's round-trip lands on
    // /dev/callback and never on the route every tenant uses.
    redirectUri: `${appUrl.replace(/\/+$/, "")}${zoomCallbackPath(clientEnv)}`
  };
}

/**
 * Businesses listed in ZOOM_DEV_OAUTH_BUSINESS_IDS (comma separated) connect
 * against the development client; everyone else gets production. In practice
 * the list holds exactly one id, the Zoom Review Sandbox tenant, and is
 * cleared once the update is approved.
 *
 * Deliberately no fallback to production when the dev credentials are absent:
 * silently sending the reviewer to the production authorize URL is the exact
 * bug this exists to fix, and it should fail loudly at `getZoomOAuthConfig`
 * instead of looking like it worked.
 */
export function resolveZoomClientEnvForBusiness(businessId: string): ZoomClientEnv {
  const allowList = (process.env.ZOOM_DEV_OAUTH_BUSINESS_IDS ?? "")
    .split(",")
    .map((id) => id.trim().toLowerCase())
    .filter((id) => id.length > 0);
  return allowList.includes(businessId.trim().toLowerCase()) ? "development" : "production";
}

/**
 * Attribute a Zoom-supplied client id to one of our credential pairs, or
 * null when it matches neither. This is how `app_deauthorized` deliveries
 * are scoped: the Secret Token is APP-LEVEL (one value covers both the
 * production and development credentials), so the webhook signature proves
 * the delivery is ours but cannot say which client it concerns. The
 * deauthorization payload's `client_id` can.
 */
export function resolveZoomClientEnvFromClientId(clientId: string): ZoomClientEnv | null {
  const id = clientId.trim();
  if (id.length === 0) return null;
  const production = (process.env.ZOOM_CLIENT_ID ?? "").trim();
  const development = (process.env.ZOOM_DEV_CLIENT_ID ?? "").trim();
  if (production.length > 0 && id === production) return "production";
  if (development.length > 0 && id === development) return "development";
  return null;
}

/**
 * The shared signed-state codec, with Zoom's original domain label and TTL.
 *
 * The label `zoom-oauth-state` is load-bearing: it derives the signing key, so
 * renaming it stops every state minted by a previous build from verifying, and
 * an owner mid-authorization lands on a failure they cannot act on.
 * `tests/zoom-oauth.test.ts` pins states captured from the pre-shared-codec
 * implementation to prove they still verify, and that block fails if the label
 * moves.
 *
 * The `c` marker for the development client still has to survive the round trip,
 * which is why one of those captured states carries it.
 */
const stateCodec = createOAuthStateCodec<{ c: string }>({
  label: "zoom-oauth-state",
  ttlMs: ZOOM_STATE_TTL_MS,
  onMissingSecret: () =>
    new ZoomOAuthError("not_configured", "No key available to sign the Zoom OAuth state")
});

/**
 * Opaque, signed state: base64url(JSON{businessId, exp, nonce, client}) + "."
 * + HMAC. The client env rides along so the callback exchanges the code
 * against whichever client actually minted it, even if the allow list changed
 * mid-flow. `c` is emitted ONLY for development, which keeps production
 * states byte-identical to what shipped before and makes any state minted by
 * the previous build verify as production.
 */
export function createZoomOAuthState(
  businessId: string,
  clientEnv: ZoomClientEnv,
  now = Date.now()
): string {
  return stateCodec.create(
    businessId,
    clientEnv === "development" ? { c: "d" } : undefined,
    now
  );
}

/** Verifies signature + expiry; returns the bound business + client, or null. */
export function verifyZoomOAuthState(
  state: string,
  now = Date.now()
): { businessId: string; clientEnv: ZoomClientEnv } | null {
  const parsed = stateCodec.verify(state, now);
  if (!parsed) return null;
  // Anything other than the development marker (absent, or a value we do not
  // recognize) means production. The state is signed, so this is a shape
  // check, not a trust decision.
  return {
    businessId: parsed.businessId,
    clientEnv: parsed.c === "d" ? "development" : "production"
  };
}

/** Where /api/integrations/zoom/connect sends the owner's browser. */
export function buildZoomAuthorizeUrl(state: string, clientEnv: ZoomClientEnv): string {
  const config = getZoomOAuthConfig(clientEnv);
  const url = new URL(`${ZOOM_OAUTH_BASE_URL}/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("state", state);
  return url.toString();
}

export type ZoomTokenSet = {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  /** Space-separated scopes from the token response, or null when Zoom omitted them. */
  scope: string | null;
};

async function tokenEndpointRequest(
  params: URLSearchParams,
  clientEnv: ZoomClientEnv,
  now: number
): Promise<ZoomTokenSet> {
  const config = getZoomOAuthConfig(clientEnv);
  const basic = Buffer.from(`${config.clientId}:${config.clientSecret}`, "utf8").toString(
    "base64"
  );

  const ac = new AbortController();
  const timeout = setTimeout(() => ac.abort(), ZOOM_REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${ZOOM_OAUTH_BASE_URL}/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: params.toString(),
      signal: ac.signal
    });
  } catch (err) {
    const aborted = (err as Error)?.name === "AbortError";
    throw new ZoomOAuthError(
      aborted ? "upstream_timeout" : "upstream_unreachable",
      aborted ? "Zoom OAuth timed out" : "Zoom OAuth unreachable"
    );
  } finally {
    clearTimeout(timeout);
  }

  const body = (await res.json().catch(() => null)) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: unknown;
    reason?: string;
    error?: string;
  } | null;

  if (!res.ok || !body?.access_token || !body.refresh_token) {
    // Only a genuine dead grant (consumed/revoked code or refresh token,
    // Zoom sets `error: "invalid_grant"`) may deactivate a connection.
    // App-level 401s like invalid_client (bad OUR credentials) and unrelated
    // 400s stay `request_failed` so a config mistake on our side never
    // soft-disables tenants whose user grants are still valid.
    const invalidGrant = body?.error === "invalid_grant";
    throw new ZoomOAuthError(
      invalidGrant ? "invalid_grant" : "request_failed",
      `Zoom token endpoint failed (${res.status}${body?.reason ? `: ${body.reason}` : ""})`,
      res.status
    );
  }

  const scope =
    typeof body.scope === "string" && body.scope.trim().length > 0 ? body.scope.trim() : null;
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: new Date(now + (body.expires_in ?? 3600) * 1000),
    scope
  };
}

/** Authorization-code exchange (the callback route). */
export async function exchangeZoomAuthCode(
  code: string,
  clientEnv: ZoomClientEnv,
  now = Date.now()
): Promise<ZoomTokenSet> {
  const config = getZoomOAuthConfig(clientEnv);
  return tokenEndpointRequest(
    new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: config.redirectUri
    }),
    clientEnv,
    now
  );
}

/**
 * Refresh-token exchange. Zoom ROTATES the refresh token: the returned set
 * contains a NEW refresh token and the presented one is dead, so persist the
 * new pair before using the access token.
 *
 * `clientEnv` comes from the connection row, not from the allow list: a grant
 * keeps refreshing against whichever client issued it.
 */
export async function refreshZoomTokens(
  refreshToken: string,
  clientEnv: ZoomClientEnv,
  now = Date.now()
): Promise<ZoomTokenSet> {
  return tokenEndpointRequest(
    new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
    clientEnv,
    now
  );
}

/**
 * Best-effort revoke on disconnect. Never throws. Uses the connection's own
 * client pair: revoking a dev-minted grant with production Basic auth gets a
 * 401 invalid_client, which this swallows, leaving the grant alive on the
 * user's Zoom account after they clicked Disconnect.
 */
export async function revokeZoomToken(
  accessToken: string,
  clientEnv: ZoomClientEnv
): Promise<boolean> {
  let config: ZoomOAuthConfig;
  try {
    config = getZoomOAuthConfig(clientEnv);
  } catch {
    return false;
  }
  const basic = Buffer.from(`${config.clientId}:${config.clientSecret}`, "utf8").toString(
    "base64"
  );
  const ac = new AbortController();
  const timeout = setTimeout(() => ac.abort(), ZOOM_REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${ZOOM_OAUTH_BASE_URL}/revoke`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({ token: accessToken }).toString(),
      signal: ac.signal
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

export type ZoomUserProfile = {
  zoomUserId: string | null;
  email: string | null;
  displayName: string | null;
};

/**
 * GET /users/me with a fresh access token, labels the dashboard card.
 * Returns null on 401/403 (token rejected); throws on other failures.
 */
export async function fetchZoomUserProfile(
  accessToken: string
): Promise<ZoomUserProfile | null> {
  const ac = new AbortController();
  const timeout = setTimeout(() => ac.abort(), ZOOM_REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${ZOOM_API_BASE_URL}/users/me`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: ac.signal
    });
  } catch (err) {
    const aborted = (err as Error)?.name === "AbortError";
    throw new ZoomOAuthError(
      aborted ? "upstream_timeout" : "upstream_unreachable",
      aborted ? "Zoom API timed out" : "Zoom API unreachable"
    );
  } finally {
    clearTimeout(timeout);
  }

  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) {
    throw new ZoomOAuthError(
      "request_failed",
      `Zoom users/me failed (${res.status})`,
      res.status
    );
  }
  const body = (await res.json().catch(() => null)) as {
    id?: string;
    email?: string;
    display_name?: string;
    first_name?: string;
    last_name?: string;
  } | null;
  const assembled = [body?.first_name, body?.last_name].filter(Boolean).join(" ");
  return {
    zoomUserId: typeof body?.id === "string" ? body.id : null,
    email: typeof body?.email === "string" ? body.email : null,
    displayName:
      typeof body?.display_name === "string" && body.display_name.length > 0
        ? body.display_name
        : assembled.length > 0
          ? assembled
          : null
  };
}
