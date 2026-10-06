/**
 * Starts OAuth for a busy-source Google account.
 *
 * Same frozen scopes as the booking connection. A Starter tenant that already
 * holds its one mailbox seat is still sent to Google: a busy source is not a
 * seat. Failures land on Bookings.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(),
  requireBusinessRole: vi.fn()
}));
vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  listWorkspaceOAuthConnections: vi.fn()
}));
vi.mock("@/lib/voice-tools/connections", () => ({
  resolveCalendarConnection: vi.fn()
}));
vi.mock("@/lib/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
}));

import { GET } from "@/app/api/integrations/google/busy-connect/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { listWorkspaceOAuthConnections } from "@/lib/db/workspace-oauth-connections";
import { resolveCalendarConnection } from "@/lib/voice-tools/connections";
import { verifyGoogleOAuthState } from "@/lib/google/oauth";
import { GOOGLE_WORKSPACE_SCOPES } from "@/lib/google/workspace-scopes";
import { logger } from "@/lib/logger";

const BIZ = "11111111-1111-4111-8111-111111111111";

function request(businessId: string | null = BIZ) {
  const url = new URL("http://localhost/api/integrations/google/busy-connect");
  if (businessId !== null) url.searchParams.set("businessId", businessId);
  return new Request(url);
}

function locationOf(res: Response): URL {
  return new URL(res.headers.get("location") ?? "http://localhost/missing");
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.GOOGLE_CLIENT_ID = "354099628168-test.apps.googleusercontent.com";
  process.env.GOOGLE_CLIENT_SECRET = "test-secret";
  process.env.NEXT_PUBLIC_APP_URL = "http://localhost";
  process.env.INTEGRATIONS_ENCRYPTION_KEY = "test-signing-key";
  vi.mocked(getAuthUser).mockResolvedValue({ email: "owner@example.com", isAdmin: false } as never);
  vi.mocked(requireBusinessRole).mockResolvedValue(undefined as never);
  vi.mocked(resolveCalendarConnection).mockResolvedValue({
    provider: "google",
    connectionId: "booking",
    providerConfigKey: "google"
  } as never);
  vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
    { id: "booking", provider_config_key: "google" }
  ] as never);
});

describe("GET /api/integrations/google/busy-connect", () => {
  it("sends the owner to Google with the frozen scopes and a busy-source state", async () => {
    const res = await GET(request());
    const target = locationOf(res);
    expect(target.origin + target.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(target.searchParams.get("prompt")).toBe("consent select_account");
    expect(target.searchParams.get("access_type")).toBe("offline");
    expect(target.searchParams.get("include_granted_scopes")).toBe("false");
    expect(target.searchParams.get("scope")?.split(" ")).toEqual([...GOOGLE_WORKSPACE_SCOPES]);
    expect(verifyGoogleOAuthState(target.searchParams.get("state") ?? "")).toEqual({
      businessId: BIZ,
      purpose: "busy"
    });
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "manage_settings");
  });

  it("still starts consent when the only seat is the booking account", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      { id: "booking", provider_config_key: "google" }
    ] as never);
    const res = await GET(request());
    expect(locationOf(res).hostname).toBe("accounts.google.com");
  });

  it("lets an admin skip the role check", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      email: "admin@example.com",
      isAdmin: true
    } as never);
    const res = await GET(request());
    expect(locationOf(res).hostname).toBe("accounts.google.com");
    expect(requireBusinessRole).not.toHaveBeenCalled();
  });

  it("refuses before consent when Google is not the booking calendar", async () => {
    vi.mocked(resolveCalendarConnection).mockResolvedValue(null);
    const missing = await GET(request());
    expect(locationOf(missing).searchParams.get("busyAccount")).toBe("not_google");

    vi.mocked(resolveCalendarConnection).mockResolvedValue({
      provider: "microsoft",
      connectionId: "ms",
      providerConfigKey: "outlook"
    } as never);
    const microsoft = await GET(request());
    expect(locationOf(microsoft).pathname).toBe("/dashboard/bookings");
    expect(locationOf(microsoft).searchParams.get("busyAccount")).toBe("not_google");
  });

  it("refuses an eleventh busy-source account before consent", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      { id: "booking", provider_config_key: "google" },
      ...Array.from({ length: 9 }, (_, index) => ({
        id: `busy-${index}`,
        provider_config_key: "google-busy"
      })),
      { id: "padded", provider_config_key: " Google-Busy " }
    ] as never);
    const res = await GET(request());
    expect(locationOf(res).searchParams.get("busyAccount")).toBe("limit");
  });

  it("sends a signed-out visitor to login and back to this connect", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null);
    const signedOut = await GET(request());
    const signedOutLocation = decodeURIComponent(signedOut.headers.get("location") ?? "");
    expect(signedOutLocation).toContain("/login?redirectTo=");
    expect(signedOutLocation).toContain("/api/integrations/google/busy-connect");

    vi.mocked(getAuthUser).mockResolvedValue({ email: "", isAdmin: false } as never);
    const blank = await GET(request());
    expect(decodeURIComponent(blank.headers.get("location") ?? "")).toContain(
      "/api/integrations/google/busy-connect"
    );
  });

  it("lands a bad business id or a misconfigured server on Bookings", async () => {
    const badId = await GET(request("not-a-uuid"));
    expect(locationOf(badId).searchParams.get("busyAccount")).toBe("failed");
    expect(getAuthUser).not.toHaveBeenCalled();

    delete process.env.GOOGLE_CLIENT_ID;
    const misconfigured = await GET(request());
    expect(locationOf(misconfigured).searchParams.get("busyAccount")).toBe("failed");
  });

  it("lands an auth refusal and an unexpected error on Bookings", async () => {
    vi.mocked(requireBusinessRole).mockRejectedValueOnce(
      Object.assign(new Error("nope"), { status: 401 })
    );
    expect(locationOf(await GET(request())).searchParams.get("busyAccount")).toBe("failed");

    vi.mocked(requireBusinessRole).mockRejectedValueOnce(
      Object.assign(new Error("nope"), { status: 403 })
    );
    expect(locationOf(await GET(request())).searchParams.get("busyAccount")).toBe("failed");

    vi.mocked(requireBusinessRole).mockRejectedValueOnce(new Error("db down"));
    expect(locationOf(await GET(request())).searchParams.get("busyAccount")).toBe("failed");
    expect(logger.error).toHaveBeenCalled();
  });
});
