import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/mcp/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/auth")>();
  return {
    ...actual,
    resolveMcpBusinessId: vi.fn(async (_auth, explicit?: string) => explicit ?? "biz-1"),
    requireMcpBusinessRole: vi.fn(async () => "owner")
  };
});
vi.mock("@/lib/rate-limit", () => ({ rateLimit: vi.fn() }));
vi.mock("@/lib/telnyx/messaging", () => ({
  getTelnyxMessagingForBusiness: vi.fn(),
  sendTelnyxSms: vi.fn()
}));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/whatsapp/deliver", () => ({ deliverWhatsApp: vi.fn() }));
vi.mock("@/lib/customer-memory/db", () => ({ recordInteractionAndIncrement: vi.fn() }));
vi.mock("@/lib/mcp/oauth-store", () => ({ getMcpOAuthClient: vi.fn() }));
// An owner-initiated outbound must never fire lead-follow-up automations:
// the tools use the rollup directly, so the contact_created hook stays cold.
vi.mock("@/lib/ai-flows/contact-event-hooks", () => ({ fireContactEvent: vi.fn() }));

const insertMock = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => ({
    from: vi.fn(() => ({ insert: insertMock }))
  }))
}));

import { requireMcpBusinessRole } from "@/lib/mcp/auth";
import { sendSmsTool, sendWhatsAppTool } from "@/lib/mcp/tools/sms";
import { rateLimit } from "@/lib/rate-limit";
import { getTelnyxMessagingForBusiness, sendTelnyxSms } from "@/lib/telnyx/messaging";
import { deliverWhatsApp } from "@/lib/whatsapp/deliver";
import { logger } from "@/lib/logger";
import { recordInteractionAndIncrement } from "@/lib/customer-memory/db";
import { fireContactEvent } from "@/lib/ai-flows/contact-event-hooks";
import { getMcpOAuthClient } from "@/lib/mcp/oauth-store";
import { runTool } from "./helpers/run-mcp-tool";

vi.mock("@/lib/do-not-contact/guard", () => ({
  checkDoNotContactByPhone: vi.fn(),
  checkDoNotContactByEmail: vi.fn()
}));
import { checkDoNotContactByEmail, checkDoNotContactByPhone } from "@/lib/do-not-contact/guard";

const guard = {
  phone: vi.mocked(checkDoNotContactByPhone),
  email: vi.mocked(checkDoNotContactByEmail)
};

const AUTH = { userId: "user-1", email: "owner@biz.com" };
const CONFIG = {
  apiKey: "k",
  messagingProfileId: "p",
  fromE164: "+15559998888"
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMcpBusinessRole).mockResolvedValue("owner");
  vi.mocked(rateLimit).mockReturnValue({
    success: true,
    limit: 60,
    remaining: 59,
    reset: 0
  });
  vi.mocked(getTelnyxMessagingForBusiness).mockResolvedValue(CONFIG);
  vi.mocked(sendTelnyxSms).mockResolvedValue({ id: "msg-1", channel: "sms" } as never);
  vi.mocked(recordInteractionAndIncrement).mockResolvedValue({} as never);
  insertMock.mockResolvedValue({ error: null });
  vi.mocked(getMcpOAuthClient).mockReset();
  guard.phone.mockResolvedValue({ ok: true, blocked: false, matchedBy: null });
  guard.email.mockResolvedValue({ ok: true, blocked: false, matchedBy: null });
});

