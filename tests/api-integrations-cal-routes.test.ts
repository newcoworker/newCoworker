/**
 * Cal.com connect management and the OAuth callback.
 *
 * The callback must not rotate the live webhook token until Cal.com has
 * accepted the replacement subscription. A failed re-registration leaves
 * the previous URL authorized.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ getAuthUser: vi.fn(), requireBusinessRole: vi.fn() }));
vi.mock("@/lib/cal/oauth", () => ({
  exchangeCalAuthCode: vi.fn(),
  verifyCalOAuthState: vi.fn(),
  CalOAuthError: class CalOAuthError extends Error {}
}));
vi.mock("@/lib/cal/client", () => ({
  createCalWebhook: vi.fn(),
  fetchCalProfile: vi.fn(),
  listCalEventTypes: vi.fn()
}));
vi.mock("@/lib/db/cal-connections", () => ({
  deactivateCalConnection: vi.fn(),
  getCalConnectionSeed: vi.fn(),
  getPublicCalConnection: vi.fn(),
  newCalWebhookToken: vi.fn(() => "fresh-token"),
  setCalDefaultEventType: vi.fn(),
  setCalWebhook: vi.fn(),
  upsertCalConnection: vi.fn()
}));

import { DELETE, GET } from "@/app/api/integrations/cal/route";
import { GET as callback } from "@/app/api/integrations/cal/callback/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { exchangeCalAuthCode, verifyCalOAuthState } from "@/lib/cal/oauth";
import { createCalWebhook, fetchCalProfile, listCalEventTypes } from "@/lib/cal/client";
import {
  deactivateCalConnection,
  getCalConnectionSeed,
  getPublicCalConnection,
  setCalWebhook,
  upsertCalConnection
} from "@/lib/db/cal-connections";

const BIZ = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAuthUser).mockResolvedValue({ email: "owner@bafitness.net", isAdmin: false } as never);
  vi.mocked(verifyCalOAuthState).mockReturnValue({ businessId: BIZ });
  vi.mocked(exchangeCalAuthCode).mockResolvedValue({
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: new Date("2026-09-26T16:00:00.000Z")
  });
  vi.mocked(fetchCalProfile).mockResolvedValue({
    id: "9",
    email: "a@b.co",
    name: "Ada",
    username: "ada",
    timeZone: "America/New_York"
  });
  vi.mocked(listCalEventTypes).mockResolvedValue([]);
  vi.mocked(upsertCalConnection).mockResolvedValue({ id: "cal-1" } as never);
  vi.mocked(createCalWebhook).mockResolvedValue("wh_1");
  vi.mocked(getCalConnectionSeed).mockResolvedValue(null);
});

describe("Cal.com management route", () => {
  it("lets a platform admin read and disconnect without a business role", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ email: "admin@newcoworker.com", isAdmin: true } as never);
    vi.mocked(getPublicCalConnection).mockResolvedValue({ id: "cal-1" } as never);
    const read = await GET(new Request(`https://www.newcoworker.com/api/integrations/cal?businessId=${BIZ}`));
    expect(read.status).toBe(200);
    const removed = await DELETE(
      new Request("https://www.newcoworker.com/api/integrations/cal", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId: BIZ })
      })
    );
    expect(removed.status).toBe(200);
    expect(requireBusinessRole).not.toHaveBeenCalled();
    expect(deactivateCalConnection).toHaveBeenCalledWith(BIZ);
  });

  it("requires manage_settings for a non-admin", async () => {
    vi.mocked(getPublicCalConnection).mockResolvedValue(null);
    const res = await GET(new Request(`https://www.newcoworker.com/api/integrations/cal?businessId=${BIZ}`));
    expect(res.status).toBe(200);
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "manage_settings");
  });

  it("rejects a signed-out caller", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null);
    const res = await GET(new Request(`https://www.newcoworker.com/api/integrations/cal?businessId=${BIZ}`));
    expect(res.status).toBe(401);
    expect(requireBusinessRole).not.toHaveBeenCalled();
  });
});

describe("Cal.com OAuth callback", () => {
  function callbackRequest(): Request {
    return new Request(
      `https://www.newcoworker.com/api/integrations/cal/callback?code=abc&state=signed`
    );
  }

  it("keeps the existing webhook token until the replacement subscription is accepted", async () => {
    vi.mocked(getCalConnectionSeed).mockResolvedValue({
      webhookVerificationToken: "keep-me",
      defaultEventTypeId: "42"
    });
    const res = await callback(callbackRequest());
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("connected=1");
    expect(upsertCalConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        webhookToken: "keep-me",
        defaultEventTypeId: "42"
      })
    );
    const subscriberUrl = vi.mocked(createCalWebhook).mock.calls[0][1].subscriberUrl;
    expect(subscriberUrl).toContain("token=fresh-token");
    expect(subscriberUrl).not.toContain("token=keep-me");
    expect(setCalWebhook).toHaveBeenCalledWith("cal-1", "wh_1", expect.any(String), "fresh-token");
  });

  it("does not rotate the stored token when Cal.com rejects the new webhook", async () => {
    vi.mocked(getCalConnectionSeed).mockResolvedValue({
      webhookVerificationToken: "keep-me",
      defaultEventTypeId: null
    });
    vi.mocked(createCalWebhook).mockRejectedValue(new Error("cal down"));
    const res = await callback(callbackRequest());
    expect(res.headers.get("location")).toContain("connected=1");
    expect(upsertCalConnection).toHaveBeenCalledWith(
      expect.objectContaining({ webhookToken: "keep-me" })
    );
    expect(setCalWebhook).not.toHaveBeenCalled();
  });

  it("stores the new token on a first connect, before registration", async () => {
    const res = await callback(callbackRequest());
    expect(res.headers.get("location")).toContain("connected=1");
    expect(upsertCalConnection).toHaveBeenCalledWith(
      expect.objectContaining({ webhookToken: "fresh-token", defaultEventTypeId: null })
    );
    expect(vi.mocked(createCalWebhook).mock.calls[0][1].subscriberUrl).toContain("token=fresh-token");
  });
});
