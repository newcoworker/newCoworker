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