describe("send_sms", () => {
  it("sends through the metered path and logs with source mcp", async () => {
    const result = await runTool(sendSmsTool, 
      { to: "555-000-1111", text: "hello" },
      AUTH
    );
    expect(requireMcpBusinessRole).toHaveBeenCalledWith(AUTH, "biz-1", "operate_messages");
    expect(sendTelnyxSms).toHaveBeenCalledWith(CONFIG, "+15550001111", "hello", {
      meterBusinessId: "biz-1"
    });
    expect(insertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: "biz-1",
        to_e164: "+15550001111",
        from_e164: "+15559998888",
        body: "hello",
        source: "mcp",
        telnyx_message_id: "msg-1",
        channel: "sms"
      })
    );
    expect(result).toEqual({
      sent: true,
      to: "+15550001111",
      message_id: "msg-1",
      channel: "sms"
    });
  });

  it("nulls the from number in the log when unset", async () => {
    vi.mocked(getTelnyxMessagingForBusiness).mockResolvedValue({
      apiKey: "k",
      messagingProfileId: "p"
    });
    await runTool(sendSmsTool, { to: "+15550001111", text: "x" }, AUTH);
    expect(insertMock).toHaveBeenCalledWith(expect.objectContaining({ from_e164: null }));
  });

  it("refuses when the per-business rate limit is hit", async () => {
    vi.mocked(rateLimit).mockReturnValue({
      success: false,
      limit: 60,
      remaining: 0,
      reset: 0
    });
    await expect(
      runTool(sendSmsTool, { to: "+15550001111", text: "x" }, AUTH)
    ).rejects.toThrow(/rate limit/i);
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });

  it("surfaces quota/send failures as tool errors", async () => {
    vi.mocked(sendTelnyxSms).mockRejectedValue(new Error("Monthly SMS limit reached"));
    await expect(
      runTool(sendSmsTool, { to: "+15550001111", text: "x" }, AUTH)
    ).rejects.toThrow(/Could not send: Monthly SMS limit reached/);

    vi.mocked(sendTelnyxSms).mockRejectedValue("weird failure");
    await expect(
      runTool(sendSmsTool, { to: "+15550001111", text: "x" }, AUTH)
    ).rejects.toThrow(/Could not send: weird failure/);
  });

  it("still reports success when the outbound log insert fails", async () => {
    insertMock.mockResolvedValue({ error: { message: "insert down" } });
    const result = (await runTool(sendSmsTool, 
      { to: "+15550001111", text: "x" },
      AUTH
    )) as { sent: boolean };
    expect(result.sent).toBe(true);
    expect(logger.error).toHaveBeenCalledWith(
      "mcp sms: outbound log insert failed",
      expect.objectContaining({ error: "insert down" })
    );
  });

  it("tells the composing model to include timezones on quoted times (KYP/Ayanna Jul 20 2026)", () => {
    // The body is authored by the connected model, so the tool description is
    // the lever: a "3:00 PM" confirmation with no timezone sent a Central-time
    // lead the wrong hour for an Eastern-time call.
    expect(sendSmsTool.description).toMatch(/timezone/i);
    expect(sendWhatsAppTool.description).toMatch(/timezone/i);
  });

  it("upserts the recipient as a contact after a successful send (outbound-first numbers must exist)", async () => {
    await runTool(sendSmsTool, { to: "555-000-1111", text: "hello" }, AUTH);
    expect(recordInteractionAndIncrement).toHaveBeenCalledWith(
      "biz-1",
      "+15550001111",
      "sms",
      { displayName: null },
      expect.anything()
    );
    // Rollup only, owner-initiated outreach must never trigger
    // contact_created lead-follow-up automations.
    expect(fireContactEvent).not.toHaveBeenCalled();
  });

  it("passes contact_name through to the upsert (existing names are never clobbered by the RPC)", async () => {
    await runTool(sendSmsTool, 
      { to: "+13127310559", text: "hello", contact_name: "  Ayanna  " },
      AUTH
    );
    expect(recordInteractionAndIncrement).toHaveBeenCalledWith(
      "biz-1",
      "+13127310559",
      "sms",
      { displayName: "Ayanna" },
      expect.anything()
    );
  });

  it("a failed contact upsert logs and never fails the sent message (Error AND string shapes)", async () => {
    vi.mocked(recordInteractionAndIncrement).mockRejectedValue(new Error("rollup down"));
    const result = (await runTool(sendSmsTool, 
      { to: "+15550001111", text: "x" },
      AUTH
    )) as { sent: boolean };
    expect(result.sent).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "mcp sms: contact upsert failed",
      expect.objectContaining({ error: "rollup down" })
    );

    vi.mocked(recordInteractionAndIncrement).mockRejectedValue("rollup string blast");
    const again = (await runTool(sendSmsTool, 
      { to: "+15550001111", text: "x" },
      AUTH
    )) as { sent: boolean };
    expect(again.sent).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "mcp sms: contact upsert failed",
      expect.objectContaining({ error: "rollup string blast" })
    );
  });

  it("skips the contact upsert when the send itself failed", async () => {
    vi.mocked(sendTelnyxSms).mockRejectedValue(new Error("Monthly SMS limit reached"));
    await expect(
      runTool(sendSmsTool, { to: "+15550001111", text: "x" }, AUTH)
    ).rejects.toThrow(/Could not send/);
    expect(recordInteractionAndIncrement).not.toHaveBeenCalled();
  });

  it("refuses a tag-only do-not-contact lead even when quiet hours are off", async () => {
    // The old quiet-hours gate returned early when quiet hours were off,
    // so the DNC check must sit in the handler, not inside that gate.
    guard.phone.mockResolvedValue({ ok: true, blocked: true, matchedBy: "tag" });
    const result = await runTool(sendSmsTool, { to: "+15550001111", text: "x" }, AUTH);
    expect(result).toEqual(
      expect.objectContaining({ sent: false, skipped: true, reason: "do_not_contact" })
    );
    expect(sendTelnyxSms).not.toHaveBeenCalled();
    expect(recordInteractionAndIncrement).not.toHaveBeenCalled();
  });

  it("names the flag when the recipient is flagged rather than tagged", async () => {
    guard.phone.mockResolvedValue({ ok: true, blocked: true, matchedBy: "flag" });
    const result = await runTool(sendSmsTool, { to: "+15550001111", text: "x" }, AUTH);
    expect(result).toEqual({
      sent: false,
      to: "+15550001111",
      message_id: null,
      channel: "sms",
      skipped: true,
      reason: "do_not_contact",
      detail: "The recipient asked not to be contacted."
    });
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });

  it("refuses when the do-not-contact lookup fails, rather than sending blind", async () => {
    guard.phone.mockResolvedValue({ ok: false, error: "db down" });
    const result = await runTool(sendSmsTool, { to: "+15550001111", text: "x" }, AUTH);
    expect(result).toEqual(
      expect.objectContaining({ sent: false, skipped: true, reason: "do_not_contact" })
    );
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });
});

