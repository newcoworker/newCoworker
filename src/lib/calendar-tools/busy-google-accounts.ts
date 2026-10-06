/**
 * Google accounts connected only so their primary calendar blocks open times.
 *
 * Each one is a `workspace_oauth_connections` row with provider key
 * `google-busy` (see `src/lib/google/busy-source.ts`). Bookings keep writing
 * to the shared calendar on the original booking connection. Nothing here
 * creates a calendar, sends mail, or counts a workspace-connection seat.
 *
 * The owner does not share a calendar or paste an id. `calendar.events` and
 * `calendar.events.freebusy` already allow freeBusy and events.list on
 * `primary` for an account that completed this OAuth grant.
 */

import { randomUUID } from "node:crypto";
import { logger } from "@/lib/logger";
import {
  deleteWorkspaceOAuthConnection,
  flipWorkspaceConnectionToDirect,
  getWorkspaceConnectionSecrets,
  getWorkspaceOAuthConnection,
  insertDirectWorkspaceConnection,
  listWorkspaceOAuthConnections,
  type WorkspaceDirectTokens,
  type WorkspaceOAuthConnectionRow
} from "@/lib/db/workspace-oauth-connections";
import { revokeGoogleToken } from "@/lib/google/oauth";
import {
  BUSY_GOOGLE_ACCOUNT_MAX,
  GOOGLE_BUSY_CONNECTION_ROLE,
  GOOGLE_BUSY_PROVIDER_KEY,
  isGoogleBusySourceKey
} from "@/lib/google/busy-source";
import {
  findDuplicateRow,
  findReconnectTarget,
  resolveUnlabeledReconnect,
  GOOGLE_KEYS
} from "@/lib/workspace/reconnect";
import {
  fetchWorkspaceAccountIdentity,
  type ProviderAccountIdentity
} from "@/lib/nango/account-identity";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import {
  flowsReferencingWorkspaceConnection,
  type FlowConnectionUsage
} from "@/lib/ai-flows/mailbox-steps";
import {
  freeBusyCalendarWarnings,
  type FreeBusyCalendarEntry
} from "@/lib/calendar-tools/busy-calendars";

export type GoogleBusySourceAccount = {
  /** `workspace_oauth_connections.id`. Disconnect addresses this, not the connection id. */
  id: string;
  connectionId: string;
  providerConfigKey: string;
  email: string | null;
  needsReauth: boolean;
  isActive: boolean;
};

export type GoogleBusySourceStatus = "ok" | "unreadable" | "needs_reauth";

export type GoogleBusyConnectCode = "connected" | "already_booking" | "limit" | "failed";

export type DisconnectGoogleBusySourceResult =
  | { ok: true }
  | { ok: false; detail: "not_found" | "not_busy_source" }
  | { ok: false; detail: "in_use"; flows: FlowConnectionUsage[] };

