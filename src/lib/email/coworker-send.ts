/**
 * Which connected mailbox a coworker email leaves from.
 *
 * AiFlow steps already pin a sender. The coworker tools (dashboard chat,
 * owner surfaces, SMS, voice) used to call `resolveEmailConnection`, which
 * returns ONE mailbox, and the prompt said that address could not be
 * changed. A business with three Google accounts was told, and mailed,
 * as if only the default existed.
 *
 * `fromAccount` is optional. Omit it and the send stays on today's default
 * (`sendFromOwnerMailbox` / `resolveEmailConnection`). Pass a connected
 * mailbox email and the send uses that connection, after it is checked
 * against the business's active mail-capable rows.
 */

import { connectionEmail } from "@/lib/email/mailbox-options";
import {
  sendFromMailboxConnection,
  sendFromOwnerMailbox,
  type OwnerMailboxSendArgs,
  type OwnerMailboxSendResult
} from "@/lib/email/owner-mailbox";
import {
  listMailCapableConnections,
  providerFromKey
} from "@/lib/voice-tools/connections";
import { isPlausibleEmail } from "../../../supabase/functions/_shared/email_shape";

export type CoworkerMailSender = {
  email: string;
  provider: "google" | "microsoft";
  providerConfigKey: string;
  connectionId: string;
};

type MailSenderRow = {
  provider_config_key: string;
  connection_id: string;
  metadata: Record<string, unknown> | null;
};

/** A metadata address that is actually an email, or null. */
function mailboxEmailFromMetadata(
  metadata: Record<string, unknown> | null | undefined
): string | null {
  const raw = connectionEmail(metadata ?? {});
  if (!raw) return null;
  const email = raw.trim().toLowerCase();
  return isPlausibleEmail(email) ? email : null;
}

/** De-duplicated mailbox emails, first occurrence wins, non-emails dropped. */
function uniqueMailboxEmails(addresses: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of addresses) {
    const email = raw.trim().toLowerCase();
    if (!isPlausibleEmail(email) || seen.has(email)) continue;
    seen.add(email);
    out.push(email);
  }
  return out;
}

/**
 * One sender per distinct mailbox email. Rows whose metadata has no email
 * cannot be chosen by `fromAccount` (the default resolver can still use
 * them). Preferred-key order is the caller's job; first row for an email
 * wins.
 */
function mailSendersFromRows(rows: readonly MailSenderRow[]): CoworkerMailSender[] {
  const seen = new Set<string>();
  const out: CoworkerMailSender[] = [];
  for (const row of rows) {
    const email = mailboxEmailFromMetadata(row.metadata);
    if (!email || seen.has(email)) continue;
    seen.add(email);
    out.push({
      email,
      provider: providerFromKey(row.provider_config_key),
      providerConfigKey: row.provider_config_key,
      connectionId: row.connection_id
    });
  }
  return out;
}

export async function listCoworkerMailSenders(businessId: string): Promise<CoworkerMailSender[]> {
  const rows = await listMailCapableConnections(businessId);
  return mailSendersFromRows(rows);
}

/**
 * Ground-truth label for the integrations line. Several addresses are named
 * in full so the model cannot answer "one mailbox" from this line.
 */
export function formatConnectedMailboxes(addresses: readonly string[]): string {
  const list = uniqueMailboxEmails(addresses);
  if (list.length === 0) return "not connected";
  if (list.length === 1) return `connected: ${list[0]}`;
  return `connected: ${list.join(", ")}. Several mailboxes are connected; never say only one is.`;
}

/**
 * The sentence the email tool's own description leads with. Lists every
 * address when we know them, and forbids the "only one mailbox" claim
 * whenever the list is not exactly one.
 */
export function describeCoworkerSendEmail(addresses: readonly string[]): string {
  const list = uniqueMailboxEmails(addresses);
  const choice =
    "Optional from (also accepted as fromAccount) is the connected mailbox email to send from. " +
    "Omit it to use the default mailbox, the same one used when no account is named.";
  if (list.length === 0) {
    return (
      "You can send email from a connected mailbox. The platform sends it on your behalf. " +
      choice +
      " Never say there is only one connected mailbox unless you were given exactly one address."
    );
  }
  if (list.length === 1) {
    return (
      `You can send email from the connected mailbox ${list[0]}. The platform sends it on your behalf. ` +
      choice
    );
  }
  return (
    `You can send email from any of these connected mailboxes: ${list.join(", ")}. ` +
    "The platform sends it on your behalf. " +
    choice +
    " Several mailboxes are connected. Never say that only one mailbox is connected."
  );
}

/**
 * Per-turn instruction for channels whose tool schema is seeded once
 * (SMS). Null when nothing is connected, so the prompt does not invent a
 * mailbox. The tool description points at this line.
 */
export function coworkerMailboxInstruction(addresses: readonly string[]): string | null {
  const list = uniqueMailboxEmails(addresses);
  if (list.length === 0) return null;
  if (list.length === 1) {
    return (
      `CONNECTED MAILBOXES: ${list[0]}. ` +
      "send_email and send_follow_up_email can send from this mailbox. " +
      "Omit fromAccount to use the default mailbox."
    );
  }
  return (
    `CONNECTED MAILBOXES: ${list.join(", ")}. ` +
    "Several mailboxes are connected. Never say that only one mailbox is connected. " +
    "Pass fromAccount as one of these addresses to choose the sender. " +
    "Omit fromAccount to use the default mailbox."
  );
}

export type CoworkerEmailArgs = OwnerMailboxSendArgs & {
  /** Connected mailbox email. Omit or blank to keep the default mailbox. */
  fromAccount?: string | null;
};

/**
 * Send as `fromAccount` when it matches an active mail-capable connection.
 * Anything else is refused with the addresses that WOULD have matched, so
 * the model can correct itself instead of mailing from the default.
 * No fromAccount: today's `sendFromOwnerMailbox` behavior, unchanged.
 */
export async function sendCoworkerEmail(
  businessId: string,
  args: CoworkerEmailArgs
): Promise<OwnerMailboxSendResult | { ok: false; detail: string }> {
  const requested = (args.fromAccount ?? "").trim().toLowerCase();
  if (!requested) return sendFromOwnerMailbox(businessId, args);
  const senders = await listCoworkerMailSenders(businessId);
  const match = senders.find((sender) => sender.email === requested);
  if (!match) {
    const listed = senders.map((sender) => sender.email).join(", ");
    return { ok: false, detail: `unknown_from_account:${listed || "none"}` };
  }
  return sendFromMailboxConnection(
    businessId,
    {
      provider: match.provider,
      providerConfigKey: match.providerConfigKey,
      connectionId: match.connectionId
    },
    args
  );
}
