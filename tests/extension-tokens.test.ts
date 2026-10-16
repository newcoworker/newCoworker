import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  authUserFromAccessToken,
  codeVerifierMatches,
  isExtensionAuthState,
  isExtensionRedirectUri,
  isPkceCodeChallenge,
  issueAuthorizationCode,
  issueSessionTokens,
  readAuthorizationCode,
  readBearerToken,
  readRefreshToken
} from "@/lib/extension/tokens";

const USER = "11111111-1111-4111-8111-111111111111";
const REDIRECT = "https://abcdefghijklmnopqrstuvwxyzabcdef.chromiumapp.org/";
const SECRET_KEYS = ["EXTENSION_AUTH_SECRET", "INTEGRATIONS_ENCRYPTION_KEY", "SUPABASE_SERVICE_ROLE_KEY"] as const;
const saved: Record<string, string | undefined> = {};

function challengeFor(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

function forge(
  kind: "extension_code" | "extension_access" | "extension_refresh",
  payload: Record<string, unknown>
): string {
  const prefix = { extension_code: "ncwec", extension_access: "ncwea", extension_refresh: "ncwer" }[kind];
  const key = createHash("sha256").update("extension-auth:test-extension-secret", "utf8").digest();
  const body = { ...payload, typ: kind, iat: 1, exp: 9_999_999_999 };
  const encoded = Buffer.from(JSON.stringify(body)).toString("base64url");
  const sig = createHmac("sha256", key).update(`${kind}.${encoded}`).digest("base64url");
  return `${prefix}.${encoded}.${sig}`;
}

beforeEach(() => {
  for (const key of SECRET_KEYS) saved[key] = process.env[key];
  process.env.EXTENSION_AUTH_SECRET = "test-extension-secret";
  delete process.env.INTEGRATIONS_ENCRYPTION_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.ADMIN_EMAIL;
});

afterEach(() => {
  for (const key of SECRET_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  delete process.env.ADMIN_EMAIL;
});

describe("extension redirect and PKCE checks", () => {
  it("accepts a chromiumapp.org redirect and rejects everything else", () => {
    expect(isExtensionRedirectUri(REDIRECT)).toBe(true);
    expect(isExtensionRedirectUri("https://abc.chromiumapp.org")).toBe(true);
    expect(isExtensionRedirectUri("not a url")).toBe(false);
    expect(isExtensionRedirectUri("http://abc.chromiumapp.org/")).toBe(false);
    expect(isExtensionRedirectUri("https://user:secret@abc.chromiumapp.org/")).toBe(false);
    expect(isExtensionRedirectUri("https://:secret@abc.chromiumapp.org/")).toBe(false);
    expect(isExtensionRedirectUri("https://evil.example/")).toBe(false);
    expect(isExtensionRedirectUri("https://chromiumapp.org/")).toBe(false);
    expect(isExtensionRedirectUri("https://abc.chromiumapp.org/extra")).toBe(false);
    expect(isExtensionRedirectUri("https://abc.chromiumapp.org/?code=1")).toBe(false);
    expect(isExtensionRedirectUri("https://abc.chromiumapp.org/#token")).toBe(false);
  });

  it("checks state and challenge shape", () => {
    expect(isExtensionAuthState("a".repeat(16))).toBe(true);
    expect(isExtensionAuthState("short")).toBe(false);
    expect(isExtensionAuthState(`${"a".repeat(16)} `)).toBe(false);
    expect(isPkceCodeChallenge("a".repeat(43))).toBe(true);
    expect(isPkceCodeChallenge("short")).toBe(false);
  });

  it("matches a PKCE verifier to its S256 challenge", () => {
    const verifier = "b".repeat(50);
    expect(codeVerifierMatches(verifier, challengeFor(verifier))).toBe(true);
    expect(codeVerifierMatches(verifier, "c".repeat(43))).toBe(false);
    expect(codeVerifierMatches("short", challengeFor(verifier))).toBe(false);
  });
});

describe("extension authorization codes", () => {
  const now = 1_700_000_000_000;

  it("round-trips a code and rejects a bad signature, a swap, and expiry", () => {
    const verifier = "d".repeat(43);
    const code = issueAuthorizationCode(
      { userId: USER, email: " Owner@Example.com ", redirectUri: REDIRECT, codeChallenge: challengeFor(verifier) },
      now
    );
    expect(code?.startsWith("ncwec.")).toBe(true);
    const claims = readAuthorizationCode(code!, now + 89 * 1000);
    expect(claims).toMatchObject({
      userId: USER,
      email: "Owner@Example.com",
      redirectUri: REDIRECT
    });
    expect(codeVerifierMatches(verifier, claims!.codeChallenge)).toBe(true);
    expect(readAuthorizationCode(code!, now + 90 * 1000)).toBeNull();

    const [prefix, payload, sig] = code!.split(".");
    expect(readAuthorizationCode(`${prefix}.${payload}.${sig}x`, now)).toBeNull();
    expect(readAuthorizationCode(`${prefix}.${payload}.ab`, now)).toBeNull();
    expect(readAuthorizationCode("ncwea.payload.sig", now)).toBeNull();
    expect(readAuthorizationCode("only-one", now)).toBeNull();
    expect(readAuthorizationCode(`${prefix}..${sig}`, now)).toBeNull();
    expect(readAuthorizationCode(`${prefix}.${payload}.`, now)).toBeNull();
  });

  it("refuses to sign a code the extension could not have asked for", () => {
    const challenge = "e".repeat(43);
    expect(issueAuthorizationCode({ userId: "nope", email: "a@b.com", redirectUri: REDIRECT, codeChallenge: challenge })).toBeNull();
    expect(issueAuthorizationCode({ userId: USER, email: "not-an-email", redirectUri: REDIRECT, codeChallenge: challenge })).toBeNull();
    expect(issueAuthorizationCode({ userId: USER, email: "a@b.com", redirectUri: "https://evil.example/", codeChallenge: challenge })).toBeNull();
    expect(issueAuthorizationCode({ userId: USER, email: "a@b.com", redirectUri: REDIRECT, codeChallenge: "short" })).toBeNull();
  });

  it("rejects a payload that is not a signed object of the right type", () => {
    const junk = (json: string) => `ncwec.${Buffer.from(json).toString("base64url")}.sig`;
    expect(readAuthorizationCode(junk("[]"))).toBeNull();
    expect(readAuthorizationCode(junk("null"))).toBeNull();
    expect(readAuthorizationCode(junk('"hi"'))).toBeNull();
    expect(readAuthorizationCode(junk("{"))).toBeNull();
    expect(readAuthorizationCode(junk(JSON.stringify({ typ: "extension_access", exp: 9_999_999_999 })))).toBeNull();
    expect(readAuthorizationCode(junk(JSON.stringify({ typ: "extension_code", exp: "soon" })))).toBeNull();
    expect(readAuthorizationCode(junk(JSON.stringify({ typ: "extension_code", exp: 1 })))).toBeNull();
  });
});

describe("extension session tokens", () => {
  it("issues an access token and a refresh token for the same person", () => {
    const tokens = issueSessionTokens({ userId: USER, email: "owner@example.com" });
    expect(tokens?.expiresIn).toBe(3600);
    expect(authUserFromAccessToken(tokens!.accessToken)).toEqual({
      userId: USER,
      email: "owner@example.com",
      isAdmin: false
    });
    expect(readRefreshToken(tokens!.refreshToken)).toEqual({ userId: USER, email: "owner@example.com" });
    expect(authUserFromAccessToken(tokens!.refreshToken)).toBeNull();
    expect(readRefreshToken(tokens!.accessToken)).toBeNull();
  });

  it("rejects a session whose subject or email is not usable", () => {
    const badId = issueSessionTokens({ userId: "nope", email: "a@b.com" });
    expect(authUserFromAccessToken(badId!.accessToken)).toBeNull();
    const badEmail = issueSessionTokens({ userId: USER, email: "nope" });
    expect(authUserFromAccessToken(badEmail!.accessToken)).toBeNull();
    const longEmail = issueSessionTokens({ userId: USER, email: `${"a".repeat(320)}@b.com` });
    expect(authUserFromAccessToken(longEmail!.accessToken)).toBeNull();
  });

  it("returns null when no signing secret is configured", () => {
    delete process.env.EXTENSION_AUTH_SECRET;
    expect(issueSessionTokens({ userId: USER, email: "a@b.com" })).toBeNull();
    expect(issueAuthorizationCode({
      userId: USER,
      email: "a@b.com",
      redirectUri: REDIRECT,
      codeChallenge: "f".repeat(43)
    })).toBeNull();
    expect(authUserFromAccessToken("ncwea.e30.sig")).toBeNull();
  });

  it("maps an access token onto an auth user, including the platform admin", () => {
    const tokens = issueSessionTokens({ userId: USER, email: "Admin@Example.com" });
    expect(authUserFromAccessToken(tokens!.accessToken)).toMatchObject({
      userId: USER,
      email: "Admin@Example.com",
      isAdmin: false
    });
    process.env.ADMIN_EMAIL = "admin@example.com";
    expect(authUserFromAccessToken(tokens!.accessToken)?.isAdmin).toBe(true);
    expect(authUserFromAccessToken("nope")).toBeNull();
    process.env.ADMIN_EMAIL = "   ";
    expect(authUserFromAccessToken(tokens!.accessToken)?.isAdmin).toBe(false);
    process.env.ADMIN_EMAIL = "someone-else@example.com";
    expect(authUserFromAccessToken(tokens!.accessToken)?.isAdmin).toBe(false);
  });

  it("rejects a signed payload whose subject, email, or code fields are the wrong shape", () => {
    expect(authUserFromAccessToken(forge("extension_access", { sub: 1, email: "a@b.com" }))).toBeNull();
    expect(authUserFromAccessToken(forge("extension_access", { sub: USER, email: 5 }))).toBeNull();
    expect(readRefreshToken(forge("extension_refresh", { sub: USER }))).toBeNull();

    const challenge = "a".repeat(43);
    expect(readAuthorizationCode(forge("extension_code", {
      sub: "not-a-user",
      email: "a@b.com",
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      jti: "once"
    }))).toBeNull();
    expect(readAuthorizationCode(forge("extension_code", {
      sub: USER,
      email: "a@b.com",
      redirect_uri: "https://evil.example/",
      code_challenge: challenge,
      jti: "once"
    }))).toBeNull();
    expect(readAuthorizationCode(forge("extension_code", {
      sub: USER,
      email: "a@b.com",
      redirect_uri: REDIRECT,
      code_challenge: "short",
      jti: "once"
    }))).toBeNull();
    expect(readAuthorizationCode(forge("extension_code", {
      sub: USER,
      email: "a@b.com",
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      jti: ""
    }))).toBeNull();
    expect(readAuthorizationCode(forge("extension_code", {
      sub: USER,
      email: "a@b.com",
      redirect_uri: 1,
      code_challenge: challenge,
      jti: "once"
    }))).toBeNull();
    expect(readAuthorizationCode(forge("extension_code", {
      sub: USER,
      email: "a@b.com",
      redirect_uri: REDIRECT,
      code_challenge: 1,
      jti: "once"
    }))).toBeNull();
    expect(readAuthorizationCode(forge("extension_code", {
      sub: USER,
      email: "a@b.com",
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      jti: 1
    }))).toBeNull();
  });
});

describe("readBearerToken", () => {
  it("reads a bearer token and ignores anything else", () => {
    expect(readBearerToken(null)).toBeNull();
    expect(readBearerToken("Basic abc")).toBeNull();
    expect(readBearerToken("Bearer")).toBeNull();
    expect(readBearerToken("Bearer token.one")).toBe("token.one");
    expect(readBearerToken("bearer token.one  ")).toBe("token.one");
  });
});
