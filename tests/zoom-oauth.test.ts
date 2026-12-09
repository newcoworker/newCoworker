/**
 * Tests for the first-party Zoom OAuth module (src/lib/zoom/oauth.ts):
 * signed-state create/verify, authorize-URL building, code exchange and
 * refresh (rotating tokens), revoke, and the users/me profile fetch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

import {
  buildZoomAuthorizeUrl,
  createZoomOAuthState,
  exchangeZoomAuthCode,
  fetchZoomUserProfile,
  getZoomOAuthConfig,
  refreshZoomTokens,
  resolveZoomClientEnvForBusiness,
  resolveZoomClientEnvFromClientId,
  revokeZoomToken,
  verifyZoomOAuthState,
  ZOOM_DEVELOPMENT_CALLBACK_PATH,
  ZOOM_PRODUCTION_CALLBACK_PATH,
  ZOOM_STATE_TTL_MS
} from "@/lib/zoom/oauth";

const fetchMock = vi.fn();

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body)
  } as never;
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  process.env.ZOOM_CLIENT_ID = "zoom-client-id";
  process.env.ZOOM_CLIENT_SECRET = "zoom-client-secret";
  process.env.NEXT_PUBLIC_APP_URL = "https://www.newcoworker.com/";
  process.env.INTEGRATIONS_ENCRYPTION_KEY = "test-signing-key";
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete process.env.ZOOM_CLIENT_ID;
  delete process.env.ZOOM_CLIENT_SECRET;
  delete process.env.NEXT_PUBLIC_APP_URL;
  delete process.env.INTEGRATIONS_ENCRYPTION_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.ZOOM_DEV_CLIENT_ID;
  delete process.env.ZOOM_DEV_CLIENT_SECRET;
  delete process.env.ZOOM_DEV_OAUTH_BUSINESS_IDS;
});

const BIZ = "11111111-1111-4111-8111-111111111111";

/** Both credential pairs present, the state during a Marketplace update. */
function withDevClient() {
  process.env.ZOOM_DEV_CLIENT_ID = "zoom-dev-client-id";
  process.env.ZOOM_DEV_CLIENT_SECRET = "zoom-dev-client-secret";
}

function basicAuthOf(callIndex: number): string {
  const [, init] = fetchMock.mock.calls[callIndex] as [string, RequestInit];
  const header = (init.headers as Record<string, string>).Authorization;
  return Buffer.from(header.replace("Basic ", ""), "base64").toString("utf8");
}

describe("getZoomOAuthConfig", () => {
  it("derives the callback from the app URL, trimming trailing slashes", () => {
    expect(getZoomOAuthConfig("production")).toEqual({
      clientId: "zoom-client-id",
      clientSecret: "zoom-client-secret",
      redirectUri: "https://www.newcoworker.com/api/integrations/zoom/callback"
    });
  });

  it.each(["ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET", "NEXT_PUBLIC_APP_URL"])(
    "throws not_configured when %s is missing",
    (name) => {
      delete process.env[name];
      expect(() => getZoomOAuthConfig("production")).toThrowError(
        expect.objectContaining({ code: "not_configured" })
      );
    }
  );

  it("reads the development pair, on its OWN callback separate from production", () => {
    withDevClient();
    expect(getZoomOAuthConfig("development")).toEqual({
      clientId: "zoom-dev-client-id",
      clientSecret: "zoom-dev-client-secret",
      // Zoom's update review (Nov 9 2026) requires separate development and
      // production redirect URLs, so the development client never lands on
      // the route every tenant uses.
      redirectUri: "https://www.newcoworker.com/api/integrations/zoom/dev/callback"
    });
  });

  it("maps each client env to its own callback path", () => {
    withDevClient();
    expect(getZoomOAuthConfig("production").redirectUri).toBe(
      `https://www.newcoworker.com${ZOOM_PRODUCTION_CALLBACK_PATH}`
    );
    expect(getZoomOAuthConfig("development").redirectUri).toBe(
      `https://www.newcoworker.com${ZOOM_DEVELOPMENT_CALLBACK_PATH}`
    );
    expect(ZOOM_PRODUCTION_CALLBACK_PATH).toBe("/api/integrations/zoom/callback");
    expect(ZOOM_DEVELOPMENT_CALLBACK_PATH).toBe("/api/integrations/zoom/dev/callback");
  });

  it("exchanges a development code with the development redirect URI", async () => {
    withDevClient();
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { access_token: "at", refresh_token: "rt", expires_in: 60 })
    );
    await exchangeZoomAuthCode("c", "development");
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const params = new URLSearchParams(init.body as string);
    expect(params.get("redirect_uri")).toBe(
      "https://www.newcoworker.com/api/integrations/zoom/dev/callback"
    );
  });

  it.each(["ZOOM_DEV_CLIENT_ID", "ZOOM_DEV_CLIENT_SECRET"])(
    "throws not_configured naming the DEV pair when %s is missing",
    (name) => {
      withDevClient();
      delete process.env[name];
      expect(() => getZoomOAuthConfig("development")).toThrowError(
        expect.objectContaining({
          code: "not_configured",
          message: expect.stringContaining("ZOOM_DEV_CLIENT_ID")
        })
      );
    }
  );
});

