/**
 * An owner or teammate who emails or CCs the coworker mailbox is handing
 * it a task. A stranger is not: their mail stays on the customer path.
 *
 * Lookup failures fail open onto that customer path (the mail is not
 * dropped, and it is not treated as an instruction). An always-allow rule
 * for owner_email_task accepts the task immediately. Otherwise it waits
 * for a yes or a no.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { getBusinessRoleForEmail } from "@/lib/db/business-members";
import { logger } from "@/lib/logger";
import { APPROVAL_SMS_TTL_MS } from "../../../supabase/functions/_shared/ai_flows/reply_binding";
import {
  authorizedSenderRole,
  bareEmailAddress,
  emailSenderAuthenticated,
  emailThreadKey,
  ownerEmailSource
} from "../../../supabase/functions/_shared/ai_flows/owner_approval_reply";
import { matchingAlwaysAllowRule } from "@/lib/owner-approvals/rules";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

export type OwnerEmailHandoffInput = {
  to: string;
  from: string;
  subject: string;
  text: string;
  messageId: string;
  ccAddresses?: string[];
  toAddresses?: string[];
  inReplyTo?: string | null;
  references?: string | null;
  /** Authentication-Results header. Owner handoff requires SPF or DKIM pass. */
  authenticationResults?: string | null;
};

export type OwnerEmailHandoffDeps = {
  /** Text the owner. Tests inject this. Production sends through Telnyx. */
  sendSms?: (to: string, text: string) => Promise<void>;
};

export type OwnerEmailHandoffResult =
  | { handled: false }
  | { handled: true; status: "queued" | "needs_approval"; taskId: string; duplicate: boolean }; // pragma: allowlist secret

export function hasOwnerHandoffHeaders(payload: {
  ccAddresses?: unknown;
  toAddresses?: unknown;
  inReplyTo?: unknown;
  references?: unknown;
}): boolean {
  return (
    payload.ccAddresses !== undefined ||
    payload.toAddresses !== undefined ||
    payload.inReplyTo !== undefined ||
    payload.references !== undefined
  );
}

function isUniqueViolation(error: { code?: string; message?: string }): boolean {
  if (error.code === "23505") return true; // pragma: allowlist secret
  return (error.message ?? "").toLowerCase().includes("duplicate");
}

function capList(values: readonly string[] | undefined): string[] {
  if (!values) return [];
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim().slice(0, 320);
    if (trimmed) out.push(trimmed);
    if (out.length >= 50) break;
  }
  return out;
}

async function rememberTodo(
  db: SupabaseClient,
  businessId: string,
  taskId: string,
  title: string,
  details: string
): Promise<void> {
  const inserted = await db
    .from("todos")
    .insert({
      business_id: businessId,
      title: title.slice(0, 200),
      details: details.slice(0, 2000),
      created_by: null
    })
    .select("id")
    .single();
  const todoId = (inserted.data as { id?: unknown } | null)?.id;
  if (inserted.error || typeof todoId !== "string") return;
  await db.from("owner_delegated_tasks").update({ todo_id: todoId }).eq("id", taskId).eq("business_id", businessId);
}

function taskAsk(label: string): string {
  return `Email task waiting: ${label}. Reply yes to take it on, or no to cancel.`.slice(0, 320);
}

