/**
 * Square OAuth (authorization code). The signed state binds the browser
 * round trip to one business. Token exchange, refresh, and revoke all
 * present the platform application secret.
 */
import { createOAuthStateCodec } from "@/lib/oauth/state";
import {
  getSquareAppConfig,
  SQUARE_SCOPES,
  squareHost,
  type SquareEnvironment
} from "@/lib/square/config";
import { SquareOAuthError, parseSquareErrorEntries, squareErrorDetail } from "@/lib/square/errors";
import { squareHttp } from "@/lib/square/http";
import { parseSquareRefreshResponse, parseSquareTokenResponse, type SquareTokenSet } from "@/lib/square/payloads";

const STATE_TTL_MS = 10 * 60 * 1000;

// `v` is the environment. The shared state codec already uses `e` for expiry.
const stateCodec = createOAuthStateCodec<{ v: string }>({
  label: "square-oauth-state",
  ttlMs: STATE_TTL_MS,
  onMissingSecret: () =>
    new SquareOAuthError("not_configured", "No key available to sign the Square OAuth state")
});

export function createSquareOAuthState(
  businessId: string,
  environment: SquareEnvironment,
  now = Date.now()
): string {
  return stateCodec.create(businessId, { v: environment === "sandbox" ? "s" : "p" }, now);
}

export function verifySquareOAuthState(
  state: string,
  now = Date.now()
): { businessId: string; environment: SquareEnvironment } | null {
  const parsed = stateCodec.verify(state, now);
  if (!parsed) return null;
  return {
    businessId: parsed.businessId,
    environment: parsed.v === "s" ? "sandbox" : "production"
  };
}

export function buildSquareAuthorizeUrl(state: string, environment: SquareEnvironment): string {
  const config = getSquareAppConfig();
  const url = new URL(`${squareHost(environment)}/oauth2/authorize`);
  url.searchParams.set("client_id", config.applicationId);
  url.searchParams.set("scope", SQUARE_SCOPES);
  url.searchParams.set("session", "false");
  url.searchParams.set("state", state);
  url.searchParams.set("redirect_uri", config.redirectUri);
  return url.toString();
}

function tokenUrl(environment: SquareEnvironment): string {
  return `${squareHost(environment)}/oauth2/token`;
}

function tokenError(body: unknown, status: number, fallback: string): SquareOAuthError {
  const squareErrors = parseSquareErrorEntries(body);
  if (status === 401) {
    // The token endpoint names a dead grant two ways: an errors[] entry
    // with code UNAUTHORIZED (Square's live shape for a dead refresh token
    // or a used or unknown auth code), or the OAuth2-style error
    // invalid_grant. Those map to invalid_grant, which marks the row for
    // reauth. Only a bad platform app credential maps to invalid_client:
    // the live {message, type} body with type service.not_authorized, or
    // the OAuth2-style error invalid_client. Any other 401 here defaults
    // to invalid_grant, because asking an owner to reconnect is safer
    // than hiding a revoked connection behind an app-credentials error.
    const hasDeadGrant = squareErrors.some(
      (entry) => entry.code === "UNAUTHORIZED" || entry.code === "invalid_grant"
    );
    const hasBadAppCredential = squareErrors.some(
      (entry) => entry.code === "service.not_authorized" || entry.code === "invalid_client"
    );
    const code = hasDeadGrant || !hasBadAppCredential ? "invalid_grant" : "invalid_client";
    return new SquareOAuthError(
      code,
      squareErrorDetail(body, fallback),
      status,
      squareErrors
    );
  }
  return new SquareOAuthError(
    "request_failed",
    squareErrorDetail(body, fallback),
    status,
    squareErrors
  );
}

export async function exchangeSquareAuthCode(
  code: string,
  environment: SquareEnvironment,
  fetchImpl?: typeof fetch
): Promise<SquareTokenSet> {
  const config = getSquareAppConfig();
  const result = await squareHttp({
    url: tokenUrl(environment),
    method: "POST",
    body: {
      client_id: config.applicationId,
      client_secret: config.applicationSecret,
      code,
      grant_type: "authorization_code",
      redirect_uri: config.redirectUri
    },
    fetchImpl
  });
  if (result.status === 401) {
    throw tokenError(result.body, result.status, "Square rejected the authorization");
  }
  if (result.status < 200 || result.status >= 300) {
    throw tokenError(result.body, result.status, "Square token exchange failed");
  }
  const tokens = parseSquareTokenResponse(result.body);
  if (!tokens) {
    throw new SquareOAuthError("request_failed", "Square token response was incomplete");
  }
  return tokens;
}

export async function refreshSquareToken(
  refreshToken: string,
  environment: SquareEnvironment,
  fetchImpl?: typeof fetch
): Promise<{ accessToken: string; refreshToken: string; expiresAt: Date }> {
  const config = getSquareAppConfig();
  const result = await squareHttp({
    url: tokenUrl(environment),
    method: "POST",
    body: {
      client_id: config.applicationId,
      client_secret: config.applicationSecret,
      grant_type: "refresh_token",
      refresh_token: refreshToken
    },
    fetchImpl
  });
  if (result.status === 401) {
    throw tokenError(result.body, result.status, "Square rejected the refresh token");
  }
  if (result.status < 200 || result.status >= 300) {
    throw tokenError(result.body, result.status, "Square token refresh failed");
  }
  const parsed = parseSquareRefreshResponse(result.body);
  if (!parsed) {
    throw new SquareOAuthError("request_failed", "Square refresh response was incomplete");
  }
  return {
    accessToken: parsed.accessToken,
    refreshToken: parsed.refreshToken ?? refreshToken,
    expiresAt: parsed.expiresAt
  };
}

/** Best-effort. A dead token must not block the local disconnect. */
export async function revokeSquareToken(
  accessToken: string,
  fetchImpl?: typeof fetch
): Promise<void> {
  if (!accessToken) return;
  let config;
  try {
    config = getSquareAppConfig();
  } catch {
    return;
  }
  try {
    await squareHttp({
      url: `${squareHost(config.environment)}/oauth2/revoke`,
      method: "POST",
      headers: { Authorization: `Client ${config.applicationSecret}` },
      body: { client_id: config.applicationId, access_token: accessToken },
      fetchImpl
    });
  } catch {
    // Revoke is best-effort. The local row is still removed.
  }
}
