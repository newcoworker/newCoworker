/**
 * Shared server-side loader for /dashboard/integrations and its
 * per-integration detail pages (/dashboard/integrations/[slug]).
 *
 * Resolves auth + the active business (manage_settings gate), then loads
 * the connection state for every integration in one place so the hub grid
 * can show per-tile status and each detail page gets the exact props its
 * card component needs, without duplicating the resolution logic.
 */

import { redirect } from "next/navigation";
import { getAuthUser } from "@/lib/auth";
import { can } from "@/lib/authz/policy";
import { resolveActiveBusinessContext } from "@/lib/dashboard/active-business";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { listActiveWorkspaceOAuthConnections } from "@/lib/db/workspace-oauth-connections";
import {
  workspaceConnectionCapState,
  type WorkspaceConnectionCapState
} from "@/lib/workspace/connection-cap";
import { listCustomIntegrations } from "@/lib/db/custom-integrations";
import { getPublicVagaroConnection } from "@/lib/db/vagaro-connections";
import { getPublicAcuityConnection } from "@/lib/db/acuity-connections";
import { getPublicCalConnection } from "@/lib/db/cal-connections";
import { listPublicCalendlyConnections } from "@/lib/db/calendly-connections";
import { getSetmoreSettings, type SetmoreSettingsRow } from "@/lib/setmore/db";
import { setmoreSettingsActive } from "@/lib/setmore/link";
import { getPublicSetmoreConnection, type PublicSetmoreConnection } from "@/lib/db/setmore-connections";
import { getPublicCaldavConnection } from "@/lib/db/caldav-connections";
import { getPublicMetaConnection, listPublicMetaConnections } from "@/lib/db/meta-connections";
import { getPublicWhatsAppConnection } from "@/lib/db/whatsapp-connections";
import { getPublicZoomConnection } from "@/lib/db/zoom-connections";
import { getPublicSquareConnection } from "@/lib/db/square-connections";
import { getPublicSlackConnection } from "@/lib/db/slack-connections";
import { slackAllowedForTier } from "@/lib/slack/tier-gate";
import { coworkerChannelAllowedForTier } from "@/lib/coworker-channels/tier-gate";
import { getPublicCoworkerConnection } from "@/lib/db/coworker-connections";
import { listApiKeys } from "@/lib/db/api-keys";
import { listWebhookSubscriptions } from "@/lib/db/webhook-subscriptions";
import { webhooksAllowedForTier } from "@/lib/plans/webhooks";
import {
  getMcpConnectorStatusForBusiness,
  isMcpConnectorStale,
  type McpConnectorStatus
} from "@/lib/mcp/connector-status";
import { groupByWorkspaceFamily } from "@/lib/integrations/workspace-families";
import type { IntegrationSlug, IntegrationStatus } from "@/lib/integrations/registry";
import { listIntegrationConnectionHealth } from "@/lib/db/integration-connection-health";
import type { IntegrationConnectionHealthRow } from "@/lib/db/integration-connection-health";
import {
  healthStatusesFor,
  overlayIntegrationStatus
} from "@/lib/connections/health";
import { logger } from "@/lib/logger";

