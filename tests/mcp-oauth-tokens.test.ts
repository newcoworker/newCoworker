/**
 * src/lib/mcp/oauth-tokens.ts. Access-token signatures and the refresh-token
 * counter rules. An older counter is a replay, not a reason to revoke.
 */
import { createHash, createHmac } from "crypto";
import { afterEach, describe, expect, it } from "vitest";

import {
  formatRefreshToken,
  isMcpOAuthAuthorizationId,
  isPublicMcpOAuthPath,
  MCP_ACCESS_TOKEN_TTL_SECONDS,
  newRefreshHmacKey,
  oauthError,
  parseRefreshToken,
  pkceS256Matches,
  randomToken,
  refreshCounterDecision,
  refreshMacMatches,
  secretsEqual,
  sha256Hex,
  signMcpAccessToken,
  verifyIssuedMcpAccessToken
} from "@/lib/mcp/oauth-tokens";

const KEY_ENV = "INTEGRATIONS_ENCRYPTION_KEY";
const GRANT = "11111111-1111-4111-8111-111111111111";

afterEach(() => {
  delete process.env[KEY_ENV];
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

function claims(over: Partial<Parameters<typeof signMcpAccessToken>[0]> = {}) {
  return {
    issuer: "https://app.example",
    userId: "user-1",
    email: "owner@example.com",
    aud: "https://app.example/api/mcp",
    scope: "openid email",
    ...over
  };
}

describe("signing key", () => {
  it("is null until a server secret is set", () => {
    expect(signMcpAccessToken(claims(), 1_700_000_000_000)).toBeNull();
    expect(verifyIssuedMcpAccessToken("a.b.c")).toBeNull();
  });

  it("prefers the integrations key and falls back to the service role key", () => {
    const now = 1_700_000_000_000;
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
    const token = signMcpAccessToken(claims(), now);
    expect(verifyIssuedMcpAccessToken(token!, now)?.userId).toBe("user-1");
    process.env[KEY_ENV] = "integrations";
    expect(verifyIssuedMcpAccessToken(token!, now)).toBeNull();
    delete process.env[KEY_ENV];
    expect(verifyIssuedMcpAccessToken(token!, now)?.userId).toBe("user-1");
  });

  it("ignores a blank secret", () => {
    process.env[KEY_ENV] = "   ";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "  ";
    expect(signMcpAccessToken(claims(), 1_700_000_000_000)).toBeNull();
  });
});

describe("access tokens", () => {
  it("round-trips a token and rejects a bad signature, the wrong type, and expiry", () => {
    process.env[KEY_ENV] = "test-key";
    const now = 1_700_000_000_000;
    const token = signMcpAccessToken(claims(), now);
    expect(token).toBeTruthy();
    expect(verifyIssuedMcpAccessToken(token!, now)).toEqual({
      userId: "user-1",
      email: "owner@example.com",
      aud: "https://app.example/api/mcp",
      scope: "openid email",
      clientId: null,
      aal: null
    });
    const [header, payload, sig] = token!.split(".");
    expect(verifyIssuedMcpAccessToken(`${header}.${payload}.${sig}x`, now)).toBeNull();
    expect(verifyIssuedMcpAccessToken("not-a-jwt", now)).toBeNull();
    expect(verifyIssuedMcpAccessToken("a..c", now)).toBeNull();
    expect(verifyIssuedMcpAccessToken(`${header}.${payload}.`, now)).toBeNull();

    const badHeader = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const resigned = resign(badHeader, payload);
    expect(verifyIssuedMcpAccessToken(resigned, now)).toBeNull();

    const badTyp = Buffer.from(
      JSON.stringify({
        typ: "other",
        sub: "user-1",
        email: "owner@example.com",
        aud: "https://app.example/api/mcp",
        exp: Math.floor(now / 1000) + 10
      })
    ).toString("base64url");
    expect(verifyIssuedMcpAccessToken(resign(header, badTyp), now)).toBeNull();

    const expired = signMcpAccessToken(claims(), now - (MCP_ACCESS_TOKEN_TTL_SECONDS + 5) * 1000);
    expect(verifyIssuedMcpAccessToken(expired!, now)).toBeNull();
  });

  it("rejects a payload that is not our claims", () => {
    process.env[KEY_ENV] = "test-key";
    const now = 1_700_000_000_000;
    const token = signMcpAccessToken(claims(), now)!;
    const [header] = token.split(".");
    const junk = Buffer.from("not-json").toString("base64url");
    expect(verifyIssuedMcpAccessToken(resign(junk, junk), now)).toBeNull();
    expect(verifyIssuedMcpAccessToken(resign(header, Buffer.from("[]").toString("base64url")), now)).toBeNull();
    expect(verifyIssuedMcpAccessToken(resign(Buffer.from("null").toString("base64url"), header), now)).toBeNull();

    const missing = Buffer.from(JSON.stringify({ typ: "mcp_access" })).toString("base64url");
    expect(verifyIssuedMcpAccessToken(resign(header, missing), now)).toBeNull();

    const blankEmail = Buffer.from(
      JSON.stringify({
        typ: "mcp_access",
        sub: "user-1",
        email: "   ",
        aud: "https://app.example/api/mcp",
        exp: Math.floor(now / 1000) + 10
      })
    ).toString("base64url");
    expect(verifyIssuedMcpAccessToken(resign(header, blankEmail), now)).toBeNull();

    const badAud = Buffer.from(
      JSON.stringify({
        typ: "mcp_access",
        sub: "user-1",
        email: "owner@example.com",
        aud: "not a url",
        exp: Math.floor(now / 1000) + 10
      })
    ).toString("base64url");
    expect(verifyIssuedMcpAccessToken(resign(header, badAud), now)).toBeNull();

    const stringExp = Buffer.from(
      JSON.stringify({
        typ: "mcp_access",
        sub: "user-1",
        email: "owner@example.com",
        aud: "https://app.example/api/mcp",
        exp: "soon"
      })
    ).toString("base64url");
    expect(verifyIssuedMcpAccessToken(resign(header, stringExp), now)).toBeNull();
  });

  it("accepts the ChatGPT audience and rejects a different path", () => {
    process.env[KEY_ENV] = "test-key";
    const now = 1_700_000_000_000;
    const chatgpt = signMcpAccessToken(
      claims({ aud: "https://anywhere.example/api/mcp/chatgpt" }),
      now
    );
    expect(verifyIssuedMcpAccessToken(chatgpt!, now)?.aud).toBe("https://anywhere.example/api/mcp/chatgpt");
    const other = signMcpAccessToken(claims({ aud: "https://anywhere.example/api/other" }), now);
    expect(verifyIssuedMcpAccessToken(other!, now)).toBeNull();
    const notUrl = signMcpAccessToken(claims({ aud: "not a url" }), now);
    expect(verifyIssuedMcpAccessToken(notUrl!, now)).toBeNull();
  });

  it("round-trips the OAuth client id and ignores a junk one", () => {
    process.env[KEY_ENV] = "test-key";
    const now = 1_700_000_000_000;
    const clientId = "22222222-2222-4222-8222-222222222222";
    const token = signMcpAccessToken(claims({ clientId }), now);
    expect(verifyIssuedMcpAccessToken(token!, now)?.clientId).toBe(clientId);

    const junk = signMcpAccessToken(claims({ clientId: "not-a-uuid" }), now);
    expect(verifyIssuedMcpAccessToken(junk!, now)?.clientId).toBeNull();

    const token2 = signMcpAccessToken(claims(), now)!;
    const [header, payload] = token2.split(".");
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    decoded.cid = "also-not-a-uuid";
    const badCid = Buffer.from(JSON.stringify(decoded)).toString("base64url");
    expect(verifyIssuedMcpAccessToken(resign(header, badCid), now)?.clientId).toBeNull();

    const mfa = signMcpAccessToken(claims({ sessionAal: "aal2" }), now);
    expect(verifyIssuedMcpAccessToken(mfa!, now)?.aal).toBe("aal2");
    const password = signMcpAccessToken(claims({ sessionAal: "aal1" }), now);
    expect(verifyIssuedMcpAccessToken(password!, now)?.aal).toBe("aal1");
    const junkAal = signMcpAccessToken(
      claims({ sessionAal: "admin" as "aal2" }),
      now
    );
    expect(verifyIssuedMcpAccessToken(junkAal!, now)?.aal).toBeNull();
  });
});

describe("refresh tokens", () => {
  it("formats, parses, and checks the MAC", () => {
    const hmac = newRefreshHmacKey();
    const token = formatRefreshToken(GRANT, 3, hmac);
    const parsedMac = parseRefreshToken(token);
    expect(parsedMac?.grantId).toBe(GRANT);
    expect(parsedMac?.counter).toBe(3);
    expect(parsedMac?.mac.length).toBeGreaterThan(0);
    const parsed = parseRefreshToken(token)!;
    expect(refreshMacMatches(GRANT, 3, hmac, parsed.mac)).toBe(true);
    expect(refreshMacMatches(GRANT, 3, hmac, `${parsed.mac}x`)).toBe(false);
    expect(parseRefreshToken("nope")).toBeNull();
    expect(parseRefreshToken("ncwrt..1.mac")).toBeNull();
    expect(parseRefreshToken(`ncwrt.${GRANT}..mac`)).toBeNull();
    expect(parseRefreshToken(`other.${GRANT}.1.mac`)).toBeNull();
    expect(parseRefreshToken(`ncwrt.bad.1.mac`)).toBeNull();
    expect(parseRefreshToken(`ncwrt.${GRANT}.0.mac`)).toBeNull();
    expect(parseRefreshToken(`ncwrt.${GRANT}.01.mac`)).toBeNull();
    expect(parseRefreshToken(`ncwrt.${GRANT}.1.`)).toBeNull();
    expect(parseRefreshToken(`ncwrt.${GRANT}.${Number.MAX_SAFE_INTEGER}0.mac`)).toBeNull();
  });

  it("replays an older counter and rejects one that was never issued", () => {
    expect(refreshCounterDecision(4, 4)).toBe("rotate");
    expect(refreshCounterDecision(2, 4)).toBe("replay");
    expect(refreshCounterDecision(5, 4)).toBe("reject");
    expect(refreshCounterDecision(0, 4)).toBe("reject");
    expect(refreshCounterDecision(1, 0)).toBe("reject");
    expect(refreshCounterDecision(1.5, 2)).toBe("reject");
    expect(refreshCounterDecision(1, 2.5)).toBe("reject");
  });
});

describe("small helpers", () => {
  it("compares secrets without treating different lengths as equal", () => {
    expect(secretsEqual("abc", "abc")).toBe(true);
    expect(secretsEqual("abc", "abd")).toBe(false);
    expect(secretsEqual("abc", "abcd")).toBe(false);
    expect(sha256Hex("a")).toHaveLength(64);
    expect(randomToken("ncwcs_").startsWith("ncwcs_")).toBe(true);
  });

  it("requires S256 PKCE verifiers in the OAuth length window", () => {
    const verifier = "a".repeat(50);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    expect(pkceS256Matches(verifier, challenge)).toBe(true);
    expect(pkceS256Matches(verifier, `${challenge}x`)).toBe(false);
    expect(pkceS256Matches("a".repeat(42), challenge)).toBe(false);
    expect(pkceS256Matches("a".repeat(129), challenge)).toBe(false);
    expect(pkceS256Matches("a".repeat(43), challenge)).toBe(false);
    expect(pkceS256Matches("a".repeat(128), challenge)).toBe(false);
  });

  it("recognizes our authorization ids and the public OAuth paths", () => {
    expect(isMcpOAuthAuthorizationId("ncwoa_abc")).toBe(true);
    expect(isMcpOAuthAuthorizationId("supabase-id")).toBe(false);
    expect(isPublicMcpOAuthPath("/api/oauth/token")).toBe(true);
    expect(isPublicMcpOAuthPath("/api/oauth/register")).toBe(true);
    expect(isPublicMcpOAuthPath("/api/oauth/revoke")).toBe(true);
    expect(isPublicMcpOAuthPath("/api/oauth/decision")).toBe(false);
  });

  it("shapes an OAuth error", () => {
    expect(oauthError("invalid_grant", "nope", 400)).toEqual({
      status: 400,
      body: { error: "invalid_grant", error_description: "nope" }
    });
  });
});

function resign(header: string, payload: string): string {
  const secret =
    process.env.INTEGRATIONS_ENCRYPTION_KEY?.trim() ||
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    "";
  const key = createHash("sha256").update(`mcp-oauth-access:${secret}`, "utf8").digest();
  const sig = createHmac("sha256", key).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}
