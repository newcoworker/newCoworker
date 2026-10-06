/**
 * Read and write `metadata.busy_calendar_ids` on the Google connection
 * that availability queries run as. Callers pass that same connection.
 * Other metadata keys (the shared write calendar, its ACL) are preserved.
 */

import { logger } from "@/lib/logger";
import {
  getWorkspaceOAuthConnectionByNangoIds,
  upsertWorkspaceOAuthConnection
} from "@/lib/db/workspace-oauth-connections";
import {
  BUSY_CALENDAR_IDS_METADATA_KEY,
  parseBusyCalendarIdList
} from "@/lib/calendar-tools/busy-calendars";

export type GoogleBusyCalendarConfig = {
  extraIds: string[];
  accountEmail: string | null;
};

const EMPTY_CONFIG: GoogleBusyCalendarConfig = { extraIds: [], accountEmail: null };

function accountEmailFrom(metadata: Record<string, unknown>): string | null {
  const email = metadata.provider_account_email;
  if (typeof email !== "string") return null;
  const trimmed = email.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Extra busy calendars for this connection. Never throws: a metadata read
 * failure leaves availability on primary plus the shared write calendar,
 * which is the pre-existing behavior, rather than failing the page.
 */
export async function readGoogleBusyCalendarConfig(
  businessId: string,
  conn: { connectionId: string; providerConfigKey: string }
): Promise<GoogleBusyCalendarConfig> {
  try {
    const row = await getWorkspaceOAuthConnectionByNangoIds(
      businessId,
      conn.providerConfigKey,
      conn.connectionId
    );
    if (!row) return EMPTY_CONFIG;
    const metadata = (row.metadata ?? {}) as Record<string, unknown>;
    return {
      extraIds: parseBusyCalendarIdList(metadata[BUSY_CALENDAR_IDS_METADATA_KEY]),
      accountEmail: accountEmailFrom(metadata)
    };
  } catch (err) {
    logger.warn("busy-calendars: read failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return EMPTY_CONFIG;
  }
}

/**
 * Replace the extra busy-calendar list. The caller has already normalized
 * the ids. Null when this connection row does not exist.
 */
export async function saveExtraBusyCalendarIds(
  businessId: string,
  conn: { connectionId: string; providerConfigKey: string },
  calendarIds: string[]
): Promise<{ ok: true } | { ok: false; detail: "calendar_not_connected" }> {
  const row = await getWorkspaceOAuthConnectionByNangoIds(
    businessId,
    conn.providerConfigKey,
    conn.connectionId
  );
  if (!row) return { ok: false, detail: "calendar_not_connected" };
  const metadata = (row.metadata ?? {}) as Record<string, unknown>;
  await upsertWorkspaceOAuthConnection({
    businessId,
    providerConfigKey: conn.providerConfigKey,
    connectionId: conn.connectionId,
    metadata: {
      ...metadata,
      [BUSY_CALENDAR_IDS_METADATA_KEY]: calendarIds
    }
  });
  return { ok: true };
}