export type IntegrationsContext = {
  businessId: string | null;
  /** API keys are a manage_billing (owner) capability. */
  canManageApiKeys: boolean;
  /** False on starter: Zapier/API webhooks are a Standard-tier perk. */
  webhooksEnabled: boolean;
  workspaceConnections: Awaited<ReturnType<typeof listActiveWorkspaceOAuthConnections>>;
  /** Tier cap on workspace connections (max null = unlimited). */
  workspaceConnectionCap: WorkspaceConnectionCapState;
  customIntegrations: Awaited<ReturnType<typeof listCustomIntegrations>>;
  vagaroConnection: Awaited<ReturnType<typeof getPublicVagaroConnection>>;
  acuityConnection: Awaited<ReturnType<typeof getPublicAcuityConnection>>;
  calConnection: Awaited<ReturnType<typeof getPublicCalConnection>>;
  /** ALL direct Calendly connections, oldest (primary) first. */
  calendlyConnections: Awaited<ReturnType<typeof listPublicCalendlyConnections>>;
  /** Null until the owner opens Setmore. A secret-only row stays disconnected. */
  setmoreSettings: SetmoreSettingsRow | null;
  setmoreConnection: PublicSetmoreConnection | null;
  caldavConnection: Awaited<ReturnType<typeof getPublicCaldavConnection>>;
  metaConnection: Awaited<ReturnType<typeof getPublicMetaConnection>>;
  /** Every Meta connection row, oldest first, for the multi-Page card. */
  metaConnections: Awaited<ReturnType<typeof listPublicMetaConnections>>;
  /** The business's plan tier, which gates add-another and downgrade copy. */
  metaTier: string | null;
  whatsappConnection: Awaited<ReturnType<typeof getPublicWhatsAppConnection>>;
  zoomConnection: Awaited<ReturnType<typeof getPublicZoomConnection>>;
  squareConnection: Awaited<ReturnType<typeof getPublicSquareConnection>>;
  /**
   * Owner opt-in for Google Meet links on bookings. Not a connection: Meet
   * rides the Google Calendar grant this tenant already has, so the Google
   * tile renders this as a switch rather than a Connect button.
   */
  googleMeetEnabled: boolean;
  slackConnection: Awaited<ReturnType<typeof getPublicSlackConnection>>;
  telegramConnection: Awaited<ReturnType<typeof getPublicCoworkerConnection>>;
  teamsConnection: Awaited<ReturnType<typeof getPublicCoworkerConnection>>;
  googleChatConnection: Awaited<ReturnType<typeof getPublicCoworkerConnection>>;
  /** False on starter: the Slack integration is a Standard-tier perk. */
  slackEnabled: boolean;
  telegramEnabled: boolean;
  teamsEnabled: boolean;
  googleChatEnabled: boolean;
  apiKeys: Awaited<ReturnType<typeof listApiKeys>>;
  activeHooks: Awaited<ReturnType<typeof listWebhookSubscriptions>>;
  /**
   * THIS BUSINESS's connector status per assistant, from whichever login used
   * it last. Null = no assistant has ever acted on this business, or the
   * best-effort read failed.
   *
   * Business-scoped on purpose. Keying it on the signed-in login meant an
   * admin using view-as saw their own connector painted onto every tenant's
   * tile, and a teammate's real connection showed for nobody but them.
   */
  mcpConnectorStatuses: Record<"claude" | "chatgpt", McpConnectorStatus | null>;
  /** Zoom, Calendly, and Google health rows. Empty when the read fails. */
  connectionHealth: IntegrationConnectionHealthRow[];
};

/**
 * Redirects to /login when unauthenticated (`redirectTo` = the page being
 * loaded, so the user lands back where they started).
 */
