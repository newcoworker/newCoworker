import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn()
}));

vi.mock("@/lib/rate-limit", () => ({
  rateLimit: vi.fn(),
  rateLimitDurable: vi.fn(),
  rateLimitIdentifierFromRequest: vi.fn(() => "203.0.113.5")
}));

import { GET as start } from "@/app/api/extension/auth/start/route";
import { OPTIONS as tokenOptions, POST as token } from "@/app/api/extension/auth/token/route";
import { getAuthUser } from "@/lib/auth";
import { authUserFromAccessToken, issueAuthorizationCode } from "@/lib/extension/tokens";
import { rateLimit, rateLimitDurable } from "@/lib/rate-limit";

const USER = "11111111-1111-4111-8111-111111111111";
const REDIRECT = "https://abcdefghijklmnopqrstuvwxyzabcdef.chromiumapp.org/";
const VERIFIER = "v".repeat(43);

function challenge(): string {
  return createHash("sha256").update(VERIFIER, "utf8").digest("base64url");
}

function startUrl(params: Record<string, string>): string {
  const url = new URL("https://www.example.com/api/extension/auth/start");
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

const savedSecret = process.env.EXTENSION_AUTH_SECRET;

beforeEach(() => {
  process.env.EXTENSION_AUTH_SECRET = "test-extension-secret";
  vi.mocked(rateLimit).mockReturnValue({ success: true, limit: 20, remaining: 19, reset: 0 });
  vi.mocked(rateLimitDurable).mockResolvedValue({ success: true, limit: 1, remaining: 0, reset: 0 });
});

afterEach(() => {
  if (savedSecret === undefined) delete process.env.EXTENSION_AUTH_SECRET;
  else process.env.EXTENSION_AUTH_SECRET = savedSecret;
});

describe("GET /api/extension/auth/start", () => {
  it("rejects a redirect that is not the extension", async () => {
    const res = await start(new Request(startUrl({
      redirect_uri: "https://evil.example/",
      state: "s".repeat(16),
      code_challenge: "c".repeat(43)
    })));
    expect(res.status).toBe(400);
    expect(getAuthUser).not.toHaveBeenCalled();
  });

  it("sends a signed-out owner through the normal login page", async () => {
    vi.mocked(getAuthUser).mockResolvedValueOnce(null);
    const url = startUrl({
      redirect_uri: REDIRECT,
      state: "s".repeat(16),
      code_challenge: "c".repeat(43)
    });
    const res = await start(new Request(url));
    expect(res.status).toBe(307);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.pathname).toBe("/login");
    const back = location.searchParams.get("redirectTo") ?? "";
    expect(back.startsWith("/api/extension/auth/start?")).toBe(true);
    expect(back).toContain("redirect_uri=");
  });

  it("redirects a signed-in owner back to the extension with a one-time code", async () => {
    vi.mocked(getAuthUser).mockResolvedValueOnce({
      userId: USER,
      email: "owner@example.com",
      isAdmin: false
    });
    const state = "s".repeat(20);
    const res = await start(new Request(startUrl({
      redirect_uri: REDIRECT,
      state,
      code_challenge: challenge()
    })));
    expect(res.status).toBe(307);
    const location = new URL(res.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
    expect(location.hostname.endsWith(".chromiumapp.org")).toBe(true);
    expect(location.searchParams.get("state")).toBe(state);
    const code = location.searchParams.get("code") ?? "";
    expect(code.startsWith("ncwec.")).toBe(true);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("says sign-in is not configured when no signing secret exists", async () => {
    delete process.env.EXTENSION_AUTH_SECRET;
    delete process.env.INTEGRATIONS_ENCRYPTION_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    vi.mocked(getAuthUser).mockResolvedValueOnce({
      userId: USER,
      email: "owner@example.com",
      isAdmin: false
    });
    const res = await start(new Request(startUrl({
      redirect_uri: REDIRECT,
      state: "s".repeat(16),
      code_challenge: "c".repeat(43)
    })));
    expect(res.status).toBe(500);
  });

  it("refuses an account with no email", async () => {
    vi.mocked(getAuthUser).mockResolvedValueOnce({ userId: USER, email: null, isAdmin: false });
    const res = await start(new Request(startUrl({
      redirect_uri: REDIRECT,
      state: "s".repeat(16),
      code_challenge: "c".repeat(43)
    })));
    expect(res.status).toBe(400);
  });
});

describe("POST /api/extension/auth/token", () => {
  it("answers a preflight from the extension and not from a website", () => {
    const allowed = tokenOptions(new Request("https://www.example.com/api/extension/auth/token", {
      method: "OPTIONS",
      headers: { origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" }
    }));
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(
      "chrome-extension://abcdefghijklmnopabcdefghijklmnop"
    );
    const website = tokenOptions(new Request("https://www.example.com/api/extension/auth/token", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example" }
    }));
    expect(website.headers.get("access-control-allow-origin")).toBeNull();
  });

  function post(body: unknown, origin?: string) {
    return token(new Request("https://www.example.com/api/extension/auth/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(origin ? { origin } : {})
      },
      body: JSON.stringify(body)
    }));
  }

  it("exchanges a code once and rejects a replay and a wrong verifier", async () => {
    const code = issueAuthorizationCode({
      userId: USER,
      email: "owner@example.com",
      redirectUri: REDIRECT,
      codeChallenge: challenge()
    });
    const ok = await post({
      grant_type: "authorization_code",
      code,
      code_verifier: VERIFIER,
      redirect_uri: REDIRECT
    }, "chrome-extension://abcdefghijklmnopabcdefghijklmnop");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe(
      "chrome-extension://abcdefghijklmnopabcdefghijklmnop"
    );
    const body = await ok.json();
    expect(authUserFromAccessToken(body.data.accessToken)?.email).toBe("owner@example.com");
    expect(body.data.user).toEqual({ id: USER, email: "owner@example.com" });

    vi.mocked(rateLimitDurable).mockResolvedValueOnce({ success: false, limit: 1, remaining: 0, reset: 0 });
    const replay = await post({
      grant_type: "authorization_code",
      code,
      code_verifier: VERIFIER,
      redirect_uri: REDIRECT
    });
    expect(replay.status).toBe(401);

    vi.mocked(rateLimitDurable).mockResolvedValueOnce({ success: true, limit: 1, remaining: 0, reset: 0 });
    const wrong = await post({
      grant_type: "authorization_code",
      code,
      code_verifier: "w".repeat(43),
      redirect_uri: REDIRECT
    });
    expect(wrong.status).toBe(401);
  });

  it("rejects a code presented to a different redirect", async () => {
    const code = issueAuthorizationCode({
      userId: USER,
      email: "owner@example.com",
      redirectUri: REDIRECT,
      codeChallenge: challenge()
    });
    const res = await post({
      grant_type: "authorization_code",
      code,
      code_verifier: VERIFIER,
      redirect_uri: "https://other.chromiumapp.org/"
    });
    expect(res.status).toBe(401);
    expect(rateLimitDurable).not.toHaveBeenCalled();
  });

  it("refreshes an access token from a refresh token", async () => {
    const first = issueAuthorizationCode({
      userId: USER,
      email: "owner@example.com",
      redirectUri: REDIRECT,
      codeChallenge: challenge()
    });
    const exchanged = await post({
      grant_type: "authorization_code",
      code: first,
      code_verifier: VERIFIER,
      redirect_uri: REDIRECT
    });
    const { refreshToken } = (await exchanged.json()).data;
    const refreshed = await post({ grant_type: "refresh_token", refresh_token: refreshToken });
    expect(refreshed.status).toBe(200);
    const body = await refreshed.json();
    expect(authUserFromAccessToken(body.data.accessToken)?.userId).toBe(USER);
  });

  it("rejects an expired refresh token and a flood of attempts", async () => {
    const expired = await post({ grant_type: "refresh_token", refresh_token: "nope" });
    expect(expired.status).toBe(401);

    vi.mocked(rateLimit).mockReturnValueOnce({ success: false, limit: 20, remaining: 0, reset: 0 });
    const limited = await post({ grant_type: "refresh_token", refresh_token: "nope" });
    expect(limited.status).toBe(429);
  });
});
