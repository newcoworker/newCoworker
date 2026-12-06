/**
 * A leftover `transport = 'nango'` row is dead, even when `is_active` is true.
 *
 * The proxy returns null and never spends a token or calls a provider.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockGetByNangoIds = vi.fn();
const mockGetMicrosoftAccessToken = vi.fn();
const mockGetGoogleAccessToken = vi.fn();
const fetchMock = vi.fn();

vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  getWorkspaceOAuthConnectionByNangoIds: (...a: unknown[]) => mockGetByNangoIds(...a)
}));
vi.mock("@/lib/microsoft/client", () => ({
  getMicrosoftAccessToken: (...a: unknown[]) => mockGetMicrosoftAccessToken(...a)
}));
vi.mock("@/lib/google/client", () => ({
  getGoogleAccessToken: (...a: unknown[]) => mockGetGoogleAccessToken(...a)
}));

import { workspaceProxyForBusiness, workspaceProxyStatusForBusiness } from "@/lib/workspace/proxy";

const LINK = { connectionId: "nango-1", providerConfigKey: "outlook" };

function activeNangoRow() {
  return {
    id: "row-1",
    business_id: "biz",
    provider_config_key: "outlook",
    connection_id: "nango-1",
    metadata: { provider_account_email: "redacted17@example.com" },
    transport: "nango",
    is_active: true,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z"
  };
}

describe("lib/workspace/proxy (dead nango rows)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchMock);
    mockGetByNangoIds.mockResolvedValue(activeNangoRow());
  });

  it("returns null for an ACTIVE nango row and does not fetch or mint a token", async () => {
    await expect(workspaceProxyForBusiness("biz", LINK, { endpoint: "/v1.0/me" })).resolves.toBeNull();
    await expect(
      workspaceProxyStatusForBusiness("biz", LINK, { endpoint: "/v1.0/me" })
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockGetMicrosoftAccessToken).not.toHaveBeenCalled();
    expect(mockGetGoogleAccessToken).not.toHaveBeenCalled();
  });

  it("returns null when no row exists", async () => {
    mockGetByNangoIds.mockResolvedValue(null);
    await expect(workspaceProxyForBusiness("biz", LINK, { endpoint: "/x" })).resolves.toBeNull();
    await expect(workspaceProxyStatusForBusiness("biz", LINK, { endpoint: "/x" })).resolves.toBeNull();
  });
});