export async function loadIntegrationsContext(
  redirectTo: string
): Promise<IntegrationsContext> {
  const user = await getAuthUser();
  if (!user) redirect(`/login?redirectTo=${encodeURIComponent(redirectTo)}`);
  if (!user.email) redirect("/login");

  const db = await createSupabaseServiceClient();
  const ctx = await resolveActiveBusinessContext(user, db);
  const activeBusinessId =
    ctx.businessId && ctx.role && can(ctx.role, "manage_settings") ? ctx.businessId : null;
  // API keys are a manage_billing (owner) capability: the key routes refuse
  // managers, so don't server-render key metadata into their HTML either.
  const canManageApiKeys = !!ctx.role && can(ctx.role, "manage_billing");
  const { data: businesses } = await db
    .from("businesses")
    .select("id, tier, enterprise_limits, google_meet_enabled")
    .in("id", activeBusinessId ? [activeBusinessId] : [])
    .limit(1);

  const businessRow = (businesses?.[0] ?? null) as {
    id: string;
    tier?: string | null;
    enterprise_limits?: unknown;
    google_meet_enabled?: boolean | null;
  } | null;
  const businessId = businessRow?.id ?? null;

  const workspaceConnections = businessId
    ? await listActiveWorkspaceOAuthConnections(businessId)
    : [];

  return {
    businessId,
    canManageApiKeys,
    webhooksEnabled: webhooksAllowedForTier(businessRow?.tier),
    workspaceConnections,
    workspaceConnectionCap: workspaceConnectionCapState(
      businessRow?.tier,
      workspaceConnections.length,
      businessRow?.enterprise_limits ?? undefined
    ),
    customIntegrations: businessId ? await listCustomIntegrations(businessId) : [],
    vagaroConnection: businessId ? await getPublicVagaroConnection(businessId) : null,
    acuityConnection: businessId ? await getPublicAcuityConnection(businessId) : null,
    calConnection: businessId ? await getPublicCalConnection(businessId) : null,
    calendlyConnections: businessId ? await listPublicCalendlyConnections(businessId) : [],
    setmoreSettings: businessId ? await getSetmoreSettings(businessId) : null,
    setmoreConnection: businessId ? await getPublicSetmoreConnection(businessId) : null,
    caldavConnection: businessId ? await getPublicCaldavConnection(businessId) : null,
    metaConnection: businessId ? await getPublicMetaConnection(businessId) : null,
    metaConnections: businessId ? await listPublicMetaConnections(businessId) : [],
    metaTier: businessRow?.tier ?? null,
    whatsappConnection: businessId ? await getPublicWhatsAppConnection(businessId) : null,
    zoomConnection: businessId ? await getPublicZoomConnection(businessId) : null,
    squareConnection: businessId ? await getPublicSquareConnection(businessId) : null,
    googleMeetEnabled: businessRow?.google_meet_enabled === true,
    slackConnection: businessId ? await getPublicSlackConnection(businessId) : null,
    telegramConnection: businessId
      ? await getPublicCoworkerConnection(businessId, "telegram")
      : null,
    teamsConnection: businessId ? await getPublicCoworkerConnection(businessId, "teams") : null,
    googleChatConnection: businessId
      ? await getPublicCoworkerConnection(businessId, "google_chat")
      : null,
    slackEnabled: slackAllowedForTier(businessRow?.tier),
    telegramEnabled: coworkerChannelAllowedForTier(businessRow?.tier),
    teamsEnabled: coworkerChannelAllowedForTier(businessRow?.tier),
    googleChatEnabled: coworkerChannelAllowedForTier(businessRow?.tier),
    // Never load key metadata for non-owners: the key routes refuse
    // managers, so don't server-render it into their HTML either.
    apiKeys: businessId && canManageApiKeys ? await listApiKeys(businessId) : [],
    activeHooks: businessId ? await listWebhookSubscriptions(businessId) : [],
    // One read per client, for the ACTIVE BUSINESS. Best-effort: a status-read
    // failure must not take the page down, the card just falls back to the
    // instructions-only state.
    mcpConnectorStatuses: {
      claude: businessId
        ? await getMcpConnectorStatusForBusiness(businessId, "claude").catch(() => null)
        : null,
      chatgpt: businessId
        ? await getMcpConnectorStatusForBusiness(businessId, "chatgpt").catch(() => null)
        : null
    },
    connectionHealth: businessId
      ? await listIntegrationConnectionHealth(businessId).catch((err) => {
          logger.warn("integrations: connection health read failed", {
            businessId,
            error: String(err)
          });
          return [];
        })
      : []
  };
}

/** Per-tile display status for the hub grid, computed from loaded state. */
function calendlyTileStatus(
  connections: IntegrationsContext["calendlyConnections"]
): IntegrationStatus {
  const disconnected: IntegrationStatus = { state: "disconnected", label: "Not connected" };
  if (connections.length === 0) return disconnected;
  if (connections.some((c) => c.needs_reauth)) {
    return { state: "attention", label: "Needs reconnect" };
  }
  return {
    state: "connected",
    label: connections.length === 1 ? "Connected" : `${connections.length} accounts connected`
  };
}

