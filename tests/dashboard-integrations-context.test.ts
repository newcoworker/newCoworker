import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  redirect: vi.fn((to: string) => {
    throw new Error(`REDIRECT:${to}`);
  })
}));

vi.mock("@/lib/auth", () => ({ getAuthUser: vi.fn() }));

vi.mock("@/lib/dashboard/active-business", () => ({
  resolveActiveBusinessContext: vi.fn()
}));

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));

vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  listActiveWorkspaceOAuthConnections: vi.fn()
}));
vi.mock("@/lib/db/custom-integrations", () => ({ listCustomIntegrations: vi.fn() }));
vi.mock("@/lib/db/vagaro-connections", () => ({ getPublicVagaroConnection: vi.fn() }));
vi.mock("@/lib/db/acuity-connections", () => ({ getPublicAcuityConnection: vi.fn() }));
vi.mock("@/lib/db/cal-connections", () => ({ getPublicCalConnection: vi.fn() }));
vi.mock("@/lib/db/calendly-connections", () => ({ listPublicCalendlyConnections: vi.fn() }));
vi.mock("@/lib/setmore/db", () => ({ getSetmoreSettings: vi.fn() }));
vi.mock("@/lib/db/setmore-connections", () => ({ getPublicSetmoreConnection: vi.fn() }));
vi.mock("@/lib/db/caldav-connections", () => ({ getPublicCaldavConnection: vi.fn() }));
vi.mock("@/lib/db/meta-connections", () => ({
  getPublicMetaConnection: vi.fn(),
  listPublicMetaConnections: vi.fn()
}));
vi.mock("@/lib/db/whatsapp-connections", () => ({ getPublicWhatsAppConnection: vi.fn() }));
vi.mock("@/lib/db/zoom-connections", () => ({ getPublicZoomConnection: vi.fn() }));
vi.mock("@/lib/db/square-connections", () => ({ getPublicSquareConnection: vi.fn() }));
vi.mock("@/lib/db/slack-connections", () => ({ getPublicSlackConnection: vi.fn() }));
vi.mock("@/lib/db/coworker-connections", () => ({ getPublicCoworkerConnection: vi.fn() }));
vi.mock("@/lib/db/api-keys", () => ({ listApiKeys: vi.fn() }));
vi.mock("@/lib/db/webhook-subscriptions", () => ({ listWebhookSubscriptions: vi.fn() }));
vi.mock("@/lib/db/integration-connection-health", () => ({
  listIntegrationConnectionHealth: vi.fn(async () => [])
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
vi.mock("@/lib/mcp/connector-status", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mcp/connector-status")>()),
  getMcpConnectorStatusForBusiness: vi.fn()
}));

import {
  computeIntegrationStatuses,
  loadIntegrationsContext,
  type IntegrationsContext
} from "@/lib/dashboard/integrations-context";
import { redirect } from "next/navigation";
import { getAuthUser } from "@/lib/auth";
import { resolveActiveBusinessContext } from "@/lib/dashboard/active-business";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { listActiveWorkspaceOAuthConnections } from "@/lib/db/workspace-oauth-connections";
import { listCustomIntegrations } from "@/lib/db/custom-integrations";
import { getPublicVagaroConnection } from "@/lib/db/vagaro-connections";
import { getPublicAcuityConnection } from "@/lib/db/acuity-connections";
import { getPublicCalConnection } from "@/lib/db/cal-connections";
import { listPublicCalendlyConnections } from "@/lib/db/calendly-connections";
import { getSetmoreSettings } from "@/lib/setmore/db";
import { getPublicSetmoreConnection } from "@/lib/db/setmore-connections";
import { getPublicCaldavConnection } from "@/lib/db/caldav-connections";
import { getPublicMetaConnection, listPublicMetaConnections } from "@/lib/db/meta-connections";
import { getPublicWhatsAppConnection } from "@/lib/db/whatsapp-connections";
import { getPublicZoomConnection } from "@/lib/db/zoom-connections";
import { getPublicSquareConnection } from "@/lib/db/square-connections";
import { getPublicSlackConnection } from "@/lib/db/slack-connections";
import { getPublicCoworkerConnection } from "@/lib/db/coworker-connections";
import { listApiKeys } from "@/lib/db/api-keys";
import { listWebhookSubscriptions } from "@/lib/db/webhook-subscriptions";
import {
  getMcpConnectorStatusForBusiness,
  MCP_STALE_MS
} from "@/lib/mcp/connector-status";
import { listIntegrationConnectionHealth } from "@/lib/db/integration-connection-health";
import { logger } from "@/lib/logger";

const BIZ = "11111111-1111-4111-8111-111111111111";
const USER = { userId: "u1", email: "o@o.com", isAdmin: false };

function mockDb(rows: Array<{ id: string; tier?: string; enterprise_limits?: unknown }>) {
  const db = {
    from: vi.fn(),
    select: vi.fn(),
    in: vi.fn(),
    limit: vi.fn()
  };
  db.from.mockReturnValue(db);
  db.select.mockReturnValue(db);
  db.in.mockReturnValue(db);
  db.limit.mockResolvedValue({ data: rows });
  return db;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAuthUser).mockResolvedValue(USER as never);
  vi.mocked(resolveActiveBusinessContext).mockResolvedValue({
    businessId: BIZ,
    role: "owner",
    accessible: []
  } as never);
  vi.mocked(createSupabaseServiceClient).mockResolvedValue(mockDb([{ id: BIZ }]) as never);
  vi.mocked(listActiveWorkspaceOAuthConnections).mockResolvedValue([]);
  vi.mocked(listCustomIntegrations).mockResolvedValue([]);
  vi.mocked(getPublicVagaroConnection).mockResolvedValue(null);
  vi.mocked(getPublicAcuityConnection).mockResolvedValue(null);
  vi.mocked(getPublicCalConnection).mockResolvedValue(null);
  vi.mocked(listPublicCalendlyConnections).mockResolvedValue([]);
  vi.mocked(getSetmoreSettings).mockResolvedValue(null);
  vi.mocked(getPublicSetmoreConnection).mockResolvedValue(null);
  vi.mocked(getPublicCaldavConnection).mockResolvedValue(null);
  vi.mocked(getPublicMetaConnection).mockResolvedValue(null);
  vi.mocked(listPublicMetaConnections).mockResolvedValue([]);
  vi.mocked(getPublicZoomConnection).mockResolvedValue(null);
  vi.mocked(getPublicSquareConnection).mockResolvedValue(null);
  vi.mocked(getPublicSlackConnection).mockResolvedValue(null);
  vi.mocked(getPublicCoworkerConnection).mockResolvedValue(null);
  vi.mocked(listApiKeys).mockResolvedValue([]);
  vi.mocked(listWebhookSubscriptions).mockResolvedValue([]);
  vi.mocked(getMcpConnectorStatusForBusiness).mockResolvedValue(null);
});

