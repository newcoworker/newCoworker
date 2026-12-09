/**
 * send_sms, an MCP connector's outbound text tool.
 *
 * Reuses the EXACT metered send path as the dashboard compose box and the
 * public REST API (`sendTelnyxSms` with `meterBusinessId`), so monthly SMS
 * caps and per-second throttles apply identically no matter which surface
 * initiated the send. Logged to `sms_outbound_log` with source 'mcp' (or
 * 'mcp_chatgpt' on the ChatGPT route). The dashboard label is the OAuth
 * client's registered name, stored beside the log row, not a guessed vendor.
 */

import { z } from "zod";
import {
  McpToolError,
  requireMcpBusinessRole,
  resolveMcpBusinessId
} from "@/lib/mcp/auth";
import { defineMcpTool, TOOL_BEHAVIOR } from "@/lib/mcp/tooling";
import { normalizePhoneArg } from "@/lib/mcp/tools/read";
import { connectorClientDisplayName } from "@/lib/mcp/connector-client-name";
import { getMcpOAuthClient } from "@/lib/mcp/oauth-store";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { checkDoNotContactByPhone } from "@/lib/do-not-contact/guard";
import { rateLimit } from "@/lib/rate-limit";
import { applyOwnerCorrectionEffects } from "@/lib/sms/owner-manual-correction";

const OAUTH_CLIENT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Same ceiling as the public REST API's send endpoint: above any human
// pace, below anything that could drain a monthly SMS pool in one hour.
const MCP_SMS_SEND_RATE = { interval: 60 * 1000, maxRequests: 60 };

// Every clock time in a message body carries a named timezone (KYP/Ayanna
// Jul 20 2026: a "3:00 PM" confirmation with no timezone went to a
// Central-time lead about an Eastern-time call, a plausible no-show cause).
const MCP_TIMEZONE_RULE =
  ' If the message mentions a clock time, always include the timezone (e.g. "1:00 PM Eastern", never a bare "1:00 PM"), and when the recipient is known to be in a different timezone, give the time in THEIR timezone too.';

const CONTACT_NAME_ARG = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .optional()
  .describe(
    "The recipient's name, when known, files them as a contact so the send is never to an invisible number. An existing contact's name is never overwritten."
  );

/**
 * Outbound-first recipients must exist as contacts (KYP/Ayanna, Jul 20 2026:
 * a number the owner texted twice via this connector had NO contact row, so
 * the assistant later denied any record of her). Rollup only, deliberately
 * NOT the capture path's contact_created event, so an owner-initiated
 * outbound never triggers lead-follow-up automations. Best-effort: a failed
 * upsert never fails a message that already went out.
 */