/** Meta tile status over EVERY connection (PR 6), mirroring calendlyTileStatus. */
function metaTileStatus(
  connections: IntegrationsContext["metaConnections"]
): IntegrationStatus {
  const disconnected: IntegrationStatus = { state: "disconnected", label: "Not connected" };
  if (connections.length === 0) return disconnected;
  if (connections.some((c) => c.needs_reconnect || c.needs_reauth)) {
    return { state: "attention", label: "Needs reconnect" };
  }
  // Healthy means the Page is live AND not paused by the owner. A row
  // with status "active" but is_active false is a soft pause, not a
  // healthy Page; a row with no is_active field (an old fixture) stays
  // on, matching the missing-column convention elsewhere. One healthy
  // Page keeps the tile Connected even while another Page is still
  // mid-OAuth; the pending Pages are named in the label instead of
  // demoting the tile.
  const healthy = connections.filter(
    (c) => c.status === "active" && c.is_active !== false
  );
  if (healthy.length === 0) {
    return { state: "attention", label: "Almost there" };
  }
  const label =
    healthy.length === 1 ? "Connected" : `${healthy.length} Pages connected`;
  const pending = connections.filter((c) => c.status === "pending").length;
  if (pending === 0) return { state: "connected", label };
  return {
    state: "connected",
    label: `${label} · ${pending} Page${pending === 1 ? "" : "s"} pending`
  };
}

function tileNeedsReconnect(row: { needs_reauth?: boolean } | null | undefined): boolean {
  return row?.needs_reauth === true;
}

function connectedOrReconnect(
  row: { needs_reauth?: boolean } | null,
  connected: IntegrationStatus,
  disconnected: IntegrationStatus
): IntegrationStatus {
  if (!row) return disconnected;
  if (tileNeedsReconnect(row)) return { state: "attention", label: "Needs reconnect" };
  return connected;
}

