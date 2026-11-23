/**
 * Outbound sender identity for flow sends, shared by the ai-flow-worker, the
 * scheduled-sms path, and the skip-if-booked recovery script, so the three
 * cannot drift apart again.
 *
 * SMS sender precedence (the worker and scheduled-sms used to inline this,
 * and the recovery script printed businesses.phone instead, a number the
 * worker never sends from):
 *   1. business_telnyx_settings.telnyx_sms_from_e164 (tenant settings)
 *   2. TELNYX_SMS_FROM_E164 env fallback (platform default)
 *   3. neither: no sender. The worker fails the send; a dry run must warn.
 *
 * Email sender (send_email steps): the worker sends from the tenant's own AI
 * mailbox, tenant_mailboxes.local_part @ TENANT_EMAIL_DOMAIN (default domain
 * newcoworker.com; the local part defaults to the business UUID and the
 * worker creates that row on first send). This module mirrors only the
 * address computation, never the worker's self-heal insert, so a dry-run
 * read stays read-only.
 *
 * Pure functions, no I/O: the callers fetch the rows and pass them in, so
 * this is unit-testable from vitest and importable from both the Deno edge
 * functions and the Node oneshot scripts.
 */

export type SmsSenderSource = "tenant_settings" | "env_fallback" | "none";

export interface SmsSenderResolution {
  from: string | null;
  source: SmsSenderSource;
}

/**
 * Resolve the SMS sender with the worker's precedence. A tenant number wins
 * when it is a non-empty string; otherwise the env fallback; otherwise none.
 * The checks match the worker's inline logic exactly (non-empty string
 * wins, no trimming), so swapping a call site to this resolver changes no
 * behavior.
 */
export function resolveSmsSender(args: {
  tenantFromE164?: string | null;
  envFromE164?: string | null;
}): SmsSenderResolution {
  const tenant = args.tenantFromE164 ?? "";
  if (tenant.length > 0) return { from: tenant, source: "tenant_settings" };
  const env = args.envFromE164 ?? "";
  if (env.length > 0) return { from: env, source: "env_fallback" };
  return { from: null, source: "none" };
}

/** One dry-run line naming the resolved SMS sender and where it came from. */
export function describeSmsSender(resolution: SmsSenderResolution): string {
  if (resolution.from === null) {
    return "WARNING: no SMS sender number configured (no business_telnyx_settings.telnyx_sms_from_e164 and no TELNYX_SMS_FROM_E164 env fallback); recovered SMS sends will fail at send time.";
  }
  const sourceLabel =
    resolution.source === "tenant_settings"
      ? "tenant Telnyx settings (business_telnyx_settings.telnyx_sms_from_e164)"
      : "platform env fallback (TELNYX_SMS_FROM_E164)";
  return `Sender number for recovered sends: ${resolution.from} (from ${sourceLabel})`;
}

export type TenantMailboxSource = "tenant_mailbox" | "default";

export interface TenantMailboxResolution {
  from: string;
  address: string;
  source: TenantMailboxSource;
}

/**
 * Resolve the tenant mailbox address the worker sends flow email from.
 * Mirrors ensureMailboxIdentity's address computation only: a stored
 * local_part wins, otherwise the business UUID is the local part (the worker
 * creates that mailbox row on first send, so the script must NOT insert it).
 * The domain defaults to newcoworker.com when TENANT_EMAIL_DOMAIN is unset.
 */
export function resolveTenantMailboxAddress(args: {
  localPart?: string | null;
  businessId: string;
  businessName?: string | null;
  domain?: string | null;
}): TenantMailboxResolution {
  const domainRaw = (args.domain ?? "").trim().toLowerCase();
  const domain = domainRaw.length > 0 ? domainRaw : "newcoworker.com";
  const localPart = args.localPart ?? "";
  const effective =
    localPart.length > 0 ? localPart.toLowerCase() : args.businessId.toLowerCase();
  const address = `${effective}@${domain}`;
  const name = (args.businessName ?? "").trim();
  return {
    from: name.length > 0 ? `${name} <${address}>` : address,
    address,
    source: localPart.length > 0 ? "tenant_mailbox" : "default"
  };
}

/** One dry-run line naming the resolved email from-address and its source. */
export function describeTenantMailbox(resolution: TenantMailboxResolution): string {
  const sourceLabel =
    resolution.source === "tenant_mailbox"
      ? "tenant mailbox (tenant_mailboxes.local_part)"
      : "default (business UUID; the worker creates the mailbox row on first send)";
  return `Email from-address for recovered sends: ${resolution.from} (from ${sourceLabel})`;
}

