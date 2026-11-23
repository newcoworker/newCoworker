import { listWorkspaceOAuthConnections } from "@/lib/db/workspace-oauth-connections";
import { isDeadNangoWorkspaceTransport } from "@/lib/workspace/dead-nango";
import { getActiveVagaroConnectionId } from "@/lib/db/vagaro-connections";
import { getActiveAcuityConnectionId } from "@/lib/db/acuity-connections";
import { getActiveCalConnectionId } from "@/lib/db/cal-connections";
import { getActiveSetmoreConnectionId } from "@/lib/db/setmore-connections";
import {
  getActiveCalendlyConnectionId,
  listActiveCalendlyConnections
} from "@/lib/db/calendly-connections";
import { getActiveCaldavConnectionId } from "@/lib/db/caldav-connections";

/**
 * Provider-config key groupings for voice tools.
 *
 * Each provider config key is the value stored when the owner connected.
 * For each logical capability (calendar,
 * email) we prefer Google if connected, otherwise fall back to Microsoft.
 */
// Dedicated calendar connections first; the broad full-scope "google" /
// "outlook" workspace connections (which include calendar read/write) act as
// fallbacks so owners who connected the all-in-one integration get calendar
// tools without reconnecting. Calendly (dashboard PAT, see
// CALENDLY_DIRECT_KEY) sits after the native calendars (it can only hand
// out booking links, not create events) but before the broad workspace
// fallbacks (a deliberate Calendly connect should win over an incidental
// all-in-one Google connect).
const NATIVE_CALENDAR_KEYS = ["google-calendar", "outlook-calendar"] as const;
const FALLBACK_CALENDAR_KEYS = ["google", "outlook"] as const;

/**
 * Synthetic providerConfigKey marking a DIRECT Calendly connection (owner
 * pasted a Personal Access Token on the dashboard, stored in
 * `calendly_connections`). This is the ONLY Calendly key: the legacy Nango
 * OAuth key "calendly" was removed from the resolver in the 2026-07 dead-
 * code sweep (production never had live Nango Calendly connections), so a
 * stray legacy `workspace_oauth_connections` row can no longer resolve as
 * a calendar connection.
 */
export const CALENDLY_DIRECT_KEY = "calendly-direct";

/**
 * Synthetic providerConfigKey marking a DIRECT CalDAV connection (owner
 * pasted server URL + app-specific password on the dashboard, stored in
 * `caldav_connections`). There is no Nango CalDAV path, this is the only
 * key for the provider.
 */
export const CALDAV_DIRECT_KEY = "caldav-direct";
// The broad all-in-one "google" workspace connection carries Gmail scopes
// (verified: the Gmail profile identity probe resolves on live connections),
// so it is a sendable/readable mailbox too. Dedicated mail connections come
// first, a deliberate Gmail connect wins over the all-in-one, and Google
// wins over Microsoft, matching calendar resolution. The broad "outlook"
// key doubles as the dedicated Microsoft mail key, so it is already here.
//
// Single source of truth for the email provider keys and the provider
// name mapping: supabase/functions/_shared/ai_flows/sender_identity.ts.
// That module is pure functions with no imports, so it is importable from
// both the Deno edge functions and this Node module (other src/ modules
// already import from supabase/functions/_shared the same way). This file
// re-exports it rather than keeping its own copy: the two lists used to be
// duplicated verbatim here and in the Deno copy, with no guard linking
// them, so a new provider key in one would silently drift from the other.
// The parity test in tests/ai-flows-skip-if-booked.test.ts pins the
// re-export (reference equality) so a future local copy fails loudly.
import {
  EMAIL_PROVIDER_CONFIG_KEYS,
  isEmailProviderConfigKey,
  providerFromKey
} from "../../../supabase/functions/_shared/ai_flows/sender_identity";
export { EMAIL_PROVIDER_CONFIG_KEYS, isEmailProviderConfigKey, providerFromKey };
const EMAIL_KEYS = EMAIL_PROVIDER_CONFIG_KEYS;

export type ResolvedVoiceConnection = {
  provider: "google" | "microsoft" | "calendly" | "vagaro" | "acuity" | "cal" | "setmore" | "caldav";
  providerConfigKey: string;
  connectionId: string;
  /**
   * The chosen calendar account is still the book, but its token cannot be
   * read. Callers must fail the check. They must not switch to another
   * account of the same provider.
   */
  needsReauth?: boolean;
};

