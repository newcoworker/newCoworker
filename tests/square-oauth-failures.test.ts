/**
 * Square OAuth failure reporting: the owner-facing message per error class,
 * and the system_logs row (redacted, with step and status).
 */
import { describe, expect, it, vi } from "vitest";
import { recordSystemLog } from "@/lib/db/system-logs";
import { parseSquareErrorEntries, SquareOAuthError } from "@/lib/square/errors";
import { logSquareOAuthFailure, squareOAuthFailureMessage } from "@/lib/square/oauth-failures";

vi.mock("@/lib/db/system-logs", () => ({
  recordSystemLog: vi.fn().mockResolvedValue(undefined)
}));

const mockedRecordSystemLog = vi.mocked(recordSystemLog);

const BUSINESS_ID = "11111111-1111-4111-8111-111111111111";

describe("squareOAuthFailureMessage", () => {
  it("says the owner declined access", () => {
    expect(squareOAuthFailureMessage({ authorizeError: "access_denied" })).toBe(
      "You declined access. Connect Square again when you are ready"
    );
  });

  it("says Square is having trouble for a server-side authorize error", () => {
    expect(squareOAuthFailureMessage({ authorizeError: "server_error" })).toBe(
      "Square is having trouble. Try again in a few minutes."
    );
    expect(squareOAuthFailureMessage({ authorizeError: "temporarily_unavailable" })).toBe(
      "Square is having trouble. Try again in a few minutes."
    );
  });

  it("falls back to generic for an unmapped authorize error", () => {
    expect(squareOAuthFailureMessage({ authorizeError: "invalid_scope" })).toBe(
      "Square connection failed. Please try again."
    );
  });

  it("says the problem is on our side for invalid_client", () => {
    const byCode = new SquareOAuthError(
      "invalid_client",
      "Square rejected the app credentials",
      401
    );
    expect(squareOAuthFailureMessage({ error: byCode })).toBe(
      "There is a problem on our side with Square. Please try again later, or email support@newcoworker.com"
    );
    const byEntry = new SquareOAuthError("invalid_grant", "Square rejected the authorization", 401, [
      { code: "invalid_client" }
    ]);
    expect(squareOAuthFailureMessage({ error: byEntry })).toBe(
      "There is a problem on our side with Square. Please try again later, or email support@newcoworker.com"
    );
  });

  it("says the problem is on our side for the live service.not_authorized body", () => {
    const error = new SquareOAuthError("invalid_client", "Not Authorized", 401, [
      { code: "service.not_authorized", detail: "Not Authorized" }
    ]);
    expect(squareOAuthFailureMessage({ error })).toBe(
      "There is a problem on our side with Square. Please try again later, or email support@newcoworker.com"
    );
  });

  it("says the merchant has no active location", () => {
    expect(
      squareOAuthFailureMessage({
        error: new SquareOAuthError("no_location", "Square has no active location")
      })
    ).toBe("Square has no active location to take payments");
  });

  it("says the authorization was rejected for invalid_grant", () => {
    expect(
      squareOAuthFailureMessage({
        error: new SquareOAuthError("invalid_grant", "Square rejected the authorization", 401)
      })
    ).toBe("Square rejected the authorization. Please try connecting again");
    expect(
      squareOAuthFailureMessage({
        error: new SquareOAuthError("request_failed", "Square token exchange failed", 400, [
          { code: "invalid_grant" }
        ])
      })
    ).toBe("Square rejected the authorization. Please try connecting again");
  });

  it("says Square is having trouble for timeouts and 5xx", () => {
    expect(
      squareOAuthFailureMessage({
        error: new SquareOAuthError("upstream_timeout", "Square did not respond")
      })
    ).toBe("Square is having trouble. Try again in a few minutes.");
    expect(
      squareOAuthFailureMessage({
        error: new SquareOAuthError("request_failed", "Square token exchange failed", 500)
      })
    ).toBe("Square is having trouble. Try again in a few minutes.");
    expect(
      squareOAuthFailureMessage({
        error: new SquareOAuthError("request_failed", "Square token exchange failed", 400, [
          { code: "temporarily_unavailable" }
        ])
      })
    ).toBe("Square is having trouble. Try again in a few minutes.");
    expect(
      squareOAuthFailureMessage({
        error: new SquareOAuthError("request_failed", "Square request failed", 429, [
          { code: "RATE_LIMITED", category: "RATE_LIMIT_ERROR", detail: "Too many requests" }
        ])
      })
    ).toBe("Square is having trouble. Try again in a few minutes.");
    expect(
      squareOAuthFailureMessage({
        error: new SquareOAuthError("request_failed", "Square request failed", 400, [
          { code: "THROTTLED", category: "RATE_LIMIT_ERROR", detail: "Too many requests" }
        ])
      })
    ).toBe("Square is having trouble. Try again in a few minutes.");
  });

  it("says Square is not configured", () => {
    expect(
      squareOAuthFailureMessage({
        error: new SquareOAuthError("not_configured", "Square OAuth is not configured")
      })
    ).toBe("Square is not configured on this server");
  });

  it("falls back to generic for anything else", () => {
    expect(
      squareOAuthFailureMessage({
        error: new SquareOAuthError("request_failed", "Square request failed", 400)
      })
    ).toBe("Square connection failed. Please try again.");
    expect(
      squareOAuthFailureMessage({
        error: new SquareOAuthError("request_failed", "Square request failed")
      })
    ).toBe("Square connection failed. Please try again.");
    expect(squareOAuthFailureMessage({ error: new Error("boom") })).toBe(
      "Square connection failed. Please try again."
    );
    expect(squareOAuthFailureMessage({})).toBe("Square connection failed. Please try again.");
  });
});

