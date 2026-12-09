/**
 * Zoom OAuth callbacks: production at /api/integrations/zoom/callback and
 * development at /api/integrations/zoom/dev/callback (Zoom's Nov 9 2026
 * update-review note asked for separate development and production redirect
 * URLs). The dev callback refuses a production state, exchanges against the
 * client the state names, and resumes on its own path after a sign-in bounce.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(),
  requireBusinessRole: vi.fn()
}));
vi.mock("@/lib/db/zoom-connections", () => ({
  upsertZoomConnection: vi.fn().mockResolvedValue(undefined)
}));
vi.mock("@/lib/bookings/attendance", () => ({
  noteZoomTokenScopes: vi.fn().mockResolvedValue(undefined)
}));
vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }
}));

const verifyZoomOAuthState = vi.fn();
const exchangeZoomAuthCode = vi.fn();
vi.mock("@/lib/zoom/oauth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/zoom/oauth")>();
  return {
    ...actual,
    verifyZoomOAuthState: (...args: unknown[]) => verifyZoomOAuthState(...args),
    exchangeZoomAuthCode: (...args: unknown[]) => exchangeZoomAuthCode(...args),
    fetchZoomUserProfile: vi.fn().mockResolvedValue(null)
  };
});

import { GET as prodGET } from "@/app/api/integrations/zoom/callback/route";
import { GET as devGET } from "@/app/api/integrations/zoom/dev/callback/route";
import { getAuthUser } from "@/lib/auth";
import { upsertZoomConnection } from "@/lib/db/zoom-connections";

const BIZ = "e2b7a1c4-0000-4000-8000-000000000001";
const mockedUser = vi.mocked(getAuthUser);

function req(path: string): Request {
  return new Request(`https://www.newcoworker.com${path}?code=the-code&state=the-state`);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedUser.mockResolvedValue({ email: "owner@example.com", isAdmin: true } as never);
  exchangeZoomAuthCode.mockResolvedValue({
    accessToken: "at",
    refreshToken: "rt",
    expiresAt: new Date(0),
    scope: null
  });
});

describe("GET /api/integrations/zoom/dev/callback", () => {
  it("refuses a production state without redeeming the code", async () => {
    verifyZoomOAuthState.mockReturnValue({ businessId: BIZ, clientEnv: "production" });
    const res = await devGET(req("/api/integrations/zoom/dev/callback"));
    expect(res.headers.get("location")).toContain("/dashboard/integrations/zoom");
    expect(res.headers.get("location")).toContain("error=");
    expect(exchangeZoomAuthCode).not.toHaveBeenCalled();
    expect(upsertZoomConnection).not.toHaveBeenCalled();
  });

  it("redeems a development state against the development client", async () => {
    verifyZoomOAuthState.mockReturnValue({ businessId: BIZ, clientEnv: "development" });
    const res = await devGET(req("/api/integrations/zoom/dev/callback"));
    expect(res.headers.get("location")).toContain("workspace=connected");
    expect(exchangeZoomAuthCode).toHaveBeenCalledWith("the-code", "development");
    expect(vi.mocked(upsertZoomConnection).mock.calls[0][0]).toMatchObject({
      businessId: BIZ,
      clientEnv: "development"
    });
  });

  it("resumes on the dev callback path after a sign-in bounce", async () => {
    verifyZoomOAuthState.mockReturnValue({ businessId: BIZ, clientEnv: "development" });
    mockedUser.mockResolvedValue(null as never);
    const res = await devGET(req("/api/integrations/zoom/dev/callback"));
    const location = decodeURIComponent(res.headers.get("location") ?? "");
    expect(location).toContain("/login?redirectTo=/api/integrations/zoom/dev/callback?code=");
  });
});

describe("GET /api/integrations/zoom/callback", () => {
  it("redeems a production state against the production client", async () => {
    verifyZoomOAuthState.mockReturnValue({ businessId: BIZ, clientEnv: "production" });
    const res = await prodGET(req("/api/integrations/zoom/callback"));
    expect(res.headers.get("location")).toContain("workspace=connected");
    expect(exchangeZoomAuthCode).toHaveBeenCalledWith("the-code", "production");
  });

  it("resumes on the production callback path after a sign-in bounce", async () => {
    verifyZoomOAuthState.mockReturnValue({ businessId: BIZ, clientEnv: "production" });
    mockedUser.mockResolvedValue(null as never);
    const res = await prodGET(req("/api/integrations/zoom/callback"));
    const location = decodeURIComponent(res.headers.get("location") ?? "");
    expect(location).toContain("/login?redirectTo=/api/integrations/zoom/callback?code=");
  });
});
