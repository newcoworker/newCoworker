/**
 * Square OAuth failures: the full Square error body survives on the error
 * (parsed, redacted), and the token exchange distinguishes a bad app
 * credential from a bad authorization code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSquareAccount } from "@/lib/square/api";
import { parseSquareErrorEntries, SquareOAuthError } from "@/lib/square/errors";
import { exchangeSquareAuthCode, refreshSquareToken } from "@/lib/square/oauth";
import { squareOAuthFailureMessage } from "@/lib/square/oauth-failures";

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

describe("parseSquareErrorEntries", () => {
  it("extracts code, category, detail and field from errors[]", () => {
    expect(
      parseSquareErrorEntries({
        errors: [
          {
            code: "UNAUTHORIZED",
            category: "AUTHENTICATION_ERROR",
            detail: "Not authorized",
            field: "client_id"
          },
          {
            code: "BAD_REQUEST",
            category: "INVALID_REQUEST_ERROR",
            detail: "Bad",
            field: "code"
          }
        ]
      })
    ).toEqual([
      {
        code: "UNAUTHORIZED",
        category: "AUTHENTICATION_ERROR",
        detail: "Not authorized",
        field: "client_id"
      },
      {
        code: "BAD_REQUEST",
        category: "INVALID_REQUEST_ERROR",
        detail: "Bad",
        field: "code"
      }
    ]);
  });

  it("keeps an entry with only a code", () => {
    expect(parseSquareErrorEntries({ errors: [{ code: "UNAUTHORIZED" }] })).toEqual([
      { code: "UNAUTHORIZED" }
    ]);
  });

  it("maps the live {message, type} body to a safe entry", () => {
    expect(
      parseSquareErrorEntries({ message: "Not Authorized", type: "service.not_authorized" })
    ).toEqual([{ code: "service.not_authorized", detail: "Not Authorized" }]);
    expect(parseSquareErrorEntries({ type: "service.not_authorized" })).toEqual([
      { code: "service.not_authorized" }
    ]);
    expect(parseSquareErrorEntries({ message: "Not Authorized" })).toEqual([]);
  });

  it("drops secret-bearing keys from the live {message, type} body", () => {
    const entries = parseSquareErrorEntries({
      message: "Not Authorized",
      type: "service.not_authorized",
      access_token: "EAAA-secret-access-token",
      client_secret: "sq0csp-secret",
      code: "auth-code-secret"
    });
    expect(entries).toEqual([{ code: "service.not_authorized", detail: "Not Authorized" }]);
    expect(JSON.stringify(entries)).not.toContain("secret");
    expect(JSON.stringify(entries)).not.toContain("EAAA");
  });

  it("returns [] when the body has no errors and no error field", () => {
    expect(parseSquareErrorEntries({ message: "down" })).toEqual([]);
    expect(parseSquareErrorEntries({})).toEqual([]);
  });

  it("returns [] for a non-object body", () => {
    expect(parseSquareErrorEntries(null)).toEqual([]);
    expect(parseSquareErrorEntries("down")).toEqual([]);
    expect(parseSquareErrorEntries(500)).toEqual([]);
  });

  it("maps the OAuth2-style error field", () => {
    expect(
      parseSquareErrorEntries({
        error: "invalid_client",
        error_description: "Client authentication failed"
      })
    ).toEqual([{ code: "invalid_client", detail: "Client authentication failed" }]);
    expect(parseSquareErrorEntries({ error: "invalid_grant" })).toEqual([
      { code: "invalid_grant" }
    ]);
  });

  it("drops secret-bearing keys by construction", () => {
    const entries = parseSquareErrorEntries({
      access_token: "EAAA-secret-access-token",
      client_secret: "sq0csp-secret",
      code: "auth-code-secret",
      authorization: "Bearer secret-token",
      errors: [
        {
          code: "UNAUTHORIZED",
          detail: "Not authorized",
          access_token: "nested-secret",
          client_secret: "nested-secret",
          token: "nested-secret"
        }
      ]
    });
    expect(entries).toEqual([{ code: "UNAUTHORIZED", detail: "Not authorized" }]);
    expect(JSON.stringify(entries)).not.toContain("secret");
    expect(JSON.stringify(entries)).not.toContain("EAAA");
  });

  it("caps at five entries", () => {
    const body = { errors: Array.from({ length: 6 }, (_, i) => ({ code: `E${i}` })) };
    const entries = parseSquareErrorEntries(body);
    expect(entries).toHaveLength(5);
    expect(entries[4]).toEqual({ code: "E4" });
  });

  it("skips entries without a code and non-object entries", () => {
    expect(
      parseSquareErrorEntries({ errors: [{ detail: "no code" }, "nope", null, { code: "KEPT" }] })
    ).toEqual([{ code: "KEPT" }]);
  });

  it("returns [] when errors is not an array and there is no error field", () => {
    expect(parseSquareErrorEntries({ errors: "UNAUTHORIZED" })).toEqual([]);
    expect(parseSquareErrorEntries({ error: 42 })).toEqual([]);
  });
});

describe("square token exchange carries the Square error body", () => {
  it("maps a 401 invalid_client to the app-credentials code", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(401, {
        error: "invalid_client",
        error_description: "Client authentication failed"
      })
    );
    const err = await exchangeSquareAuthCode("code", "production", fetchImpl).catch((e) => e);
    expect(err).toBeInstanceOf(SquareOAuthError);
    expect(err.code).toBe("invalid_client");
    expect(err.status).toBe(401);
    expect(err.squareErrors).toEqual([
      { code: "invalid_client", detail: "Client authentication failed" }
    ]);
  });

  it("maps a 401 from the live {message, type} body to invalid_client on exchange", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(401, { message: "Not Authorized", type: "service.not_authorized" })
    );
    const err = await exchangeSquareAuthCode("code", "production", fetchImpl).catch((e) => e);
    expect(err).toBeInstanceOf(SquareOAuthError);
    expect(err.code).toBe("invalid_client");
    expect(err.status).toBe(401);
    expect(err.message).toBe("Not Authorized");
    expect(err.squareErrors).toEqual([
      { code: "service.not_authorized", detail: "Not Authorized" }
    ]);
  });

  it("maps a 401 from the live {message, type} body to invalid_client on refresh", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(401, { message: "Not Authorized", type: "service.not_authorized" })
    );
    const err = await refreshSquareToken("old", "production", fetchImpl).catch((e) => e);
    expect(err).toBeInstanceOf(SquareOAuthError);
    expect(err.code).toBe("invalid_client");
    expect(err.status).toBe(401);
    expect(err.squareErrors).toEqual([
      { code: "service.not_authorized", detail: "Not Authorized" }
    ]);
  });

  it("attaches the full errors[] body on a 401 and maps a dead grant to invalid_grant", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(401, {
        errors: [
          {
            code: "UNAUTHORIZED",
            category: "AUTHENTICATION_ERROR",
            detail: "Invalid refresh token"
          }
        ]
      })
    );
    const err = await exchangeSquareAuthCode("code", "production", fetchImpl).catch((e) => e);
    expect(err.code).toBe("invalid_grant");
    expect(err.status).toBe(401);
    expect(err.squareErrors).toEqual([
      {
        code: "UNAUTHORIZED",
        category: "AUTHENTICATION_ERROR",
        detail: "Invalid refresh token"
      }
    ]);
  });

  it("maps a dead refresh grant to invalid_grant on refresh", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(401, {
        errors: [
          {
            code: "UNAUTHORIZED",
            category: "AUTHENTICATION_ERROR",
            detail: "Invalid refresh token"
          }
        ]
      })
    );
    const err = await refreshSquareToken("old", "production", fetchImpl).catch((e) => e);
    expect(err.code).toBe("invalid_grant");
    expect(err.status).toBe(401);
    expect(err.squareErrors).toEqual([
      {
        code: "UNAUTHORIZED",
        category: "AUTHENTICATION_ERROR",
        detail: "Invalid refresh token"
      }
    ]);
  });

  it("maps a used or unknown auth code to invalid_grant on exchange", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(401, {
        errors: [
          {
            code: "UNAUTHORIZED",
            category: "AUTHENTICATION_ERROR",
            detail: "Authorization code not found for app sq0idp-test"
          }
        ]
      })
    );
    const err = await exchangeSquareAuthCode("code", "production", fetchImpl).catch((e) => e);
    expect(err.code).toBe("invalid_grant");
    expect(err.status).toBe(401);
    expect(err.squareErrors).toEqual([
      {
        code: "UNAUTHORIZED",
        category: "AUTHENTICATION_ERROR",
        detail: "Authorization code not found for app sq0idp-test"
      }
    ]);
    expect(squareOAuthFailureMessage({ error: err })).toBe(
      "Square rejected the authorization - please try connecting again"
    );
  });

  it("attaches the full errors[] body on a 500", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(500, {
        errors: [{ code: "SERVICE_UNAVAILABLE", category: "API_ERROR", detail: "Down" }]
      })
    );
    const err = await exchangeSquareAuthCode("code", "sandbox", fetchImpl).catch((e) => e);
    expect(err.code).toBe("request_failed");
    expect(err.squareErrors).toEqual([
      { code: "SERVICE_UNAVAILABLE", category: "API_ERROR", detail: "Down" }
    ]);
  });

  it("maps a 401 invalid_grant from the OAuth2-style body", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(401, { error: "invalid_grant" }));
    const err = await exchangeSquareAuthCode("code", "production", fetchImpl).catch((e) => e);
    expect(err.code).toBe("invalid_grant");
    expect(err.squareErrors).toEqual([{ code: "invalid_grant" }]);
  });

  it("maps a refresh 401 invalid_client to the app-credentials code", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(401, { error: "invalid_client" }));
    const err = await refreshSquareToken("old", "production", fetchImpl).catch((e) => e);
    expect(err.code).toBe("invalid_client");
    expect(err.squareErrors).toEqual([{ code: "invalid_client" }]);
  });
});

describe("square account load carries the Square error body", () => {
  it("attaches errors[] when the locations read fails with a 401", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(401, {
        errors: [{ code: "UNAUTHORIZED", category: "AUTHENTICATION_ERROR", detail: "Bad token" }]
      })
    );
    const err = await loadSquareAccount("at", "production", "M1", fetchImpl).catch((e) => e);
    expect(err).toBeInstanceOf(SquareOAuthError);
    expect(err.code).toBe("invalid_grant");
    expect(err.squareErrors).toEqual([
      { code: "UNAUTHORIZED", category: "AUTHENTICATION_ERROR", detail: "Bad token" }
    ]);
  });

  it("attaches errors[] when the locations read fails with a 500", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(500, {
        errors: [{ code: "SERVICE_UNAVAILABLE", category: "API_ERROR", detail: "Down" }]
      })
    );
    const err = await loadSquareAccount("at", "production", "M1", fetchImpl).catch((e) => e);
    expect(err.code).toBe("request_failed");
    expect(err.squareErrors).toEqual([
      { code: "SERVICE_UNAVAILABLE", category: "API_ERROR", detail: "Down" }
    ]);
  });
});
