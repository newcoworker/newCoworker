/**
 * Pure calendar-account predicates. Kept out of calendar-account.ts so the
 * dashboard editor can import them without pulling the service-role client.
 */

import { workspaceConnectionCanSupplyBusy } from "@/lib/calendar-tools/busy-sources";
import { isDeadNangoWorkspaceTransport } from "@/lib/workspace/dead-nango";

/**
 * The address behind a workspace connection, when the row recorded one.
 *
 * `provider_account_email` is the account the grant belongs to. `email` is
 * the older copy of the same fact. `end_user_email` is the dashboard login
 * that started the connect, identical for every account, and is not an
 * account address.
 */
export function emailFromConnectionMetadata(
  metadata: Record<string, unknown> | null | undefined
): string | null {
  if (!metadata) return null;
  for (const key of ["provider_account_email", "email"] as const) {
    const value = metadata[key];
    if (typeof value !== "string") continue;
    const email = value.trim().toLowerCase();
    if (email.includes("@")) return email;
  }
  return null;
}

/** Distinct account addresses on the given connection rows. */
export function ownAccountEmails(
  rows: ReadonlyArray<{ metadata?: Record<string, unknown> | null }>
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of rows) {
    const email = emailFromConnectionMetadata(row.metadata ?? null);
    if (!email || seen.has(email)) continue;
    seen.add(email);
    out.push(email);
  }
  return out;
}

/**
 * True when this workspace row can appear in the calendar-account dropdown.
 * A dead Nango transport cannot be polled. `needs_reauth` stays selectable
 * so a stored pin is not stranded with no control to change it; the poller
 * still refuses to call a grant that needs reconnect.
 */
export function isSelectableCalendarAccount(row: {
  provider_config_key: string;
  oauth_scope: string | null;
  is_active: boolean;
  transport?: string | null;
}): boolean {
  if (isDeadNangoWorkspaceTransport(row.transport)) return false;
  return workspaceConnectionCanSupplyBusy(row);
}