async function upsertRecipientContact(
  businessId: string,
  to: string,
  channel: "sms" | "whatsapp",
  contactName: string | null | undefined,
  db: Awaited<ReturnType<typeof createSupabaseServiceClient>>
): Promise<void> {
  try {
    const { recordInteractionAndIncrement } = await import("@/lib/customer-memory/db");
    await recordInteractionAndIncrement(
      businessId,
      to,
      channel,
      { displayName: contactName?.trim() || null },
      db
    );
  } catch (err) {
    const { logger } = await import("@/lib/logger");
    logger.warn(`mcp ${channel === "sms" ? "sms" : "whatsapp"}: contact upsert failed`, {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

export const sendSmsTool = defineMcpTool({
  name: "send_sms",
  title: "Send a text message",
  annotations: TOOL_BEHAVIOR.writeExternal,
  outputSchema: z.object({
    sent: z.boolean(),
    to: z.string(),
    message_id: z.string().nullable(),
    channel: z.string(),
    /** A held text: queued for 9:00 AM lead local instead of going out. */
    scheduled: z.boolean().optional(),
    /** UTC instant a held text is queued for. */
    send_at: z.string().optional(),
    /** The same instant, lead local, for the model to quote back. */
    send_at_local: z.string().optional(),
    /** A text skipped as a duplicate of a reminder the business already sends. */
    skipped: z.boolean().optional(),
    reason: z.string().optional(),
    /** Human-readable hold or skip note for the model to relay. */
    detail: z.string().optional()
  }),
  description:
    "Send a text message to a customer from the business's phone number. Counts against the business's monthly SMS quota exactly like a dashboard send; the message appears in the owner's Text history. When the business has the quiet-hours hold turned on, a text outside 9:00 AM to 8:00 PM lead local time is queued for 9:00 AM lead local instead of going out, and a text duplicating a confirmation or reminder the business's reminder flow already sends is skipped; the result says which happened and when." +
    MCP_TIMEZONE_RULE,
  schema: {
    business_id: z
      .string()
      .uuid()
      .optional()
      .describe("Business to send from. Optional when the account has exactly one business."),
    to: z.string().describe("Recipient phone number (any common format)."),
    text: z.string().min(1).max(1600).describe("Message body (1600 chars max)."),
    contact_name: CONTACT_NAME_ARG
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "operate_messages");
    const to = normalizePhoneArg(args.to);

    const limiter = rateLimit(`mcp-sms:${businessId}`, MCP_SMS_SEND_RATE);
    if (!limiter.success) {
      throw new McpToolError("SMS rate limit exceeded, retry in a minute.");
    }

    const db = await createSupabaseServiceClient();
    // Do-not-contact flag OR DNC tag, checked in the handler, not only
    // inside the quiet-hours gate below: that gate returns early when quiet
    // hours are off, so a tag-only contact would otherwise be texted. A
    // lookup error fails closed, like an opt-out read failure.
    const dnc = await checkDoNotContactByPhone(businessId, to, db);
    if (!dnc.ok || dnc.blocked) {
      return {
        sent: false,
        to,
        message_id: null,
        channel: "sms",
        skipped: true,
        reason: "do_not_contact",
        detail: !dnc.ok
          ? "Could not confirm the recipient is contactable, so the text was not sent."
          : dnc.matchedBy === "tag"
            ? "The recipient carries a Do Not Contact tag."
            : "The recipient asked not to be contacted."
      };
    }
    // Quiet-hours hold (opt-in per business, default OFF): outside 9:00 AM
    // to 8:00 PM lead local the text is queued for 9:00 AM lead local, and
    // a confirmation the business's reminder flow already sends is skipped.
    // Runs before any Telnyx call, so a held or skipped text never touches
    // the metered send path. The gate is dynamically imported so the MCP
    // route's static graph does not gain the scheduling module's tree.
    const { decideMcpTextQuiet, queueHeldMcpText } = await import(
      "@/lib/mcp/text-quiet-gate"
    );
    const gate = await decideMcpTextQuiet({ businessId, to, text: args.text, db });
    if (gate.action === "skip") {
      return {
        sent: false,
        to,
        message_id: null,
        channel: "sms",
        skipped: true,
        reason: gate.reason,
        detail: gate.detail
      };
    }
    if (gate.action === "schedule") {
      try {
        await queueHeldMcpText({
          businessId,
          to,
          text: args.text,
          sendAtIso: gate.sendAtIso,
          db
        });
      } catch (err) {
        throw new McpToolError(
          err instanceof Error ? err.message : "The text could not be queued."
        );
      }
      // The sweep does not upsert, so the schedule path must: otherwise the
      // number can still have no contact row after the held text goes out.
      // Best-effort, same as the immediate send: a failed upsert never
      // fails a successful queue.
      await upsertRecipientContact(businessId, to, "sms", args.contact_name, db);
      return {
        sent: false,
        to,
        message_id: null,
        channel: "sms",
        scheduled: true,
        send_at: gate.sendAtIso,
        send_at_local: gate.sendAtLocal,
        detail:
          `Held for quiet hours: outside 9:00 AM to 8:00 PM lead local, so ` +
          `this text is queued for ${gate.sendAtLocal} instead of going out now.`
      };
    }
    // Look up the name before the send so a slow or failed read cannot
    // change whether the text goes out. No client id (legacy token, or the
    // dashboard bridge) means no name: the bubble says "AI connector".
    let connectorName: string | null = null;
    if (auth.oauthClientId && OAUTH_CLIENT_ID.test(auth.oauthClientId)) {
      try {
        const client = await getMcpOAuthClient(auth.oauthClientId);
        connectorName = connectorClientDisplayName(client?.clientName);
      } catch (err) {
        const { logger } = await import("@/lib/logger");
        logger.warn("mcp sms: connector client lookup failed", {
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
    const { getTelnyxMessagingForBusiness, sendTelnyxSms } = await import(
      "@/lib/telnyx/messaging"
    );
    // resolveRcs: connector sends are customer-facing, same as dashboard compose.
    const config = await getTelnyxMessagingForBusiness(businessId, db, { resolveRcs: true });

    let telnyxMessageId: string;
    let channel: "sms" | "rcs";
    try {
      ({ id: telnyxMessageId, channel } = await sendTelnyxSms(config, to, args.text, {
        meterBusinessId: businessId
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new McpToolError(`Could not send: ${message}`.slice(0, 300));
    }

    // Best-effort log, the SMS already went out; a failed insert only means
    // the thread view misses the row (same policy as the dashboard compose).
    // The id is generated here so the client-name row can point at it
    // without a returning select.
    const logId = crypto.randomUUID();
    const { error: logErr } = await db.from("sms_outbound_log").insert({
      id: logId,
      business_id: businessId,
      to_e164: to,
      from_e164: config.fromE164 ?? null,
      body: args.text,
      // Route source, kept for the ChatGPT-vs-everyone split and the
      // Connected badge. The visible name is connectorName, not this value.
      source: auth.client === "chatgpt" ? "mcp_chatgpt" : "mcp",
      run_id: null,
      flow_id: null,
      telnyx_message_id: telnyxMessageId,
      channel
    });
    if (logErr) {
      const { logger } = await import("@/lib/logger");
      logger.error("mcp sms: outbound log insert failed", {
        businessId,
        error: logErr.message
      });
    } else if (connectorName) {
      const { error: nameErr } = await db.from("sms_outbound_connector_clients").insert({
        outbound_log_id: logId,
        business_id: businessId,
        client_name: connectorName
      });
      if (nameErr) {
        const { logger } = await import("@/lib/logger");
        logger.warn("mcp sms: connector client name insert failed", {
          businessId,
          error: nameErr.message
        });
      }
    }

    await upsertRecipientContact(businessId, to, "sms", args.contact_name, db);
    await applyOwnerCorrectionEffects({ businessId, toE164: to, text: args.text });

    return { sent: true, to, message_id: telnyxMessageId, channel };
  }
});

export const sendWhatsAppTool = defineMcpTool({
  name: "send_whatsapp",
  title: "Send a WhatsApp message",
  annotations: TOOL_BEHAVIOR.writeExternal,
  outputSchema: z.object({
    sent: z.boolean(),
    to: z.string(),
    message_id: z.string().nullable(),
    via: z.string().nullable(),
    /** A message skipped because the recipient asked not to be contacted. */
    skipped: z.boolean().optional(),
    reason: z.string().optional(),
    /** Human-readable skip note for the model to relay. */
    detail: z.string().optional()
  }),
  description:
    "Send a WhatsApp message to a customer from the business's connected WhatsApp Business number. Inside the recipient's 24-hour conversation window the text goes out as written; outside it, an approved template carries the message (Meta bills the business per template message). Fails with guidance when WhatsApp isn't connected." +
    MCP_TIMEZONE_RULE,
  schema: {
    business_id: z
      .string()
      .uuid()
      .optional()
      .describe("Business to send from. Optional when the account has exactly one business."),
    to: z.string().describe("Recipient phone number (any common format)."),
    text: z.string().min(1).max(1600).describe("Message body (1600 chars max)."),
    contact_name: CONTACT_NAME_ARG
  },
  handler: async (args, auth) => {
    const businessId = await resolveMcpBusinessId(auth, args.business_id);
    await requireMcpBusinessRole(auth, businessId, "operate_messages");
    const to = normalizePhoneArg(args.to);

    const limiter = rateLimit(`mcp-whatsapp:${businessId}`, MCP_SMS_SEND_RATE);
    if (!limiter.success) {
      throw new McpToolError("WhatsApp rate limit exceeded, retry in a minute.");
    }

    // Same gate as send_sms: a flagged contact or a DNC tag is never
    // messaged, and a lookup error fails closed.
    const db = await createSupabaseServiceClient();
    const dnc = await checkDoNotContactByPhone(businessId, to, db);
    if (!dnc.ok || dnc.blocked) {
      return {
        sent: false,
        to,
        message_id: null,
        via: null,
        skipped: true,
        reason: "do_not_contact",
        detail: !dnc.ok
          ? "Could not confirm the recipient is contactable, so the message was not sent."
          : dnc.matchedBy === "tag"
            ? "The recipient carries a Do Not Contact tag."
            : "The recipient asked not to be contacted."
      };
    }

    const { deliverWhatsApp } = await import("@/lib/whatsapp/deliver");
    const delivered = await deliverWhatsApp({
      businessId,
      to,
      text: args.text,
      audience: "contact"
    });
    if (!delivered.ok) {
      if (delivered.reason === "not_connected") {
        throw new McpToolError(
          "WhatsApp is not connected for this business, connect it under Dashboard → Integrations → WhatsApp Business."
        );
      }
      if (delivered.reason === "connection_inactive") {
        throw new McpToolError(
          "The WhatsApp connection is inactive or expired: reconnect it under Dashboard, Integrations, WhatsApp Business."
        );
      }
      if (delivered.reason === "template_not_approved") {
        throw new McpToolError(
          "The recipient hasn't messaged on WhatsApp in the last 24 hours and the message template is still in Meta review, use send_sms instead."
        );
      }
      throw new McpToolError(
        `Could not send: ${delivered.reason}${delivered.detail ? ` (${delivered.detail})` : ""}`.slice(
          0,
          300
        )
      );
    }

    // db was created above, before the do-not-contact gate, and is reused
    // here so the post-send upsert never opens a second client.
    await upsertRecipientContact(businessId, to, "whatsapp", args.contact_name, db);
    await applyOwnerCorrectionEffects({ businessId, toE164: to, text: args.text });

    return { sent: true, to, message_id: delivered.messageId, via: delivered.via };
  }
});

export const smsTools = [sendSmsTool, sendWhatsAppTool];