describe("loadIntegrationsContext", () => {
  it("redirects unauthenticated users to login with the page as redirectTo", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null);
    await expect(loadIntegrationsContext("/dashboard/integrations/zoom")).rejects.toThrow(
      "REDIRECT:/login?redirectTo=%2Fdashboard%2Fintegrations%2Fzoom"
    );
    expect(redirect).toHaveBeenCalledWith(
      "/login?redirectTo=%2Fdashboard%2Fintegrations%2Fzoom"
    );
  });

  it("redirects users without an email to plain login", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ ...USER, email: null } as never);
    await expect(loadIntegrationsContext("/dashboard/integrations")).rejects.toThrow(
      "REDIRECT:/login"
    );
  });

  it("loads every connection for an owner with an active business", async () => {
    const ctx = await loadIntegrationsContext("/dashboard/integrations");
    expect(ctx.businessId).toBe(BIZ);
    expect(ctx.connectionHealth).toEqual([]);
    expect(listIntegrationConnectionHealth).toHaveBeenCalledWith(BIZ);
    expect(ctx.canManageApiKeys).toBe(true);
    // No tier on the row → conservative starter cap (1).
    expect(ctx.workspaceConnectionCap).toEqual({ used: 0, max: 1, atCap: false });
    expect(listActiveWorkspaceOAuthConnections).toHaveBeenCalledWith(BIZ);
    expect(listCustomIntegrations).toHaveBeenCalledWith(BIZ);
    expect(getPublicVagaroConnection).toHaveBeenCalledWith(BIZ);
    expect(getPublicSetmoreConnection).toHaveBeenCalledWith(BIZ);
    expect(ctx.setmoreConnection).toBeNull();
    expect(listPublicCalendlyConnections).toHaveBeenCalledWith(BIZ);
    expect(getPublicCaldavConnection).toHaveBeenCalledWith(BIZ);
    expect(getPublicMetaConnection).toHaveBeenCalledWith(BIZ);
    expect(getPublicZoomConnection).toHaveBeenCalledWith(BIZ);
    expect(getPublicSquareConnection).toHaveBeenCalledWith(BIZ);
    expect(getPublicSlackConnection).toHaveBeenCalledWith(BIZ);
    expect(getPublicCoworkerConnection).toHaveBeenCalledWith(BIZ, "telegram");
    // No tier on the row → Slack (Standard+) reads as not enabled.
    expect(ctx.slackEnabled).toBe(false);
    expect(listApiKeys).toHaveBeenCalledWith(BIZ);
    expect(listWebhookSubscriptions).toHaveBeenCalledWith(BIZ);
    // The BUSINESS and the client, never the signed-in user. Reading by user
    // is the bug this page shipped with: an admin using view-as saw their own
    // connector on every tenant's tile.
    expect(getMcpConnectorStatusForBusiness).toHaveBeenCalledWith(BIZ, "claude");
    expect(getMcpConnectorStatusForBusiness).not.toHaveBeenCalledWith(
      USER.userId,
      expect.anything()
    );
  });

  it("loads a status per MCP client (business-scoped) and tolerates a read failure", async () => {
    const status = {
      firstConnectedAt: "2026-07-18T00:00:00Z",
      lastSeenAt: "2026-07-19T00:00:00Z",
      userId: "someone-else"
    };
    // One connector connected and the other not is the normal state, so the
    // two reads have to be independent rather than one shared answer.
    vi.mocked(getMcpConnectorStatusForBusiness).mockImplementation(
      async (_businessId: string, client: string) => (client === "claude" ? status : null) as never
    );
    const ctx = await loadIntegrationsContext("/dashboard/integrations");
    expect(ctx.mcpConnectorStatuses).toEqual({ claude: status, chatgpt: null });
    expect(getMcpConnectorStatusForBusiness).toHaveBeenCalledWith(BIZ, "claude");
    expect(getMcpConnectorStatusForBusiness).toHaveBeenCalledWith(BIZ, "chatgpt");

    vi.mocked(getMcpConnectorStatusForBusiness).mockRejectedValue(new Error("status down"));
    const degraded = await loadIntegrationsContext("/dashboard/integrations");
    expect(degraded.mcpConnectorStatuses).toEqual({ claude: null, chatgpt: null });
  });

  /**
   * The reported bug, end to end: a signed-in login whose own assistant is
   * connected, viewing a business that has never been touched by one. Nothing
   * may be read on the user's behalf, so the tiles stay dark.
   */
  it("reads no connector status at all when there is no active business", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(mockDb([]) as never);
    const ctx = await loadIntegrationsContext("/dashboard/integrations");
    expect(getMcpConnectorStatusForBusiness).not.toHaveBeenCalled();
    expect(ctx.mcpConnectorStatuses).toEqual({ claude: null, chatgpt: null });
  });

  it("computes the workspace connection cap from tier, count, and enterprise override", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      mockDb([{ id: BIZ, tier: "standard" }]) as never
    );
    vi.mocked(listActiveWorkspaceOAuthConnections).mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => ({ id: `row-${i}` })) as never
    );
    const ctx = await loadIntegrationsContext("/dashboard/integrations");
    expect(ctx.workspaceConnectionCap).toEqual({ used: 10, max: 10, atCap: true });
    // Standard tier → the Slack integration is available.
    expect(ctx.slackEnabled).toBe(true);

    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      mockDb([
        { id: BIZ, tier: "enterprise", enterprise_limits: { workspaceConnectionsMax: 2 } }
      ]) as never
    );
    vi.mocked(listActiveWorkspaceOAuthConnections).mockResolvedValue([{ id: "a" }] as never);
    const ent = await loadIntegrationsContext("/dashboard/integrations");
    expect(ent.workspaceConnectionCap).toEqual({ used: 1, max: 2, atCap: false });
  });

  it("lists and counts only active workspace connections", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      mockDb([{ id: BIZ, tier: "standard" }]) as never
    );
    vi.mocked(listActiveWorkspaceOAuthConnections).mockResolvedValue([
      {
        id: "live",
        provider_config_key: "outlook",
        is_active: true,
        needs_reauth: false
      }
    ] as never);

    const ctx = await loadIntegrationsContext("/dashboard/integrations/microsoft");

    expect(listActiveWorkspaceOAuthConnections).toHaveBeenCalledWith(BIZ);
    expect(ctx.workspaceConnections.map((row) => row.id)).toEqual(["live"]);
    expect(ctx.workspaceConnectionCap).toEqual({ used: 1, max: 10, atCap: false });
    expect(computeIntegrationStatuses(ctx).microsoft).toEqual({
      state: "connected",
      label: "Connected"
    });
    expect(computeIntegrationStatuses(ctx).google.state).toBe("disconnected");
  });

  it("never loads API key metadata for a manager (no manage_billing)", async () => {
    vi.mocked(resolveActiveBusinessContext).mockResolvedValue({
      businessId: BIZ,
      role: "manager",
      accessible: []
    } as never);
    const ctx = await loadIntegrationsContext("/dashboard/integrations");
    expect(ctx.businessId).toBe(BIZ);
    expect(ctx.canManageApiKeys).toBe(false);
    expect(ctx.apiKeys).toEqual([]);
    expect(listApiKeys).not.toHaveBeenCalled();
  });

  it("loads every Meta connection and the business tier for the card", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(
      mockDb([{ id: BIZ, tier: "enterprise" }]) as never
    );
    const rows = [
      { id: "mc-1", page_name: "Page One" },
      { id: "mc-2", page_name: "Page Two" }
    ];
    vi.mocked(listPublicMetaConnections).mockResolvedValue(rows as never);
    const ctx = await loadIntegrationsContext("/dashboard/integrations/meta");
    expect(listPublicMetaConnections).toHaveBeenCalledWith(BIZ);
    expect(ctx.metaConnections).toEqual(rows);
    expect(ctx.metaTier).toBe("enterprise");
  });

  it("keeps the integrations page up when connection health cannot be read", async () => {
    vi.mocked(listIntegrationConnectionHealth).mockRejectedValueOnce(new Error("health down"));
    const ctx = await loadIntegrationsContext("/dashboard/integrations");
    expect(ctx.connectionHealth).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      "integrations: connection health read failed",
      expect.objectContaining({ businessId: BIZ })
    );
  });

  it("returns an empty context when the login can manage no business", async () => {
    vi.mocked(resolveActiveBusinessContext).mockResolvedValue({
      businessId: BIZ,
      role: "staff", // staff lacks manage_settings
      accessible: []
    } as never);
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(mockDb([]) as never);
    const ctx = await loadIntegrationsContext("/dashboard/integrations");
    expect(ctx.businessId).toBeNull();
    expect(ctx.workspaceConnections).toEqual([]);
    expect(ctx.customIntegrations).toEqual([]);
    expect(ctx.vagaroConnection).toBeNull();
    expect(ctx.calendlyConnections).toEqual([]);
    expect(ctx.caldavConnection).toBeNull();
    expect(ctx.metaConnection).toBeNull();
    expect(ctx.metaConnections).toEqual([]);
    expect(ctx.metaTier).toBeNull();
    expect(ctx.whatsappConnection).toBeNull();
    expect(ctx.zoomConnection).toBeNull();
    expect(ctx.slackConnection).toBeNull();
    expect(ctx.apiKeys).toEqual([]);
    expect(ctx.activeHooks).toEqual([]);
    expect(listActiveWorkspaceOAuthConnections).not.toHaveBeenCalled();
  });

  it("treats a missing role as no active business", async () => {
    vi.mocked(resolveActiveBusinessContext).mockResolvedValue({
      businessId: null,
      role: null,
      accessible: []
    } as never);
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(mockDb([]) as never);
    const ctx = await loadIntegrationsContext("/dashboard/integrations");
    expect(ctx.businessId).toBeNull();
    expect(ctx.canManageApiKeys).toBe(false);
  });
});

