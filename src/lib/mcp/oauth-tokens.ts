/**
 * Token cryptography for the MCP OAuth authorization server.
 *
 * Refresh tokens are never stored. A grant holds an HMAC key (encrypted in
 * the database) and a counter. The token a client holds is
 * `ncwrt.<grant id>.<counter>.<mac>`. Verification recomputes the MAC.
 * Presenting an older counter is a replay, not a theft signal: Cursor runs
 * several agents that refresh the same grant, and treating that as reuse
 * revoked the Supabase session underneath the connector every day or so.
 * The grant stays valid until the user revokes it or it sits unused for
 * MCP_REFRESH_TOKEN_TTL_MS (a 90-day sliding window).
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import { parseSessionAal, type AuthenticatorAssuranceLevel } from "@/lib/auth/admin-aal";

/** Access tokens are short. Clients refresh them with the long-lived grant. */
export const MCP_ACCESS_TOKEN_TTL_SECONDS = 60 * 60;

/**
 * Sliding lifetime of a refresh grant. Each successful refresh pushes
 * expiry out by this much. Ninety days of silence ends the grant. Use
 * does not. Revocation ends it immediately.
 */
export const MCP_REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** Pending consent and the authorization code expire together. */
export const MCP_AUTHORIZATION_TTL_MS = 10 * 60 * 1000;

export const MCP_OAUTH_AUTHORIZATION_PREFIX = "ncwoa_";

const REFRESH_PREFIX = "ncwrt";

export type IssuedMcpAccessToken = {
  userId: string;
  email: string;
  aud: string;
  scope: string;
  /** OAuth client id (`cid`), or null when the token was issued without one. */
  clientId: string | null;
  /**
   * Session assurance frozen into the token at grant time. Null when the
   * claim is missing or not aal1/aal2: that is not MFA.
   */
  aal: AuthenticatorAssuranceLevel | null;
};

const CLIENT_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function signingSecret(): string | null {
  const secret =
    process.env.INTEGRATIONS_ENCRYPTION_KEY?.trim() ||
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    "";
  return secret.length > 0 ? secret : null;
}

/** HMAC key for access-token signatures. Null when no server secret is set. */
function mcpAccessSigningKey(): Buffer | null {
  const secret = signingSecret();
  if (!secret) return null;
  return createHash("sha256").update(`mcp-oauth-access:${secret}`, "utf8").digest();
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Constant-time string compare. Different lengths are not equal. */
export function secretsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function randomToken(prefix: string): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

export function newRefreshHmacKey(): string {
  return randomBytes(32).toString("base64url");
}

export type RefreshTokenParts = {
  grantId: string;
  counter: number;
  mac: string;
};

function refreshTokenMac(grantId: string, counter: number, hmacKey: string): string {
  return createHmac("sha256", hmacKey).update(`${grantId}.${counter}`).digest("base64url");
}

export function formatRefreshToken(grantId: string, counter: number, hmacKey: string): string {
  return `${REFRESH_PREFIX}.${grantId}.${counter}.${refreshTokenMac(grantId, counter, hmacKey)}`;
}

export function parseRefreshToken(token: string): RefreshTokenParts | null {
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== REFRESH_PREFIX) return null;
  const grantId = parts[1];
  const counterRaw = parts[2];
  const mac = parts[3];
  if (!grantId || !counterRaw || !mac) return null;
  if (!/^[0-9a-f-]{36}$/i.test(grantId)) return null;
  if (!/^[1-9][0-9]*$/.test(counterRaw)) return null;
  const counter = Number(counterRaw);
  if (!Number.isSafeInteger(counter)) return null;
  return { grantId, counter, mac };
}

export function refreshMacMatches(
  grantId: string,
  counter: number,
  hmacKey: string,
  presentedMac: string
): boolean {
  return secretsEqual(refreshTokenMac(grantId, counter, hmacKey), presentedMac);
}

/**
 * What to do with a presented counter.
 *
 * `rotate`: this is the newest token. Issue the next one.
 * `replay`: an older counter of the same grant. Hand back the newest token.
 *   Do not revoke. A retry, or a second Cursor agent that still holds the
 *   previous token, lands here and stays signed in.
 * `reject`: the counter was never issued (zero, negative, or ahead). The
 *   grant is left alone.
 */
export type RefreshCounterDecision = "rotate" | "replay" | "reject";

export function refreshCounterDecision(
  presented: number,
  current: number
): RefreshCounterDecision {
  if (!Number.isInteger(presented) || !Number.isInteger(current)) return "reject";
  if (presented < 1 || current < 1) return "reject";
  if (presented > current) return "reject";
  if (presented === current) return "rotate";
  return "replay";
}