describe("resolveZoomClientEnvFromClientId", () => {
  it("maps each configured client id to its env", () => {
    withDevClient();
    expect(resolveZoomClientEnvFromClientId("zoom-client-id")).toBe("production");
    expect(resolveZoomClientEnvFromClientId(" zoom-dev-client-id ")).toBe("development");
  });

  it("returns null for unknown, empty, or unconfigured ids", () => {
    withDevClient();
    expect(resolveZoomClientEnvFromClientId("someone-elses-app")).toBeNull();
    expect(resolveZoomClientEnvFromClientId("   ")).toBeNull();

    // Dev id unset: a delivery naming it must not silently read as production.
    delete process.env.ZOOM_DEV_CLIENT_ID;
    expect(resolveZoomClientEnvFromClientId("zoom-dev-client-id")).toBeNull();

    delete process.env.ZOOM_CLIENT_ID;
    expect(resolveZoomClientEnvFromClientId("zoom-client-id")).toBeNull();
  });
});

describe("resolveZoomClientEnvForBusiness", () => {
  it("is production when the allow list is unset or empty", () => {
    expect(resolveZoomClientEnvForBusiness(BIZ)).toBe("production");
    process.env.ZOOM_DEV_OAUTH_BUSINESS_IDS = "";
    expect(resolveZoomClientEnvForBusiness(BIZ)).toBe("production");
    process.env.ZOOM_DEV_OAUTH_BUSINESS_IDS = " , ,";
    expect(resolveZoomClientEnvForBusiness(BIZ)).toBe("production");
  });

  it("matches a listed id despite whitespace, case, and other entries", () => {
    process.env.ZOOM_DEV_OAUTH_BUSINESS_IDS = ` other-id , ${BIZ.toUpperCase()} ,`;
    expect(resolveZoomClientEnvForBusiness(BIZ)).toBe("development");
    expect(resolveZoomClientEnvForBusiness(` ${BIZ} `)).toBe("development");
  });

  it("leaves every unlisted business on production", () => {
    process.env.ZOOM_DEV_OAUTH_BUSINESS_IDS = BIZ;
    expect(resolveZoomClientEnvForBusiness("22222222-2222-4222-8222-222222222222")).toBe(
      "production"
    );
  });

  // Falling back to production when the dev pair is missing would silently
  // send the Zoom reviewer to the production authorize URL, which is the
  // exact bug this selection exists to fix.
  it("still selects development when the dev credentials are absent", () => {
    process.env.ZOOM_DEV_OAUTH_BUSINESS_IDS = BIZ;
    expect(resolveZoomClientEnvForBusiness(BIZ)).toBe("development");
    expect(() => getZoomOAuthConfig("development")).toThrowError(
      expect.objectContaining({ code: "not_configured" })
    );
  });
});

/**
 * The point of this block is the migration onto the shared codec in
 * `src/lib/oauth/state.ts`.
 *
 * A test that mints a state and then verifies it uses the same code for both
 * halves, so it passes no matter what the wire format changed to. That proves
 * nothing about the owner who clicked Connect thirty seconds before a deploy and
 * is sitting on Zoom's approval screen right now: their state was signed by the
 * OLD build, and if the format moved at all, their callback fails with an error
 * they cannot act on.
 *
 * So these are captured from the implementation as it stood BEFORE the shared
 * codec, minted with a known key at a fixed timestamp, and pasted in verbatim.
 * They are only meaningful because nothing here can regenerate them: if the
 * emitted bytes ever change, these fail and the in-flight breakage is caught
 * here instead of by a customer.
 */
