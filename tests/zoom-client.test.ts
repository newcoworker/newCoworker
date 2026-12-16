/**
 * Tests for the direct Zoom API client (src/lib/zoom/client.ts): the
 * refresh-managing token accessor (rotation persistence, single-flight,
 * invalid_grant needs_reauth) and the resolver-compatible request contract.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const getZoomConnection = vi.fn();
const setZoomConnectionActive = vi.fn();
const updateZoomTokens = vi.fn();
const updateZoomConnectionIdentity = vi.fn();
const markNeedsReauth = vi.fn();
const stampHealthy = vi.fn();
vi.mock("@/lib/db/zoom-connections", () => ({
  getZoomConnection: (...args: unknown[]) => getZoomConnection(...args),
  setZoomConnectionActive: (...args: unknown[]) => setZoomConnectionActive(...args),
  updateZoomTokens: (...args: unknown[]) => updateZoomTokens(...args),
  updateZoomConnectionIdentity: (...args: unknown[]) => updateZoomConnectionIdentity(...args)
}));
vi.mock("@/lib/connections/reauth", () => ({
  markConnectionNeedsReauth: (...args: unknown[]) => markNeedsReauth(...args),
  stampConnectionHealthy: (...args: unknown[]) => stampHealthy(...args)
}));
const providerCallBlocked = vi.fn(async (_provider: string, _connectionId: string) => false);
const recordProviderSignal = vi.fn(async (_input: unknown) => ({
  status: "healthy",
  quiet: true, // pragma: allowlist secret
  announce: false,
  notified: false,
  reconnectPath: "/api/integrations/zoom/connect?businessId=b",
  reconnectUrl: "https://example.com/api/integrations/zoom/connect?businessId=b"
}));
vi.mock("@/lib/connections/health-monitor", () => ({
  providerCallBlocked: (provider: string, connectionId: string) =>
    providerCallBlocked(provider, connectionId),
  recordProviderSignal: (input: unknown) => recordProviderSignal(input)
}));

const noteZoomTokenScopes = vi.fn();
vi.mock("@/lib/bookings/attendance", () => ({
  noteZoomTokenScopes: (...args: unknown[]) => noteZoomTokenScopes(...args)
}));

const refreshZoomTokens = vi.fn();
vi.mock("@/lib/zoom/oauth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/zoom/oauth")>();
  return {
    ...actual,
    refreshZoomTokens: (...args: unknown[]) => refreshZoomTokens(...args)
  };
});

import {
  backfillZoomIdentityIfMissing,
  getZoomAccessToken,
  resetZoomRefreshStateForTests,
  zoomApiRequest,
  recordZoomReconnectHealth,
  zoomRequestForBusiness,
  ZOOM_TOKEN_REFRESH_MARGIN_MS
} from "@/lib/zoom/client";
import { logger } from "@/lib/logger";
import { ZoomOAuthError } from "@/lib/zoom/oauth";

const fetchMock = vi.fn();

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body)
  } as never;
}

const BIZ = "11111111-1111-4111-8111-111111111111";
const NOW = Date.UTC(2026, 6, 15);

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: "zc-1",
    business_id: BIZ,
    accessToken: "live-access",
    refreshToken: "live-refresh",
    // Far future so tests that use the real clock (zoomRequestForBusiness)
    // never trip an unmocked refresh; near-expiry rows override this.
    token_expires_at: "2099-01-01T00:00:00.000Z",
    zoom_user_id: "zu-1",
    account_email: "o@a.com",
    account_name: "Acme",
    is_active: true,
    needs_reauth: false,
    oauth_client_env: "production",
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-01T00:00:00Z",
    ...overrides
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  getZoomConnection.mockReset();
  setZoomConnectionActive.mockReset();
  updateZoomTokens.mockReset();
  refreshZoomTokens.mockReset();
  noteZoomTokenScopes.mockReset();
  markNeedsReauth.mockReset();
  markNeedsReauth.mockResolvedValue({ flipped: true, emailed: true });
  stampHealthy.mockReset();
  stampHealthy.mockResolvedValue(undefined);
  resetZoomRefreshStateForTests();
  providerCallBlocked.mockReset();
  providerCallBlocked.mockResolvedValue(false);
  recordProviderSignal.mockReset();
  recordProviderSignal.mockResolvedValue({
    status: "healthy",
    quiet: true, // pragma: allowlist secret
    announce: false,
    notified: false,
    reconnectPath: "/api/integrations/zoom/connect?businessId=b",
    reconnectUrl: "https://example.com/api/integrations/zoom/connect?businessId=b"
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("getZoomAccessToken", () => {
  it("returns null when no connection exists or the row is soft-disabled", async () => {
    getZoomConnection.mockResolvedValueOnce(null);
    expect(await getZoomAccessToken(BIZ, NOW)).toBeNull();

    getZoomConnection.mockResolvedValueOnce(row({ is_active: false }));
    expect(await getZoomAccessToken(BIZ, NOW)).toBeNull();
    expect(refreshZoomTokens).not.toHaveBeenCalled();
  });

  it("returns null without refreshing a needs_reauth row", async () => {
    getZoomConnection.mockResolvedValueOnce(row({ needs_reauth: true }));
    expect(await getZoomAccessToken(BIZ, NOW)).toBeNull();
    expect(refreshZoomTokens).not.toHaveBeenCalled();
  });

  it("returns null for a wiped token pair (deauthorized row force-reactivated)", async () => {
    getZoomConnection.mockResolvedValueOnce(row({ accessToken: "", refreshToken: "" }));
    expect(await getZoomAccessToken(BIZ, NOW)).toBeNull();

    getZoomConnection.mockResolvedValueOnce(row({ refreshToken: "" }));
    expect(await getZoomAccessToken(BIZ, NOW)).toBeNull();
    expect(refreshZoomTokens).not.toHaveBeenCalled();
  });

  it("returns the stored token while it has more than the refresh margin left", async () => {
    getZoomConnection.mockResolvedValueOnce(
      row({
        token_expires_at: new Date(NOW + 2 * ZOOM_TOKEN_REFRESH_MARGIN_MS).toISOString()
      })
    );
    expect(await getZoomAccessToken(BIZ, NOW)).toBe("live-access");
    expect(refreshZoomTokens).not.toHaveBeenCalled();
  });

  it("refreshes when expiring, persisting the ROTATED pair (fenced) before returning", async () => {
    const order: string[] = [];
    getZoomConnection.mockResolvedValueOnce(
      row({ token_expires_at: new Date(NOW + 1000).toISOString() })
    );
    refreshZoomTokens.mockImplementationOnce(async () => {
      order.push("refresh");
      return {
        accessToken: "new-access",
        refreshToken: "new-refresh",
        expiresAt: new Date(NOW + 3_600_000)
      };
    });
    updateZoomTokens.mockImplementationOnce(async () => {
      order.push("persist");
      return true;
    });

    expect(await getZoomAccessToken(BIZ, NOW)).toBe("new-access");
    expect(refreshZoomTokens).toHaveBeenCalledWith("live-refresh", "production");
    expect(updateZoomTokens).toHaveBeenCalledWith(
      BIZ,
      {
        accessToken: "new-access",
        refreshToken: "new-refresh",
        expiresAt: new Date(NOW + 3_600_000)
      },
      "2026-07-01T00:00:00Z"
    );
    expect(order).toEqual(["refresh", "persist"]);
    expect(stampHealthy).toHaveBeenCalledWith("zoom_connections", row().id);
    expect(noteZoomTokenScopes).toHaveBeenCalledWith(BIZ, undefined);
  });

  it("notes token scopes after refresh and still persists when the note throws", async () => {
    const expiring = () =>
      getZoomConnection.mockResolvedValueOnce(
        row({ token_expires_at: new Date(NOW + 1000).toISOString() })
      );
    const tokens = {
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresAt: new Date(NOW + 3_600_000),
      scope: "meeting:read:list_meetings"
    };
    expiring();
    refreshZoomTokens.mockResolvedValueOnce(tokens);
    updateZoomTokens.mockResolvedValueOnce(true); // pragma: allowlist secret
    expect(await getZoomAccessToken(BIZ, NOW)).toBe("new-access");
    expect(noteZoomTokenScopes).toHaveBeenCalledWith(BIZ, "meeting:read:list_meetings");
    expect(updateZoomTokens).toHaveBeenCalledWith(BIZ, tokens, "2026-07-01T00:00:00Z");

    expiring();
    refreshZoomTokens.mockResolvedValueOnce(tokens);
    updateZoomTokens.mockResolvedValueOnce(true);
    noteZoomTokenScopes.mockRejectedValueOnce(new Error("note"));
    expect(await getZoomAccessToken(BIZ, NOW)).toBe("new-access");

    expiring();
    refreshZoomTokens.mockResolvedValueOnce(tokens);
    updateZoomTokens.mockResolvedValueOnce(true);
    noteZoomTokenScopes.mockRejectedValueOnce("note");
    expect(await getZoomAccessToken(BIZ, NOW)).toBe("new-access");
    expect(updateZoomTokens).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalled();
  });

  // A dev-minted grant must keep refreshing against the dev credentials for
  // the life of the connection: presenting the production pair gets an
  // invalid_client 401, which reads as a dead grant and soft-disables a
  // perfectly healthy connection.
  it("refreshes a development-minted row against the development client", async () => {
    getZoomConnection.mockResolvedValueOnce(
      row({
        oauth_client_env: "development",
        token_expires_at: new Date(NOW + 1000).toISOString()
      })
    );
    refreshZoomTokens.mockResolvedValueOnce({
      accessToken: "dev-access",
      refreshToken: "dev-refresh",
      expiresAt: new Date(NOW + 3_600_000)
    });
    updateZoomTokens.mockResolvedValueOnce(true);
    expect(await getZoomAccessToken(BIZ, NOW)).toBe("dev-access");
    expect(refreshZoomTokens).toHaveBeenCalledWith("live-refresh", "development");
  });

  it("treats an unparseable expiry as expired", async () => {
    getZoomConnection.mockResolvedValueOnce(row({ token_expires_at: "not-a-date" }));
    refreshZoomTokens.mockResolvedValueOnce({
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresAt: new Date(NOW + 3_600_000)
    });
    updateZoomTokens.mockResolvedValueOnce(true);
    expect(await getZoomAccessToken(BIZ, NOW)).toBe("new-access");
  });

  it("adopts the newer rotation when the persist fence is lost to another instance", async () => {
    getZoomConnection.mockResolvedValueOnce(
      row({ token_expires_at: new Date(NOW + 1000).toISOString() })
    );
    refreshZoomTokens.mockResolvedValueOnce({
      accessToken: "loser-access",
      refreshToken: "loser-refresh",
      expiresAt: new Date(NOW + 3_600_000)
    });
    updateZoomTokens.mockResolvedValueOnce(false);
    getZoomConnection.mockResolvedValueOnce(
      row({ accessToken: "winner-access", updated_at: "2026-07-01T00:00:05Z" })
    );

    expect(await getZoomAccessToken(BIZ, NOW)).toBe("winner-access");
  });

  it("falls back to its own fresh pair when the fence is lost and the re-read is unusable", async () => {
    getZoomConnection.mockResolvedValueOnce(
      row({ token_expires_at: new Date(NOW + 1000).toISOString() })
    );
    refreshZoomTokens.mockResolvedValueOnce({
      accessToken: "fresh-access",
      refreshToken: "fresh-refresh",
      expiresAt: new Date(NOW + 3_600_000)
    });
    updateZoomTokens.mockResolvedValueOnce(false);
    getZoomConnection.mockResolvedValueOnce(null);

    expect(await getZoomAccessToken(BIZ, NOW)).toBe("fresh-access");
  });

  it("falls back to its own fresh pair when the fence is lost and the re-read needs reconnect", async () => {
    getZoomConnection.mockResolvedValueOnce(
      row({ token_expires_at: new Date(NOW + 1000).toISOString() })
    );
    refreshZoomTokens.mockResolvedValueOnce({
      accessToken: "fresh-access",
      refreshToken: "fresh-refresh",
      expiresAt: new Date(NOW + 3_600_000)
    });
    updateZoomTokens.mockResolvedValueOnce(false);
    getZoomConnection.mockResolvedValueOnce(row({ needs_reauth: true }));

    expect(await getZoomAccessToken(BIZ, NOW)).toBe("fresh-access");
  });

  it("still returns the rotated pair when last_healthy_at cannot stamp", async () => {
    getZoomConnection.mockResolvedValueOnce(
      row({ token_expires_at: new Date(NOW + 1000).toISOString() })
    );
    refreshZoomTokens.mockResolvedValueOnce({
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresAt: new Date(NOW + 3_600_000)
    });
    updateZoomTokens.mockResolvedValueOnce(true);
    stampHealthy.mockRejectedValueOnce(new Error("stamp down"));
    expect(await getZoomAccessToken(BIZ, NOW)).toBe("new-access");
  });

  it("single-flights concurrent refreshes for the same business", async () => {
    getZoomConnection.mockResolvedValue(
      row({ token_expires_at: new Date(NOW + 1000).toISOString() })
    );
    let release: (v: unknown) => void = () => {};
    refreshZoomTokens.mockImplementationOnce(
      () =>
        new Promise((r) => {
          release = () =>
            r({
              accessToken: "new-access",
              refreshToken: "new-refresh",
              expiresAt: new Date(NOW + 3_600_000)
            });
        })
    );
    updateZoomTokens.mockResolvedValue(true);

    const first = getZoomAccessToken(BIZ, NOW);
    // Give the first caller a tick to register the in-flight refresh.
    await new Promise((r) => setImmediate(r));
    const second = getZoomAccessToken(BIZ, NOW);
    release(undefined);

    expect(await first).toBe("new-access");
    expect(await second).toBe("new-access");
    expect(refreshZoomTokens).toHaveBeenCalledTimes(1);
  });

  it("flags needs_reauth and returns null on a genuine invalid_grant", async () => {
    const stale = row({ token_expires_at: new Date(NOW - 1000).toISOString() });
    getZoomConnection.mockResolvedValueOnce(stale);
    refreshZoomTokens.mockRejectedValueOnce(
      new ZoomOAuthError("invalid_grant", "Zoom token endpoint failed (401)")
    );
    // Re-read shows the SAME row (no concurrent rotation happened), the
    // grant really is dead.
    getZoomConnection.mockResolvedValueOnce(stale);
    markNeedsReauth.mockResolvedValueOnce({ flipped: true, emailed: true });

    expect(await getZoomAccessToken(BIZ, NOW)).toBeNull();
    expect(markNeedsReauth).toHaveBeenCalledWith("zoom_connections", "zc-1");
    expect(setZoomConnectionActive).not.toHaveBeenCalled();
    expect(updateZoomTokens).not.toHaveBeenCalled();
  });

  it("keeps the refresh outcome when the health note fails", async () => {
    const stale = row({ token_expires_at: new Date(NOW - 1000).toISOString() });
    getZoomConnection.mockResolvedValue(stale);
    refreshZoomTokens.mockResolvedValueOnce({
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresAt: new Date(NOW + 3_600_000),
      scope: "meeting:read"
    });
    updateZoomTokens.mockResolvedValueOnce("stored");
    recordProviderSignal.mockRejectedValueOnce(new Error("health write failed"));
    await expect(getZoomAccessToken(BIZ, NOW)).resolves.toBe("new-access");
    expect(logger.warn).toHaveBeenCalledWith(
      "zoom connection health note failed",
      expect.objectContaining({ status: "healthy", error: "health write failed" })
    );

    recordProviderSignal.mockRejectedValueOnce(new Error("health write failed"));
    refreshZoomTokens.mockRejectedValueOnce(new ZoomOAuthError("invalid_grant", "revoked", 400));
    await expect(getZoomAccessToken(BIZ, NOW)).resolves.toBeNull();
    expect(markNeedsReauth).toHaveBeenCalled();

    recordProviderSignal.mockRejectedValueOnce(new Error("health write failed"));
    refreshZoomTokens.mockRejectedValueOnce(
      new ZoomOAuthError("request_failed", "Zoom token endpoint failed (503)", 503)
    );
    await expect(getZoomAccessToken(BIZ, NOW)).rejects.toMatchObject({
      code: "request_failed",
      status: 503
    });
  });

  it("adopts a concurrent instance's rotation instead of deactivating on invalid_grant", async () => {
    getZoomConnection.mockResolvedValueOnce(
      row({ token_expires_at: new Date(NOW - 1000).toISOString() })
    );
    // Another server consumed the single-use refresh token first…
    refreshZoomTokens.mockRejectedValueOnce(
      new ZoomOAuthError("invalid_grant", "Zoom token endpoint failed (401)")
    );
    // …and its rotation is already on the row.
    getZoomConnection.mockResolvedValueOnce(
      row({ accessToken: "winner-access", updated_at: "2026-07-01T00:00:05Z" })
    );

    expect(await getZoomAccessToken(BIZ, NOW)).toBe("winner-access");
    expect(setZoomConnectionActive).not.toHaveBeenCalled();
  });

  it("flags needs_reauth when invalid_grant re-read already needs reconnect", async () => {
    getZoomConnection.mockResolvedValueOnce(
      row({ token_expires_at: new Date(NOW - 1000).toISOString() })
    );
    refreshZoomTokens.mockRejectedValueOnce(
      new ZoomOAuthError("invalid_grant", "Zoom token endpoint failed (401)")
    );
    getZoomConnection.mockResolvedValueOnce(
      row({ needs_reauth: true, updated_at: "2026-07-01T00:00:05Z" })
    );
    markNeedsReauth.mockResolvedValueOnce({ flipped: false, emailed: false });

    expect(await getZoomAccessToken(BIZ, NOW)).toBeNull();
    expect(markNeedsReauth).toHaveBeenCalledWith("zoom_connections", "zc-1");
  });

  it("rethrows transient refresh failures and clears the in-flight slot", async () => {
    getZoomConnection.mockResolvedValue(
      row({ token_expires_at: new Date(NOW - 1000).toISOString() })
    );
    refreshZoomTokens.mockRejectedValueOnce(
      new ZoomOAuthError("upstream_timeout", "Zoom OAuth timed out")
    );
    await expect(getZoomAccessToken(BIZ, NOW)).rejects.toMatchObject({
      code: "upstream_timeout"
    });

    // A later call must retry (the failed promise must not be cached).
    refreshZoomTokens.mockResolvedValueOnce({
      accessToken: "recovered",
      refreshToken: "recovered-refresh",
      expiresAt: new Date(NOW + 3_600_000)
    });
    updateZoomTokens.mockResolvedValueOnce(true);
    expect(await getZoomAccessToken(BIZ, NOW)).toBe("recovered");
  });
});

describe("zoomApiRequest", () => {
  it("sends the bearer + params and returns the JSON body", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { meetings: [] }));
    const res = await zoomApiRequest("at", {
      endpoint: "/users/me/meetings",
      method: "GET",
      params: { type: "upcoming" }
    });
    expect(res).toEqual({ data: { meetings: [] } });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.zoom.us/v2/users/me/meetings?type=upcoming");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer at");
    expect(init.body).toBeUndefined();
  });

  it("serializes a JSON body with content-type", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 123 }));
    await zoomApiRequest("at", {
      endpoint: "/users/me/meetings",
      method: "POST",
      data: { topic: "Appointment" }
    });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.body).toBe('{"topic":"Appointment"}');
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe(
      "application/json"
    );
  });

  it("returns null on 401/403 (revoked token)", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(401, {}));
    expect(await zoomApiRequest("at", { endpoint: "/users/me", method: "GET" })).toBeNull();

    fetchMock.mockResolvedValueOnce(jsonResponse(403, {}));
    expect(await zoomApiRequest("at", { endpoint: "/users/me", method: "GET" })).toBeNull();
  });

  it("throws request_failed on other non-2xx statuses, tolerating a failed body read", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(429, { message: "rate limited" }));
    await expect(
      zoomApiRequest("at", { endpoint: "/users/me", method: "GET" })
    ).rejects.toMatchObject({ code: "request_failed", status: 429 });

    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: async () => ({}),
      text: async () => {
        throw new Error("stream died");
      }
    } as never);
    await expect(
      zoomApiRequest("at", { endpoint: "/users/me", method: "GET" })
    ).rejects.toMatchObject({ code: "request_failed", status: 502 });
  });

  it("resolves { data: null } for 204s and non-JSON success bodies", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 204,
      json: async () => {
        throw new Error("no body");
      },
      text: async () => ""
    } as never);
    expect(
      await zoomApiRequest("at", { endpoint: "/meetings/123", method: "DELETE" })
    ).toEqual({ data: null });

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("not json");
      },
      text: async () => "plain"
    } as never);
    expect(await zoomApiRequest("at", { endpoint: "/users/me", method: "GET" })).toEqual({
      data: null
    });
  });

  it("maps aborts and network failures to typed errors", async () => {
    fetchMock.mockRejectedValueOnce(Object.assign(new Error("aborted"), { name: "AbortError" }));
    await expect(
      zoomApiRequest("at", { endpoint: "/users/me", method: "GET" })
    ).rejects.toMatchObject({ code: "upstream_timeout" });

    fetchMock.mockRejectedValueOnce(new Error("down"));
    await expect(
      zoomApiRequest("at", { endpoint: "/users/me", method: "GET" })
    ).rejects.toMatchObject({ code: "upstream_unreachable" });
  });

  it("aborts a hung request at the timeout", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          (init.signal as AbortSignal).addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        })
    );
    const pending = zoomApiRequest("at", { endpoint: "/users/me", method: "GET" });
    const assertion = expect(pending).rejects.toMatchObject({ code: "upstream_timeout" });
    await vi.advanceTimersByTimeAsync(16_000);
    await assertion;
  });
});

describe("zoomRequestForBusiness", () => {
  it("returns null when the business has no usable connection", async () => {
    getZoomConnection.mockResolvedValueOnce(null);
    expect(
      await zoomRequestForBusiness(BIZ, { endpoint: "/users/me", method: "GET" })
    ).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resolves the token and makes the call", async () => {
    getZoomConnection.mockResolvedValueOnce(row());
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "zu-1" }));
    expect(
      await zoomRequestForBusiness(BIZ, { endpoint: "/users/me", method: "GET" })
    ).toEqual({ data: { id: "zu-1" } });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer live-access"
    );
  });
});

describe("backfillZoomIdentityIfMissing", () => {
  const PROFILE = { zoomUserId: "zu-9", email: "o@a.com", displayName: "Acme Owner" };

  function backfillDeps(overrides: Record<string, unknown> = {}) {
    return {
      getConnection: vi.fn().mockResolvedValue(row({ zoom_user_id: null })),
      getToken: vi.fn().mockResolvedValue("tok-1"),
      fetchProfile: vi.fn().mockResolvedValue(PROFILE),
      persistIdentity: vi.fn().mockResolvedValue(undefined),
      ...overrides
    } as never;
  }

  it("repairs a null zoom_user_id row from users/me", async () => {
    const deps = backfillDeps();
    expect(await backfillZoomIdentityIfMissing(BIZ, deps)).toBe(true);
    const d = deps as { persistIdentity: ReturnType<typeof vi.fn> };
    expect(d.persistIdentity).toHaveBeenCalledWith(BIZ, {
      zoomUserId: "zu-9",
      email: "o@a.com",
      displayName: "Acme Owner"
    });
  });

  it("no-ops when there is no row, the row is inactive, or identity exists", async () => {
    const missing = backfillDeps({ getConnection: vi.fn().mockResolvedValue(null) });
    expect(await backfillZoomIdentityIfMissing(BIZ, missing)).toBe(false);

    const inactive = backfillDeps({
      getConnection: vi.fn().mockResolvedValue(row({ zoom_user_id: null, is_active: false }))
    });
    expect(await backfillZoomIdentityIfMissing(BIZ, inactive)).toBe(false);

    const healthy = backfillDeps({ getConnection: vi.fn().mockResolvedValue(row()) });
    expect(await backfillZoomIdentityIfMissing(BIZ, healthy)).toBe(false);
    const h = healthy as { getToken: ReturnType<typeof vi.fn> };
    expect(h.getToken).not.toHaveBeenCalled();
  });

  it("no-ops without a usable token or a usable profile", async () => {
    const noToken = backfillDeps({ getToken: vi.fn().mockResolvedValue(null) });
    expect(await backfillZoomIdentityIfMissing(BIZ, noToken)).toBe(false);

    const noProfile = backfillDeps({ fetchProfile: vi.fn().mockResolvedValue(null) });
    expect(await backfillZoomIdentityIfMissing(BIZ, noProfile)).toBe(false);

    const noId = backfillDeps({
      fetchProfile: vi.fn().mockResolvedValue({ ...PROFILE, zoomUserId: null })
    });
    expect(await backfillZoomIdentityIfMissing(BIZ, noId)).toBe(false);
  });

  it("swallows failures (Error and non-Error) and reports false", async () => {
    const throwing = backfillDeps({
      getConnection: vi.fn().mockRejectedValue(new Error("db down"))
    });
    expect(await backfillZoomIdentityIfMissing(BIZ, throwing)).toBe(false);

    const throwingString = backfillDeps({
      persistIdentity: vi.fn().mockRejectedValue("string down")
    });
    expect(await backfillZoomIdentityIfMissing(BIZ, throwingString)).toBe(false);
  });
});

describe("zoom connection health", () => {
  it("throws missing_scope instead of returning null, and stays quiet on 503", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(403, { message: "Invalid access token, does not contain scopes: meeting:read." })
    );
    await expect(
      zoomApiRequest("at", { endpoint: "/users/me", method: "GET" })
    ).rejects.toMatchObject({ code: "missing_scope", status: 403 });

    vi.mocked(logger.warn).mockClear();
    fetchMock.mockResolvedValueOnce(jsonResponse(503, { message: "unavailable" }));
    await expect(
      zoomApiRequest("at", { endpoint: "/users/me", method: "GET" })
    ).rejects.toMatchObject({ code: "request_failed", status: 503 });
    expect(logger.warn).not.toHaveBeenCalled();

    vi.mocked(logger.warn).mockClear();
    fetchMock.mockResolvedValueOnce(jsonResponse(400, { message: "bad request" }));
    await expect(
      zoomApiRequest("at", { endpoint: "/users/me", method: "GET" })
    ).rejects.toMatchObject({ status: 400 });
    expect(logger.warn).toHaveBeenCalledWith(
      "zoom direct api call failed",
      expect.objectContaining({ status: 400 })
    );
  });

  it("records a rejected Zoom token as needing reconnect, not as healthy", async () => {
    getZoomConnection.mockResolvedValue(row());
    providerCallBlocked.mockResolvedValue(false);
    fetchMock.mockResolvedValueOnce(jsonResponse(401, {}));
    await expect(
      zoomRequestForBusiness(BIZ, { endpoint: "/users/me", method: "GET" })
    ).resolves.toBeNull();
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "zoom",
        connectionId: "zc-1",
        status: "needs_reauth",
        notify: false
      })
    );
    expect(recordProviderSignal).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: "healthy" })
    );
  });

  it("records the Zoom grant from a reconnect instead of always clearing a missing permission", async () => {
    await recordZoomReconnectHealth(BIZ, "zc-1", "meeting:read");
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "missing_scope",
        detail: "meeting:read:list_past_participants",
        notify: false
      })
    );
    recordProviderSignal.mockClear();
    await recordZoomReconnectHealth(BIZ, "zc-1", null);
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({ status: "healthy", preserveMissingScope: true // pragma: allowlist secret
      })
    );
    recordProviderSignal.mockClear();
    await recordZoomReconnectHealth(
      BIZ,
      "zc-1",
      "meeting:read meeting:read:list_past_participants"
    );
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({ status: "healthy", preserveMissingScope: false })
    );
  });

  it("records a revoked Zoom token reported as 403", async () => {
    getZoomConnection.mockResolvedValue(row());
    providerCallBlocked.mockResolvedValue(false);
    fetchMock.mockResolvedValueOnce(jsonResponse(403, { message: "Access token is revoked" }));
    await expect(
      zoomRequestForBusiness(BIZ, { endpoint: "/users/me", method: "GET" })
    ).resolves.toBeNull();
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({ status: "needs_reauth", httpStatus: 403, notify: false })
    );
  });

  it("does not treat a non-scope Zoom 403 as a dead grant", async () => {
    getZoomConnection.mockResolvedValue(row());
    providerCallBlocked.mockResolvedValue(false);
    fetchMock.mockResolvedValueOnce(jsonResponse(403, { message: "You cannot access this meeting" }));
    await expect(
      zoomRequestForBusiness(BIZ, { endpoint: "/meetings/1", method: "GET" })
    ).resolves.toBeNull();
    expect(recordProviderSignal).not.toHaveBeenCalled();
  });

  it("still returns a successful Zoom call when the health note fails", async () => {
    getZoomConnection.mockResolvedValue(row());
    recordProviderSignal.mockRejectedValueOnce(new Error("health write failed"));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "meeting-1" }));
    await expect(
      zoomRequestForBusiness(BIZ, { endpoint: "/users/me/meetings", method: "POST" })
    ).resolves.toEqual({ data: { id: "meeting-1" } });
    expect(logger.warn).toHaveBeenCalledWith(
      "zoom connection health note failed",
      expect.objectContaining({ businessId: BIZ, status: "healthy", error: "health write failed" })
    );
    recordProviderSignal.mockRejectedValueOnce("health write failed");
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "meeting-2" }));
    await expect(
      zoomRequestForBusiness(BIZ, { endpoint: "/users/me/meetings", method: "POST" })
    ).resolves.toEqual({ data: { id: "meeting-2" } });
  });

  it("keeps the original Zoom error when the health note cannot read the row", async () => {
    getZoomConnection.mockResolvedValueOnce(row()).mockRejectedValueOnce(new Error("db down"));
    fetchMock.mockResolvedValueOnce(jsonResponse(503, {}));
    await expect(
      zoomRequestForBusiness(BIZ, { endpoint: "/users/me", method: "GET" })
    ).rejects.toMatchObject({ code: "request_failed", status: 503 });
    expect(recordProviderSignal).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "zoom connection health note failed",
      expect.objectContaining({ status: "degraded", error: "db down" })
    );
    getZoomConnection.mockResolvedValueOnce(row()).mockRejectedValueOnce("db down");
    fetchMock.mockResolvedValueOnce(jsonResponse(503, {}));
    await expect(
      zoomRequestForBusiness(BIZ, { endpoint: "/users/me", method: "GET" })
    ).rejects.toMatchObject({ status: 503 });
    fetchMock.mockResolvedValueOnce(jsonResponse(400, { message: "bad request" }));
    getZoomConnection.mockResolvedValue(row());
    await expect(
      zoomRequestForBusiness(BIZ, { endpoint: "/users/me", method: "GET" })
    ).rejects.toMatchObject({ status: 400 });
  });

  it("clears a degraded Zoom connection after a successful API call", async () => {
    getZoomConnection.mockResolvedValue(row());
    providerCallBlocked.mockResolvedValue(false);
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "zu-1" }));
    await expect(
      zoomRequestForBusiness(BIZ, { endpoint: "/users/me", method: "GET" })
    ).resolves.toEqual({ data: { id: "zu-1" } });
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "zoom",
        connectionId: "zc-1",
        status: "healthy",
        notify: false,
        preserveMissingScope: true // pragma: allowlist secret
      })
    );
  });

  it("skips the API during backoff and records degraded, missing scope, and a healthy refresh", async () => {
    getZoomConnection.mockResolvedValue(row());
    providerCallBlocked.mockResolvedValueOnce(true); // pragma: allowlist secret
    await expect(
      zoomRequestForBusiness(BIZ, { endpoint: "/users/me", method: "GET" })
    ).rejects.toThrow(/backoff/);
    expect(fetchMock).not.toHaveBeenCalled();

    providerCallBlocked.mockResolvedValue(false);
    fetchMock.mockResolvedValueOnce(jsonResponse(503, {}));
    await expect(
      zoomRequestForBusiness(BIZ, { endpoint: "/users/me", method: "GET" })
    ).rejects.toMatchObject({ status: 503 });
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "zoom", status: "degraded", httpStatus: 503 })
    );

    recordProviderSignal.mockClear();
    fetchMock.mockResolvedValueOnce(jsonResponse(403, { message: "missing required scope" }));
    await expect(
      zoomRequestForBusiness(BIZ, { endpoint: "/users/me", method: "GET" })
    ).resolves.toBeNull();
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({ status: "missing_scope" })
    );

    recordProviderSignal.mockClear();
    getZoomConnection.mockResolvedValue(row({ token_expires_at: new Date(NOW).toISOString() }));
    refreshZoomTokens.mockResolvedValueOnce({
      accessToken: "new-access",
      refreshToken: "new-refresh",
      expiresAt: new Date(NOW + 3_600_000),
      scope: "meeting:read"
    });
    updateZoomTokens.mockResolvedValueOnce(true); // pragma: allowlist secret
    await expect(getZoomAccessToken(BIZ, NOW)).resolves.toBe("new-access");
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({ status: "healthy", notify: false })
    );

    recordProviderSignal.mockClear();
    refreshZoomTokens.mockRejectedValueOnce(new ZoomOAuthError("invalid_grant", "revoked", 400));
    getZoomConnection.mockResolvedValue(row({ token_expires_at: new Date(NOW).toISOString() }));
    await expect(getZoomAccessToken(BIZ, NOW)).resolves.toBeNull();
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({ status: "needs_reauth", notify: false })
    );

    recordProviderSignal.mockClear();
    refreshZoomTokens.mockRejectedValueOnce(
      new ZoomOAuthError("request_failed", "Zoom token endpoint failed (503)", 503)
    );
    await expect(getZoomAccessToken(BIZ, NOW)).rejects.toThrow(/503/);
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({ status: "degraded", httpStatus: 503 })
    );

    recordProviderSignal.mockClear();
    refreshZoomTokens.mockRejectedValueOnce(new ZoomOAuthError("upstream_timeout", "timed out"));
    await expect(getZoomAccessToken(BIZ, NOW)).rejects.toThrow(/timed out/);
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({ status: "degraded" })
    );

    recordProviderSignal.mockClear();
    refreshZoomTokens.mockRejectedValueOnce(
      new ZoomOAuthError("upstream_unreachable", "unreachable")
    );
    await expect(getZoomAccessToken(BIZ, NOW)).rejects.toThrow(/unreachable/);
    expect(recordProviderSignal).toHaveBeenCalledWith(
      expect.objectContaining({ status: "degraded" })
    );

    recordProviderSignal.mockClear();
    refreshZoomTokens.mockRejectedValueOnce(new Error("zoom refresh blew up"));
    await expect(getZoomAccessToken(BIZ, NOW)).rejects.toThrow(/blew up/);
    expect(recordProviderSignal).not.toHaveBeenCalled();
  });

  it("does not record a provider failure when the connection row disappeared", async () => {
    getZoomConnection.mockResolvedValueOnce(row()).mockResolvedValueOnce(null);
    fetchMock.mockResolvedValueOnce(jsonResponse(503, {}));
    await expect(
      zoomRequestForBusiness(BIZ, { endpoint: "/users/me", method: "GET" })
    ).rejects.toMatchObject({ status: 503 });
    expect(recordProviderSignal).not.toHaveBeenCalled();
  });
});