/**
 * True for the providers that expose a real Google/Microsoft calendar via
 * the workspace proxy, the shared "NewCoworker" calendar and the calendar
 * trigger polling only exist for these; Calendly/Vagaro connections have
 * neither concept.
 */
export function isWorkspaceCalendarProvider(
  provider: ResolvedVoiceConnection["provider"]
): provider is "google" | "microsoft" {
  return provider === "google" || provider === "microsoft";
}

/**
 * Returns the first connection that matches any of `preferredKeys`, in the
 * order listed. Lets callers keep "Google first, Microsoft second" without
 * forking the code per provider.
 */
export async function resolveVoiceConnection(
  businessId: string,
  preferredKeys: readonly string[],
  need: "mail" | "any" = "any"
): Promise<ResolvedVoiceConnection | null> {
  const rows = await listWorkspaceOAuthConnections(businessId);
  return firstMatch(rows, preferredKeys, need);
}

type WorkspaceRow = Awaited<ReturnType<typeof listWorkspaceOAuthConnections>>[number];

/**
 * Scope substrings that prove a row can carry MAIL, per provider.
 *
 * Google: `gmail.modify` is the only Gmail scope we request, and it covers
 * read, send and label. Microsoft: either half of the mail pair is enough to be
 * offered, since a send-only grant is still a usable outbox.
 */
const MAIL_SCOPES: Record<"google" | "microsoft", readonly string[]> = {
  google: ["gmail.modify"],
  microsoft: ["Mail.ReadWrite", "Mail.Send"]
};

/**
 * Can this row actually serve the capability being resolved?
 *
 * Deliberately conservative: it answers false ONLY when the row proves it
 * cannot. Two rules, and the second is the one that matters.
 *
 * 1. A soft-disabled or needs_reauth row cannot serve anything. Owner Disable
 *    sets `is_active = false`. A permanent `invalid_grant` sets `needs_reauth`,
 *    so resolving one would hand out a connection that is known dead. Worse, it
 *    would do so INSTEAD of falling through to a working sibling mailbox.
 *
 * 2. A row whose granted scope lacks the capability cannot serve it. Granular
 *    consent means an owner can untick Gmail and keep Calendar, and one live
 *    tenant did exactly that: KYP Ads' Google grant carries `calendar.events`
 *    and no `gmail.modify`. Because `google` precedes `outlook` in
 *    EMAIL_PROVIDER_CONFIG_KEYS, that row shadowed their two WORKING Outlook
 *    mailboxes, and every implicit email resolution for them returned a mailbox
 *    that answers 403.
 *
 * `oauth_scope` null means UNKNOWN, never "none". Unknown stays eligible and
 * fails later at the API call. A `transport = 'nango'` row is the exception:
 * the broker is gone, so the row cannot serve anything even when it is still
 * marked active.
 */
function canServe(row: WorkspaceRow, need: "mail" | "any"): boolean {
  // `=== false`, not `!row.is_active`: reject only when the row PROVES it is
  // disabled. The column is NOT NULL in the database so the distinction never
  // arises there, but the rule this function follows is "never treat unknown as
  // known", and a truthiness check would quietly reject a row that merely did
  // not carry the field.
  if (isDeadNangoWorkspaceTransport(row.transport)) return false;
  if (row.is_active === false) return false;
  if (row.needs_reauth === true) return false;
  if (need === "any") return true;
  const granted = row.oauth_scope;
  if (typeof granted !== "string" || granted.length === 0) return true;
  const wanted = MAIL_SCOPES[providerFromKey(row.provider_config_key)];
  return wanted.some((scope) => granted.includes(scope));
}

/**
 * The oldest active account of the first key that has one.
 *
 * Email resolution still skips a needs_reauth mailbox so a dead Google
 * grant does not shadow a working Outlook mailbox. Calendar resolution
 * must not: the oldest account is the person being booked, and a reconnect
 * pause is not permission to read a teammate's calendar. A disabled row is
 * not that person and is skipped. A dead Nango row cannot be read by anyone
 * and is skipped too.
 */