describe("states minted before the shared-codec migration still verify", () => {
  // Key and timestamp used to mint the goldens below.
  const GOLDEN_KEY = "golden-state-key";
  const T0 = 1_770_000_000_000;
  // e = T0 + ZOOM_STATE_TTL_MS = 1_770_000_600_000
  const GOLDEN_PRODUCTION =
    "eyJiIjoiYml6LWdvbGRlbi0xIiwiZSI6MTc3MDAwMDYwMDAwMCwibiI6IjhlbmRhZGdSd2E4In0.2SNsAf9zkePnSkqrpgO2WC72glFZUViv2HUk6NEgV50";
  const GOLDEN_DEVELOPMENT =
    "eyJiIjoiYml6LWdvbGRlbi0yIiwiZSI6MTc3MDAwMDYwMDAwMCwibiI6IjZUUzdWYTh6NFpJIiwiYyI6ImQifQ.P9ncoOfOXGzaGqkFjzA9bEJ7QG_hf0V2K2jBpsLOKEY";

  beforeEach(() => {
    process.env.INTEGRATIONS_ENCRYPTION_KEY = GOLDEN_KEY;
  });

  it("accepts a production state from the old implementation", () => {
    expect(verifyZoomOAuthState(GOLDEN_PRODUCTION, T0 + 1_000)).toEqual({
      businessId: "biz-golden-1",
      clientEnv: "production"
    });
  });

  it("accepts a development state from the old implementation, marker intact", () => {
    // The `c: "d"` marker has to survive extraction from the old payload, or a
    // reviewer mid-authorization would be sent back to the PRODUCTION client and
    // get invalid_client. Note this does NOT pin where new states place extras:
    // verify signs the bytes it received, so key order only affects what create
    // emits, and those states are verified by the build that made them.
    expect(verifyZoomOAuthState(GOLDEN_DEVELOPMENT, T0 + 1_000)).toEqual({
      businessId: "biz-golden-2",
      clientEnv: "development"
    });
  });

  it("still expires an old state on the original schedule", () => {
    expect(verifyZoomOAuthState(GOLDEN_PRODUCTION, T0 + ZOOM_STATE_TTL_MS + 1)).toBeNull();
  });

  it("refuses an old state under a different signing key", () => {
    process.env.INTEGRATIONS_ENCRYPTION_KEY = "some-other-key";
    expect(verifyZoomOAuthState(GOLDEN_PRODUCTION, T0 + 1_000)).toBeNull();
  });
});

