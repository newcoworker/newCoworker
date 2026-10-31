import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getClaimsMock = vi.fn();
const createClientMock = vi.fn(() => ({ auth: { getClaims: getClaimsMock } }));
vi.mock("@supabase/supabase-js", () => ({
  createClient: (...args: unknown[]) => createClientMock(...(args as []))
}));

vi.mock("@/lib/db/business-members", () => ({
  getBusinessRoleForEmail: vi.fn()
}));
vi.mock("@/lib/dashboard/active-business", () => ({
  listAccessibleBusinesses: vi.fn()
}));
vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/mcp/connector-status", () => ({
  recordMcpConnectorSeen: vi.fn()
}));

const businessLookup = vi.hoisted(() => ({
  current: {
    data: null as { id: string; name: string | null } | null,
    error: null as { message: string } | null
  }
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => ({
    from: () => {
      const chain: Record<string, (...args: unknown[]) => unknown> = {};
      const self = () => chain;
      chain.select = vi.fn(self);
      chain.eq = vi.fn(self);
      chain.maybeSingle = vi.fn(async () => businessLookup.current);
      return chain;
    }
  }))
}));

vi.mock("@/lib/admin/audit", () => ({
  logAdminAction: vi.fn(async () => undefined)
}));

import {
  mcpBusinessRoleAllows,
  McpToolError,
  requireMcpBusinessRole,
  resolveMcpBusinessId,
  toAuthUser,
  verifySupabaseAccessToken
} from "@/lib/mcp/auth";
import { getBusinessRoleForEmail } from "@/lib/db/business-members";
import { recordMcpConnectorSeen } from "@/lib/mcp/connector-status";
import { listAccessibleBusinesses } from "@/lib/dashboard/active-business";
import { logger } from "@/lib/logger";
import { logAdminAction } from "@/lib/admin/audit";

const AUTH = { userId: "user-1", email: "owner@biz.com" };

const VALID_CLAIMS = {
  sub: "user-1",
  role: "authenticated",
  email: "owner@biz.com"
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(recordMcpConnectorSeen).mockResolvedValue(undefined);
  vi.mocked(logAdminAction).mockResolvedValue(undefined);
  businessLookup.current = { data: null, error: null };
  delete process.env.ADMIN_EMAIL;
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
});

afterEach(() => {
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  delete process.env.ADMIN_EMAIL;
});