function calendarPrimary(
  rows: readonly WorkspaceRow[],
  preferredKeys: readonly string[]
): ResolvedVoiceConnection | null {
  for (const key of preferredKeys) {
    const match = rows.find(
      (row) =>
        row.provider_config_key === key &&
        row.is_active !== false &&
        !isDeadNangoWorkspaceTransport(row.transport)
    );
    if (!match) continue;
    return {
      provider: providerFromKey(match.provider_config_key),
      providerConfigKey: match.provider_config_key,
      connectionId: match.connection_id,
      ...(match.needs_reauth === true ? { needsReauth: true } : {})
    };
  }
  return null;
}

function firstMatch(
  rows: readonly WorkspaceRow[],
  preferredKeys: readonly string[],
  need: "mail" | "any" = "any"
): ResolvedVoiceConnection | null {
  for (const key of preferredKeys) {
    const match = rows.find((r) => r.provider_config_key === key && canServe(r, need));
    if (match) {
      return {
        // Every workspace-row key is Google or Microsoft: Calendly resolves
        // only through the direct-PAT branch below (CALENDLY_DIRECT_KEY).
        provider: providerFromKey(match.provider_config_key),
        providerConfigKey: match.provider_config_key,
        connectionId: match.connection_id
      };
    }
  }
  return null;
}

export async function resolveCalendarConnection(
  businessId: string
): Promise<ResolvedVoiceConnection | null> {
  // Vagaro is the business's REAL book when connected (dedicated scheduling
  // platform, not a workspace side calendar), it wins over every workspace
  // connection. Id-only probe: no secret decryption on this hot path. The
  // probe still returns a needs_reauth row so we stay on this book and pause
  // rather than silently switching to Acuity or Google.
  const vagaroId = await getActiveVagaroConnectionId(businessId);
  if (vagaroId) {
    return { provider: "vagaro", providerConfigKey: "vagaro", connectionId: vagaroId };
  }

  // Acuity sits in the same tier as Vagaro (a dedicated scheduling platform
  // holding the merchant's real book, with real availability reads and
  // writes), so it must beat an incidental all-in-one Google connect. It
  // sits BEHIND Vagaro purely because Vagaro is the incumbent: a tenant with
  // both connected must keep resolving to Vagaro, since a silent provider
  // switch on deploy is the one unacceptable outcome. Id-only probe, so no
  // secret is decrypted on this hot path. Same as Vagaro: a needs_reauth
  // row still wins so we pause this book instead of falling through to Google.
  const acuityId = await getActiveAcuityConnectionId(businessId);
  if (acuityId) {
    return { provider: "acuity", providerConfigKey: "acuity", connectionId: acuityId };
  }

  // Cal.com is the same kind of book as Acuity: a deliberate connect is the
  // real booking page, so it beats an incidental Outlook or Google calendar.
  // It sits behind Vagaro and Acuity so a tenant who already books on those
  // does not silently switch when this ships.
  const calId = await getActiveCalConnectionId(businessId);
  if (calId) {
    return { provider: "cal", providerConfigKey: "cal", connectionId: calId };
  }

  // Setmore Pro is a deliberate book, so it beats an incidental Google or
  // Outlook calendar. It sits behind Vagaro, Acuity, and Cal.com so those
  // tenants do not silently switch. The probe returns null when this
  // business has no active refresh token, which is the only Pro switch.
  const setmoreId = await getActiveSetmoreConnectionId(businessId);
  if (setmoreId) {
    return { provider: "setmore", providerConfigKey: "setmore", connectionId: setmoreId };
  }

  const rows = await listWorkspaceOAuthConnections(businessId);
  const native = calendarPrimary(rows, NATIVE_CALENDAR_KEYS);
  if (native) return native;

  // Direct CalDAV (iCloud app-specific password etc.) sits after the
  // dedicated Google/Outlook calendars but ahead of Calendly: it supports
  // REAL free/busy + booking, while Calendly can only hand out links.
  const directCaldavId = await getActiveCaldavConnectionId(businessId);
  if (directCaldavId) {
    return {
      provider: "caldav",
      providerConfigKey: CALDAV_DIRECT_KEY,
      connectionId: directCaldavId
    };
  }

  // Direct (PAT) Calendly: after the dedicated Google/Outlook calendars,
  // before the broad workspace fallbacks. The only Calendly path, the
  // legacy Nango "calendly" fallback key was removed (dead code; production
  // never had live Nango Calendly connections).
  const directCalendlyId = await getActiveCalendlyConnectionId(businessId);
  if (directCalendlyId) {
    return {
      provider: "calendly",
      providerConfigKey: CALENDLY_DIRECT_KEY,
      connectionId: directCalendlyId
    };
  }

  return calendarPrimary(rows, FALLBACK_CALENDAR_KEYS);
}