describe("computeIntegrationStatuses", () => {
  function baseCtx(overrides: Partial<IntegrationsContext> = {}): IntegrationsContext {
    return {
      businessId: BIZ,
      canManageApiKeys: true,
      workspaceConnections: [],
      customIntegrations: [],
      vagaroConnection: null,
      calendlyConnections: [],
      caldavConnection: null,
      metaConnection: null,
      metaConnections: [],
      whatsappConnection: null,
      zoomConnection: null,
      apiKeys: [],
      activeHooks: [],
      mcpConnectorStatuses: { claude: null, chatgpt: null },
      ...overrides
    } as IntegrationsContext;
  }

  it("distinguishes a live Slack connection from an uninstalled one", () => {
    const connected = computeIntegrationStatuses(
      baseCtx({ slackConnection: { is_active: true, has_bot_token: true } as never })
    );
    expect(connected.slack).toEqual({ state: "connected", label: "Connected" });

    const uninstalled = computeIntegrationStatuses(
      baseCtx({ slackConnection: { is_active: false, has_bot_token: false } as never })
    );
    expect(uninstalled.slack).toEqual({ state: "attention", label: "Needs reconnect" });

    const wipedToken = computeIntegrationStatuses(
      baseCtx({ slackConnection: { is_active: true, has_bot_token: false } as never })
    );
    expect(wipedToken.slack.state).toBe("attention");
  });

  it("surfaces provider outage and missing permission without hiding a dead grant", () => {
    const degraded = computeIntegrationStatuses(
      baseCtx({
        zoomConnection: { id: "z1", is_active: true, needs_reauth: false } as never, // pragma: allowlist secret
        calendlyConnections: [{ id: "c1", is_active: true, needs_reauth: false }] as never, // pragma: allowlist secret
        workspaceConnections: [{ id: "g1", provider_config_key: "google" }] as never,
        connectionHealth: [
          { provider: "zoom", connection_id: "z1", status: "degraded" },
          { provider: "calendly", connection_id: "c1", status: "missing_scope" },
          { provider: "google", connection_id: "g1", status: "degraded" },
          { provider: "google", connection_id: "other", status: "needs_reauth" }
        ] as never
      })
    );
    expect(degraded.zoom).toEqual({ state: "attention", label: "Provider outage" });
    expect(degraded.calendly).toEqual({ state: "attention", label: "Missing permission" });
    expect(degraded.google).toEqual({ state: "attention", label: "Provider outage" });

    const deadGrant = computeIntegrationStatuses(
      baseCtx({
        zoomConnection: { id: "z1", is_active: true, needs_reauth: true } as never, // pragma: allowlist secret
        connectionHealth: [{ provider: "zoom", connection_id: "z1", status: "degraded" }] as never
      })
    );
    expect(deadGrant.zoom).toEqual({ state: "attention", label: "Needs reconnect" });
  });

  it("reports everything disconnected on an empty context", () => {
    const s = computeIntegrationStatuses(baseCtx());
    expect(s.google).toEqual({ state: "disconnected", label: "Not connected" });
    expect(s.microsoft).toEqual({ state: "disconnected", label: "Not connected" });
    expect(s).not.toHaveProperty("workspace");
    expect(s.vagaro.state).toBe("disconnected");
    expect(s.calendly.state).toBe("disconnected");
    expect(s.caldav.state).toBe("disconnected");
    expect(s.meta.state).toBe("disconnected");
    expect(s.whatsapp.state).toBe("disconnected");
    expect(s.zoom.state).toBe("disconnected");
    expect(s.square.state).toBe("disconnected");
    expect(s.slack.state).toBe("disconnected");
    expect(s.custom).toEqual({ state: "disconnected", label: "None yet" });
    expect(s["zapier-api"]).toEqual({ state: "disconnected", label: "No keys" });
    expect(s.claude).toEqual({ state: "disconnected", label: "Available" });
  });

  it("leaves a long-tail key off both workspace tiles", () => {
    // OneDrive and the rest of the Nango long tail used to have their own
    // tile. That tile is gone. Those keys must not light up Google or
    // Microsoft 365, which would claim a mailbox the tenant does not have.
    const one = computeIntegrationStatuses(
      baseCtx({
        workspaceConnections: [{ id: "a", provider_config_key: "onedrive" }] as never
      })
    );
    expect(one).not.toHaveProperty("workspace");
    expect(one.google.state).toBe("disconnected");
    expect(one.microsoft.state).toBe("disconnected");
  });

  it("counts a nango-transport Outlook row on the Microsoft 365 tile", () => {
    // provider key `outlook` is Microsoft on either transport. A leftover
    // nango row stays visible here so the owner can Remove it. It is not a
    // working mailbox.
    const s = computeIntegrationStatuses(
      baseCtx({
        workspaceConnections: [
          {
            id: "cbf9816a-0000-4000-8000-000000000001",
            provider_config_key: "outlook",
            transport: "nango"
          }
        ] as never
      })
    );
    expect(s.microsoft).toEqual({ state: "connected", label: "Connected" });
    expect(s.google.state).toBe("disconnected");
    expect(s).not.toHaveProperty("workspace");
  });

  it("counts each workspace tile from only the rows it shows", () => {
    // One table, one plan cap, two tiles. Counting the whole table per tile
    // would light both up the moment a tenant connected either of them.
    const s = computeIntegrationStatuses(
      baseCtx({
        workspaceConnections: [
          { id: "g1", provider_config_key: "google" },
          { id: "g2", provider_config_key: "google-mail" },
          { id: "m1", provider_config_key: "outlook" },
          { id: "o1", provider_config_key: "onedrive" }
        ] as never
      })
    );
    expect(s.google).toEqual({ state: "connected", label: "2 connected" });
    expect(s.microsoft).toEqual({ state: "connected", label: "Connected" });
    expect(s).not.toHaveProperty("workspace");
  });

  it("leaves Microsoft disconnected when only Google is connected", () => {
    const s = computeIntegrationStatuses(
      baseCtx({
        workspaceConnections: [{ id: "g1", provider_config_key: "google" }] as never
      })
    );
    expect(s.google).toEqual({ state: "connected", label: "Connected" });
    expect(s.microsoft.state).toBe("disconnected");
    expect(s).not.toHaveProperty("workspace");
  });

  it("shows a legacy outlook-calendar row on the Microsoft tile", () => {
    const s = computeIntegrationStatuses(
      baseCtx({
        workspaceConnections: [
          { id: "m1", provider_config_key: "outlook-calendar" }
        ] as never
      })
    );
    expect(s.microsoft).toEqual({ state: "connected", label: "Connected" });
    expect(s.google.state).toBe("disconnected");
  });

  it("marks direct calendar connections connected when a row exists", () => {
    const s = computeIntegrationStatuses(
      baseCtx({
        vagaroConnection: { id: "v" } as never,
        acuityConnection: { id: "a" } as never,
        calConnection: { id: "cal", is_active: true } as never,
        calendlyConnections: [{ id: "c" }, { id: "c2" }] as never,
        caldavConnection: { id: "d" } as never
      })
    );
    expect(s.vagaro).toEqual({ state: "connected", label: "Connected" });
    expect(s.acuity).toEqual({ state: "connected", label: "Connected" });
    expect(s.cal).toEqual({ state: "connected", label: "Connected" });
    expect(s.calendly).toEqual({ state: "connected", label: "2 accounts connected" });
    expect(s.caldav).toEqual({ state: "connected", label: "Connected" });

    // A single Calendly account keeps the plain label.
    const single = computeIntegrationStatuses(
      baseCtx({ calendlyConnections: [{ id: "c" }] as never })
    );
    expect(single.calendly).toEqual({ state: "connected", label: "Connected" });

    const broken = computeIntegrationStatuses(
      baseCtx({
        calendlyConnections: [
          { id: "james", needs_reauth: true },
          { id: "liz", needs_reauth: false }
        ] as never
      })
    );
    expect(broken.calendly).toEqual({ state: "attention", label: "Needs reconnect" });
  });

  it("lights Setmore only after a booking URL, a feed, or a webhook delivery", () => {
    expect(computeIntegrationStatuses(baseCtx()).setmore.state).toBe("disconnected");
    const url = computeIntegrationStatuses(
      baseCtx({
        setmoreSettings: {
          booking_page_url: "https://setmore.com/book",
          ical_feed_url: null,
          last_webhook_at: null
        } as never
      })
    );
    expect(url.setmore).toEqual({ state: "connected", label: "Connected" });
    const secretOnly = computeIntegrationStatuses(
      baseCtx({
        setmoreSettings: {
          booking_page_url: null,
          ical_feed_url: "  ",
          last_webhook_at: null
        } as never
      })
    );
    expect(secretOnly.setmore.state).toBe("disconnected");

    const pro = computeIntegrationStatuses(
      baseCtx({
        setmoreConnection: { is_active: true, has_refresh_token: true } as never
      })
    );
    expect(pro.setmore).toEqual({ state: "connected", label: "Connected" });

    const inactive = computeIntegrationStatuses(
      baseCtx({
        setmoreConnection: { is_active: false, has_refresh_token: true } as never
      })
    );
    expect(inactive.setmore.state).toBe("disconnected");

    const noToken = computeIntegrationStatuses(
      baseCtx({
        setmoreConnection: { is_active: true, has_refresh_token: false } as never
      })
    );
    expect(noToken.setmore.state).toBe("disconnected");
  });

  it("loads the Setmore Pro row for the business", async () => {
    vi.mocked(getPublicSetmoreConnection).mockResolvedValue({
      is_active: true,
      has_refresh_token: true
    } as never);
    const ctx = await loadIntegrationsContext("/dashboard/integrations");
    expect(getPublicSetmoreConnection).toHaveBeenCalledWith(BIZ);
    expect(ctx.setmoreConnection).toMatchObject({ has_refresh_token: true });
  });

  it("flags needs_reauth on Zoom, Vagaro, Acuity, WhatsApp, Slack, Meta, and Google without touching a healthy sibling", () => {
    const s = computeIntegrationStatuses(
      baseCtx({
        zoomConnection: { is_active: true, needs_reauth: true } as never,
        vagaroConnection: { id: "v", needs_reauth: true } as never,
        acuityConnection: { id: "a", needs_reauth: false } as never,
        calConnection: { id: "cal", is_active: true, needs_reauth: true } as never,
        caldavConnection: { id: "d", needs_reauth: true } as never,
        whatsappConnection: { is_active: true, needs_reauth: true } as never,
        slackConnection: { is_active: true, has_bot_token: true, needs_reauth: true } as never,
        metaConnections: [{ status: "active", needs_reauth: true }] as never,
        workspaceConnections: [
          { id: "g-dead", provider_config_key: "google", needs_reauth: true },
          { id: "g-ok", provider_config_key: "google", needs_reauth: false },
          { id: "m1", provider_config_key: "outlook", needs_reauth: false }
        ] as never
      })
    );
    expect(s.zoom).toEqual({ state: "attention", label: "Needs reconnect" });
    expect(s.vagaro).toEqual({ state: "attention", label: "Needs reconnect" });
    expect(s.acuity).toEqual({ state: "connected", label: "Connected" });
    expect(s.cal).toEqual({ state: "attention", label: "Needs reconnect" });
    expect(s.caldav).toEqual({ state: "attention", label: "Needs reconnect" });
    expect(s.whatsapp).toEqual({ state: "attention", label: "Needs reconnect" });
    expect(s.slack).toEqual({ state: "attention", label: "Needs reconnect" });
    expect(s.meta).toEqual({ state: "attention", label: "Needs reconnect" });
    expect(s.google).toEqual({ state: "attention", label: "Needs reconnect" });
    expect(s.microsoft).toEqual({ state: "connected", label: "Connected" });
  });

  it("distinguishes active vs pending Meta connections", () => {
    const active = computeIntegrationStatuses(
      baseCtx({ metaConnections: [{ status: "active" }] as never })
    );
    expect(active.meta).toEqual({ state: "connected", label: "Connected" });

    const pending = computeIntegrationStatuses(
      baseCtx({ metaConnections: [{ status: "pending" }] as never })
    );
    expect(pending.meta).toEqual({ state: "attention", label: "Almost there" });
  });

  it("flags a second Page needing reconnect even when the first is healthy (PR 6)", () => {
    const statuses = computeIntegrationStatuses(
      baseCtx({
        metaConnections: [
          { status: "active", needs_reauth: false, needs_reconnect: false },
          { status: "active", needs_reauth: true, needs_reconnect: false }
        ] as never
      })
    );
    expect(statuses.meta).toEqual({ state: "attention", label: "Needs reconnect" });
  });

  it("counts every healthy Page in the Meta tile label (PR 6)", () => {
    const statuses = computeIntegrationStatuses(
      baseCtx({
        metaConnections: [
          { status: "active", needs_reauth: false, needs_reconnect: false },
          { status: "active", needs_reauth: false, needs_reconnect: false }
        ] as never
      })
    );
    expect(statuses.meta).toEqual({ state: "connected", label: "2 Pages connected" });
  });

  it("stays Connected when a second Page is pending (PR 6 fix round 1)", () => {
    const statuses = computeIntegrationStatuses(
      baseCtx({
        metaConnections: [
          { status: "active", is_active: true, needs_reauth: false, needs_reconnect: false },
          { status: "pending", is_active: true, needs_reauth: false, needs_reconnect: false }
        ] as never
      })
    );
    expect(statuses.meta).toEqual({ state: "connected", label: "Connected · 1 Page pending" });
  });

  it("does not count a soft-paused Page as connected (PR 6 fix round 1)", () => {
    const statuses = computeIntegrationStatuses(
      baseCtx({
        metaConnections: [
          { status: "active", is_active: true, needs_reauth: false, needs_reconnect: false },
          { status: "active", is_active: false, needs_reauth: false, needs_reconnect: false }
        ] as never
      })
    );
    expect(statuses.meta).toEqual({ state: "connected", label: "Connected" });
  });

  it("does not call an all-paused Meta connection connected (PR 6 fix round 1)", () => {
    const statuses = computeIntegrationStatuses(
      baseCtx({
        metaConnections: [
          { status: "active", is_active: false, needs_reauth: false, needs_reconnect: false }
        ] as never
      })
    );
    expect(statuses.meta).toEqual({ state: "attention", label: "Almost there" });
  });

  it("counts only healthy Pages and surfaces pending Pages (PR 6 fix round 1)", () => {
    const statuses = computeIntegrationStatuses(
      baseCtx({
        metaConnections: [
          { status: "active", is_active: true, needs_reauth: false, needs_reconnect: false },
          { status: "active", is_active: true, needs_reauth: false, needs_reconnect: false },
          { status: "pending", is_active: true, needs_reauth: false, needs_reconnect: false },
          { status: "pending", is_active: true, needs_reauth: false, needs_reconnect: false }
        ] as never
      })
    );
    expect(statuses.meta).toEqual({
      state: "connected",
      label: "2 Pages connected · 2 Pages pending"
    });
  });

  it("distinguishes active vs paused WhatsApp connections", () => {
    const active = computeIntegrationStatuses(
      baseCtx({ whatsappConnection: { is_active: true } as never })
    );
    expect(active.whatsapp).toEqual({ state: "connected", label: "Connected" });

    const paused = computeIntegrationStatuses(
      baseCtx({ whatsappConnection: { is_active: false } as never })
    );
    expect(paused.whatsapp).toEqual({ state: "attention", label: "Paused" });
  });

  it("treats a disconnected Cal.com row as not connected", () => {
    const paused = computeIntegrationStatuses(
      baseCtx({ calConnection: { id: "cal", is_active: false } as never })
    );
    expect(paused.cal).toEqual({ state: "disconnected", label: "Not connected" });
  });

  it("flags a revoked Zoom grant as needing reconnect", () => {
    const active = computeIntegrationStatuses(
      baseCtx({ zoomConnection: { is_active: true } as never })
    );
    expect(active.zoom).toEqual({ state: "connected", label: "Connected" });

    const revoked = computeIntegrationStatuses(
      baseCtx({ zoomConnection: { is_active: false } as never })
    );
    expect(revoked.zoom).toEqual({ state: "attention", label: "Needs reconnect" });
  });

  it("flags a Square grant the same way", () => {
    const active = computeIntegrationStatuses(
      baseCtx({ squareConnection: { is_active: true, needs_reauth: false } as never })
    );
    expect(active.square).toEqual({ state: "connected", label: "Connected" });
    const revoked = computeIntegrationStatuses(
      baseCtx({ squareConnection: { is_active: true, needs_reauth: true } as never })
    );
    expect(revoked.square).toEqual({ state: "attention", label: "Needs reconnect" });
  });

  it("counts custom integrations and API keys", () => {
    const s = computeIntegrationStatuses(
      baseCtx({
        customIntegrations: [{ id: "1" }, { id: "2" }] as never,
        apiKeys: [{ id: "k1" }] as never
      })
    );
    expect(s.custom).toEqual({ state: "connected", label: "2 connected" });
    expect(s["zapier-api"]).toEqual({ state: "connected", label: "1 key" });

    const many = computeIntegrationStatuses(
      baseCtx({ apiKeys: [{ id: "k1" }, { id: "k2" }] as never })
    );
    expect(many["zapier-api"]).toEqual({ state: "connected", label: "2 keys" });
  });

  it("marks each connector connected independently, once that client has made a call", () => {
    const stamp = {
      firstConnectedAt: "2026-07-18T00:00:00Z",
      lastSeenAt: new Date().toISOString(),
      userId: "u1"
    };
    const connected = computeIntegrationStatuses(
      baseCtx({ mcpConnectorStatuses: { claude: stamp, chatgpt: null } })
    );
    // The whole point of keying the table on (user, client, business): one
    // assistant's traffic must not light the other one's tile.
    expect(connected.chatgpt).toEqual({ state: "disconnected", label: "Available" });
    expect(connected.claude).toEqual({ state: "connected", label: "Connected" });

    // And the mirror image, so neither tile is wired to the other's status.
    const swapped = computeIntegrationStatuses(
      baseCtx({ mcpConnectorStatuses: { claude: null, chatgpt: stamp } })
    );
    expect(swapped.chatgpt).toEqual({ state: "connected", label: "Connected" });
    expect(swapped.claude).toEqual({ state: "disconnected", label: "Available" });
  });

  /**
   * Nothing tells us a connector was removed inside Claude or ChatGPT, so a
   * long silence is the only signal there is. Without this the badge stayed
   * green forever, including for connectors that had been deleted.
   */
  it("drops a long-silent connector out of Connected", () => {
    const quiet = {
      firstConnectedAt: "2026-01-01T00:00:00Z",
      lastSeenAt: new Date(Date.now() - MCP_STALE_MS - 1000).toISOString(),
      userId: "u1"
    };
    const s = computeIntegrationStatuses(
      baseCtx({ mcpConnectorStatuses: { claude: quiet, chatgpt: null } })
    );
    expect(s.claude).toEqual({ state: "attention", label: "Gone quiet" });
  });
});

