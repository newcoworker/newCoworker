import { beforeEach, describe, expect, it, vi } from "vitest";

import { runTool } from "./helpers/run-mcp-tool";
import { sendSmsTool } from "@/lib/mcp/tools/sms";
import { McpToolError } from "@/lib/mcp/auth";

const insertMock = vi.fn();
const sendTelnyxSmsMock = vi.fn();
const getTelnyxMessagingMock = vi.fn();
const getMcpOAuthClientMock = vi.fn();
const recordInteractionMock = vi.fn();
const fireContactEventMock = vi.fn();
const deliverWhatsAppMock = vi.fn();
const createSupabaseServiceClientMock = vi.fn();
const gateMocks = vi.hoisted(() => ({
  decide: vi.fn(),
  queue: vi.fn()
}));

vi.mock("@/lib/mcp/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/auth")>();
  return {
    ...actual,
    resolveMcpBusinessId: vi.fn(async (_auth: unknown, businessId?: string) => businessId ?? "b1"),
    requireMcpBusinessRole: vi.fn(async () => undefined)
  };
});
vi.mock("@/lib/rate-limit", () => ({
  rateLimit: vi.fn(() => ({ success: true, remaining: 59, reset: Date.now() + 60000 }))
}));
vi.mock("@/lib/telnyx/messaging", () => ({
  getTelnyxMessagingForBusiness: (...args: unknown[]) => getTelnyxMessagingMock(...args),
  sendTelnyxSms: (...args: unknown[]) => sendTelnyxSmsMock(...args)
}));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/whatsapp/deliver", () => ({
  deliverWhatsApp: (...args: unknown[]) => deliverWhatsAppMock(...args)
}));
vi.mock("@/lib/customer-memory/db", () => ({
  recordInteractionAndIncrement: (...args: unknown[]) => recordInteractionMock(...args)
}));
vi.mock("@/lib/mcp/oauth-store", () => ({
  getMcpOAuthClient: (...args: unknown[]) => getMcpOAuthClientMock(...args)
}));
vi.mock("@/lib/ai-flows/contact-event-hooks", () => ({
  fireContactEvent: (...args: unknown[]) => fireContactEventMock(...args)
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: (...args: unknown[]) => createSupabaseServiceClientMock(...args)
}));
vi.mock("@/lib/mcp/text-quiet-gate", () => ({
  decideMcpTextQuiet: gateMocks.decide,
  queueHeldMcpText: gateMocks.queue
}));

function mockDb() {
  // The send handler reads contacts for the do-not-contact flag/tag
  // before any Telnyx call; the mock answers no contact row, so the
  // recipient is contactable and the quiet-hours behavior is exercised.
  const contactsChain: any = {
    select: () => contactsChain,
    eq: () => contactsChain,
    or: () => contactsChain,
    limit: () => contactsChain,
    then: (resolve: (value: unknown) => unknown) =>
      Promise.resolve({ data: [], error: null }).then(resolve)
  };
  return {
    from: vi.fn((table: string) => (table === "contacts" ? contactsChain : { insert: insertMock }))
  };
}

const AUTH = { userId: "user-1", email: "owner@biz.com" };