describe("state signing", () => {
  it("round-trips a businessId", () => {
    const state = createZoomOAuthState(BIZ, "production");
    expect(verifyZoomOAuthState(state)).toEqual({ businessId: BIZ, clientEnv: "production" });
  });

  it("rejects an expired state", () => {
    const state = createZoomOAuthState(BIZ, "production", Date.now() - ZOOM_STATE_TTL_MS - 1000);
    expect(verifyZoomOAuthState(state)).toBeNull();
  });

  it("rejects tampered payloads (signature mismatch, same length)", () => {
    const state = createZoomOAuthState(BIZ, "production");
    const [payload, sig] = state.split(".");
    const flipped = payload[0] === "A" ? "B" : "A";
    expect(verifyZoomOAuthState(`${flipped}${payload.slice(1)}.${sig}`)).toBeNull();
  });

  it("rejects a signature of the wrong length", () => {
    const state = createZoomOAuthState(BIZ, "production");
    const [payload] = state.split(".");
    expect(verifyZoomOAuthState(`${payload}.short`)).toBeNull();
  });

  it("rejects malformed states (no dot, leading dot, trailing dot)", () => {
    expect(verifyZoomOAuthState("nodot")).toBeNull();
    expect(verifyZoomOAuthState(".sig")).toBeNull();
    expect(verifyZoomOAuthState("payload.")).toBeNull();
  });

  // Signs arbitrary payloads with the same derivation the module uses, so
  // the JSON/shape guards can be exercised past the signature check.
  function signPayload(payload: string): string {
    const key = createHmac("sha256", "zoom-oauth-state")
      .update("test-signing-key")
      .digest();
    return `${payload}.${createHmac("sha256", key).update(payload).digest("base64url")}`;
  }

  it("rejects a validly-signed payload that is not JSON", () => {
    const junk = Buffer.from("not json", "utf8").toString("base64url");
    expect(verifyZoomOAuthState(signPayload(junk))).toBeNull();
  });

  it("rejects payloads missing the expected fields", () => {
    const sign = signPayload;

    const noB = Buffer.from(JSON.stringify({ e: Date.now() + 60000 })).toString("base64url");
    expect(verifyZoomOAuthState(sign(noB))).toBeNull();

    const noE = Buffer.from(JSON.stringify({ b: BIZ })).toString("base64url");
    expect(verifyZoomOAuthState(sign(noE))).toBeNull();
  });

  it("round-trips the development client env", () => {
    const state = createZoomOAuthState(BIZ, "development");
    expect(verifyZoomOAuthState(state)).toEqual({
      businessId: BIZ,
      clientEnv: "development"
    });
  });

  it("omits the client marker for production, so states stay as they were", () => {
    const [payload] = createZoomOAuthState(BIZ, "production").split(".");
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    expect(parsed).not.toHaveProperty("c");
  });

  it("reads an unrecognized or absent client marker as production", () => {
    // A state minted by the build that shipped before this column existed
    // has no `c` at all, and must keep working through the deploy.
    const legacy = Buffer.from(
      JSON.stringify({ b: BIZ, e: Date.now() + 60_000, n: "nonce" })
    ).toString("base64url");
    expect(verifyZoomOAuthState(signPayload(legacy))).toEqual({
      businessId: BIZ,
      clientEnv: "production"
    });

    const bogus = Buffer.from(
      JSON.stringify({ b: BIZ, e: Date.now() + 60_000, n: "nonce", c: "x" })
    ).toString("base64url");
    expect(verifyZoomOAuthState(signPayload(bogus))).toEqual({
      businessId: BIZ,
      clientEnv: "production"
    });
  });

  it("falls back to the service-role key and throws when no key exists", () => {
    delete process.env.INTEGRATIONS_ENCRYPTION_KEY;
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
    const state = createZoomOAuthState(BIZ, "production");
    expect(verifyZoomOAuthState(state)).toEqual({ businessId: BIZ, clientEnv: "production" });

    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect(() => createZoomOAuthState(BIZ, "production")).toThrowError(
      expect.objectContaining({ code: "not_configured" })
    );
  });
});

describe("buildZoomAuthorizeUrl", () => {
  it("targets zoom.us/oauth/authorize with our client id, callback, and state", () => {
    const url = new URL(buildZoomAuthorizeUrl("the-state", "production"));
    expect(url.origin + url.pathname).toBe("https://zoom.us/oauth/authorize");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("zoom-client-id");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://www.newcoworker.com/api/integrations/zoom/callback"
    );
    expect(url.searchParams.get("state")).toBe("the-state");
  });

  // The reviewer's whole complaint: the test account was being sent to the
  // production client, which does not carry the scopes under review.
  it("carries the DEVELOPMENT client id when that env is selected", () => {
    withDevClient();
    const url = new URL(buildZoomAuthorizeUrl("the-state", "development"));
    expect(url.searchParams.get("client_id")).toBe("zoom-dev-client-id");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://www.newcoworker.com/api/integrations/zoom/dev/callback"
    );
  });
});