describe("authorizeError normalization through the public API", () => {
  it("passes the known OAuth2 authorize errors through unchanged", () => {
    for (const code of [
      "access_denied",
      "server_error",
      "temporarily_unavailable",
      "invalid_request",
      "invalid_scope",
      "unsupported_response_type",
      "unauthorized_client"
    ]) {
      const expected =
        code === "access_denied"
          ? "You declined access. Connect Square again when you are ready"
          : code === "server_error" || code === "temporarily_unavailable"
            ? "Square is having trouble. Try again in a few minutes."
            : "Square connection failed. Please try again.";
      expect(squareOAuthFailureMessage({ authorizeError: code })).toBe(expected);
    }
  });

  it("clamps anything else to 64 chars of lowercase snake_case in the log row", async () => {
    mockedRecordSystemLog.mockClear();
    await logSquareOAuthFailure({
      businessId: BUSINESS_ID,
      step: "authorize",
      authorizeError: "custom_error"
    });
    expect(mockedRecordSystemLog.mock.calls[0][0].payload?.authorizeError).toBe("custom_error");
    mockedRecordSystemLog.mockClear();
    await logSquareOAuthFailure({
      businessId: BUSINESS_ID,
      step: "authorize",
      authorizeError: "Weird-Error 42!"
    });
    expect(mockedRecordSystemLog.mock.calls[0][0].payload?.authorizeError).toBe("weirderror");
    mockedRecordSystemLog.mockClear();
    await logSquareOAuthFailure({
      businessId: BUSINESS_ID,
      step: "authorize",
      authorizeError: "a".repeat(100)
    });
    expect(mockedRecordSystemLog.mock.calls[0][0].payload?.authorizeError).toBe("a".repeat(64));
  });

  it("drops the value when nothing survives the clamp", async () => {
    for (const value of ["!!!", "123", ""]) {
      mockedRecordSystemLog.mockClear();
      await logSquareOAuthFailure({
        businessId: BUSINESS_ID,
        step: "authorize",
        authorizeError: value
      });
      const call = mockedRecordSystemLog.mock.calls[0][0];
      expect(call.payload?.authorizeError).toBeUndefined();
      expect(call.payload?.errorCode).toBe("unknown");
    }
  });
});

