/**
 * Deliver one inbound Ageless webhook: check the per-business token,
 * parse the body, file the contact, start follow-up, stamp last_webhook_at.
 */
import { logger } from "@/lib/logger";
import { getAgelessConnection, stampAgelessWebhook } from "@/lib/db/ageless-connections";
import { ingestAgelessLead } from "@/lib/ageless/ingest";
import { parseAgelessLead } from "@/lib/ageless/parse";
import { agelessWebhookAuthorized } from "@/lib/ageless/webhook-auth";

export type AgelessWebhookDelivery =
  | { ok: false; http: 401 | 400; message: string }
  | {
      ok: true;
      filed: boolean;
      reason: string | null;
      contactId: string | null;
      flowEnqueued: number;
      tierBlocked: boolean;
      flowError: string | null;
    };

export async function deliverAgelessWebhook(input: {
  businessId: string;
  presented: string | null | "conflict";
  body: unknown;
}): Promise<AgelessWebhookDelivery> {
  const conn = await getAgelessConnection(input.businessId);
  if (!conn || !conn.is_active) {
    logger.warn("ageless webhook refused", { businessId: input.businessId, reason: "connection" });
    return { ok: false, http: 401, message: "Invalid webhook token" };
  }
  const presented = input.presented === "conflict" ? null : input.presented;
  if (!agelessWebhookAuthorized(conn.webhook_token, presented)) {
    logger.warn("ageless webhook refused", { businessId: input.businessId, reason: "token" });
    return { ok: false, http: 401, message: "Invalid webhook token" };
  }
  const parsed = parseAgelessLead(input.body);
  if (!parsed.ok) {
    return { ok: false, http: 400, message: parsed.reason };
  }
  const result = await ingestAgelessLead(input.businessId, parsed.lead);
  if (!result.ok) {
    logger.warn("ageless webhook had no phone or email", { businessId: input.businessId });
    return {
      ok: true,
      filed: false,
      reason: result.reason,
      contactId: null,
      flowEnqueued: 0,
      tierBlocked: false,
      flowError: null
    };
  }
  await stampAgelessWebhook(input.businessId, new Date().toISOString());
  return {
    ok: true,
    filed: true,
    reason: null,
    contactId: result.contactId,
    flowEnqueued: result.flowEnqueued,
    tierBlocked: result.tierBlocked,
    flowError: result.flowError
  };
}