describe("send_sms with the MCP text quiet toggle ON", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createSupabaseServiceClientMock.mockResolvedValue(mockDb());
    getTelnyxMessagingMock.mockResolvedValue({ messagingProfileId: "mp-1", fromNumber: "+15551234567" });
    sendTelnyxSmsMock.mockResolvedValue({ messageId: "msg-1" });
    insertMock.mockResolvedValue({ data: [{ id: "log-1" }], error: null });
    getMcpOAuthClientMock.mockResolvedValue(null);
    recordInteractionMock.mockResolvedValue(undefined);
    fireContactEventMock.mockResolvedValue(undefined);
    deliverWhatsAppMock.mockResolvedValue({ ok: true });
    gateMocks.decide.mockResolvedValue({ action: "send" });
    gateMocks.queue.mockResolvedValue({ id: "queued-1" });
  });

  it("skips a reminder duplicate and never calls Telnyx", async () => {
    gateMocks.decide.mockResolvedValue({
      action: "skip",
      reason: "reminder-duplicate",
      detail: "Your reminder flow already sends a confirmation at 10:30 AM."
    });
    const out = await runTool(sendSmsTool, { to: "+15550001111", text: "See you at 10:30 AM." }, AUTH);
    expect(out).toEqual({
      sent: false,
      to: "+15550001111",
      message_id: null,
      channel: "sms",
      skipped: true,
      reason: "reminder-duplicate",
      detail: "Your reminder flow already sends a confirmation at 10:30 AM."
    });
    expect(sendTelnyxSmsMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("queues a quiet-hours text and reports when it will go out", async () => {
    gateMocks.decide.mockResolvedValue({
      action: "schedule",
      timeZone: "America/New_York",
      sendAtIso: "2026-11-23T14:00:00.000Z",
      sendAtLocal: "Monday, November 23, 2026 at 9:00 AM EST"
    });
    const out = await runTool(sendSmsTool, { to: "+15550001111", text: "Good morning!" }, AUTH);
    expect(out).toEqual({
      sent: false,
      to: "+15550001111",
      message_id: null,
      channel: "sms",
      scheduled: true,
      send_at: "2026-11-23T14:00:00.000Z",
      send_at_local: "Monday, November 23, 2026 at 9:00 AM EST",
      detail:
        "Held for quiet hours: outside 9:00 AM to 8:00 PM lead local, so " +
        "this text is queued for Monday, November 23, 2026 at 9:00 AM EST instead of going out now."
    });
    expect(gateMocks.queue).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "b1",
        to: "+15550001111",
        text: "Good morning!",
        sendAtIso: "2026-11-23T14:00:00.000Z"
      })
    );
    expect(sendTelnyxSmsMock).not.toHaveBeenCalled();
  });

  it("upserts the recipient contact on the schedule path", async () => {
    gateMocks.decide.mockResolvedValue({
      action: "schedule",
      timeZone: "America/New_York",
      sendAtIso: "2026-11-23T14:00:00.000Z",
      sendAtLocal: "Monday, November 23, 2026 at 9:00 AM EST"
    });
    const out = await runTool(
      sendSmsTool,
      { to: "+15550001111", text: "Good morning!", contact_name: "Jia Hao He" },
      AUTH
    );
    expect(out).toEqual({
      sent: false,
      to: "+15550001111",
      message_id: null,
      channel: "sms",
      scheduled: true,
      send_at: "2026-11-23T14:00:00.000Z",
      send_at_local: "Monday, November 23, 2026 at 9:00 AM EST",
      detail:
        "Held for quiet hours: outside 9:00 AM to 8:00 PM lead local, so " +
        "this text is queued for Monday, November 23, 2026 at 9:00 AM EST instead of going out now."
    });
    // The sweep does not upsert, so the schedule path must: otherwise the
    // number can still have no contact row after the held text goes out.
    expect(recordInteractionMock).toHaveBeenCalledWith(
      "b1",
      "+15550001111",
      "sms",
      { displayName: "Jia Hao He" },
      expect.anything()
    );
    expect(sendTelnyxSmsMock).not.toHaveBeenCalled();
  });

  it("still queues when the schedule-path contact upsert fails", async () => {
    gateMocks.decide.mockResolvedValue({
      action: "schedule",
      timeZone: "America/New_York",
      sendAtIso: "2026-11-23T14:00:00.000Z",
      sendAtLocal: "Monday, November 23, 2026 at 9:00 AM EST"
    });
    recordInteractionMock.mockRejectedValueOnce(new Error("contacts down"));
    const out = await runTool(
      sendSmsTool,
      { to: "+15550001111", text: "Good morning!", contact_name: "Jia Hao He" },
      AUTH
    );
    expect(out).toEqual(
      expect.objectContaining({ sent: false, scheduled: true, send_at: "2026-11-23T14:00:00.000Z" })
    );
    expect(recordInteractionMock).toHaveBeenCalled();
    expect(sendTelnyxSmsMock).not.toHaveBeenCalled();
  });

  it("throws a generic tool error when the queue fails with a non-Error", async () => {
    gateMocks.decide.mockResolvedValue({
      action: "schedule",
      timeZone: "America/New_York",
      sendAtIso: "2026-11-23T14:00:00.000Z",
      sendAtLocal: "Monday, November 23, 2026 at 9:00 AM EST"
    });
    gateMocks.queue.mockRejectedValue("string failure");
    await expect(
      runTool(sendSmsTool, { to: "+15550001111", text: "Good morning!" }, AUTH)
    ).rejects.toThrow("The text could not be queued.");
    expect(sendTelnyxSmsMock).not.toHaveBeenCalled();
  });

  it("throws a tool error when the quiet-hours queue fails", async () => {
    gateMocks.decide.mockResolvedValue({
      action: "schedule",
      timeZone: "America/New_York",
      sendAtIso: "2026-11-23T14:00:00.000Z",
      sendAtLocal: "Monday, November 23, 2026 at 9:00 AM EST"
    });
    gateMocks.queue.mockRejectedValue(new Error("The text could not be queued: insert blew up"));
    await expect(
      runTool(sendSmsTool, { to: "+15550001111", text: "Good morning!" }, AUTH)
    ).rejects.toThrow(McpToolError);
    expect(sendTelnyxSmsMock).not.toHaveBeenCalled();
  });
});