describe("logSquareOAuthFailure builds the row", () => {
  it("builds a warn row for an invalid_grant at token_exchange", async () => {
    mockedRecordSystemLog.mockClear();
    await logSquareOAuthFailure({
      businessId: BUSINESS_ID,
      step: "token_exchange",
      error: new SquareOAuthError("invalid_grant", "Square rejected the authorization", 401, [
        {
          code: "UNAUTHORIZED",
          category: "AUTHENTICATION_ERROR",
          detail: "Not authorized",
          field: "client_id"
        }
      ])
    });
    expect(mockedRecordSystemLog).toHaveBeenCalledTimes(1);
    expect(mockedRecordSystemLog).toHaveBeenCalledWith({
      businessId: BUSINESS_ID,
      source: "square",
      level: "warn",
      event: "square_oauth_failed",
      message: "Square OAuth failed at token_exchange: UNAUTHORIZED",
      payload: {
        step: "token_exchange",
        status: 401,
        errorCode: "invalid_grant",
        squareErrors: [
          {
            code: "UNAUTHORIZED",
            category: "AUTHENTICATION_ERROR",
            detail: "Not authorized",
            field: "client_id"
          }
        ],
        authorizeError: undefined
      }
    });
  });

  it("builds an error row for the live service.not_authorized body", async () => {
    mockedRecordSystemLog.mockClear();
    await logSquareOAuthFailure({
      businessId: BUSINESS_ID,
      step: "token_exchange",
      error: new SquareOAuthError("invalid_client", "Not Authorized", 401, [
        { code: "service.not_authorized", detail: "Not Authorized" }
      ])
    });
    expect(mockedRecordSystemLog).toHaveBeenCalledTimes(1);
    const call = mockedRecordSystemLog.mock.calls[0][0];
    expect(call.level).toBe("error");
    expect(call.message).toBe("Square OAuth failed at token_exchange: service.not_authorized");
    expect(call.payload?.errorCode).toBe("invalid_client");
    expect(call.payload?.squareErrors).toEqual([
      { code: "service.not_authorized", detail: "Not Authorized" }
    ]);
  });

  it("builds an error row for invalid_client", async () => {
    mockedRecordSystemLog.mockClear();
    await logSquareOAuthFailure({
      businessId: BUSINESS_ID,
      step: "token_exchange",
      error: new SquareOAuthError("invalid_client", "Square rejected the app credentials", 401, [
        { code: "invalid_client" }
      ])
    });
    const call = mockedRecordSystemLog.mock.calls[0][0];
    expect(call.level).toBe("error");
    expect(call.payload?.errorCode).toBe("invalid_client");
  });

  it("builds an error row for request_failed and upstream_timeout", async () => {
    mockedRecordSystemLog.mockClear();
    await logSquareOAuthFailure({
      businessId: null,
      step: "load_account",
      error: new SquareOAuthError("request_failed", "Square request failed", 500)
    });
    await logSquareOAuthFailure({
      businessId: null,
      step: "token_exchange",
      error: new SquareOAuthError("upstream_timeout", "Square did not respond")
    });
    expect(mockedRecordSystemLog).toHaveBeenCalledTimes(2);
    expect(mockedRecordSystemLog.mock.calls[0][0].level).toBe("error");
    expect(mockedRecordSystemLog.mock.calls[1][0].level).toBe("error");
  });

  it("builds a warn row for a declined authorization with no exception", async () => {
    mockedRecordSystemLog.mockClear();
    await logSquareOAuthFailure({
      businessId: BUSINESS_ID,
      step: "authorize",
      authorizeError: "access_denied"
    });
    expect(mockedRecordSystemLog).toHaveBeenCalledWith({
      businessId: BUSINESS_ID,
      source: "square",
      level: "warn",
      event: "square_oauth_failed",
      message: "Square OAuth failed at authorize: access_denied",
      payload: {
        step: "authorize",
        status: undefined,
        errorCode: "access_denied",
        squareErrors: [],
        authorizeError: "access_denied"
      }
    });
  });

  it("stores a clamped authorizeError, never the raw query value", async () => {
    mockedRecordSystemLog.mockClear();
    await logSquareOAuthFailure({
      businessId: BUSINESS_ID,
      step: "authorize",
      authorizeError: `"><script>alert(1)</script>${"a".repeat(100)}`
    });
    const call = mockedRecordSystemLog.mock.calls[0][0];
    expect(call.payload?.authorizeError).toBe(`scriptalertscript${"a".repeat(47)}`);
    expect(call.payload?.errorCode).toBe(`scriptalertscript${"a".repeat(47)}`);
    expect(call.message).toBe(
      `Square OAuth failed at authorize: scriptalertscript${"a".repeat(47)}`
    );
    expect(JSON.stringify(call)).not.toContain("script>");
  });

  it("builds a warn row for a non-Square error", async () => {
    mockedRecordSystemLog.mockClear();
    await logSquareOAuthFailure({
      businessId: null,
      step: "load_account",
      error: new Error("boom")
    });
    const call = mockedRecordSystemLog.mock.calls[0][0];
    expect(call.level).toBe("warn");
    expect(call.message).toBe("Square OAuth failed at load_account: unknown");
    expect(call.payload?.errorCode).toBe("unknown");
    expect(call.payload?.squareErrors).toEqual([]);
  });

  it("redacts tokens, codes and secrets from the logged payload", async () => {
    const entries = parseSquareErrorEntries({
      access_token: "EAAA-secret-access-token",
      client_secret: "sq0csp-secret",
      code: "auth-code-secret",
      authorization: "Bearer secret-token",
      errors: [
        {
          code: "UNAUTHORIZED",
          detail: "Not authorized",
          token: "nested-secret"
        }
      ]
    });
    mockedRecordSystemLog.mockClear();
    await logSquareOAuthFailure({
      businessId: BUSINESS_ID,
      step: "token_exchange",
      error: new SquareOAuthError("invalid_grant", "Square rejected the authorization", 401, entries)
    });
    const call = mockedRecordSystemLog.mock.calls[0][0];
    const json = JSON.stringify({ message: call.message, payload: call.payload });
    expect(json).not.toContain("secret");
    expect(json).not.toContain("EAAA");
    expect(json).not.toContain("Bearer");
    expect(call.payload?.squareErrors).toEqual([
      { code: "UNAUTHORIZED", detail: "Not authorized" }
    ]);
  });
});

describe("logSquareOAuthFailure", () => {
  it("records the built row", async () => {
    mockedRecordSystemLog.mockClear();
    await logSquareOAuthFailure({
      businessId: BUSINESS_ID,
      step: "token_exchange",
      error: new SquareOAuthError("invalid_grant", "Square rejected the authorization", 401, [
        { code: "UNAUTHORIZED" }
      ])
    });
    expect(mockedRecordSystemLog).toHaveBeenCalledTimes(1);
    expect(mockedRecordSystemLog).toHaveBeenCalledWith({
      businessId: BUSINESS_ID,
      source: "square",
      level: "warn",
      event: "square_oauth_failed",
      message: "Square OAuth failed at token_exchange: UNAUTHORIZED",
      payload: {
        step: "token_exchange",
        status: 401,
        errorCode: "invalid_grant",
        squareErrors: [{ code: "UNAUTHORIZED" }],
        authorizeError: undefined
      }
    });
  });
});