describe("send_whatsapp", () => {
  it("delivers through the central helper and reports the delivery path", async () => {
    vi.mocked(deliverWhatsApp).mockResolvedValue({
      ok: true,
      via: "template",
      messageId: "wamid-1"
    } as never);
    const result = await runTool(sendWhatsAppTool, 
      { to: "555-000-1111", text: "hello" },
      AUTH
    );
    expect(requireMcpBusinessRole).toHaveBeenCalledWith(AUTH, "biz-1", "operate_messages");
    expect(deliverWhatsApp).toHaveBeenCalledWith({
      businessId: "biz-1",
      to: "+15550001111",
      text: "hello",
      audience: "contact"
    });
    expect(result).toEqual({
      sent: true,
      to: "+15550001111",
      message_id: "wamid-1",
      via: "template"
    });
  });

  it("refuses when the per-business rate limit is hit", async () => {
    vi.mocked(rateLimit).mockReturnValue({
      success: false,
      limit: 60,
      remaining: 0,
      reset: 0
    });
    await expect(
      runTool(sendWhatsAppTool, { to: "+15550001111", text: "x" }, AUTH)
    ).rejects.toThrow(/rate limit/i);
    expect(deliverWhatsApp).not.toHaveBeenCalled();
  });

  it("refuses a tag-only do-not-contact lead and never delivers", async () => {
    guard.phone.mockResolvedValue({ ok: true, blocked: true, matchedBy: "tag" });
    const result = await runTool(sendWhatsAppTool, { to: "+15550001111", text: "x" }, AUTH);
    expect(result).toEqual(
      expect.objectContaining({ sent: false, skipped: true, reason: "do_not_contact" })
    );
    expect(deliverWhatsApp).not.toHaveBeenCalled();
    expect(recordInteractionAndIncrement).not.toHaveBeenCalled();
  });

  it("refuses when the do-not-contact lookup fails, rather than delivering blind", async () => {
    guard.phone.mockResolvedValue({ ok: false, error: "db down" });
    const result = await runTool(sendWhatsAppTool, { to: "+15550001111", text: "x" }, AUTH);
    expect(result).toEqual({
      sent: false,
      to: "+15550001111",
      message_id: null,
      via: null,
      skipped: true,
      reason: "do_not_contact",
      detail: "Could not confirm the recipient is contactable, so the message was not sent."
    });
    expect(deliverWhatsApp).not.toHaveBeenCalled();
  });

  it("names the flag when the recipient is flagged rather than tagged", async () => {
    guard.phone.mockResolvedValue({ ok: true, blocked: true, matchedBy: "flag" });
    const result = await runTool(sendWhatsAppTool, { to: "+15550001111", text: "x" }, AUTH);
    expect(result).toEqual({
      sent: false,
      to: "+15550001111",
      message_id: null,
      via: null,
      skipped: true,
      reason: "do_not_contact",
      detail: "The recipient asked not to be contacted."
    });
    expect(deliverWhatsApp).not.toHaveBeenCalled();
  });

  it("upserts the recipient as a contact after a successful delivery (whatsapp channel)", async () => {
    vi.mocked(deliverWhatsApp).mockResolvedValue({
      ok: true,
      via: "text",
      messageId: "wamid-9"
    } as never);
    await runTool(sendWhatsAppTool, 
      { to: "+13127310559", text: "hello", contact_name: "Ayanna" },
      AUTH
    );
    expect(recordInteractionAndIncrement).toHaveBeenCalledWith(
      "biz-1",
      "+13127310559",
      "whatsapp",
      { displayName: "Ayanna" },
      expect.anything()
    );
    expect(fireContactEvent).not.toHaveBeenCalled();
  });

  it("a failed contact upsert logs and never fails the delivered message", async () => {
    vi.mocked(deliverWhatsApp).mockResolvedValue({
      ok: true,
      via: "text",
      messageId: "wamid-10"
    } as never);
    vi.mocked(recordInteractionAndIncrement).mockRejectedValue(new Error("rollup down"));
    const result = (await runTool(sendWhatsAppTool, 
      { to: "+15550001111", text: "x" },
      AUTH
    )) as { sent: boolean };
    expect(result.sent).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "mcp whatsapp: contact upsert failed",
      expect.objectContaining({ error: "rollup down" })
    );
  });

  it("maps policy skips and failures to actionable tool errors", async () => {
    vi.mocked(deliverWhatsApp).mockResolvedValue({
      ok: false,
      reason: "not_connected"
    } as never);
    await expect(
      runTool(sendWhatsAppTool, { to: "+15550001111", text: "x" }, AUTH)
    ).rejects.toThrow(/not connected/i);

    vi.mocked(deliverWhatsApp).mockResolvedValue({
      ok: false,
      reason: "connection_inactive"
    } as never);
    await expect(
      runTool(sendWhatsAppTool, { to: "+15550001111", text: "x" }, AUTH)
    ).rejects.toThrow(/inactive or expired/i);

    vi.mocked(deliverWhatsApp).mockResolvedValue({
      ok: false,
      reason: "template_not_approved"
    } as never);
    await expect(
      runTool(sendWhatsAppTool, { to: "+15550001111", text: "x" }, AUTH)
    ).rejects.toThrow(/use send_sms instead/i);

    vi.mocked(deliverWhatsApp).mockResolvedValue({
      ok: false,
      reason: "send_failed",
      detail: "cloud api 500"
    } as never);
    await expect(
      runTool(sendWhatsAppTool, { to: "+15550001111", text: "x" }, AUTH)
    ).rejects.toThrow(/Could not send: send_failed \(cloud api 500\)/);

    vi.mocked(deliverWhatsApp).mockResolvedValue({
      ok: false,
      reason: "invalid_recipient"
    } as never);
    await expect(
      runTool(sendWhatsAppTool, { to: "+15550001111", text: "x" }, AUTH)
    ).rejects.toThrow(/Could not send: invalid_recipient/);
    // No delivery → no contact upsert.
    expect(recordInteractionAndIncrement).not.toHaveBeenCalled();
  });
});

