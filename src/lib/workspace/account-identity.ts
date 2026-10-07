/**
 * Resolve the ACTUAL provider account behind a workspace connection.
 *
 * The consent screen is where the owner picks which Google or Microsoft
 * account to grant. Labeling the row with the dashboard login therefore
 * shows the same address for every account (and the wrong From address in
 * the email log). This module asks the provider itself, via the workspace
 * proxy, "whose account is this token for?".
 *
 * Best-effort by design: a failed lookup returns nulls and the connect flow
 * proceeds with the provider-name fallback label, it must never block a
 * successful OAuth connect.
 */

import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import type { WorkspaceLink } from "@/lib/workspace/types";

export type ProviderAccountIdentity = {
  email: string | null;
  displayName: string | null;
  /**
   * The provider's own stable account id (Graph object id, Zoom user id),
   * null where the probed payload has none (Gmail profile, primary calendar,
   * Calendly). The reconnect matcher compares it in both directions: equality
   * is conclusive sameness across representation drift, and a DIFFERENT id
   * vetoes an address match, so the probe must carry it rather than drop it.
   */
  accountId: string | null;
};

type IdentityAttempt = {
  endpoint: string;
  extract: (data: unknown) => ProviderAccountIdentity | null;
};

function nonEmpty(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function asRecord(data: unknown): Record<string, unknown> {
  return data && typeof data === "object" ? (data as Record<string, unknown>) : {};
}

/** Gmail profile, works with any gmail.* scope. `{ emailAddress }`, no id. */
function extractGmailProfile(data: unknown): ProviderAccountIdentity | null {
  const email = nonEmpty(asRecord(data).emailAddress);
  return email ? { email, displayName: null, accountId: null } : null;
}

/**
 * Google Calendar primary calendar, its `id` IS the account email. That makes
 * it an email, not an account id: it drifts with representation exactly the
 * way the id comparison exists to be immune to, so it is never claimed as one.
 */
function extractGoogleCalendarPrimary(data: unknown): ProviderAccountIdentity | null {
  const o = asRecord(data);
  const email = nonEmpty(o.id);
  return email ? { email, displayName: nonEmpty(o.summary), accountId: null } : null;
}

/** Microsoft Graph /me, `mail` is null on some tenants; UPN is the fallback. */
function extractGraphMe(data: unknown): ProviderAccountIdentity | null {
  const o = asRecord(data);
  const email = nonEmpty(o.mail) ?? nonEmpty(o.userPrincipalName);
  const displayName = nonEmpty(o.displayName);
  // An id alone is a FAILED probe, never an identity. Success here feeds the
  // reconnect's wholesale identity replace, so counting a nameless
  // payload as success would wipe the stored email off a live row on
  // re-complete. The id only ENRICHES a probe that resolved a name.
  if (!email && !displayName) return null;
  return { email, displayName, accountId: nonEmpty(o.id) };
}

/** Zoom /v2/users/me. */
function extractZoomMe(data: unknown): ProviderAccountIdentity | null {
  const o = asRecord(data);
  const email = nonEmpty(o.email);
  const displayName =
    nonEmpty(o.display_name) ??
    (nonEmpty(o.first_name) || nonEmpty(o.last_name)
      ? [nonEmpty(o.first_name), nonEmpty(o.last_name)].filter(Boolean).join(" ")
      : null);
  if (!email && !displayName) return null;
  return { email, displayName, accountId: nonEmpty(o.id) };
}

/** Calendly /users/me, payload nests under `resource`. Its `uri` is not an id. */
function extractCalendlyMe(data: unknown): ProviderAccountIdentity | null {
  const resource = asRecord(asRecord(data).resource);
  const email = nonEmpty(resource.email);
  const displayName = nonEmpty(resource.name);
  if (!email && !displayName) return null;
  return { email, displayName, accountId: null };
}

const GMAIL_PROFILE: IdentityAttempt = {
  endpoint: "/gmail/v1/users/me/profile",
  extract: extractGmailProfile
};
const GOOGLE_CALENDAR_PRIMARY: IdentityAttempt = {
  endpoint: "/calendar/v3/calendars/primary",
  extract: extractGoogleCalendarPrimary
};
const GRAPH_ME: IdentityAttempt = { endpoint: "/v1.0/me", extract: extractGraphMe };
const ZOOM_ME: IdentityAttempt = { endpoint: "/v2/users/me", extract: extractZoomMe };
const CALENDLY_ME: IdentityAttempt = { endpoint: "/users/me", extract: extractCalendlyMe };

/**
 * Ordered identity probes per provider-config key. The broad "google"
 * integration may or may not carry gmail scopes, so it tries the Gmail
 * profile first and falls back to the primary-calendar id.
 */
export function identityAttemptsForProviderKey(providerConfigKey: string): IdentityAttempt[] {
  const key = providerConfigKey.toLowerCase();
  if (key === "gmail" || key === "google-mail") return [GMAIL_PROFILE];
  if (key === "google") return [GMAIL_PROFILE, GOOGLE_CALENDAR_PRIMARY];
  if (key === "google-calendar") return [GOOGLE_CALENDAR_PRIMARY];
  if (key === "outlook" || key === "outlook-calendar" || key === "onedrive") return [GRAPH_ME];
  if (key === "zoom") return [ZOOM_ME];
  if (key === "calendly") return [CALENDLY_ME];
  return [];
}

/** GET the endpoint with the connection's auth; null = could not fetch. */
export type IdentityProxyFn = (endpoint: string) => Promise<{ data: unknown } | null>;

/**
 * Run the identity probes for a provider key through an arbitrary proxy
 * function. The connect callbacks pass the workspace proxy; tests pass a
 * stub. The probe order and extraction stay in one place.
 */
export async function probeProviderAccountIdentity(
  providerConfigKey: string,
  proxy: IdentityProxyFn
): Promise<ProviderAccountIdentity> {
  for (const attempt of identityAttemptsForProviderKey(providerConfigKey)) {
    try {
      const res = await proxy(attempt.endpoint);
      if (!res) continue;
      const identity = attempt.extract(res.data);
      if (identity) return identity;
    } catch {
      // Best-effort: a missing scope / provider hiccup falls through to the
      // next probe (or the null identity) rather than failing the connect.
    }
  }
  return { email: null, displayName: null, accountId: null };
}

/**
 * Ask the provider, through the workspace proxy, whose account this grant is.
 *
 * The proxy re-verifies the link belongs to the business and only serves a
 * direct row. A leftover `transport = 'nango'` row comes back as null from
 * the proxy, and this probe then returns nulls rather than failing the
 * connect. Returns nulls when the provider is unknown or every probe fails.
 */
export async function fetchWorkspaceAccountIdentity(
  businessId: string,
  link: WorkspaceLink
): Promise<ProviderAccountIdentity> {
  return probeProviderAccountIdentity(link.providerConfigKey, (endpoint) =>
    workspaceProxyForBusiness(businessId, link, { endpoint, method: "GET" })
  );
}

/**
 * Metadata keys stored on `workspace_oauth_connections.metadata`. Read
 * everywhere labels are built (integrations list, AiFlow mailbox picker,
 * composer send-from options, email-log From address).
 */
export function providerAccountMetadata(
  identity: ProviderAccountIdentity
): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  if (identity.email) meta.provider_account_email = identity.email;
  if (identity.displayName) meta.provider_account_display_name = identity.displayName;
  // provider_account_id is what the reconnect matcher's veto compares, so a
  // probe-labeled row carries it whenever the probe resolved one.
  if (identity.accountId) meta.provider_account_id = identity.accountId;
  return meta;
}