describe("client env selects the Basic auth pair", () => {
  it("exchanges, refreshes, and revokes with the development credentials", async () => {
    withDevClient();
    const ok = { access_token: "at", refresh_token: "rt", expires_in: 60 };

    fetchMock.mockResolvedValueOnce(jsonResponse(200, ok));
    await exchangeZoomAuthCode("c", "development");
    expect(basicAuthOf(0)).toBe("zoom-dev-client-id:zoom-dev-client-secret");

    fetchMock.mockResolvedValueOnce(jsonResponse(200, ok));
    await refreshZoomTokens("rt", "development");
    expect(basicAuthOf(1)).toBe("zoom-dev-client-id:zoom-dev-client-secret");

    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    expect(await revokeZoomToken("at", "development")).toBe(true);
    expect(basicAuthOf(2)).toBe("zoom-dev-client-id:zoom-dev-client-secret");
  });

  it("keeps production on the production pair while both are configured", async () => {
    withDevClient();
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { access_token: "at", refresh_token: "rt", expires_in: 60 })
    );
    await refreshZoomTokens("rt", "production");
    expect(basicAuthOf(0)).toBe("zoom-client-id:zoom-client-secret");
  });

  it("reports a revoke as false when the dev pair is not configured", async () => {
    expect(await revokeZoomToken("at", "development")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("exchangeZoomAuthCode", () => {
  it("posts the code with Basic auth and returns the token set", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        access_token: "at-1",
        refresh_token: "rt-1",
        expires_in: 3600
      })
    );
    const now = Date.UTC(2026, 6, 15);
    const tokens = await exchangeZoomAuthCode("the-code", "production", now);
    expect(tokens).toEqual({
      accessToken: "at-1",
      refreshToken: "rt-1",
      expiresAt: new Date(now + 3600 * 1000),
      scope: null
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://zoom.us/oauth/token");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from("zoom-client-id:zoom-client-secret").toString("base64")}`
    );
    const params = new URLSearchParams(init.body as string);
    expect(params.get("grant_type")).toBe("authorization_code");
    expect(params.get("code")).toBe("the-code");
    expect(params.get("redirect_uri")).toBe(
      "https://www.newcoworker.com/api/integrations/zoom/callback"
    );
  });

  it("keeps a real scope string and drops a blank or non-string one", async () => {
    const now = Date.UTC(2026, 6, 15);
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        access_token: "at",
        refresh_token: "rt",
        expires_in: 60,
        scope: "  meeting:read:list_meetings meeting:read:list_past_participants  "
      })
    );
    expect((await exchangeZoomAuthCode("c", "production", now)).scope).toBe(
      "meeting:read:list_meetings meeting:read:list_past_participants"
    );

    for (const scope of ["", "   ", 12]) {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, { access_token: "at", refresh_token: "rt", expires_in: 60, scope })
      );
      expect((await exchangeZoomAuthCode("c", "production", now)).scope).toBeNull();
    }
  });

  it("defaults expiry to an hour when expires_in is missing", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { access_token: "at", refresh_token: "rt" })
    );
    const now = Date.UTC(2026, 6, 15);
    const tokens = await exchangeZoomAuthCode("c", "production", now);
    expect(tokens.expiresAt).toEqual(new Date(now + 3600 * 1000));
  });

  it("maps Zoom's error=invalid_grant to invalid_grant (with the reason)", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, { error: "invalid_grant", reason: "Invalid authorization code" })
    );
    await expect(exchangeZoomAuthCode("bad", "production")).rejects.toMatchObject({
      code: "invalid_grant",
      message: expect.stringContaining("Invalid authorization code")
    });
  });

  it("keeps app-level auth failures as request_failed (never deactivates grants)", async () => {
    // invalid_client (bad OUR credentials) must not read as a dead user grant.
    fetchMock.mockResolvedValueOnce(jsonResponse(401, { error: "invalid_client" }));
    await expect(exchangeZoomAuthCode("c", "production")).rejects.toMatchObject({
      code: "request_failed",
      status: 401
    });

    fetchMock.mockResolvedValueOnce(jsonResponse(400, {}));
    await expect(exchangeZoomAuthCode("c", "production")).rejects.toMatchObject({
      code: "request_failed",
      status: 400
    });
  });

  it("maps other failures to request_failed, tolerating a non-JSON body", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(500, { error: "boom" }));
    await expect(exchangeZoomAuthCode("c", "production")).rejects.toMatchObject({
      code: "request_failed",
      status: 500
    });

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("not json");
      }
    } as never);
    await expect(exchangeZoomAuthCode("c", "production")).rejects.toMatchObject({
      code: "request_failed",
      status: 200
    });
  });

  it("maps aborts to upstream_timeout and network errors to upstream_unreachable", async () => {
    fetchMock.mockRejectedValueOnce(Object.assign(new Error("aborted"), { name: "AbortError" }));
    await expect(exchangeZoomAuthCode("c", "production")).rejects.toMatchObject({
      code: "upstream_timeout"
    });

    fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await expect(exchangeZoomAuthCode("c", "production")).rejects.toMatchObject({
      code: "upstream_unreachable"
    });
  });
});

/** A fetch that hangs until its abort signal fires with an AbortError. */
function hangingFetch() {
  return (_url: string, init: RequestInit) =>
    new Promise((_resolve, reject) => {
      (init.signal as AbortSignal).addEventListener("abort", () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      });
    });
}