/**
 * EVERY active direct-Calendly connection as a resolved conn, oldest
 * (primary) first. Booking-DETECTION surfaces (calendar-trigger poll,
 * booking precheck/goals, attendee lookups) iterate these so a booking on
 * ANY linked Calendly account is seen, a business can link several (e.g.
 * a teammate's own Calendly). Single-calendar surfaces keep resolving
 * through {@link resolveCalendarConnection}, which returns the primary.
 */
export async function listCalendlyCalendarConnections(
  businessId: string
): Promise<ResolvedVoiceConnection[]> {
  const rows = await listActiveCalendlyConnections(businessId);
  return rows.map((row) => ({
    provider: "calendly" as const,
    providerConfigKey: CALENDLY_DIRECT_KEY,
    connectionId: row.id
  }));
}

/**
 * A workspace calendar we can CREATE calendars and events on. Always Google
 * or Microsoft: no other provider exposes a calendar-create API.
 */
export type ResolvedCalendarHost = ResolvedVoiceConnection & {
  provider: "google" | "microsoft";
};

/**
 * Where the shared "NewCoworker" calendar should live, resolved INDEPENDENTLY
 * of which provider owns the business's bookings.
 *
 * This is deliberately not `resolveCalendarConnection`. That function answers
 * "who takes the booking?", and a dedicated scheduling platform wins it, so
 * a merchant who books on Vagaro but runs the rest of their business on
 * Google Workspace resolved to Vagaro, `isWorkspaceCalendarProvider` said no,
 * and they silently got NO team calendar at all. That is backwards: the
 * calendar is a place to SHOW the team what is booked, and a Google Workspace
 * account is a perfectly good place to show it no matter who took the
 * booking.
 *
 * So this looks only at `workspace_oauth_connections`, preferring a dedicated
 * calendar connection over the broad all-in-one one, exactly as calendar
 * resolution does. Null when the business has neither, which is the honest
 * answer: Vagaro, Acuity and Calendly have no calendar-create API, and
 * CalDAV's MKCALENDAR is not dependable (iCloud refuses it).
 */
export async function resolveSharedCalendarHost(
  businessId: string
): Promise<ResolvedCalendarHost | null> {
  const rows = await listWorkspaceOAuthConnections(businessId);
  const host = firstMatch(rows, NATIVE_CALENDAR_KEYS) ?? firstMatch(rows, FALLBACK_CALENDAR_KEYS);
  // Safe narrow: every workspace-row key is Google or Microsoft (firstMatch).
  return host as ResolvedCalendarHost | null;
}

/** A mailbox connection is always Google or Microsoft, never Calendly. */
export type ResolvedEmailConnection = ResolvedVoiceConnection & {
  provider: "google" | "microsoft";
};

export async function resolveEmailConnection(
  businessId: string
): Promise<ResolvedEmailConnection | null> {
  // Safe narrow: workspace-row resolution only ever produces
  // google/microsoft providers (see firstMatch).
  // "mail" rather than "any": a Google row that granted only Calendar precedes
  // `outlook` in EMAIL_KEYS, so without this it shadows a working Outlook
  // mailbox and every send resolves to a 403. See canServe.
  return (await resolveVoiceConnection(
    businessId,
    EMAIL_KEYS,
    "mail"
  )) as ResolvedEmailConnection | null;
}

/**
 * Every active mail-capable workspace connection, preferred keys first.
 *
 * `resolveEmailConnection` still answers "which mailbox is the default".
 * This answers "which mailboxes may the coworker send from", so a business
 * with three Google accounts is not collapsed to the one key that sorts
 * first. Inactive, needs-reauth, dead-nango, and non-mail grants are out,
 * the same `canServe(..., "mail")` rule the default resolver uses.
 */
export async function listMailCapableConnections(businessId: string) {
  const rows = await listWorkspaceOAuthConnections(businessId);
  const capable = rows.filter(
    (row) => isEmailProviderConfigKey(row.provider_config_key) && canServe(row, "mail")
  );
  capable.sort(
    (a, b) => mailKeyRank(a.provider_config_key) - mailKeyRank(b.provider_config_key)
  );
  return capable;
}

function mailKeyRank(key: string): number {
  return (EMAIL_PROVIDER_CONFIG_KEYS as readonly string[]).indexOf(key);
}
