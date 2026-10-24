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
import { SquareOAuthError, squareErrorDetail } from "@/lib/square/errors";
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
    throw new SquareOAuthError(
      "invalid_grant",
      squareErrorDetail(result.body, "Square rejected the authorization"),
      result.status
    );
  }
  if (result.status < 200 || result.status >= 300) {
    throw new SquareOAuthError(
      "request_failed",
      squareErrorDetail(result.body, "Square token exchange failed"),
      result.status
    );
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
    throw new SquareOAuthError(
      "invalid_grant",
      squareErrorDetail(result.body, "Square rejected the refresh token"),
      result.status
    );
  }
  if (result.status < 200 || result.status >= 300) {
    throw new SquareOAuthError(
      "request_failed",
      squareErrorDetail(result.body, "Square token refresh failed"),
      result.status
    );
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