/** Tell the owner a task is waiting. Failures never drop the task row. */
async function announceOwnerEmailTask(
  db: SupabaseClient,
  businessId: string,
  label: string,
  sendSms?: (to: string, text: string) => Promise<void>
): Promise<void> {
  const text = taskAsk(label);
  try {
    const noted = await db.from("notifications").insert({
      // notifications.id is a primary key with no default.
      id: crypto.randomUUID(),
      business_id: businessId,
      delivery_channel: "dashboard",
      status: "sent",
      payload: { source: "owner_email_task", label },
      kind: "owner_email_task",
      summary: text
    });
    if (noted.error) {
      logger.warn("owner email task notification failed", { businessId, error: noted.error.message });
    }
  } catch (err) {
    logger.warn("owner email task notification threw", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  try {
    const settings = await db
      .from("business_telnyx_settings")
      .select("forward_to_e164")
      .eq("business_id", businessId)
      .limit(1);
    if (settings.error || !Array.isArray(settings.data)) return;
    const row = settings.data[0] as { forward_to_e164?: unknown } | undefined;
    const to = typeof row?.forward_to_e164 === "string" ? row.forward_to_e164.trim() : "";
    if (!to) return;
    if (sendSms) {
      await sendSms(to, text);
      return;
    }
    const telnyx = await import("@/lib/telnyx/messaging");
    const config = await telnyx.getTelnyxMessagingForBusiness(businessId, db);
    await telnyx.sendTelnyxSms(config, to, text, {
      meterBusinessId: businessId,
      meterMode: "operational"
    });
  } catch (err) {
    logger.warn("owner email task text failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

export async function ingestOwnerDelegatedEmail(
  businessId: string,
  payload: OwnerEmailHandoffInput,
  client?: SupabaseClient,
  deps?: OwnerEmailHandoffDeps
): Promise<OwnerEmailHandoffResult> {
  const fromEmail = bareEmailAddress(payload.from);
  if (fromEmail.length < 3 || fromEmail.length > 320) return { handled: false };
  if (!emailSenderAuthenticated(payload.authenticationResults, fromEmail)) return { handled: false };
  const threadKey = emailThreadKey({
    messageId: payload.messageId,
    inReplyTo: payload.inReplyTo,
    references: payload.references
  });
  if (!threadKey || !payload.messageId.trim()) return { handled: false };

  /* c8 ignore next -- production client; tests inject one */
  const db = client ?? (await createSupabaseServiceClient());
  let role: string | null = null;
  try {
    role = await getBusinessRoleForEmail(businessId, fromEmail, db);
  } catch {
    return { handled: false };
  }
  // Same split as ownerHandoffDisposition: strangers are not a handoff,
  // and an always-allow rule is what accepts the task immediately.
  const sender = authorizedSenderRole(role);
  if (!sender) return { handled: false };
  const hasAlwaysAllow =
    (await matchingAlwaysAllowRule(businessId, { actionKind: "owner_email_task", flowId: null }, db)) != null;
  const plannedStatus = hasAlwaysAllow ? "queued" : "needs_approval";

  const subject = payload.subject.trim().slice(0, 500);
  const body = payload.text.trim().slice(0, 8000);
  const actionLabel = (subject || "Email task").slice(0, 200);
  const inserted = await db
    .from("owner_delegated_tasks")
    .insert({
      business_id: businessId,
      source: ownerEmailSource({ coworkerAddress: payload.to, ccAddresses: capList(payload.ccAddresses) }),
      status: plannedStatus,
      from_email: fromEmail,
      sender_role: sender,
      subject,
      body,
      message_id: payload.messageId.trim().slice(0, 998),
      in_reply_to: (payload.inReplyTo ?? "").trim().slice(0, 998) || null,
      references_header: (payload.references ?? "").trim().slice(0, 4000) || null,
      thread_key: threadKey,
      cc_addresses: capList(payload.ccAddresses),
      to_addresses: capList(payload.toAddresses),
      action_label: actionLabel,
      expires_at: new Date(Date.now() + APPROVAL_SMS_TTL_MS).toISOString()
    })
    .select("id, status")
    .single();

  if (inserted.error) {
    if (!isUniqueViolation(inserted.error)) return { handled: false };
    const existing = await db
      .from("owner_delegated_tasks")
      .select("id, status")
      .eq("business_id", businessId)
      .eq("message_id", payload.messageId.trim().slice(0, 998))
      .limit(1);
    const row = Array.isArray(existing.data) ? (existing.data[0] as { id?: unknown; status?: unknown } | undefined) : undefined;
    if (!row || typeof row.id !== "string") return { handled: false };
    const status = row.status === "queued" || row.status === "needs_approval" ? row.status : "needs_approval";
    return { handled: true, status, taskId: row.id, duplicate: true }; // pragma: allowlist secret
  }

  const created = inserted.data as { id?: unknown; status?: unknown } | null;
  if (!created || typeof created.id !== "string") return { handled: false };
  const status = created.status === "queued" || created.status === "needs_approval" ? created.status : plannedStatus;
  if (status === "queued") await rememberTodo(db, businessId, created.id, actionLabel, body);
  if (status === "needs_approval") await announceOwnerEmailTask(db, businessId, actionLabel, deps?.sendSms);
  return { handled: true, status, taskId: created.id, duplicate: false }; // pragma: allowlist secret
}
