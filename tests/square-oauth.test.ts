/**
 * Square OAuth: signed state, code exchange, refresh, and best-effort revoke.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SquareOAuthError } from "@/lib/square/errors";
import {
  buildSquareAuthorizeUrl,
  createSquareOAuthState,
  exchangeSquareAuthCode,
  refreshSquareToken,
  revokeSquareToken,
  verifySquareOAuthState
} from "@/lib/square/oauth";

function jsonResponse(status: number, body: unknown): Response {
  return { status, text: async () => JSON.stringify(body) } as Response;
}

beforeEach(() => {
  vi.stubEnv("SQUARE_APPLICATION_ID", "sq0idp-app");
  vi.stubEnv("SQUARE_APPLICATION_SECRET", "secret");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com/");
  vi.stubEnv("INTEGRATIONS_ENCRYPTION_KEY", "test-signing-key");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("square oauth state", () => {
  it("round-trips the environment and rejects a bad or expired state", () => {
    const now = Date.parse("2026-01-05T16:00:00.000Z");
    const sandbox = createSquareOAuthState("11111111-1111-4111-8111-111111111111", "sandbox", now);
    expect(verifySquareOAuthState(sandbox, now)).toEqual({
      businessId: "11111111-1111-4111-8111-111111111111",
      environment: "sandbox"
    });
    const production = createSquareOAuthState("11111111-1111-4111-8111-111111111111", "production", now);
    expect(verifySquareOAuthState(production, now)?.environment).toBe("production");
    expect(verifySquareOAuthState("nope", now)).toBeNull();
    expect(verifySquareOAuthState(production, now + 11 * 60 * 1000)).toBeNull();
  });

  it("refuses to sign a state when no key is configured", () => {
    vi.stubEnv("INTEGRATIONS_ENCRYPTION_KEY", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    expect(() => createSquareOAuthState("11111111-1111-4111-8111-111111111111", "production")).toThrow(
      SquareOAuthError
    );
  });

  it("builds the authorize URL on the host that matches the environment", () => {
    const url = new URL(buildSquareAuthorizeUrl("state", "sandbox"));
    expect(url.origin).toBe("https://connect.squareupsandbox.com");
    expect(url.searchParams.get("client_id")).toBe("sq0idp-app");
    expect(url.searchParams.get("session")).toBe("false");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://app.example.com/api/integrations/square/callback"
    );
    expect(url.searchParams.get("scope")).toContain("PAYMENTS_WRITE");
    expect(new URL(buildSquareAuthorizeUrl("state", "production")).origin).toBe(
      "https://connect.squareup.com"
    );
  });
});

describe("square token calls", () => {
  const tokenBody = {
    access_token: "at",
    refresh_token: "rt",
    merchant_id: "M1",
    expires_at: "2030-01-01T00:00:00.000Z"
  };

  it("exchanges a code and rejects a bad response", async () => {
    const ok = vi.fn(async () => jsonResponse(200, tokenBody));
    await expect(exchangeSquareAuthCode("code", "production", ok)).resolves.toMatchObject({
      accessToken: "at",
      merchantId: "M1"
    });

    const denied = vi.fn(async () => jsonResponse(401, { errors: [{ code: "UNAUTHORIZED" }] }));
    await expect(exchangeSquareAuthCode("code", "production", denied)).rejects.toMatchObject({
      code: "invalid_client"
    });

    const failed = vi.fn(async () => jsonResponse(500, { message: "down" }));
    await expect(exchangeSquareAuthCode("code", "sandbox", failed)).rejects.toMatchObject({
      code: "request_failed",
      message: "down"
    });

    const incomplete = vi.fn(async () => jsonResponse(200, {}));
    await expect(exchangeSquareAuthCode("code", "production", incomplete)).rejects.toMatchObject({
      code: "request_failed"
    });
  });

  it("keeps the old refresh token when Square does not rotate it", async () => {
    const rotated = vi.fn(async () => jsonResponse(200, tokenBody));
    await expect(refreshSquareToken("old", "production", rotated)).resolves.toMatchObject({
      refreshToken: "rt"
    });

    const kept = vi.fn(async () =>
      jsonResponse(200, { access_token: "at2", expires_at: "2030-01-01T00:00:00.000Z" })
    );
    await expect(refreshSquareToken("old", "production", kept)).resolves.toMatchObject({
      accessToken: "at2",
      refreshToken: "old"
    });

    const denied = vi.fn(async () => jsonResponse(401, {}));
    await expect(refreshSquareToken("old", "production", denied)).rejects.toMatchObject({
      code: "invalid_client",
      message: "Square rejected the refresh token"
    });

    const failed = vi.fn(async () => jsonResponse(503, {}));
    await expect(refreshSquareToken("old", "sandbox", failed)).rejects.toMatchObject({
      code: "request_failed"
    });

    const incomplete = vi.fn(async () => jsonResponse(200, { access_token: "" }));
    await expect(refreshSquareToken("old", "production", incomplete)).rejects.toMatchObject({
      code: "request_failed"
    });
  });

  it("treats revoke as best-effort", async () => {
    const fetchImpl = vi.fn();
    await revokeSquareToken("", fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();

    vi.stubEnv("SQUARE_APPLICATION_SECRET", "");
    await revokeSquareToken("at", fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();

    vi.stubEnv("SQUARE_APPLICATION_SECRET", "secret");
    fetchImpl.mockRejectedValueOnce(new Error("down"));
    await expect(revokeSquareToken("at", fetchImpl)).resolves.toBeUndefined();

    fetchImpl.mockResolvedValueOnce(jsonResponse(200, {}));
    await expect(revokeSquareToken("at", fetchImpl)).resolves.toBeUndefined();
    expect(String(fetchImpl.mock.calls.at(-1)?.[0])).toContain("/oauth2/revoke");
  });
});
