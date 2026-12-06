/**
 * Square OAuth callback, the ?error= path: Square sends the owner back with
 * ?error= when they decline or Square cannot authorize. The log row is
 * written only when the signed state verifies (a business id is present),
 * and the raw ?error= value is never stored verbatim.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(),
  requireBusinessRole: vi.fn()
}));
vi.mock("@/lib/db/square-connections", () => ({
  upsertSquareConnection: vi.fn()
}));
vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }
}));
vi.mock("@/lib/square/api", () => ({
  loadSquareAccount: vi.fn()
}));
vi.mock("@/lib/db/system-logs", () => ({
  recordSystemLog: vi.fn().mockResolvedValue(undefined)
}));

const verifySquareOAuthState = vi.fn();
vi.mock("@/lib/square/oauth", () => ({
  exchangeSquareAuthCode: vi.fn(),
  verifySquareOAuthState: (...args: unknown[]) => verifySquareOAuthState(...args)
}));

import { GET } from "@/app/api/integrations/square/callback/route";
import { recordSystemLog } from "@/lib/db/system-logs";

const mockedRecordSystemLog = vi.mocked(recordSystemLog);

const BUSINESS_ID = "11111111-1111-4111-8111-111111111111";

function callbackRequest(query: string): Request {
  return new Request(`http://localhost/api/integrations/square/callback${query}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  verifySquareOAuthState.mockReturnValue(null);
});

describe("GET /api/integrations/square/callback ?error=", () => {
  it("skips the log row when there is no state to verify", async () => {
    const res = await GET(callbackRequest("?error=access_denied"));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/dashboard/integrations/square");
    expect(res.headers.get("location")).toContain("error=");
    expect(verifySquareOAuthState).not.toHaveBeenCalled();
    expect(mockedRecordSystemLog).not.toHaveBeenCalled();
  });

  it("skips the log row when the state does not verify", async () => {
    verifySquareOAuthState.mockReturnValue(null);
    const res = await GET(callbackRequest("?error=access_denied&state=bogus"));
    expect(res.status).toBe(307);
    expect(verifySquareOAuthState).toHaveBeenCalledWith("bogus");
    expect(mockedRecordSystemLog).not.toHaveBeenCalled();
  });

  it("writes the log row once the state verifies a business", async () => {
    verifySquareOAuthState.mockReturnValue({
      businessId: BUSINESS_ID,
      environment: "production"
    });
    const res = await GET(callbackRequest("?error=access_denied&state=good-state"));
    expect(res.status).toBe(307);
    expect(mockedRecordSystemLog).toHaveBeenCalledTimes(1);
    const call = mockedRecordSystemLog.mock.calls[0][0];
    expect(call.businessId).toBe(BUSINESS_ID);
    expect(call.event).toBe("square_oauth_failed");
    expect(call.payload?.authorizeError).toBe("access_denied");
  });

  it("never stores the raw ?error= value, only a clamped snake_case form", async () => {
    verifySquareOAuthState.mockReturnValue({
      businessId: BUSINESS_ID,
      environment: "production"
    });
    const junk = `"><script>alert(1)</script>${"a".repeat(100)}`;
    const res = await GET(
      callbackRequest(`?error=${encodeURIComponent(junk)}&state=good-state`)
    );
    expect(res.status).toBe(307);
    expect(mockedRecordSystemLog).toHaveBeenCalledTimes(1);
    const call = mockedRecordSystemLog.mock.calls[0][0];
    const stored = call.payload?.authorizeError as string;
    expect(stored).toMatch(/^[a-z_]{1,64}$/);
    expect(stored).toBe(`scriptalertscript${"a".repeat(47)}`);
    expect(JSON.stringify(call)).not.toContain("script>");
    expect(JSON.stringify(call)).not.toContain("alert(1)");
  });
});
