/**
 * A second Google account used only as a busy-time source.
 *
 * The booking connection (provider key `google`, or a legacy Google key)
 * stays the account that owns the shared write calendar. This key is a
 * different row: same frozen OAuth scopes, same direct-token storage, and
 * the proxy reaches it because the key still starts with `google`
 * (`providerFromKey`). It is absent from the mailbox keys, the calendar
 * resolver keys, and the reconnect matcher's `GOOGLE_KEYS` on purpose. Adding
 * it to any of those would let a personal calendar become the booking
 * writer or the mailbox.
 *
 * It also does not consume a workspace-connection seat. The seat cap exists
 * to limit mailboxes and polled calendars. A busy source is neither: nothing
 * polls it, and availability reads it on demand. Counting it would refuse
 * the feature on Starter, whose cap is one and whose one seat is already the
 * booking account.
 */

/** Provider key for a busy-source grant. Must keep the `google` prefix. */
export const GOOGLE_BUSY_PROVIDER_KEY = "google-busy";

/**
 * How many busy-source accounts one business may connect.
 *
 * Separate from the workspace seat cap and from the pasted-id list. Ten
 * matches the extra calendar-id cap: enough for a small team, not an
 * unbounded fan-out of freeBusy calls on every public page load.
 */
export const BUSY_GOOGLE_ACCOUNT_MAX = 10;

/** Metadata marker so a reader of the row can see why it exists. The key is authoritative. */
export const GOOGLE_BUSY_CONNECTION_ROLE = "busy_source";

export function isGoogleBusySourceKey(providerConfigKey: string | null | undefined): boolean {
  return (providerConfigKey ?? "").trim().toLowerCase() === GOOGLE_BUSY_PROVIDER_KEY;
}