export function computeIntegrationStatuses(
  ctx: IntegrationsContext
): Record<IntegrationSlug, IntegrationStatus> {
  const connected: IntegrationStatus = { state: "connected", label: "Connected" };
  const disconnected: IntegrationStatus = { state: "disconnected", label: "Not connected" };

  const metaStatus: IntegrationStatus = metaTileStatus(ctx.metaConnections);

  const zoomStatus: IntegrationStatus = !ctx.zoomConnection
    ? disconnected
    : ctx.zoomConnection.needs_reauth || !ctx.zoomConnection.is_active
      ? { state: "attention", label: "Needs reconnect" }
      : connected;

  const squareStatus: IntegrationStatus = !ctx.squareConnection
    ? disconnected
    : ctx.squareConnection.needs_reauth || !ctx.squareConnection.is_active
      ? { state: "attention", label: "Needs reconnect" }
      : connected;

  const whatsappStatus: IntegrationStatus = !ctx.whatsappConnection
    ? disconnected
    : ctx.whatsappConnection.needs_reauth
      ? { state: "attention", label: "Needs reconnect" }
      : ctx.whatsappConnection.is_active
        ? connected
        : { state: "attention", label: "Paused" };

  const slackStatus: IntegrationStatus = !ctx.slackConnection
    ? disconnected
    : ctx.slackConnection.needs_reauth ||
        !ctx.slackConnection.is_active ||
        !ctx.slackConnection.has_bot_token
      ? { state: "attention", label: "Needs reconnect" }
      : connected;

  // Telegram has no separate "has token" flag: an empty credential IS the
  // needs-reconnect state, and the public read deliberately never returns
  // the token itself, so `is_active` is the whole signal here.
  const telegramStatus: IntegrationStatus = !ctx.telegramConnection
    ? disconnected
    : ctx.telegramConnection.is_active
      ? connected
      : { state: "attention", label: "Paused" };

  // Teams has a third state the others do not: connected, but with no
  // conversation captured yet. Teams cannot start one, so until somebody
  // messages the bot there is nowhere to deliver, and saying "Connected"
  // there would be a lie the owner only discovers when an alert goes
  // missing.
  const teamsStatus: IntegrationStatus = !ctx.teamsConnection
    ? disconnected
    : !ctx.teamsConnection.is_active
      ? { state: "attention", label: "Paused" }
      : ctx.teamsConnection.alert_target_id
        ? connected
        : { state: "attention", label: "Message your bot once" };

  // NO third state for Google Chat, and the contrast with Teams above is
  // the point: a Chat app that is a member of a space can post into it
  // whenever, and the space IS the connection here, so a connection that
  // exists is a connection that can deliver.
  const googleChatStatus: IntegrationStatus = !ctx.googleChatConnection
    ? disconnected
    : ctx.googleChatConnection.is_active
      ? connected
      : { state: "attention", label: "Paused" };

  const customCount = ctx.customIntegrations.length;
  const keyCount = ctx.apiKeys.length;

  // Google and Microsoft 365 are two tiles over one table, so each tile
  // counts only the rows it shows. The split is by provider key, not
  // transport: a nango-transport `outlook` row counts on Microsoft 365.
  // A long-tail key (OneDrive and the rest) is in the `other` bucket and
  // lights neither tile.
  const families = groupByWorkspaceFamily(
    ctx.workspaceConnections,
    (r) => r.provider_config_key
  );
  const countStatus = (
    rows: Array<{ needs_reauth?: boolean }>
  ): IntegrationStatus => {
    if (rows.length === 0) return disconnected;
    if (rows.some((r) => r.needs_reauth === true)) {
      return { state: "attention", label: "Needs reconnect" };
    }
    return {
      state: "connected",
      label: rows.length === 1 ? "Connected" : `${rows.length} connected`
    };
  };

  // Removing a connector inside Claude or ChatGPT tells us nothing, so a long
  // silence is the only signal we get that one is gone. "Gone quiet" rather
  // than "Needs reconnect": a tenant who simply has not asked their coworker
  // for anything this month does not need to reconnect anything.
  const mcpStatus = (status: McpConnectorStatus | null): IntegrationStatus => {
    if (!status) return { state: "disconnected", label: "Available" };
    if (isMcpConnectorStale(status.lastSeenAt)) {
      return { state: "attention", label: "Gone quiet" };
    }
    return connected;
  };

  return {
    google: overlayIntegrationStatus(
      countStatus(families.google),
      healthStatusesFor(
        ctx.connectionHealth,
        "google",
        families.google.map((row) => row.id)
      )
    ),
    microsoft: countStatus(families.microsoft),
    vagaro: connectedOrReconnect(ctx.vagaroConnection, connected, disconnected),
    acuity: connectedOrReconnect(ctx.acuityConnection, connected, disconnected),
    cal:
      !ctx.calConnection || ctx.calConnection.is_active === false
        ? disconnected
        : connectedOrReconnect(ctx.calConnection, connected, disconnected),
    calendly: overlayIntegrationStatus(
      calendlyTileStatus(ctx.calendlyConnections),
      healthStatusesFor(
        ctx.connectionHealth,
        "calendly",
        ctx.calendlyConnections.map((row) => row.id)
      )
    ),
    setmore:
      setmoreSettingsActive(ctx.setmoreSettings ?? null) ||
      (ctx.setmoreConnection?.is_active !== false && ctx.setmoreConnection?.has_refresh_token === true)
        ? connected
        : disconnected,
    caldav: connectedOrReconnect(ctx.caldavConnection, connected, disconnected),
    meta: metaStatus,
    whatsapp: whatsappStatus,
    zoom: overlayIntegrationStatus(
      zoomStatus,
      healthStatusesFor(
        ctx.connectionHealth,
        "zoom",
        ctx.zoomConnection ? [ctx.zoomConnection.id] : []
      )
    ),
    square: squareStatus,
    slack: slackStatus,
    telegram: telegramStatus,
    teams: teamsStatus,
    google_chat: googleChatStatus,
    custom:
      customCount > 0
        ? { state: "connected", label: `${customCount} connected` }
        : { state: "disconnected", label: "None yet" },
    "zapier-api":
      keyCount > 0
        ? { state: "connected", label: keyCount === 1 ? "1 key" : `${keyCount} keys` }
        : { state: "disconnected", label: "No keys" },
    // Business-scoped, like every other tile here: connected once an
    // assistant has made an authorized call on THIS business, from any login
    // on the team.
    claude: mcpStatus(ctx.mcpConnectorStatuses.claude),
    chatgpt: mcpStatus(ctx.mcpConnectorStatuses.chatgpt)
  };
}