describe("request timeouts", () => {
  it("aborts a hung token exchange at the timeout", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(hangingFetch());
    const pending = exchangeZoomAuthCode("c", "production");
    const assertion = expect(pending).rejects.toMatchObject({ code: "upstream_timeout" });
    await vi.advanceTimersByTimeAsync(16_000);
    await assertion;
  });

  it("aborts a hung revoke at the timeout (reported as false)", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(hangingFetch());
    const pending = revokeZoomToken("at", "production");
    await vi.advanceTimersByTimeAsync(16_000);
    expect(await pending).toBe(false);
  });

  it("aborts a hung users/me at the timeout", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(hangingFetch());
    const pending = fetchZoomUserProfile("at");
    const assertion = expect(pending).rejects.toMatchObject({ code: "upstream_timeout" });
    await vi.advanceTimersByTimeAsync(16_000);
    await assertion;
  });
});

describe("refreshZoomTokens", () => {
  it("posts the refresh grant and returns the ROTATED pair", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        access_token: "at-2",
        refresh_token: "rt-2-rotated",
        expires_in: 1800
      })
    );
    const now = Date.UTC(2026, 6, 15);
    const tokens = await refreshZoomTokens("rt-1", "production", now);
    expect(tokens.refreshToken).toBe("rt-2-rotated");
    expect(tokens.expiresAt).toEqual(new Date(now + 1800 * 1000));

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const params = new URLSearchParams(init.body as string);
    expect(params.get("grant_type")).toBe("refresh_token");
    expect(params.get("refresh_token")).toBe("rt-1");
  });

  it("surfaces invalid_grant for a consumed/revoked refresh token", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(401, { error: "invalid_grant", reason: "Invalid Token!" })
    );
    await expect(refreshZoomTokens("dead", "production")).rejects.toMatchObject({
      code: "invalid_grant"
    });
  });
});

describe("revokeZoomToken", () => {
  it("returns true on a 2xx revoke", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { status: "success" }));
    expect(await revokeZoomToken("at", "production")).toBe(true);
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe("https://zoom.us/oauth/revoke");
  });

  it("returns false on a non-2xx revoke, a network error, or missing config", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(400, {}));
    expect(await revokeZoomToken("at", "production")).toBe(false);

    fetchMock.mockRejectedValueOnce(new Error("down"));
    expect(await revokeZoomToken("at", "production")).toBe(false);

    delete process.env.ZOOM_CLIENT_ID;
    expect(await revokeZoomToken("at", "production")).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("fetchZoomUserProfile", () => {
  it("returns the profile, preferring display_name", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        id: "zu-1",
        email: "owner@acme.com",
        display_name: "Acme Owner",
        first_name: "Ac",
        last_name: "Me"
      })
    );
    expect(await fetchZoomUserProfile("at")).toEqual({
      zoomUserId: "zu-1",
      email: "owner@acme.com",
      displayName: "Acme Owner"
    });
  });

  it("assembles first/last name when display_name is absent or empty", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { id: "zu-1", email: "o@a.com", display_name: "", first_name: "Ac", last_name: "Me" })
    );
    expect((await fetchZoomUserProfile("at"))?.displayName).toBe("Ac Me");
  });

  it("returns null identity fields for an empty/odd body", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 5, email: 7 }));
    expect(await fetchZoomUserProfile("at")).toEqual({
      zoomUserId: null,
      email: null,
      displayName: null
    });

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("not json");
      }
    } as never);
    expect(await fetchZoomUserProfile("at")).toEqual({
      zoomUserId: null,
      email: null,
      displayName: null
    });
  });

  it("returns null on 401/403 and throws request_failed on other statuses", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(401, {}));
    expect(await fetchZoomUserProfile("at")).toBeNull();

    fetchMock.mockResolvedValueOnce(jsonResponse(403, {}));
    expect(await fetchZoomUserProfile("at")).toBeNull();

    fetchMock.mockResolvedValueOnce(jsonResponse(500, {}));
    await expect(fetchZoomUserProfile("at")).rejects.toMatchObject({
      code: "request_failed",
      status: 500
    });
  });

  it("maps aborts and network failures to typed errors", async () => {
    fetchMock.mockRejectedValueOnce(Object.assign(new Error("aborted"), { name: "AbortError" }));
    await expect(fetchZoomUserProfile("at")).rejects.toMatchObject({
      code: "upstream_timeout"
    });

    fetchMock.mockRejectedValueOnce(new Error("down"));
    await expect(fetchZoomUserProfile("at")).rejects.toMatchObject({
      code: "upstream_unreachable"
    });
  });
});