describe("the Telegram tile", () => {
  it.each([
    ["disconnected", null, "Not connected"],
    ["connected", { is_active: true }, null],
    ["paused", { is_active: false }, "Paused"]
  ])("reports %s", async (_label, row, label) => {
    vi.mocked(getPublicCoworkerConnection).mockResolvedValue(row as never);
    const ctx = await loadIntegrationsContext("/dashboard/integrations");
    const status = computeIntegrationStatuses(ctx).telegram;
    if (label) expect(status.label).toBe(label);
    else expect(status.state).toBe("connected");
  });
});

describe("the Microsoft Teams tile", () => {
  it.each([
    ["disconnected", null, "Not connected"],
    ["paused", { is_active: false, alert_target_id: "19:x" }, "Paused"],
    // The state no other channel has: installed, but nobody has messaged
    // the bot, so there is no conversation to deliver an alert into.
    ["awaiting a first message", { is_active: true, alert_target_id: null }, "Message your bot once"],
    ["fully connected", { is_active: true, alert_target_id: "19:x" }, null]
  ])("reports %s", async (_label, row, label) => {
    vi.mocked(getPublicCoworkerConnection).mockImplementation(async (_biz, channel) =>
      channel === "teams" ? (row as never) : null
    );
    const ctx = await loadIntegrationsContext("/dashboard/integrations");
    const status = computeIntegrationStatuses(ctx).teams;
    if (label) expect(status.label).toBe(label);
    else expect(status.state).toBe("connected");
  });
});
