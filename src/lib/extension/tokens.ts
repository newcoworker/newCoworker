/**
 * First-party browser extension sign-in.
 *
 * The owner already has a New Coworker session in the browser. The // pragma: allowlist secret
 * extension opens that session with chrome.identity.launchWebAuthFlow,
 * receives a 90-second authorization code bound to a PKCE challenge,
 * and exchanges it for a one-hour access token plus a 7-day refresh
 * token. Passwords are never accepted or stored.
 *
 * Tokens are HMAC-signed. They are not Supabase session cookies and
 * not MCP access tokens: the prefix and the signing domain are their own.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import type { AuthUser } from "@/lib/auth";
import { pkceS256Matches } from "@/lib/mcp/oauth-tokens";

const EXTENSION_ACCESS_TTL_SECONDS = 60 * 60;
const EXTENSION_REFRESH_TTL_SECONDS = 7 * 24 * 60 * 60;
const EXTENSION_CODE_TTL_SECONDS = 90;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type TokenKind = "extension_code" | "extension_access" | "extension_refresh";

const PREFIX: Record<TokenKind, string> = {
  extension_code: "ncwec",
  extension_access: "ncwea",
  extension_refresh: "ncwer"
};

type ExtensionCodeClaims = {
  userId: string;
  email: string;
  redirectUri: string;
  codeChallenge: string;
  jti: string;
};

type ExtensionSessionClaims = {
  userId: string;
  email: string;
};

type ExtensionSessionTokens = {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
};

function signingSecret(): string | null {
  const secret =
    process.env.EXTENSION_AUTH_SECRET?.trim() ||
    process.env.INTEGRATIONS_ENCRYPTION_KEY?.trim() ||
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    "";
  return secret.length > 0 ? secret : null;
}

function signingKey(): Buffer | null {
  const secret = signingSecret();
  if (!secret) return null;
  return createHash("sha256").update(`extension-auth:${secret}`, "utf8").digest();
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function secretsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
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

function sign(kind: TokenKind, payload: Record<string, unknown>, nowMs: number, ttlSeconds: number): string | null {
  const key = signingKey();
  if (!key) return null;
  const body = {
    ...payload,
    typ: kind,
    iat: Math.floor(nowMs / 1000),
    exp: Math.floor(nowMs / 1000) + ttlSeconds
  };
  const encoded = b64url(Buffer.from(JSON.stringify(body)));
  const sig = b64url(createHmac("sha256", key).update(`${kind}.${encoded}`).digest());
  return `${PREFIX[kind]}.${encoded}.${sig}`;
}

function read(kind: TokenKind, token: string, nowMs: number): Record<string, unknown> | null {
  const key = signingKey();
  if (!key) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [prefix, encoded, sig] = parts;
  if (prefix !== PREFIX[kind] || !encoded || !sig) return null;
  const payload = decodeJson(encoded);
  if (!payload || payload.typ !== kind) return null;
  const exp = typeof payload.exp === "number" ? payload.exp : NaN;
  if (!Number.isFinite(exp) || exp * 1000 <= nowMs) return null;
  const expected = b64url(createHmac("sha256", key).update(`${kind}.${encoded}`).digest());
  if (!secretsEqual(expected, sig)) return null;
  return payload;
}

function sessionClaims(payload: Record<string, unknown>): ExtensionSessionClaims | null {
  const userId = typeof payload.sub === "string" ? payload.sub : "";
  const email = typeof payload.email === "string" ? payload.email.trim() : "";
  if (!UUID_RE.test(userId) || !email.includes("@") || email.length > 320) return null;
  return { userId, email };
}

/** Chrome and Edge redirect URLs from chrome.identity.getRedirectURL(). */
export function isExtensionRedirectUri(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    if (url.username || url.password) return false;
    if (!url.hostname.endsWith(".chromiumapp.org")) return false;
    if (url.pathname !== "/") return false;
    if (url.search || url.hash) return false;
    return true;
  } catch {
    return false;
  }
}

export function isExtensionAuthState(value: string): boolean {
  return /^[A-Za-z0-9._~-]{16,128}$/.test(value);
}

export function isPkceCodeChallenge(value: string): boolean {
  return /^[A-Za-z0-9_-]{43,128}$/.test(value);
}

export function issueAuthorizationCode(
  args: {
    userId: string;
    email: string;
    redirectUri: string;
    codeChallenge: string;
  },
  nowMs = Date.now()
): string | null {
  if (!UUID_RE.test(args.userId)) return null;
  if (!args.email.trim().includes("@")) return null;
  if (!isExtensionRedirectUri(args.redirectUri)) return null;
  if (!isPkceCodeChallenge(args.codeChallenge)) return null;
  return sign(
    "extension_code",
    {
      sub: args.userId,
      email: args.email.trim(),
      redirect_uri: args.redirectUri,
      code_challenge: args.codeChallenge,
      jti: randomBytes(16).toString("base64url")
    },
    nowMs,
    EXTENSION_CODE_TTL_SECONDS
  );
}

export function readAuthorizationCode(token: string, nowMs = Date.now()): ExtensionCodeClaims | null {
  const payload = read("extension_code", token, nowMs);
  if (!payload) return null;
  const session = sessionClaims(payload);
  const redirectUri = typeof payload.redirect_uri === "string" ? payload.redirect_uri : "";
  const codeChallenge = typeof payload.code_challenge === "string" ? payload.code_challenge : "";
  const jti = typeof payload.jti === "string" ? payload.jti : "";
  if (!session || !isExtensionRedirectUri(redirectUri) || !isPkceCodeChallenge(codeChallenge) || !jti) {
    return null;
  }
  return {
    userId: session.userId,
    email: session.email,
    redirectUri,
    codeChallenge,
    jti
  };
}

export function codeVerifierMatches(verifier: string, challenge: string): boolean {
  return pkceS256Matches(verifier, challenge);
}

export function issueSessionTokens(
  args: { userId: string; email: string },
  nowMs = Date.now()
): ExtensionSessionTokens | null {
  const accessToken = sign(
    "extension_access",
    { sub: args.userId, email: args.email.trim() },
    nowMs,
    EXTENSION_ACCESS_TTL_SECONDS
  );
  const refreshToken = sign(
    "extension_refresh",
    { sub: args.userId, email: args.email.trim() },
    nowMs,
    EXTENSION_REFRESH_TTL_SECONDS
  );
  if (!accessToken || !refreshToken) return null;
  return { accessToken, refreshToken, expiresIn: EXTENSION_ACCESS_TTL_SECONDS };
}

function readAccessToken(token: string, nowMs = Date.now()): ExtensionSessionClaims | null {
  const payload = read("extension_access", token, nowMs);
  if (!payload) return null;
  return sessionClaims(payload);
}

export function readRefreshToken(token: string, nowMs = Date.now()): ExtensionSessionClaims | null {
  const payload = read("extension_refresh", token, nowMs);
  if (!payload) return null;
  return sessionClaims(payload);
}

export function authUserFromAccessToken(token: string, nowMs = Date.now()): AuthUser | null {
  const claims = readAccessToken(token, nowMs);
  if (!claims) return null;
  const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase() ?? "";
  return {
    userId: claims.userId,
    email: claims.email,
    isAdmin: adminEmail.length > 0 && claims.email.toLowerCase() === adminEmail
  };
}

export function readBearerToken(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1] ?? null;
}