describe("verifySupabaseAccessToken", () => {
  it("returns the caller for a valid authenticated token", async () => {
    getClaimsMock.mockResolvedValue({ data: { claims: VALID_CLAIMS }, error: null });
    expect(await verifySupabaseAccessToken("jwt")).toEqual(AUTH);
    expect(getClaimsMock).toHaveBeenCalledWith("jwt");
  });

  it("trims the email claim", async () => {
    getClaimsMock.mockResolvedValue({
      data: { claims: { ...VALID_CLAIMS, email: "  owner@biz.com  " } },
      error: null
    });
    expect(await verifySupabaseAccessToken("jwt")).toEqual(AUTH);
  });

  it("returns null when supabase env vars are missing", async () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    expect(await verifySupabaseAccessToken("jwt")).toBeNull();
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    expect(await verifySupabaseAccessToken("jwt")).toBeNull();
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it("returns null for an empty token", async () => {
    expect(await verifySupabaseAccessToken("")).toBeNull();
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it("returns null when verification errors", async () => {
    getClaimsMock.mockResolvedValue({ data: null, error: { message: "expired" } });
    expect(await verifySupabaseAccessToken("jwt")).toBeNull();
  });

  it("returns null when claims are missing entirely", async () => {
    getClaimsMock.mockResolvedValue({ data: { claims: null }, error: null });
    expect(await verifySupabaseAccessToken("jwt")).toBeNull();
  });

  it("rejects anon-role and malformed claims", async () => {
    getClaimsMock.mockResolvedValue({
      data: { claims: { ...VALID_CLAIMS, role: "anon" } },
      error: null
    });
    expect(await verifySupabaseAccessToken("jwt")).toBeNull();

    getClaimsMock.mockResolvedValue({
      data: { claims: { ...VALID_CLAIMS, sub: 42 } },
      error: null
    });
    expect(await verifySupabaseAccessToken("jwt")).toBeNull();

    getClaimsMock.mockResolvedValue({
      data: { claims: { sub: "user-1", role: 5, email: "owner@biz.com" } },
      error: null
    });
    expect(await verifySupabaseAccessToken("jwt")).toBeNull();

    getClaimsMock.mockResolvedValue({
      data: { claims: { ...VALID_CLAIMS, email: undefined } },
      error: null
    });
    expect(await verifySupabaseAccessToken("jwt")).toBeNull();
  });

  it("returns null when the client throws", async () => {
    getClaimsMock.mockRejectedValue(new Error("network down"));
    expect(await verifySupabaseAccessToken("jwt")).toBeNull();
  });
});

describe("toAuthUser", () => {
  it("maps to the AuthUser shape with isAdmin always false", () => {
    expect(toAuthUser(AUTH)).toEqual({
      userId: "user-1",
      email: "owner@biz.com",
      isAdmin: false
    });
  });

  it("stays non-admin even when the email is ADMIN_EMAIL", () => {
    // Membership listing must not grow to every tenant because this login
    // is the platform admin. Cross-business is a separate explicit-id grant.
    process.env.ADMIN_EMAIL = AUTH.email;
    expect(toAuthUser({ ...AUTH, client: "claude" }).isAdmin).toBe(false);
  });
});

describe("requireMcpBusinessRole", () => {
  it("returns the role when the action is allowed", async () => {
    vi.mocked(getBusinessRoleForEmail).mockResolvedValue("manager");
    await expect(
      requireMcpBusinessRole(AUTH, "biz-1", "manage_aiflows")
    ).resolves.toBe("manager");
    expect(getBusinessRoleForEmail).toHaveBeenCalledWith("biz-1", "owner@biz.com");
  });

  it("refuses when the caller has no role on the business", async () => {
    vi.mocked(getBusinessRoleForEmail).mockResolvedValue(null);
    await expect(
      requireMcpBusinessRole(AUTH, "biz-1", "view_dashboard")
    ).rejects.toBeInstanceOf(McpToolError);
    expect(logger.warn).toHaveBeenCalledWith(
      "mcp authorization refused",
      expect.objectContaining({ reason: "no_role" })
    );
  });

  it("refuses when the role is insufficient for the action", async () => {
    vi.mocked(getBusinessRoleForEmail).mockResolvedValue("staff");
    await expect(
      requireMcpBusinessRole(AUTH, "biz-1", "manage_aiflows")
    ).rejects.toBeInstanceOf(McpToolError);
    expect(logger.warn).toHaveBeenCalledWith(
      "mcp authorization refused",
      expect.objectContaining({ reason: "role_staff_insufficient" })
    );
  });

  it("grants owner for the business an admin's view-as pins", async () => {
    // Dashboard-bridge only: the operator's email holds no role on a
    // customer's business, and refusing here would leave every bridged tool
    // declared-but-dead for an admin in view-as.
    vi.mocked(getBusinessRoleForEmail).mockResolvedValue(null);
    await expect(
      requireMcpBusinessRole(
        { ...AUTH, adminViewAsBusinessId: "biz-1" },
        "biz-1",
        "manage_aiflows"
      )
    ).resolves.toBe("owner");
  });

  it("does not extend the view-as grant to any other business", async () => {
    // The field carries the pinned business ID rather than a boolean exactly
    // so one turn cannot leak owner powers onto a second tenant.
    vi.mocked(getBusinessRoleForEmail).mockResolvedValue(null);
    await expect(
      requireMcpBusinessRole(
        { ...AUTH, adminViewAsBusinessId: "biz-1" },
        "biz-2",
        "view_dashboard"
      )
    ).rejects.toBeInstanceOf(McpToolError);
  });

  it("lets a real role win over the pin (never downgrades an actual member)", async () => {
    vi.mocked(getBusinessRoleForEmail).mockResolvedValue("staff");
    await expect(
      requireMcpBusinessRole(
        { ...AUTH, adminViewAsBusinessId: "biz-1" },
        "biz-1",
        "view_dashboard"
      )
    ).resolves.toBe("staff");
  });
});

/**
 * The dashboard's Connected badge is stamped here rather than at the bearer
 * check, because this is the first point that knows WHICH BUSINESS the call
 * is for. Stamping without one is what showed an admin their own connector on
 * every tenant's tile.
 */
describe("connector-status stamping", () => {
  it("stamps the caller, the client, and the business on an allowed call", async () => {
    vi.mocked(getBusinessRoleForEmail).mockResolvedValue("owner");
    await requireMcpBusinessRole({ ...AUTH, client: "chatgpt" }, "biz-1", "manage_aiflows");
    expect(recordMcpConnectorSeen).toHaveBeenCalledWith(AUTH.userId, "chatgpt", "biz-1");
  });

  it("does NOT stamp a caller with no client (bridge turns are not connector sessions)", async () => {
    // authFromContext always sets client on real MCP requests; the inline
    // Gemini surfaces run these handlers through the bridge with client
    // absent. Stamping those would light the Claude badge for owners who
    // never connected Claude (Bugbot High on PR #1382).
    vi.mocked(getBusinessRoleForEmail).mockResolvedValue("owner");
    await requireMcpBusinessRole(AUTH, "biz-1", "manage_aiflows");
    expect(recordMcpConnectorSeen).not.toHaveBeenCalled();
  });

  it("does not stamp a business the caller was refused on", async () => {
    vi.mocked(getBusinessRoleForEmail).mockResolvedValue(null);
    await expect(
      requireMcpBusinessRole(AUTH, "biz-1", "view_dashboard")
    ).rejects.toBeInstanceOf(McpToolError);

    vi.mocked(getBusinessRoleForEmail).mockResolvedValue("staff");
    await expect(
      requireMcpBusinessRole(AUTH, "biz-2", "manage_aiflows")
    ).rejects.toBeInstanceOf(McpToolError);

    expect(recordMcpConnectorSeen).not.toHaveBeenCalled();
  });

  // search's fan-out goes through the non-throwing twin, and a business it
  // could actually use is a business the assistant reached.
  it("stamps through the non-throwing permission check too", async () => {
    vi.mocked(getBusinessRoleForEmail).mockResolvedValue("owner");
    expect(
      await mcpBusinessRoleAllows({ ...AUTH, client: "claude" }, "biz-9", "view_dashboard")
    ).toBe(true);
    expect(recordMcpConnectorSeen).toHaveBeenCalledWith(AUTH.userId, "claude", "biz-9");
  });

  // Every business-scoped tool call in the product now runs through this
  // line. A bookkeeping write that started throwing must cost a badge, not
  // the connector.
  it("never lets a stamp failure break the tool call", async () => {
    vi.mocked(getBusinessRoleForEmail).mockResolvedValue("owner");
    vi.mocked(recordMcpConnectorSeen).mockRejectedValueOnce(new Error("status down"));
    await expect(
      requireMcpBusinessRole({ ...AUTH, client: "claude" }, "biz-1", "manage_aiflows")
    ).resolves.toBe("owner");
  });
});

describe("resolveMcpBusinessId", () => {
  it("returns an explicit business id untouched", async () => {
    expect(await resolveMcpBusinessId(AUTH, "biz-9")).toBe("biz-9");
    expect(listAccessibleBusinesses).not.toHaveBeenCalled();
  });

  it("returns the sole accessible business", async () => {
    vi.mocked(listAccessibleBusinesses).mockResolvedValue([
      { businessId: "biz-1", name: "One", tier: "starter", role: "owner", created_at: "2026-01-01" }
    ]);
    expect(await resolveMcpBusinessId(AUTH)).toBe("biz-1");
  });

  it("errors when the account has no businesses", async () => {
    vi.mocked(listAccessibleBusinesses).mockResolvedValue([]);
    await expect(resolveMcpBusinessId(AUTH)).rejects.toThrow(/no businesses/);
  });

  it("errors and points at list_businesses when multiple are accessible", async () => {
    vi.mocked(listAccessibleBusinesses).mockResolvedValue([
      { businessId: "biz-1", name: "One", tier: "starter", role: "owner", created_at: "2026-01-01" },
      { businessId: "biz-2", name: "Two", tier: "standard", role: "manager", created_at: "2026-01-02" }
    ]);
    await expect(resolveMcpBusinessId(AUTH)).rejects.toThrow(/list_businesses/);
  });

  it("does not treat the platform admin's omitted id as every business", async () => {
    process.env.ADMIN_EMAIL = AUTH.email;
    vi.mocked(listAccessibleBusinesses).mockResolvedValue([
      { businessId: "biz-1", name: "HQ", tier: "enterprise", role: "owner", created_at: "2026-01-01" }
    ]);
    const admin = { ...AUTH, client: "claude" as const };
    expect(await resolveMcpBusinessId(admin)).toBe("biz-1");
    expect(await resolveMcpBusinessId(admin, "biz-9")).toBe("biz-9");
    vi.mocked(listAccessibleBusinesses).mockResolvedValue([]);
    await expect(resolveMcpBusinessId(admin)).rejects.toThrow(/no businesses/);
  });
});

const ADMIN_AUTH = {
  userId: "admin-1",
  email: "admin@biz.com",
  client: "claude" as const,
  aal: "aal2" as const
};

describe("connector platform admin", () => {
  beforeEach(() => {
    process.env.ADMIN_EMAIL = "admin@biz.com";
    vi.mocked(getBusinessRoleForEmail).mockResolvedValue(null);
    businessLookup.current = { data: { id: "biz-1", name: "Other Co" }, error: null };
  });

  it("grants owner on a business the admin does not belong to, and audits it", async () => {
    // Case differs from ADMIN_EMAIL on purpose: the check is case-insensitive.
    const admin = { ...ADMIN_AUTH, email: "Admin@Biz.com" };
    await expect(requireMcpBusinessRole(admin, "biz-1", "manage_aiflows")).resolves.toBe("owner");
    expect(recordMcpConnectorSeen).not.toHaveBeenCalled();
    expect(logAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        adminEmail: "Admin@Biz.com",
        action: "mcp_cross_business",
        businessId: "biz-1",
        detail: expect.objectContaining({
          actorUserId: "admin-1",
          businessName: "Other Co",
          fleet: false,
          tool: "mcp"
        })
      })
    );
  });

  it("upgrades a staff seat to owner only for an action that seat cannot do", async () => {
    vi.mocked(getBusinessRoleForEmail).mockResolvedValue("staff");
    await expect(requireMcpBusinessRole(ADMIN_AUTH, "biz-1", "manage_aiflows")).resolves.toBe(
      "owner"
    );
    expect(logAdminAction).toHaveBeenCalled();
    expect(recordMcpConnectorSeen).not.toHaveBeenCalled();

    vi.mocked(logAdminAction).mockClear();
    vi.mocked(recordMcpConnectorSeen).mockClear();
    await expect(requireMcpBusinessRole(ADMIN_AUTH, "biz-1", "view_dashboard")).resolves.toBe(
      "staff"
    );
    expect(logAdminAction).not.toHaveBeenCalled();
    expect(recordMcpConnectorSeen).toHaveBeenCalledWith("admin-1", "claude", "biz-1");
  });

  it("refuses a missing business and a lookup error without granting", async () => {
    businessLookup.current = { data: null, error: null };
    await expect(requireMcpBusinessRole(ADMIN_AUTH, "biz-1", "view_dashboard")).rejects.toThrow(
      /Business not found/
    );
    expect(logAdminAction).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "mcp authorization refused",
      expect.objectContaining({ reason: "business_not_found" })
    );

    businessLookup.current = { data: null, error: { message: "db down" } };
    await expect(requireMcpBusinessRole(ADMIN_AUTH, "biz-1", "view_dashboard")).rejects.toThrow(
      /mcp admin business lookup: db down/
    );
    expect(logAdminAction).not.toHaveBeenCalled();
  });

  it("ignores a client-supplied isAdmin flag when the email is not ADMIN_EMAIL", async () => {
    process.env.ADMIN_EMAIL = "someone-else@example.com";
    const spoof = { ...ADMIN_AUTH, isAdmin: true, admin: true } as typeof ADMIN_AUTH;
    await expect(requireMcpBusinessRole(spoof, "biz-9", "view_dashboard")).rejects.toThrow(
      /don't have permission/
    );
    expect(logAdminAction).not.toHaveBeenCalled();
  });

  it("does not grant the admin email when this is not a connector session", async () => {
    await expect(requireMcpBusinessRole(AUTH, "biz-1", "view_dashboard")).rejects.toThrow(
      /don't have permission/
    );
    expect(logAdminAction).not.toHaveBeenCalled();
  });

  it("records a null business name when the row has none", async () => {
    businessLookup.current = { data: { id: "biz-1", name: null }, error: null };
    await expect(requireMcpBusinessRole(ADMIN_AUTH, "biz-1", "view_dashboard")).resolves.toBe(
      "owner"
    );
    expect(logAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({ businessName: null })
      })
    );
  });

  it("keeps an aal2 claim from a Supabase token and drops a junk one", async () => {
    getClaimsMock.mockResolvedValue({
      data: { claims: { ...VALID_CLAIMS, aal: "aal2" } },
      error: null
    });
    expect(await verifySupabaseAccessToken("jwt")).toEqual({ ...AUTH, aal: "aal2" });
    getClaimsMock.mockResolvedValue({
      data: { claims: { ...VALID_CLAIMS, aal: "admin" } },
      error: null
    });
    expect(await verifySupabaseAccessToken("jwt")).toEqual(AUTH);
  });

  it("refuses cross-business without MFA and still allows the admin's own business", async () => {
    vi.mocked(getBusinessRoleForEmail).mockImplementation(async (businessId: string) =>
      businessId === "home" ? "owner" : null
    );
    for (const aal of ["aal1", undefined] as const) {
      const auth = { ...ADMIN_AUTH, ...(aal ? { aal } : {}) };
      if (!aal) delete (auth as { aal?: string }).aal;
      vi.mocked(logAdminAction).mockClear();
      await expect(requireMcpBusinessRole(auth, "biz-1", "manage_aiflows")).rejects.toThrow(
        /don't have permission/
      );
      await expect(requireMcpBusinessRole(auth, "home", "manage_aiflows")).resolves.toBe("owner");
      expect(logAdminAction).not.toHaveBeenCalled();
    }
  });

  it("still grants when the audit write fails", async () => {
    vi.mocked(logAdminAction).mockRejectedValueOnce(new Error("log down"));
    await expect(requireMcpBusinessRole(ADMIN_AUTH, "biz-1", "manage_billing")).resolves.toBe(
      "owner"
    );
  });
});