/**
 * Outbound attribution. `source` stays the route (`mcp` or `mcp_chatgpt`).
 * The visible name is the OAuth client's registration name, written beside
 * the log row. A send with no client id is not labeled as Claude or as the
 * owner.
 */
describe("which assistant a send is credited to", () => {
  it("writes mcp_chatgpt when ChatGPT sent it", async () => {
    await runTool({ ...sendSmsTool }, { to: "+15550001111", text: "hi" }, {
      ...AUTH,
      client: "chatgpt"
    });
    expect(insertMock).toHaveBeenCalledWith(
      expect.objectContaining({ source: "mcp_chatgpt" })
    );
  });

  it("writes mcp for Claude, and for a caller with no client at all", async () => {
    await runTool({ ...sendSmsTool }, { to: "+15550001111", text: "hi" }, {
      ...AUTH,
      client: "claude"
    });
    expect(insertMock).toHaveBeenCalledWith(expect.objectContaining({ source: "mcp" }));

    insertMock.mockClear();
    // No client: legacy tokens and the dashboard bridge. Source stays `mcp`.
    // Nothing is written to the client-name table, so the bubble is
    // "AI connector", not a guessed vendor and not the owner.
    await runTool({ ...sendSmsTool }, { to: "+15550001111", text: "hi" }, AUTH);
    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(insertMock).toHaveBeenCalledWith(expect.objectContaining({ source: "mcp" }));
    expect(getMcpOAuthClient).not.toHaveBeenCalled();
  });

  it("records the OAuth client name next to the log row", async () => {
    const clientId = "22222222-2222-4222-8222-222222222222";
    const logId = "33333333-3333-4333-8333-333333333333";
    vi.spyOn(crypto, "randomUUID").mockReturnValue(logId as ReturnType<Crypto["randomUUID"]>);
    vi.mocked(getMcpOAuthClient).mockResolvedValue({ clientName: "Grok Bot" } as never);
    await runTool({ ...sendSmsTool }, { to: "+15550001111", text: "hi" }, {
      ...AUTH,
      oauthClientId: clientId
    });
    expect(getMcpOAuthClient).toHaveBeenCalledWith(clientId);
    expect(insertMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: logId, source: "mcp" })
    );
    expect(insertMock).toHaveBeenNthCalledWith(2, {
      outbound_log_id: logId,
      business_id: "biz-1",
      client_name: "Grok Bot"
    });
    vi.mocked(crypto.randomUUID).mockRestore();
  });

  it("still sends when the client lookup fails, and skips a name that would read as the owner", async () => {
    vi.mocked(getMcpOAuthClient).mockRejectedValueOnce(new Error("oauth down"));
    await runTool({ ...sendSmsTool }, { to: "+15550001111", text: "hi" }, {
      ...AUTH,
      oauthClientId: "22222222-2222-4222-8222-222222222222"
    });
    expect(sendTelnyxSms).toHaveBeenCalled();
    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "mcp sms: connector client lookup failed",
      expect.objectContaining({ error: "oauth down" })
    );

    insertMock.mockClear();
    vi.mocked(logger.warn).mockClear();
    vi.mocked(getMcpOAuthClient).mockRejectedValueOnce("oauth down");
    await runTool({ ...sendSmsTool }, { to: "+15550001111", text: "hi" }, {
      ...AUTH,
      oauthClientId: "22222222-2222-4222-8222-222222222222"
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "mcp sms: connector client lookup failed",
      expect.objectContaining({ error: "oauth down" })
    );

    insertMock.mockClear();
    vi.mocked(getMcpOAuthClient).mockResolvedValueOnce(null);
    await runTool({ ...sendSmsTool }, { to: "+15550001111", text: "hi" }, {
      ...AUTH,
      oauthClientId: "22222222-2222-4222-8222-222222222222"
    });
    expect(insertMock).toHaveBeenCalledTimes(1);

    insertMock.mockClear();
    vi.mocked(getMcpOAuthClient).mockResolvedValueOnce({ clientName: "You" } as never);
    await runTool({ ...sendSmsTool }, { to: "+15550001111", text: "hi" }, {
      ...AUTH,
      oauthClientId: "22222222-2222-4222-8222-222222222222"
    });
    expect(insertMock).toHaveBeenCalledTimes(1);

    insertMock.mockClear();
    vi.mocked(getMcpOAuthClient).mockClear();
    await runTool({ ...sendSmsTool }, { to: "+15550001111", text: "hi" }, {
      ...AUTH,
      oauthClientId: "not-a-uuid"
    });
    expect(getMcpOAuthClient).not.toHaveBeenCalled();
  });

  it("warns when the client-name row cannot be stored, and skips it when the log insert failed", async () => {
    vi.mocked(getMcpOAuthClient).mockResolvedValue({ clientName: "Grok Bot" } as never);
    const auth = {
      ...AUTH,
      oauthClientId: "22222222-2222-4222-8222-222222222222"
    };
    insertMock
      .mockResolvedValueOnce({ error: null })
      .mockResolvedValueOnce({ error: { message: "name down" } });
    await runTool({ ...sendSmsTool }, { to: "+15550001111", text: "hi" }, auth);
    expect(logger.warn).toHaveBeenCalledWith(
      "mcp sms: connector client name insert failed",
      expect.objectContaining({ error: "name down" })
    );

    insertMock.mockReset();
    insertMock.mockResolvedValue({ error: { message: "insert down" } });
    await runTool({ ...sendSmsTool }, { to: "+15550001111", text: "hi" }, auth);
    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      "mcp sms: outbound log insert failed",
      expect.objectContaining({ error: "insert down" })
    );
  });
});
