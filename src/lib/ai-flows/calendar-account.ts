/**
 * Which connected account a calendar trigger watches.
 *
 * The trigger stores `connectionId` as the workspace connection ROW id (the
 * same id the email trigger stores), not the provider connection id the
 * proxy calls with. Omitted means the historical resolver: one preferred
 * account per business. A pin that does not resolve to a live calendar-capable
 * Google or Microsoft account is absent, and the poller must not fall through
 * to a different account.
 */

import {
  isSelectableCalendarAccount,
  ownAccountEmails
} from "@/lib/ai-flows/calendar-account-select";
import {
  getWorkspaceOAuthConnection,
  listWorkspaceOAuthConnections,
  type WorkspaceOAuthConnectionRow
} from "@/lib/db/workspace-oauth-connections";
import {
  providerFromKey,
  type ResolvedVoiceConnection
} from "@/lib/voice-tools/connections";

export {
  emailFromConnectionMetadata,
  isSelectableCalendarAccount,
  ownAccountEmails
} from "@/lib/ai-flows/calendar-account-select";

type SupabaseClient = Parameters<typeof getWorkspaceOAuthConnection>[2];

/**
 * The provider connection for a pinned calendar trigger, or null when the
 * row is missing, inactive, not a calendar, dead, or waiting on reconnect.
 */
export async function resolvePinnedCalendarAccount(
  businessId: string,
  connectionRowId: string,
  client?: SupabaseClient
): Promise<ResolvedVoiceConnection | null> {
  const row = await getWorkspaceOAuthConnection(businessId, connectionRowId, client);
  if (!row) return null;
  if (row.needs_reauth === true) return null;
  if (!isSelectableCalendarAccount(row)) return null;
  return {
    provider: providerFromKey(row.provider_config_key),
    providerConfigKey: row.provider_config_key,
    connectionId: row.connection_id
  };
}

/** Account addresses to exclude from guest fan-out (every connected account). */
export async function listBusinessAccountEmails(
  businessId: string,
  client?: SupabaseClient
): Promise<string[]> {
  const rows: WorkspaceOAuthConnectionRow[] = await listWorkspaceOAuthConnections(
    businessId,
    client
  );
  return ownAccountEmails(rows);
}