const BUSY_KEYS = [GOOGLE_BUSY_PROVIDER_KEY] as const;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function accountEmailOf(row: WorkspaceOAuthConnectionRow): string | null {
  const email = row.metadata?.provider_account_email;
  if (typeof email !== "string") return null;
  const trimmed = email.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function byAge(rows: readonly WorkspaceOAuthConnectionRow[]): WorkspaceOAuthConnectionRow[] {
  return [...rows].sort(
    (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id)
  );
}

/**
 * Which existing row, if any, is this Google account.
 *
 * `capMax` is null on purpose. The reconnect matcher's single-seat rule would
 * otherwise adopt the business's only unlabeled booking row without asking
 * who it is, and a busy-source connect would refuse (or worse, retarget) the
 * account bookings are written from. An unlabeled row is probed. A failed
 * probe resolves to "not this row": a duplicate busy source can be removed,
 * and re-pointing the booking connection cannot be undone from here.
 */
async function matchingRow(
  businessId: string,
  rows: readonly WorkspaceOAuthConnectionRow[],
  providerKeys: readonly string[],
  accountEmail: string,
  accountId: string | null
): Promise<WorkspaceOAuthConnectionRow | null> {
  const decision = findReconnectTarget(rows, accountEmail, null, providerKeys, accountId);
  if (decision.kind === "reconnect") return decision.row;
  if (decision.kind !== "verify") return null;

  let probed: ProviderAccountIdentity | null = null;
  try {
    probed = await fetchWorkspaceAccountIdentity(businessId, {
      connectionId: decision.row.connection_id,
      providerConfigKey: decision.row.provider_config_key
    });
  } catch (err) {
    logger.warn("busy-source connect: identity probe failed", {
      businessId,
      connectionRowId: decision.row.id,
      error: errorText(err)
    });
  }
  const settled = resolveUnlabeledReconnect(
    decision.row,
    probed?.email ?? null,
    accountEmail,
    [],
    probed?.accountId ?? null,
    accountId
  );
  return settled.kind === "reconnect" ? settled.row : null;
}

function busyMetadata(
  email: string,
  accountId: string | null,
  displayName: string | null,
  existing: Record<string, unknown> | undefined
): Record<string, unknown> {
  return {
    ...(existing ?? {}),
    connection_role: GOOGLE_BUSY_CONNECTION_ROLE,
    connected_via: "google_busy_oauth",
    provider_account_email: email,
    ...(displayName ? { provider_account_display_name: displayName } : {}),
    ...(accountId ? { provider_account_id: accountId } : {})
  };
}

/**
 * Persist a busy-source grant the callback just exchanged.
 *
 * Refuses when the account is already the booking connection: its primary
 * calendar is already queried, and revoking is limited to the refresh token
 * from THIS exchange so the booking grant is a different token. Refuses past
 * {@link BUSY_GOOGLE_ACCOUNT_MAX}. Reconnecting the same busy-source account
 * updates that row in place.
 */
export async function completeGoogleBusySourceConnect(args: {
  businessId: string;
  email: string;
  accountId: string | null;
  displayName: string | null;
  tokens: WorkspaceDirectTokens;
}): Promise<GoogleBusyConnectCode> {
  const email = args.email.trim();
  if (!email) {
    await revokeGoogleToken(args.tokens.refreshToken);
    return "failed";
  }

  const rows = await listWorkspaceOAuthConnections(args.businessId);
  const booking = await matchingRow(args.businessId, rows, GOOGLE_KEYS, email, args.accountId);
  if (booking) {
    await revokeGoogleToken(args.tokens.refreshToken);
    logger.info("google busy-source refused: account is the booking connection", {
      businessId: args.businessId,
      connectionRowId: booking.id
    });
    return "already_booking";
  }

  const metadata = busyMetadata(email, args.accountId, args.displayName, undefined);
  const existing = await matchingRow(
    args.businessId,
    rows,
    BUSY_KEYS,
    email,
    args.accountId
  );
  if (existing) {
    await flipWorkspaceConnectionToDirect({
      id: existing.id,
      businessId: args.businessId,
      connectionId: `direct:${randomUUID()}`,
      metadata: busyMetadata(email, args.accountId, args.displayName, existing.metadata),
      tokens: args.tokens
    });
    logger.info("google busy-source reconnected", {
      businessId: args.businessId,
      connectionRowId: existing.id
    });
    return "connected";
  }

  const busyCount = rows.filter((row) => isGoogleBusySourceKey(row.provider_config_key)).length;
  if (busyCount >= BUSY_GOOGLE_ACCOUNT_MAX) {
    await revokeGoogleToken(args.tokens.refreshToken);
    return "limit";
  }

  const connectionId = `direct:${randomUUID()}`;
  const inserted = await insertDirectWorkspaceConnection({
    businessId: args.businessId,
    providerConfigKey: GOOGLE_BUSY_PROVIDER_KEY,
    connectionId,
    metadata,
    tokens: args.tokens
  });

  const fresh = await listWorkspaceOAuthConnections(args.businessId);
  const duplicateOf = findDuplicateRow(fresh, inserted.id, email, BUSY_KEYS, args.accountId);
  if (duplicateOf) {
    await deleteWorkspaceOAuthConnection(args.businessId, inserted.id);
    await flipWorkspaceConnectionToDirect({
      id: duplicateOf.id,
      businessId: args.businessId,
      connectionId: `direct:${randomUUID()}`,
      metadata: busyMetadata(email, args.accountId, args.displayName, duplicateOf.metadata),
      tokens: args.tokens
    });
    logger.info("google busy-source consolidated onto an older row", {
      businessId: args.businessId,
      keptRowId: duplicateOf.id,
      discardedRowId: inserted.id
    });
    return "connected";
  }

  const ordered = byAge(fresh.filter((row) => isGoogleBusySourceKey(row.provider_config_key)));
  const idx = ordered.findIndex((row) => row.id === inserted.id);
  if (idx >= BUSY_GOOGLE_ACCOUNT_MAX) {
    await deleteWorkspaceOAuthConnection(args.businessId, inserted.id);
    await revokeGoogleToken(args.tokens.refreshToken);
    logger.warn("google busy-source lost a cap race", {
      businessId: args.businessId,
      connectionRowId: inserted.id
    });
    return "limit";
  }

  logger.info("google busy-source connected", {
    businessId: args.businessId,
    connectionRowId: inserted.id
  });
  return "connected";
}

/** Every busy-source row, oldest first, including ones that need reconnect. */
export async function listGoogleBusySources(
  businessId: string
): Promise<GoogleBusySourceAccount[]> {
  const rows = await listWorkspaceOAuthConnections(businessId);
  return rows.filter((row) => isGoogleBusySourceKey(row.provider_config_key)).map((row) => ({
    id: row.id,
    connectionId: row.connection_id,
    providerConfigKey: row.provider_config_key,
    email: accountEmailOf(row),
    needsReauth: row.needs_reauth === true,
    isActive: row.is_active !== false
  }));
}

/**
 * Can this grant read its own primary calendar right now?
 *
 * `needs_reauth` is decided from the row: the token manager already knows the
 * grant is dead, and a freeBusy call would only repeat that. Any other
 * failure, including Google's notFound, is `unreadable`. This account's
 * primary is not a calendar someone forgot to share, so the share-and-paste
 * instruction does not apply.
 */
export async function probeGoogleBusySource(
  businessId: string,
  source: Pick<
    GoogleBusySourceAccount,
    "id" | "connectionId" | "providerConfigKey" | "needsReauth" | "isActive"
  >
): Promise<GoogleBusySourceStatus> {
  if (!source.isActive || source.needsReauth) return "needs_reauth";
  try {
    const now = new Date();
    const res = await workspaceProxyForBusiness(
      businessId,
      { connectionId: source.connectionId, providerConfigKey: source.providerConfigKey },
      {
        endpoint: "/calendar/v3/freeBusy",
        method: "POST",
        data: {
          timeMin: now.toISOString(),
          timeMax: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
          items: [{ id: "primary" }]
        }
      }
    );
    if (!res) return "unreadable";
    const data = (res.data ?? null) as {
      calendars?: Record<string, FreeBusyCalendarEntry>;
    } | null;
    const warnings = freeBusyCalendarWarnings(data?.calendars, ["primary"]);
    return warnings.length > 0 ? "unreadable" : "ok";
  } catch (err) {
    logger.warn("busy-source probe failed", {
      businessId,
      connectionRowId: source.id,
      error: errorText(err)
    });
    return "unreadable";
  }
}

/**
 * Remove one busy-source row and revoke its Google grant.
 *
 * Refuses a row that is not a busy source, so this cannot disconnect the
 * booking account. Refuses a row an AiFlow still sends from. Revoke runs
 * after the delete: a failed delete must leave the grant intact.
 */
export async function disconnectGoogleBusySource(
  businessId: string,
  rowId: string
): Promise<DisconnectGoogleBusySourceResult> {
  const row = await getWorkspaceOAuthConnection(businessId, rowId);
  if (!row) return { ok: false, detail: "not_found" };
  if (!isGoogleBusySourceKey(row.provider_config_key)) {
    return { ok: false, detail: "not_busy_source" };
  }
  const flows = await flowsReferencingWorkspaceConnection(businessId, rowId);
  if (flows.length > 0) return { ok: false, detail: "in_use", flows };

  const secrets =
    row.transport === "direct" ? await getWorkspaceConnectionSecrets(row.id) : null;
  const removed = await deleteWorkspaceOAuthConnection(businessId, rowId);
  if (!removed) return { ok: false, detail: "not_found" };
  if (secrets) {
    const revoked = await revokeGoogleToken(secrets.refreshToken);
    if (!revoked) {
      logger.warn("busy-source revoke failed", { businessId, connectionRowId: rowId });
    }
  }
  return { ok: true };
}