export function signMcpAccessToken(
  claims: {
    issuer: string;
    userId: string;
    email: string;
    aud: string;
    scope: string;
    clientId?: string | null;
    sessionAal?: AuthenticatorAssuranceLevel | null;
  },
  nowMs: number
): string | null {
  const key = mcpAccessSigningKey();
  if (!key) return null;
  const header = b64url(Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body: Record<string, unknown> = {
    typ: "mcp_access",
    iss: claims.issuer,
    sub: claims.userId,
    email: claims.email,
    aud: claims.aud,
    scope: claims.scope,
    iat: Math.floor(nowMs / 1000),
    exp: Math.floor(nowMs / 1000) + MCP_ACCESS_TOKEN_TTL_SECONDS
  };
  // Only a real client uuid. A missing or junk id is omitted so older
  // verifiers, and this one, treat the token as "client unknown".
  if (claims.clientId && CLIENT_ID_RE.test(claims.clientId)) body.cid = claims.clientId;
  const sessionAal = parseSessionAal(claims.sessionAal);
  if (sessionAal) body.aal = sessionAal;
  const payload = b64url(Buffer.from(JSON.stringify(body)));
  const sig = b64url(createHmac("sha256", key).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
}

function decodeJson(segment: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Verify one of our access tokens. Returns null for anything else, including
 * a Supabase Auth JWT, so the caller can fall through to that verifier.
 * A bad signature, a wrong `typ`, a missing email, or an expired token is
 * null rather than a throw: the MCP route turns null into a 401.
 */
export function verifyIssuedMcpAccessToken(token: string, nowMs = Date.now()): IssuedMcpAccessToken | null {
  const key = mcpAccessSigningKey();
  if (!key) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerSeg, payloadSeg, sigSeg] = parts;
  if (!headerSeg || !payloadSeg || !sigSeg) return null;
  const expected = b64url(createHmac("sha256", key).update(`${headerSeg}.${payloadSeg}`).digest());
  if (!secretsEqual(expected, sigSeg)) return null;
  const header = decodeJson(headerSeg);
  const payload = decodeJson(payloadSeg);
  if (!header || !payload) return null;
  if (header.alg !== "HS256") return null;
  if (payload.typ !== "mcp_access") return null;
  const sub = typeof payload.sub === "string" ? payload.sub : "";
  const email = typeof payload.email === "string" ? payload.email.trim() : "";
  const aud = typeof payload.aud === "string" ? payload.aud : "";
  const scope = typeof payload.scope === "string" ? payload.scope : "";
  const exp = typeof payload.exp === "number" ? payload.exp : NaN;
  if (!sub || !email || !aud || !Number.isFinite(exp)) return null;
  if (exp * 1000 <= nowMs) return null;
  if (!mcpAudienceIsOurs(aud)) return null;
  const cid = typeof payload.cid === "string" && CLIENT_ID_RE.test(payload.cid) ? payload.cid : null;
  return { userId: sub, email, aud, scope, clientId: cid, aal: parseSessionAal(payload.aal) };
}

/** Access tokens are only good for our two MCP endpoints, on any host. */
function mcpAudienceIsOurs(aud: string): boolean {
  try {
    const path = new URL(aud).pathname;
    return path === "/api/mcp" || path === "/api/mcp/chatgpt";
  } catch {
    return false;
  }
}

/** S256 PKCE. `plain` is rejected: OAuth 2.1 public clients must use S256. */
export function pkceS256Matches(verifier: string, challenge: string): boolean {
  if (verifier.length < 43 || verifier.length > 128) return false;
  const computed = createHash("sha256").update(verifier, "utf8").digest("base64url");
  return secretsEqual(computed, challenge);
}

export function isMcpOAuthAuthorizationId(id: string): boolean {
  return id.startsWith(MCP_OAUTH_AUTHORIZATION_PREFIX);
}

/**
 * Token, registration, and revocation are called by the OAuth client, not
 * by the browser session. CSRF protects cookie-authenticated form posts
 * and would 403 these.
 */
export function isPublicMcpOAuthPath(pathname: string): boolean {
  return (
    pathname === "/api/oauth/token" ||
    pathname === "/api/oauth/register" ||
    pathname === "/api/oauth/revoke"
  );
}

export type OAuthErrorBody = {
  error: string;
  error_description: string;
};

export function oauthError(error: string, error_description: string, status: number): {
  status: number;
  body: OAuthErrorBody;
} {
  return { status, body: { error, error_description } };
}