// ---------------------------------------------------------------------------
// Owner-mailbox (fromConnectionId) sends
// ---------------------------------------------------------------------------
//
// A send_email step with fromConnectionId does NOT send from the tenant
// mailbox: the worker calls the platform gateway, which sends through the
// owner's connected Gmail/Outlook (see deliverFlowEmail /
// deliverOwnerMailboxEmail in the ai-flow-worker and the
// /api/aiflows/send-owner-email route). The resolution below mirrors that
// route's checks against workspace_oauth_connections, so the recovery
// dry run can print what the send will actually go out as and verify the
// connection exists for this business before anything is created.
//
// Source of truth for the provider keys and the provider name mapping:
// this module is canonical. src/lib/voice-tools/connections.ts re-exports
// these three (it cannot hold its own copy: the two lists used to be
// duplicated verbatim with no guard, so a new provider key in one would
// silently drift from the other). The parity test in
// tests/ai-flows-skip-if-booked.test.ts pins the re-export by reference
// equality. The dead-transport rule (a nango row is no longer
// connected) mirrors src/lib/ai-flows/mailbox-steps.ts
// (validateMailboxConnectionSteps) and src/lib/workspace/dead-nango.ts.

/** Provider keys that carry an email mailbox. */
export const EMAIL_PROVIDER_CONFIG_KEYS = ["google-mail", "gmail", "google", "outlook"] as const;

/** "google" for the Google keys, "microsoft" for everything else (Outlook). */
export function providerFromKey(key: string): "google" | "microsoft" {
  return key.startsWith("google") || key === "gmail" ? "google" : "microsoft";
}

/** True when the connection row is an email mailbox (Gmail or Outlook). */
export function isEmailProviderConfigKey(key: string): boolean {
  return (EMAIL_PROVIDER_CONFIG_KEYS as readonly string[]).includes(key);
}

/** Minimal shape of a workspace_oauth_connections row the dry run reads. */
export type OwnerMailboxConnectionRow = {
  id: string;
  provider_config_key: string;
  transport: string;
  is_active: boolean;
};

export type OwnerMailboxResolution =
  | { status: "ok"; provider: "google" | "microsoft"; connectionId: string }
  | { status: "not_found"; connectionId: string }
  | { status: "not_email"; providerConfigKey: string; connectionId: string }
  | { status: "disconnected"; connectionId: string };

/**
 * Resolve a send_email fromConnectionId against the business's connections.
 * The same checks the send-owner-email route makes: the row must exist for
 * this business, be live (active, and not a dead nango leftover), and be an
 * email provider.
 */
export function resolveOwnerMailboxConnection(
  connections: OwnerMailboxConnectionRow[],
  connectionId: string
): OwnerMailboxResolution {
  const row = connections.find((c) => c.id === connectionId);
  if (!row) return { status: "not_found", connectionId };
  if (!row.is_active || row.transport === "nango") return { status: "disconnected", connectionId };
  if (!isEmailProviderConfigKey(row.provider_config_key)) {
    return { status: "not_email", providerConfigKey: row.provider_config_key, connectionId };
  }
  return { status: "ok", provider: providerFromKey(row.provider_config_key), connectionId };
}

/** One dry-run line for an owner-mailbox email step, or a loud warning. */
export function describeOwnerMailboxConnection(
  resolution: OwnerMailboxResolution,
  stepId: string
): string {
  if (resolution.status === "ok") {
    return `Email step ${stepId} sends as owner via ${resolution.provider} connection ${resolution.connectionId}`;
  }
  if (resolution.status === "not_found") {
    return `WARNING: email step ${stepId} uses connection ${resolution.connectionId}, which is not connected for this business; the worker will fail the send.`;
  }
  if (resolution.status === "disconnected") {
    return `WARNING: email step ${stepId} uses connection ${resolution.connectionId}, which is no longer connected for this business; the worker will fail the send. (The owner send path itself does not check is_active, so an inactive connection would still be attempted there; the dry run flags it here so it is fixed before the send.)`;
  }
  return `WARNING: email step ${stepId} uses connection ${resolution.connectionId} (${resolution.providerConfigKey}), which is not an email mailbox; the worker will fail the send.`;
}
