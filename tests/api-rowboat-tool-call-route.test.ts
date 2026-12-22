import crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The route now calls the async per-tenant resolver. Keep the existing
// verifyRowboatWebhookJwt-driven tests working by delegating
// resolveRowboatWebhookClaims to the same mock fn.
const { verifyMock, resolveBusinessMock } = vi.hoisted(() => ({
  verifyMock: vi.fn(),
  // Default: identity (projectId == business_id, the >99% case).
  resolveBusinessMock: vi.fn(async (projectId: string) => projectId)
}));
vi.mock("@/lib/rowboat/webhook-jwt", () => ({
  verifyRowboatWebhookJwt: verifyMock,
  resolveRowboatWebhookClaims: vi.fn(async (token: string) => verifyMock(token))
}));

vi.mock("@/lib/db/vps-gateway-tokens", () => ({
  resolveBusinessIdForRowboatProject: resolveBusinessMock
}));

vi.mock("@/lib/db/agent-tool-settings", () => ({
  isAgentToolEnabled: vi.fn()
}));

// The edit/undo role gate resolves the in-flight dashboard chat job for
// the business (PR #2302 rework round 1; reason split round 4). The real
// helper reads the dashboard_chat_jobs table; here it is a stub the edit
// tests drive.
vi.mock("@/lib/db/dashboard-chat-jobs", () => ({
  checkInFlightChatJobEditGate: vi.fn()
}));

vi.mock("@/lib/customer-tools/handlers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/customer-tools/handlers")>();
  return {
    E164_RE: actual.E164_RE,
    lookupCustomerByPhone: vi.fn(),
    setCustomerDisplayName: vi.fn(),
    setCustomerBirthday: vi.fn(),
    appendCustomerPinnedNote: vi.fn()
  };
});

vi.mock("@/lib/telnyx/messaging", () => ({
  getTelnyxMessagingForBusiness: vi.fn(),
  sendTelnyxSms: vi.fn()
}));

vi.mock("@/lib/sms/opt-outs", () => ({
  checkSmsOptOut: vi.fn()
}));

vi.mock("@/lib/do-not-contact/guard", () => ({
  checkDoNotContactByPhone: vi.fn(),
  checkDoNotContactByEmail: vi.fn()
}));

// send_sms writes a best-effort sms_outbound_log row after a successful send.
const { outboundLogInsert } = vi.hoisted(() => ({
  outboundLogInsert: vi.fn(async () => ({ error: null }))
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => ({
    from: vi.fn(() => ({ insert: outboundLogInsert }))
  }))
}));

vi.mock("@/lib/email/owner-mailbox", () => ({
  sendFromOwnerMailbox: vi.fn(),
  sendFromMailboxConnection: vi.fn()
}));

vi.mock("@/lib/voice-tools/connections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/voice-tools/connections")>();
  return {
    ...actual,
    listMailCapableConnections: vi.fn(async () => [])
  };
});

vi.mock("@/lib/db/email-log", () => ({
  recordOutboundAssistantEmail: vi.fn()
}));

vi.mock("@/lib/knowledge-tools/handlers", () => ({
  lookupBusinessKnowledge: vi.fn()
}));

vi.mock("@/lib/calendar-tools/handlers", () => ({
  findCalendarSlots: vi.fn(),
  bookCalendarAppointment: vi.fn()
}));

vi.mock("@/lib/calendar-tools/waitlist-join", () => ({
  joinCalendarWaitlist: vi.fn()
}));

vi.mock("@/lib/db/logs", () => ({
  insertCoworkerLog: vi.fn()
}));

vi.mock("@/lib/notifications/dispatch", () => ({
  dispatchUrgentNotification: vi.fn()
}));

// Run-automations tools: the SHARED cores are mocked (their behavior is
// pinned in tests/ai-flows-manual-run-tool.test.ts); the real zod schema is
// kept so the route's arg validation is exercised for real.
vi.mock("@/lib/ai-flows/manual-run-tool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-flows/manual-run-tool")>();
  return {
    runAiflowToolArgsSchema: actual.runAiflowToolArgsSchema,
    listAiFlowsTool: vi.fn(),
    runAiFlowTool: vi.fn()
  };
});

// Same pattern for the texting coworker's flow-enrollment core (behavior
// pinned in tests/ai-flows-agent-start-flow.test.ts).
vi.mock("@/lib/ai-flows/agent-start-flow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-flows/agent-start-flow")>();
  return {
    startAiflowForContactArgsSchema: actual.startAiflowForContactArgsSchema,
    startAiFlowForContactTool: vi.fn()
  };
});

// Edit-automations tools: the SHARED cores are mocked (their behavior is
// pinned in tests/ai-flows-edit-flow-tool.test.ts and
// tests/ai-flow-undo-flow-tool.test.ts, including the version snapshot on
// apply and the restore on undo); the real zod schemas are kept so the
// route's arg validation is exercised for real.
vi.mock("@/lib/ai-flows/edit-flow-tool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-flows/edit-flow-tool")>();
  return {
    editAiflowToolArgsSchema: actual.editAiflowToolArgsSchema,
    editAiFlowTool: vi.fn()
  };
});
vi.mock("@/lib/ai-flows/undo-flow-tool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-flows/undo-flow-tool")>();
  return {
    undoAiflowToolArgsSchema: actual.undoAiflowToolArgsSchema,
    undoAiFlowEditTool: vi.fn()
  };
});
vi.mock("@/lib/sms/schedule-text", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sms/schedule-text")>();
  return {
    scheduleTextArgsSchema: actual.scheduleTextArgsSchema,
    scheduleTextTool: vi.fn()
  };
});

// Notification-toggle core (behavior pinned in
// tests/notifications-preferences-tool.test.ts).
vi.mock("@/lib/notifications/preferences-tool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/notifications/preferences-tool")>();
  return { ...actual, applyNotificationPreferenceToggles: vi.fn() };
});

import { POST } from "@/app/api/rowboat/tool-call/route";
import { checkSmsOptOut } from "@/lib/sms/opt-outs";
import { checkDoNotContactByPhone } from "@/lib/do-not-contact/guard";
import { verifyRowboatWebhookJwt } from "@/lib/rowboat/webhook-jwt";
import { isAgentToolEnabled } from "@/lib/db/agent-tool-settings";
import {
  appendCustomerPinnedNote,
  lookupCustomerByPhone,
  setCustomerBirthday,
  setCustomerDisplayName
} from "@/lib/customer-tools/handlers";
import { getTelnyxMessagingForBusiness, sendTelnyxSms } from "@/lib/telnyx/messaging";
import { sendFromMailboxConnection, sendFromOwnerMailbox } from "@/lib/email/owner-mailbox";
import { listMailCapableConnections } from "@/lib/voice-tools/connections";
import { recordOutboundAssistantEmail } from "@/lib/db/email-log";
import { lookupBusinessKnowledge } from "@/lib/knowledge-tools/handlers";
import { findCalendarSlots, bookCalendarAppointment } from "@/lib/calendar-tools/handlers";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { joinCalendarWaitlist } from "@/lib/calendar-tools/waitlist-join";
import { insertCoworkerLog } from "@/lib/db/logs";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { listAiFlowsTool, runAiFlowTool } from "@/lib/ai-flows/manual-run-tool";
import { editAiFlowTool } from "@/lib/ai-flows/edit-flow-tool";
import { undoAiFlowEditTool } from "@/lib/ai-flows/undo-flow-tool";
import { checkInFlightChatJobEditGate } from "@/lib/db/dashboard-chat-jobs";
import { startAiFlowForContactTool } from "@/lib/ai-flows/agent-start-flow";
import { scheduleTextTool } from "@/lib/sms/schedule-text";
import { applyNotificationPreferenceToggles } from "@/lib/notifications/preferences-tool";

const BIZ = "11111111-1111-4111-8111-111111111111";

function makeContent(name: string, args: unknown): string {
  return JSON.stringify({
    toolCall: {
      id: "call-1",
      type: "function",
      function: { name, arguments: JSON.stringify(args) }
    }
  });
}

function makeRequest(content: string, requestId = "req-1"): Request {
  return new Request("http://localhost/api/rowboat/tool-call", {
    method: "POST",
    headers: { "content-type": "application/json", "x-signature-jwt": "jwt" },
    body: JSON.stringify({ requestId, content })
  });
}

function claimsFor(content: string, overrides: Partial<Record<string, string>> = {}) {
  return {
    requestId: "req-1",
    projectId: BIZ,
    bodyHash: crypto.createHash("sha256").update(content, "utf8").digest("hex"),
    ...overrides
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
  // Default: the in-flight job was started by a caller who may manage
  // automations, so the edit/undo tests below exercise the dispatch.
  // The role-refusal tests override per-call.
  vi.mocked(checkInFlightChatJobEditGate).mockResolvedValue({
    allowed: true,
    reason: "allowed"
  });
  vi.mocked(getTelnyxMessagingForBusiness).mockResolvedValue({} as never);
  vi.mocked(sendTelnyxSms).mockResolvedValue({ id: "msg-1", channel: "sms" } as never);
  vi.mocked(checkSmsOptOut).mockResolvedValue({ ok: true, optedOut: false });
  vi.mocked(checkDoNotContactByPhone).mockResolvedValue({
    ok: true,
    blocked: false,
    matchedBy: null
  });
});

describe("POST /api/rowboat/tool-call auth", () => {
  it("401s without a valid signature JWT", async () => {
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(null);
    const content = makeContent("customer_lookup_by_phone", { phone: "+15551230000" });
    const res = await POST(makeRequest(content));
    expect(res.status).toBe(401);
  });

  it("401s when bodyHash does not match the content", async () => {
    const content = makeContent("customer_lookup_by_phone", { phone: "+15551230000" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(
      claimsFor(content, { bodyHash: "0".repeat(64) })
    );
    const res = await POST(makeRequest(content));
    expect(res.status).toBe(401);
  });

  it("401s when the requestId does not match the signed claim", async () => {
    const content = makeContent("customer_lookup_by_phone", { phone: "+15551230000" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content, "different-request"));
    expect(res.status).toBe(401);
  });

  it("rejects a non-UUID projectId without dispatching", async () => {
    const content = makeContent("customer_lookup_by_phone", { phone: "+15551230000" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content, { projectId: "nope" }));
    const res = await POST(makeRequest(content));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, detail: "invalid_project" });
    expect(vi.mocked(lookupCustomerByPhone)).not.toHaveBeenCalled();
  });

  it("maps a re-pointed projectId to the OWNING business before gating/dispatching", async () => {
    const otherBiz = "22222222-2222-4222-8222-222222222222";
    resolveBusinessMock.mockResolvedValueOnce(otherBiz);
    const content = makeContent("customer_lookup_by_phone", { phone: "+15551230000" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    vi.mocked(lookupCustomerByPhone).mockResolvedValue({ found: false } as never);
    await POST(makeRequest(content));
    // The gate check and the handler must run against the resolved business, not
    // the raw projectId claim.
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenCalledWith(
      otherBiz,
      expect.anything(),
      expect.anything()
    );
    expect(vi.mocked(lookupCustomerByPhone)).toHaveBeenCalledWith(otherBiz, expect.anything());
  });

  it("rejects when the project→business resolution throws", async () => {
    resolveBusinessMock.mockRejectedValueOnce(new Error("db down"));
    const content = makeContent("customer_lookup_by_phone", { phone: "+15551230000" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toEqual({ ok: false, detail: "invalid_project" });
    expect(vi.mocked(lookupCustomerByPhone)).not.toHaveBeenCalled();
  });

  it("rejects when the resolved business id is not a UUID", async () => {
    resolveBusinessMock.mockResolvedValueOnce("not-a-uuid");
    const content = makeContent("customer_lookup_by_phone", { phone: "+15551230000" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toEqual({ ok: false, detail: "invalid_project" });
    expect(vi.mocked(lookupCustomerByPhone)).not.toHaveBeenCalled();
  });
});

describe("POST /api/rowboat/tool-call payload validation", () => {
  it("flags an invalid body shape", async () => {
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor("x"));
    const res = await POST(
      new Request("http://localhost/api/rowboat/tool-call", {
        method: "POST",
        headers: { "content-type": "application/json", "x-signature-jwt": "jwt" },
        body: JSON.stringify({ nope: true })
      })
    );
    expect(await res.json()).toEqual({ ok: false, detail: "invalid_body" });
  });

  it("flags non-JSON content / malformed tool calls", async () => {
    const content = "not json";
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toEqual({ ok: false, detail: "invalid_tool_call" });
  });

  it("reports unknown tools without throwing", async () => {
    const content = makeContent("explode_database", {});
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toEqual({ ok: false, detail: "unknown_tool" });
  });
});

describe("POST /api/rowboat/tool-call enforcement", () => {
  it("returns tool_disabled when the owner turned the toggle off", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(false);
    const content = makeContent("customer_append_pinned_note", {
      note: "allergic to nuts",
      phone: "+15551230000"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.detail).toBe("tool_disabled");
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenCalledWith(
      BIZ,
      "sms",
      "customer_append_pinned_note"
    );
    expect(vi.mocked(appendCustomerPinnedNote)).not.toHaveBeenCalled();
  });

  it("gates send_sms on the dashboard toggle", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(false);
    const content = makeContent("send_sms", { toE164: "+15551230000", body: "hi" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toBe("tool_disabled");
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenCalledWith(BIZ, "dashboard", "send_sms");
    expect(vi.mocked(sendTelnyxSms)).not.toHaveBeenCalled();
  });
});

describe("POST /api/rowboat/tool-call dispatch", () => {
  it("dispatches customer_lookup_by_phone", async () => {
    vi.mocked(lookupCustomerByPhone).mockResolvedValue({
      ok: true,
      data: { found: true }
    });
    const content = makeContent("customer_lookup_by_phone", { phone: "+15551230000" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toEqual({ ok: true, data: { found: true } });
    expect(vi.mocked(lookupCustomerByPhone)).toHaveBeenCalledWith(BIZ, "+15551230000");
  });

  it("requires phone on this path (no caller context in the webhook payload)", async () => {
    const content = makeContent("customer_lookup_by_phone", {});
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.detail).toMatch(/^invalid_args:/);
    expect(vi.mocked(lookupCustomerByPhone)).not.toHaveBeenCalled();
  });

  it("dispatches customer_set_display_name with a trimmed name", async () => {
    vi.mocked(setCustomerDisplayName).mockResolvedValue({ ok: true, data: { updated: true } });
    const content = makeContent("customer_set_display_name", {
      displayName: "  Joe Plumber  ",
      phone: "+15551230000"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toEqual({ ok: true, data: { updated: true } });
    expect(vi.mocked(setCustomerDisplayName)).toHaveBeenCalledWith(
      BIZ,
      "+15551230000",
      "Joe Plumber",
      "sms"
    );
  });

  it("rejects a whitespace-only displayName", async () => {
    const content = makeContent("customer_set_display_name", {
      displayName: "   ",
      phone: "+15551230000"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toBe("invalid_args:displayName empty");
  });

  it("dispatches customer_append_pinned_note with the text channel + stamp", async () => {
    vi.mocked(appendCustomerPinnedNote).mockResolvedValue({
      ok: true,
      data: { appended: true, pinnedChars: 30, truncated: false }
    });
    const content = makeContent("customer_append_pinned_note", {
      note: " prefers mornings ",
      phone: "+15551230000"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).ok).toBe(true);
    expect(vi.mocked(appendCustomerPinnedNote)).toHaveBeenCalledWith(
      BIZ,
      "+15551230000",
      "prefers mornings",
      "sms",
      "text"
    );
  });

  it("attributes the dashboard_ twins to the dashboard surface (toggle + channel)", async () => {
    vi.mocked(setCustomerDisplayName).mockResolvedValue({ ok: true, data: { updated: true } });
    vi.mocked(appendCustomerPinnedNote).mockResolvedValue({
      ok: true,
      data: { appended: true, pinnedChars: 10, truncated: false }
    });
    vi.mocked(lookupCustomerByPhone).mockResolvedValue({ ok: true, data: { found: false } });

    for (const [name, args] of [
      ["dashboard_customer_lookup_by_phone", { phone: "+15551230000" }],
      ["dashboard_customer_set_display_name", { displayName: "Joe", phone: "+15551230000" }],
      ["dashboard_customer_append_pinned_note", { note: "vip", phone: "+15551230000" }]
    ] as const) {
      const content = makeContent(name, args);
      vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
      const res = await POST(makeRequest(content));
      expect((await res.json()).ok).toBe(true);
      // Gated by the DASHBOARD toggle of the underlying tool key.
      expect(vi.mocked(isAgentToolEnabled)).toHaveBeenLastCalledWith(
        BIZ,
        "dashboard",
        name.replace(/^dashboard_/, "")
      );
    }
    // Writes record the honest dashboard channel, not "sms".
    expect(vi.mocked(setCustomerDisplayName)).toHaveBeenCalledWith(
      BIZ,
      "+15551230000",
      "Joe",
      "dashboard"
    );
    expect(vi.mocked(appendCustomerPinnedNote)).toHaveBeenCalledWith(
      BIZ,
      "+15551230000",
      "vip",
      "dashboard",
      "dashboard"
    );
  });

  it("rejects a whitespace-only note", async () => {
    const content = makeContent("customer_append_pinned_note", {
      note: "  ",
      phone: "+15551230000"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toBe("invalid_args:note empty");
  });

  it("refuses send_sms for a number on the STOP list", async () => {
    vi.mocked(checkSmsOptOut).mockResolvedValue({ ok: true, optedOut: true });
    const content = makeContent("send_sms", { toE164: "+15551230000", body: "On my way" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toEqual({ ok: false, detail: "recipient_opted_out" });
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });

  it("fails send_sms CLOSED when the opt-out check errors", async () => {
    vi.mocked(checkSmsOptOut).mockResolvedValue({ ok: false, error: "db down" });
    const content = makeContent("send_sms", { toE164: "+15551230000", body: "On my way" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toEqual({ ok: false, detail: "opt_out_check_failed" });
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });

  it("refuses send_sms to a tag-only do-not-contact lead", async () => {
    vi.mocked(checkDoNotContactByPhone).mockResolvedValue({
      ok: true,
      blocked: true,
      matchedBy: "tag"
    });
    const content = makeContent("send_sms", { toE164: "+15551230000", body: "On my way" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toEqual({ ok: false, detail: "do_not_contact" });
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });

  it("fails send_sms CLOSED when the do-not-contact check errors", async () => {
    vi.mocked(checkDoNotContactByPhone).mockResolvedValue({ ok: false, error: "db down" });
    const content = makeContent("send_sms", { toE164: "+15551230000", body: "On my way" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toEqual({ ok: false, detail: "do_not_contact_check_failed" });
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });

  it("refuses send_sms to a non-NANP destination and recommends WhatsApp", async () => {
    // Long codes cannot originate SMS outside +1 (Telnyx 40309). Before this
    // gate the route returned a bare sms_send_failed and the model told the
    // owner to "check that your international number is enabled to receive
    // standard SMS" (KYP Ads +852 roster test text, Jul 30 2026).
    const content = makeContent("send_sms", { toE164: "+85260100607", body: "test" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = (await res.json()) as { ok: boolean; detail: string; message?: string };
    expect(body.ok).toBe(false);
    expect(body.detail).toBe("sms_unreachable_destination");
    expect(body.message).toContain("WhatsApp");
    expect(body.message).toContain("send_whatsapp");
    expect(checkSmsOptOut).not.toHaveBeenCalled();
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });

  it("sends an SMS through the metered Telnyx helper", async () => {
    const content = makeContent("send_sms", { toE164: "+15551230000", body: "On my way" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toEqual({
      ok: true,
      data: { messageId: "msg-1", toE164: "+15551230000" }
    });
    expect(vi.mocked(sendTelnyxSms)).toHaveBeenCalledWith(expect.anything(), "+15551230000", "On my way", {
      meterBusinessId: BIZ
    });
  });

  it("records a successful send to sms_outbound_log (source dashboard_chat, Telnyx id)", async () => {
    // Regression pin (KYP Ads, Jul 15): tool sends were metered but never
    // logged, so the Texts page showed nothing and diagnosing an undelivered
    // test text required the Telnyx portal.
    const content = makeContent("send_sms", { toE164: "+15551230000", body: "On my way" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    await POST(makeRequest(content));
    expect(outboundLogInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: BIZ,
        to_e164: "+15551230000",
        body: "On my way",
        source: "dashboard_chat",
        telnyx_message_id: "msg-1",
        channel: "sms"
      })
    );
  });

  it("still succeeds when the outbound-log insert fails (returned error and thrown)", async () => {
    const content = makeContent("send_sms", { toE164: "+15551230000", body: "hi" });
    for (const behavior of [
      async () => ({ error: { message: "insert denied" } }),
      async () => {
        throw new Error("db down");
      }
    ]) {
      outboundLogInsert.mockImplementationOnce(behavior as never);
      vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
      const res = await POST(makeRequest(content));
      expect(await res.json()).toEqual({
        ok: true,
        data: { messageId: "msg-1", toE164: "+15551230000" }
      });
    }
  });

  it("does NOT write an outbound-log row when the send itself failed", async () => {
    vi.mocked(sendTelnyxSms).mockRejectedValue(new Error("telnyx 500"));
    const content = makeContent("send_sms", { toE164: "+15551230000", body: "hi" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    await POST(makeRequest(content));
    expect(outboundLogInsert).not.toHaveBeenCalled();
  });

  it("maps quota failures to sms_quota_blocked", async () => {
    vi.mocked(sendTelnyxSms).mockRejectedValue(new Error("Monthly SMS limit reached"));
    const content = makeContent("send_sms", { toE164: "+15551230000", body: "hi" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toBe("sms_quota_blocked");
  });

  it("maps other send failures to sms_send_failed", async () => {
    vi.mocked(sendTelnyxSms).mockRejectedValue(new Error("telnyx 500"));
    const content = makeContent("send_sms", { toE164: "+15551230000", body: "hi" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toBe("sms_send_failed");
  });

  it("rejects invalid send_sms args", async () => {
    const content = makeContent("send_sms", { toE164: "5551230000", body: "hi" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toMatch(/^invalid_args:/);
    expect(vi.mocked(sendTelnyxSms)).not.toHaveBeenCalled();
  });

  it("dispatches business_knowledge_lookup on the sms toggle", async () => {
    vi.mocked(lookupBusinessKnowledge).mockResolvedValue({
      ok: true,
      data: { answer: "Open 9-5 weekdays." }
    });
    const content = makeContent("business_knowledge_lookup", { question: "What are your hours?" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toEqual({ ok: true, data: { answer: "Open 9-5 weekdays." } });
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenCalledWith(
      BIZ,
      "sms",
      "business_knowledge_lookup"
    );
    // Customer surfaces read as the clients audience (staff docs excluded).
    expect(vi.mocked(lookupBusinessKnowledge)).toHaveBeenCalledWith(BIZ, "What are your hours?", {
      audience: "clients"
    });
  });

  it("rejects invalid business_knowledge_lookup args", async () => {
    const content = makeContent("business_knowledge_lookup", {});
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toMatch(/^invalid_args:/);
    expect(vi.mocked(lookupBusinessKnowledge)).not.toHaveBeenCalled();
  });

  it("dispatches calendar_find_slots with a defaulted duration", async () => {
    vi.mocked(findCalendarSlots).mockResolvedValue({ ok: true, data: { slots: [] } });
    const content = makeContent("calendar_find_slots", { purpose: "estimate" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).ok).toBe(true);
    expect(vi.mocked(findCalendarSlots)).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ purpose: "estimate", durationMinutes: 30 })
    );
  });

  it("rejects invalid calendar_find_slots args", async () => {
    const content = makeContent("calendar_find_slots", { durationMinutes: 2 });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toMatch(/^invalid_args:/);
    expect(vi.mocked(findCalendarSlots)).not.toHaveBeenCalled();
  });

  it("dispatches calendar_book_appointment with no caller-phone fallback", async () => {
    vi.mocked(bookCalendarAppointment).mockResolvedValue({
      ok: true,
      data: { eventId: "ev-1", htmlLink: null, provider: "google" }
    });
    const args = {
      startIso: "2026-06-12T17:00:00.000Z",
      endIso: "2026-06-12T17:30:00.000Z",
      summary: "Estimate",
      attendeeName: "Joe Plumber"
    };
    const content = makeContent("calendar_book_appointment", args);
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).ok).toBe(true);
    expect(vi.mocked(bookCalendarAppointment)).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining(args),
      null,
      // Texting surface: unowned-contact bookings page the owner.
      { alertSurface: "sms" }
    );
  });

  it("refuses an SMS booking of a slot the texter did not confirm", async () => {
    const offered = {
      events: [
        {
          kind: "offer",
          order: 1,
          at: "t",
          timezone: "UTC",
          slots: [
            {
              id: "s1",
              startIso: "2026-06-12T17:00:00.000Z",
              endIso: "2026-06-12T17:30:00.000Z"
            },
            {
              id: "s2",
              startIso: "2026-06-12T20:00:00.000Z",
              endIso: "2026-06-12T20:30:00.000Z"
            }
          ]
        }
      ]
    };
    const builder: Record<string, unknown> = {};
    let columns = "";
    const chain = () => builder;
    for (const name of ["eq", "is", "in", "order", "limit"]) builder[name] = chain;
    builder.select = (cols: string) => {
      columns = cols;
      return builder;
    };
    builder.maybeSingle = () => Promise.resolve({ data: offered, error: null });
    // A second in the past, not now: the mock stamps this when the query
    // resolves, after the route captured its own now, so plain new Date()
    // can land a millisecond in the future and the freshness check rejects
    // the job as not yet started.
    builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve({
        data: columns.includes("customer_e164")
          ? [{ customer_e164: "+15551230000", processing_started_at: new Date(Date.now() - 1000).toISOString() }]
          : [{ created_at: "2026-11-15T11:00:00.000Z", burst_text: "8:00 pm UTC works" }],
        error: null
      }).then(resolve, reject);
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce({
      from: () => builder
    } as never);
    const args = {
      startIso: "2026-06-12T17:00:00.000Z",
      endIso: "2026-06-12T17:30:00.000Z",
      summary: "Estimate",
      attendeeName: "Joe Plumber"
    };
    const content = makeContent("calendar_book_appointment", args);
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    vi.mocked(bookCalendarAppointment).mockResolvedValue({ ok: true, data: { eventId: "ev" } });
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(bookCalendarAppointment).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ startIso: "2026-06-12T17:00:00.000Z" }),
      null,
      expect.objectContaining({
        alertSurface: "sms",
        slotGuard: expect.objectContaining({
          slotId: undefined,
          events: expect.arrayContaining([
            expect.objectContaining({ kind: "offer" }),
            expect.objectContaining({ kind: "caller", text: "8:00 pm UTC works" })
          ])
        })
      })
    );
  });

  it("rejects invalid calendar_book_appointment args", async () => {
    const content = makeContent("calendar_book_appointment", { summary: "Estimate" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toMatch(/^invalid_args:/);
    expect(vi.mocked(bookCalendarAppointment)).not.toHaveBeenCalled();
  });

  it("attaches availability-framed guidance when a booking fails", async () => {
    vi.mocked(bookCalendarAppointment).mockResolvedValue({
      ok: false,
      detail: "calendar_book_failed"
    });
    const args = {
      startIso: "2026-06-12T17:00:00.000Z",
      endIso: "2026-06-12T17:30:00.000Z",
      summary: "Estimate",
      attendeeName: "Joe Plumber"
    };
    const content = makeContent("calendar_book_appointment", args);
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const json = await res.json();
    expect(json.ok).toBe(false);
    expect(json.detail).toBe("calendar_book_failed");
    // Availability framing + the SMS surface's escalation path.
    expect(json.message).toContain("no longer available");
    expect(json.message).toContain("notify_team");
  });

  it("stores the alternatives from a failed SMS book as the new offer", async () => {
    const alternative = "2026-06-12T20:00:00.000Z";
    vi.mocked(bookCalendarAppointment).mockResolvedValue({
      ok: false,
      detail: "slot_unavailable",
      data: {
        slots: [{ startIso: alternative, endIso: "2026-06-12T20:30:00.000Z" }]
      }
    });
    const saved: unknown[] = [];
    const builder: Record<string, unknown> = {};
    const chain = () => builder;
    for (const name of ["select", "eq", "is", "in", "order", "limit"]) builder[name] = chain;
    builder.maybeSingle = () =>
      Promise.resolve({ data: { events: [], updated_at: new Date().toISOString() }, error: null });
    builder.upsert = (row: unknown) => {
      saved.push(row);
      return Promise.resolve({ error: null });
    };
    builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve({
        // A second in the past, not now: same reason as the L697 comment,
        // the mock stamps this when the query resolves.
        data: [{ customer_e164: "+15551230000", processing_started_at: new Date(Date.now() - 1000).toISOString() }],
        error: null
      }).then(resolve, reject);
    vi.mocked(createSupabaseServiceClient).mockResolvedValueOnce({ from: () => builder } as never);
    const args = {
      startIso: "2026-06-12T17:00:00.000Z",
      endIso: "2026-06-12T17:30:00.000Z",
      summary: "Estimate",
      attendeeName: "Joe Plumber"
    };
    const content = makeContent("calendar_book_appointment", args);
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body.detail).toBe("slot_unavailable");
    expect(saved).toHaveLength(1);
    const row = saved[0] as { channel: string; events: Array<{ kind: string; slots: Array<{ startIso: string }> }> };
    expect(row.channel).toBe("sms");
    expect(row.events[0].kind).toBe("offer");
    expect(row.events[0].slots[0].startIso).toBe(alternative);
  });

  it("guides collection + escalation when no calendar is connected (webchat twin)", async () => {
    vi.mocked(bookCalendarAppointment).mockResolvedValue({
      ok: false,
      detail: "calendar_not_connected"
    });
    const args = {
      startIso: "2026-06-12T17:00:00.000Z",
      endIso: "2026-06-12T17:30:00.000Z",
      summary: "Estimate",
      attendeeName: "Joe Plumber"
    };
    const content = makeContent("webchat_calendar_book_appointment", args);
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const json = await res.json();
    expect(json.detail).toBe("calendar_not_connected");
    // The anonymous widget has no notify_team, it saves the request instead.
    expect(json.message).toContain("capture_lead");
    expect(json.message).not.toContain("notify_team");
  });

  it("tells the dashboard coworker to inform the owner on booking failure", async () => {
    vi.mocked(bookCalendarAppointment).mockResolvedValue({
      ok: false,
      detail: "calendar_book_failed"
    });
    const args = {
      startIso: "2026-06-12T17:00:00.000Z",
      endIso: "2026-06-12T17:30:00.000Z",
      summary: "Estimate",
      attendeeName: "Joe"
    };
    const content = makeContent("dashboard_calendar_book_appointment", args);
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const json = await res.json();
    expect(json.message).toContain("tell the owner");
    expect(json.message).not.toContain("notify_team");
  });

  it("attaches no guidance to non-availability booking failures (e.g. invalid_window)", async () => {
    // "That time was taken" framing on a malformed window would send the
    // model retry-looping the same mistake, only real slot/calendar
    // failures get the availability message.
    vi.mocked(bookCalendarAppointment).mockResolvedValue({
      ok: false,
      detail: "invalid_window"
    });
    const args = {
      startIso: "2026-06-12T17:00:00.000Z",
      endIso: "2026-06-12T17:30:00.000Z",
      summary: "Estimate",
      attendeeName: "Joe Plumber"
    };
    const content = makeContent("calendar_book_appointment", args);
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const json = await res.json();
    expect(json.detail).toBe("invalid_window");
    expect(json.message).toBeUndefined();
  });

  it("dispatches calendar_join_waitlist (phone REQUIRED on the webhook path)", async () => {
    vi.mocked(joinCalendarWaitlist).mockResolvedValue({
      ok: true,
      detail: "waitlist_joined",
      data: { phone: "+15551230000" }
    });
    const args = { attendeePhone: "+15551230000", attendeeName: "Pat", durationMinutes: 60 };
    const content = makeContent("calendar_join_waitlist", args);
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toBe("waitlist_joined");
    expect(vi.mocked(joinCalendarWaitlist)).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining(args),
      null
    );

    // No phone → schema refusal, the core is never reached.
    const bad = makeContent("calendar_join_waitlist", { attendeeName: "Pat" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(bad));
    const badRes = await POST(makeRequest(bad));
    expect((await badRes.json()).detail).toMatch(/^invalid_args:/);
    expect(vi.mocked(joinCalendarWaitlist)).toHaveBeenCalledTimes(1);
  });

  it("notify_team writes an urgent dashboard log and dispatches the owner notification", async () => {
    vi.mocked(dispatchUrgentNotification).mockResolvedValue({
      results: [{ channel: "sms", status: "sent" }]
    } as never);
    const content = makeContent("notify_team", {
      message: "Junaid wants a call about an auto quote",
      customerName: "Junaid Awan",
      customerPhone: "+16478096050"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.data.notified).toBe(true);
    expect(typeof json.data.logId).toBe("string");
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenCalledWith(BIZ, "sms", "notify_team");
    expect(vi.mocked(insertCoworkerLog)).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: BIZ,
        task_type: "sms",
        status: "urgent_alert",
        log_payload: expect.objectContaining({
          source: "sms_tool_notify_team",
          message: "Junaid wants a call about an auto quote",
          customerName: "Junaid Awan",
          customerPhone: "+16478096050"
        })
      })
    );
    expect(vi.mocked(dispatchUrgentNotification)).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        kind: "sms_team_notify",
        // The alert is about this texter, so it routes to whichever teammate
        // owns them rather than always to the business owner.
        contactE164: "+16478096050",
        smsBody: expect.stringContaining("Junaid Awan (+16478096050)")
      })
    );
  });

  it("notify_team truncates the stored summary at a word boundary, never mid-word", async () => {
    vi.mocked(dispatchUrgentNotification).mockResolvedValue({
      results: [{ channel: "sms", status: "sent" }]
    } as never);
    // Shape of the Amy Laidlaw Jul 31 2026 alert: the old `.slice(0, 200)`
    // stored a summary ending "(Mesa, AJ, or Gilbert). Bud", cutting
    // "Budget around $412K" and the claimed agent off mid-word.
    const message =
      "New buyer lead Kolton Bottolfson is available today between 10am-2pm MST. " +
      "Looking for 3+ beds, 2+ baths, 2-3 car carport/garage, in the East Valley " +
      "(Mesa, AJ, or Gilbert). Budget around $412K. Jason Lane is the claimed agent.";
    const content = makeContent("notify_team", {
      message,
      customerName: "Kolton Bottolfson",
      customerPhone: "+16127087408"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    await POST(makeRequest(content));
    const input = vi.mocked(dispatchUrgentNotification).mock.calls.at(-1)?.[0] as {
      summary: string;
      smsBody?: string;
      payload: Record<string, unknown>;
    };
    const full = `Texter follow-up needed: ${message}`;
    expect(input.summary.length).toBeLessThanOrEqual(200);
    expect(input.summary.endsWith("…")).toBe(true);
    const kept = input.summary.slice(0, -1);
    expect(full.startsWith(kept)).toBe(true);
    expect(/\s/.test(full.charAt(kept.length))).toBe(true);
    expect(kept.endsWith("Bud")).toBe(false);
    // The untruncated request still reaches the payload (dashboard Detail)
    // and the SMS body, which has room for the whole message.
    expect(input.payload.message).toBe(message);
    expect(input.smsBody).toContain("Jason Lane is the claimed agent.");
  });

  it("notify_team passes a null contact when the model supplied no phone", async () => {
    // Nothing to route on, so the alert stays owner-addressed.
    vi.mocked(dispatchUrgentNotification).mockResolvedValue({
      results: [{ channel: "sms", status: "sent" }]
    } as never);
    const content = makeContent("notify_team", { message: "Call back the texter" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    await POST(makeRequest(content));
    expect(vi.mocked(dispatchUrgentNotification)).toHaveBeenCalledWith(
      expect.objectContaining({ contactE164: null })
    );
  });

  it("notify_team forwards an optional leadType as leadTag", async () => {
    vi.mocked(dispatchUrgentNotification).mockResolvedValue({
      results: [{ channel: "sms", status: "sent" }]
    } as never);
    const content = makeContent("notify_team", {
      message: "Seller lead asked for a callback",
      customerName: "Joseph Halloran",
      customerPhone: "+16025550100",
      leadType: "seller"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    await POST(makeRequest(content));
    expect(vi.mocked(dispatchUrgentNotification)).toHaveBeenCalledWith(
      expect.objectContaining({
        contactE164: "+16025550100",
        leadTag: "seller"
      })
    );
  });

  it("notify_team normalizes a model-formatted phone before storing and routing", async () => {
    // The needs-human transport dedupe and contact-owner routing compare
    // this value against worker-normalized E.164 (Bugbot, PR #1115).
    vi.mocked(dispatchUrgentNotification).mockResolvedValue({
      results: [{ channel: "sms", status: "sent" }]
    } as never);
    const content = makeContent("notify_team", {
      message: "Call them back",
      customerPhone: "612-708-7408"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    await POST(makeRequest(content));
    expect(vi.mocked(insertCoworkerLog)).toHaveBeenCalledWith(
      expect.objectContaining({
        log_payload: expect.objectContaining({ customerPhone: "+16127087408" })
      })
    );
    expect(vi.mocked(dispatchUrgentNotification)).toHaveBeenCalledWith(
      expect.objectContaining({ contactE164: "+16127087408" })
    );
  });

  it("notify_team reports notified=false when dispatch throws (log row already written)", async () => {
    vi.mocked(dispatchUrgentNotification).mockRejectedValue(new Error("channels down"));
    const content = makeContent("notify_team", { message: "Call back the texter" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.data.notified).toBe(false);
    expect(vi.mocked(insertCoworkerLog)).toHaveBeenCalled();
  });

  it("rejects invalid notify_team args", async () => {
    const content = makeContent("notify_team", { message: "" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toMatch(/^invalid_args:/);
    expect(vi.mocked(insertCoworkerLog)).not.toHaveBeenCalled();
  });

  it("accepts offset-carrying ISO instants for calendar_book_appointment", async () => {
    // The tool contract instructs the model to send "ISO 8601 with timezone
    // offset", rejecting offsets made every booking attempt fail (Truly's
    // Junaid conversation). Offsets must validate.
    vi.mocked(bookCalendarAppointment).mockResolvedValue({
      ok: true,
      data: { eventId: "ev-2", htmlLink: null, provider: "microsoft" }
    });
    const args = {
      startIso: "2026-06-12T13:00:00-04:00",
      endIso: "2026-06-12T13:30:00-04:00",
      summary: "Quote call",
      attendeeName: "Junaid Awan",
      timezone: "America/Toronto"
    };
    const content = makeContent("calendar_book_appointment", args);
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).ok).toBe(true);
    expect(vi.mocked(bookCalendarAppointment)).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining(args),
      null,
      // Texting surface: unowned-contact bookings page the owner.
      { alertSurface: "sms" }
    );
  });

  it("sends email through the owner mailbox on the sms toggle", async () => {
    vi.mocked(sendFromOwnerMailbox).mockResolvedValue({
      ok: true,
      messageId: "m-1",
      provider: "google",
      fromEmail: "owner@biz.com"
    } as never);
    const content = makeContent("send_email", {
      toEmail: "joe@example.com",
      subject: "Your estimate",
      bodyText: "Here are the details we discussed."
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toEqual({
      ok: true,
      data: { messageId: "m-1", provider: "google", fromEmail: "owner@biz.com" }
    });
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenCalledWith(BIZ, "sms", "send_email");
    expect(vi.mocked(sendFromOwnerMailbox)).toHaveBeenCalledWith(BIZ, {
      toEmail: "joe@example.com",
      subject: "Your estimate",
      bodyText: "Here are the details we discussed.",
      ccEmails: [],
      bccEmails: []
    });
    expect(vi.mocked(recordOutboundAssistantEmail)).toHaveBeenCalledWith({
      businessId: BIZ,
      toEmail: "joe@example.com",
      subject: "Your estimate",
      bodyText: "Here are the details we discussed.",
      source: "sms_assistant",
      fromEmail: "owner@biz.com",
      providerMessageId: "m-1",
      ccEmails: [],
      bccEmails: []
    });
  });

  it("forwards normalized cc/bcc on the sms send_email path", async () => {
    vi.mocked(sendFromOwnerMailbox).mockResolvedValue({
      ok: true,
      messageId: "m-2",
      provider: "google"
    } as never);
    const content = makeContent("send_email", {
      toEmail: "joe@example.com",
      subject: "Your estimate",
      bodyText: "Details.",
      cc: ["CC@x.com", "not-an-email"],
      bcc: "bcc@x.com"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    await POST(makeRequest(content));
    expect(vi.mocked(sendFromOwnerMailbox)).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ ccEmails: ["cc@x.com"], bccEmails: ["bcc@x.com"] })
    );
  });

  it("propagates owner-mailbox failure details (e.g. email_not_connected)", async () => {
    vi.mocked(sendFromOwnerMailbox).mockResolvedValue({
      ok: false,
      detail: "email_not_connected"
    } as never);
    const content = makeContent("send_email", {
      toEmail: "joe@example.com",
      subject: "Hi",
      bodyText: "Body"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toEqual({ ok: false, detail: "email_not_connected" });
    expect(vi.mocked(recordOutboundAssistantEmail)).not.toHaveBeenCalled();
  });

  it("sends from a named mailbox and refuses one that is not connected", async () => {
    vi.mocked(listMailCapableConnections).mockResolvedValueOnce([
      {
        provider_config_key: "gmail",
        connection_id: "cx-quinn",
        metadata: { provider_account_email: "redacted03@example.com" }
      }
    ] as never);
    vi.mocked(sendFromMailboxConnection).mockResolvedValue({
      ok: true,
      messageId: "m-q",
      provider: "google",
      fromEmail: "redacted03@example.com"
    } as never);
    const named = makeContent("send_email", {
      toEmail: "joe@example.com",
      subject: "Hi",
      bodyText: "Body",
      fromAccount: "Redacted03@Example.com"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(named));
    const res = await POST(makeRequest(named));
    expect(await res.json()).toEqual({
      ok: true,
      data: { messageId: "m-q", provider: "google", fromEmail: "redacted03@example.com" }
    });
    expect(sendFromOwnerMailbox).not.toHaveBeenCalled();
    expect(sendFromMailboxConnection).toHaveBeenCalledWith(
      BIZ,
      { provider: "google", providerConfigKey: "gmail", connectionId: "cx-quinn" },
      expect.objectContaining({ fromAccount: "Redacted03@Example.com" })
    );

    vi.mocked(listMailCapableConnections).mockResolvedValueOnce([]);
    const bad = makeContent("send_email", {
      toEmail: "joe@example.com",
      subject: "Hi",
      bodyText: "Body",
      fromAccount: "not-an-email"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(bad));
    const refused = await POST(makeRequest(bad));
    expect(await refused.json()).toEqual({ ok: false, detail: "unknown_from_account:none" });
  });

  it("rejects invalid send_email args", async () => {
    const content = makeContent("send_email", { toEmail: "not-an-email", subject: "s", bodyText: "b" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toMatch(/^invalid_args:/);
    expect(vi.mocked(sendFromOwnerMailbox)).not.toHaveBeenCalled();
  });

  it("gates the dashboard_ knowledge/calendar twins on dashboard toggles", async () => {
    vi.mocked(lookupBusinessKnowledge).mockResolvedValue({ ok: true, data: { answer: "a" } });
    vi.mocked(findCalendarSlots).mockResolvedValue({ ok: true, data: { slots: [] } });
    vi.mocked(bookCalendarAppointment).mockResolvedValue({ ok: true, data: { eventId: "e" } });

    for (const [name, args, toolKey] of [
      ["dashboard_business_knowledge_lookup", { question: "hours?" }, "business_knowledge_lookup"],
      ["dashboard_calendar_find_slots", {}, "calendar_find_slots"],
      [
        "dashboard_calendar_book_appointment",
        {
          startIso: "2026-06-12T17:00:00.000Z",
          endIso: "2026-06-12T17:30:00.000Z",
          summary: "Estimate",
          attendeeName: "Joe"
        },
        "calendar_book_appointment"
      ]
    ] as const) {
      const content = makeContent(name, args);
      vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
      const res = await POST(makeRequest(content));
      expect((await res.json()).ok, name).toBe(true);
      expect(vi.mocked(isAgentToolEnabled)).toHaveBeenLastCalledWith(BIZ, "dashboard", toolKey);
    }
    // The dashboard twin reads as the staff audience (sees internal docs).
    expect(vi.mocked(lookupBusinessKnowledge)).toHaveBeenLastCalledWith(BIZ, "hours?", {
      audience: "staff"
    });
  });

  it("returns internal_error (HTTP 200) when a handler throws", async () => {
    vi.mocked(lookupCustomerByPhone).mockRejectedValue(new Error("db down"));
    const content = makeContent("customer_lookup_by_phone", { phone: "+15551230000" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, detail: "internal_error" });
  });
});

describe("POST /api/rowboat/tool-call run-automations tools", () => {
  it("dashboard_list_aiflows: gated on the dashboard run_aiflow toggle, returns the shared core's listing", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(listAiFlowsTool).mockResolvedValue({
      ok: true,
      flows: [{ id: "f1", name: "HomeLight Referral", enabled: true, trigger: "sms" }],
      note: "offer it"
    });
    const content = makeContent("dashboard_list_aiflows", {});
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.flows).toEqual([
      { id: "f1", name: "HomeLight Referral", enabled: true, trigger: "sms" }
    ]);
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenLastCalledWith(BIZ, "dashboard", "run_aiflow");
    expect(vi.mocked(listAiFlowsTool)).toHaveBeenCalledWith(BIZ);
  });

  it("dashboard_run_aiflow: enqueues through the shared core and relays its result", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(runAiFlowTool).mockResolvedValue({
      ok: true,
      runId: "run-1",
      flowName: "HomeLight Referral",
      note: "Run enqueued"
    });
    const content = makeContent("dashboard_run_aiflow", {
      flow: "HomeLight Referral",
      input: "lead: Pat +15551230000"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, runId: "run-1", flowName: "HomeLight Referral" });
    expect(vi.mocked(runAiFlowTool)).toHaveBeenCalledWith(BIZ, {
      flow: "HomeLight Referral",
      input: "lead: Pat +15551230000"
    });
  });

  it("dashboard_run_aiflow: honest refusals from the core pass through", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(runAiFlowTool).mockResolvedValue({
      ok: false,
      message: '"Nightly digest" is DISABLED, so it cannot be run.'
    });
    const content = makeContent("dashboard_run_aiflow", { flow: "Nightly digest" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.message).toMatch(/DISABLED/);
  });

  it("dashboard_run_aiflow: rejects invalid args before touching the core", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    const content = makeContent("dashboard_run_aiflow", { flow: "" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toMatch(/^invalid_args:/);
    expect(vi.mocked(runAiFlowTool)).not.toHaveBeenCalled();
  });

  it("both names are gated off together by the single run_aiflow toggle", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(false);
    for (const [name, toolArgs] of [
      ["dashboard_list_aiflows", {}],
      ["dashboard_run_aiflow", { flow: "x" }]
    ] as const) {
      const content = makeContent(name, toolArgs);
      vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
      const res = await POST(makeRequest(content));
      expect((await res.json()).detail, name).toBe("tool_disabled");
      expect(vi.mocked(isAgentToolEnabled)).toHaveBeenLastCalledWith(BIZ, "dashboard", "run_aiflow");
    }
    expect(vi.mocked(listAiFlowsTool)).not.toHaveBeenCalled();
    expect(vi.mocked(runAiFlowTool)).not.toHaveBeenCalled();
  });

  it("the BARE names stay unknown (customers must never reach these tools)", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    for (const name of ["list_aiflows", "run_aiflow"]) {
      const content = makeContent(name, { flow: "x" });
      vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
      const res = await POST(makeRequest(content));
      expect(await res.json(), name).toEqual({ ok: false, detail: "unknown_tool" });
    }
  });
});

describe("POST /api/rowboat/tool-call edit-automations tools", () => {
  it("dashboard_edit_aiflow: gated on the dashboard edit_aiflow toggle, stages through the shared core as the dashboard surface", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(editAiFlowTool).mockResolvedValue({
      ok: true,
      staged: true,
      confirmationToken: "tok-1",
      flowId: "f1",
      flowName: "Clever Update Leads",
      risk: "wording",
      summary: ["Change the update note wording"],
      note: "NOTHING HAS CHANGED YET."
    } as never);
    const content = makeContent("dashboard_edit_aiflow", {
      flow: "Clever Update Leads",
      instructions: "Change the update note wording"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.confirmationToken).toBe("tok-1");
    expect(body.summary).toEqual(["Change the update note wording"]);
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenLastCalledWith(BIZ, "dashboard", "edit_aiflow");
    // Same core as the inline path, as the dashboard-chat surface (which
    // also selects the step-patch compile mode). The Rowboat webhook carries
    // no caller identity, so the route stamps the dashboard_chat system
    // label: updateAiFlow fails closed on a stamped source with a null
    // actor, and History renders the label as "dashboard chat".
    expect(vi.mocked(editAiFlowTool)).toHaveBeenCalledWith(
      BIZ,
      { flow: "Clever Update Leads", instructions: "Change the update note wording" },
      { toolName: "dashboard_edit_aiflow", editSource: "ai_edit_dashboard", editActor: "dashboard_chat" }
    );
  });

  it("dashboard_edit_aiflow: applies on the second call (confirmationToken) through the same core, which is the step that writes a version", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(editAiFlowTool).mockResolvedValue({
      ok: true,
      applied: true,
      flowId: "f1",
      flowName: "Clever Update Leads",
      enabled: true,
      stepCount: 6,
      triggerChannel: "sms",
      note: "The automation was updated and the change is live."
    } as never);
    const content = makeContent("dashboard_edit_aiflow", {
      flow: "Clever Update Leads",
      instructions: "Change the update note wording",
      confirmationToken: "tok-1"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, applied: true, flowName: "Clever Update Leads" });
    expect(vi.mocked(editAiFlowTool)).toHaveBeenCalledWith(
      BIZ,
      {
        flow: "Clever Update Leads",
        instructions: "Change the update note wording",
        confirmationToken: "tok-1"
      },
      { toolName: "dashboard_edit_aiflow", editSource: "ai_edit_dashboard", editActor: "dashboard_chat" }
    );
  });

  it("dashboard_edit_aiflow: honest core failures pass through verbatim, the reply says nothing changed", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(editAiFlowTool).mockResolvedValue({
      ok: false,
      message:
        "That instruction produced no change to the automation, so nothing was staged and nothing was applied. Tell the owner it already works that way."
    } as never);
    const content = makeContent("dashboard_edit_aiflow", {
      flow: "Clever Update Leads",
      instructions: "Change nothing"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.message).toContain("nothing was staged and nothing was applied");
  });

  it("dashboard_edit_aiflow: rejects invalid args before touching the core", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    const content = makeContent("dashboard_edit_aiflow", { flow: "", instructions: "" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toMatch(/^invalid_args:/);
    expect(vi.mocked(editAiFlowTool)).not.toHaveBeenCalled();
  });

  it("dashboard_undo_aiflow_edit: gated on the same edit_aiflow toggle, restores the previous version through the shared core", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(undoAiFlowEditTool).mockResolvedValue({
      ok: true,
      flowId: "f1",
      flowName: "Clever Update Leads",
      restoredFrom: "2026-11-18T19:00:00.000Z",
      undoneSource: "ai_edit_dashboard",
      note: "Reverted to the version that was live before the last change."
    } as never);
    const content = makeContent("dashboard_undo_aiflow_edit", { flow: "Clever Update Leads" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.restoredFrom).toBe("2026-11-18T19:00:00.000Z");
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenLastCalledWith(BIZ, "dashboard", "edit_aiflow");
    expect(vi.mocked(undoAiFlowEditTool)).toHaveBeenCalledWith(
      BIZ,
      { flow: "Clever Update Leads" },
      { editSource: "ai_edit_dashboard", editActor: "dashboard_chat" }
    );
  });

  it("both names are gated off together by the single edit_aiflow toggle, and the refusal says the edit did not go through", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(false);
    for (const [name, toolArgs] of [
      ["dashboard_edit_aiflow", { flow: "x", instructions: "y" }],
      ["dashboard_undo_aiflow_edit", { flow: "x" }]
    ] as const) {
      const content = makeContent(name, toolArgs);
      vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
      const res = await POST(makeRequest(content));
      const body = await res.json();
      expect(body.detail, name).toBe("tool_disabled");
      expect(body.message, name).toContain("did not go through and was not applied");
      expect(body.message, name).toContain("/dashboard/aiflows");
      expect(vi.mocked(isAgentToolEnabled)).toHaveBeenLastCalledWith(BIZ, "dashboard", "edit_aiflow");
    }
    expect(vi.mocked(editAiFlowTool)).not.toHaveBeenCalled();
    expect(vi.mocked(undoAiFlowEditTool)).not.toHaveBeenCalled();
  });

  it("refuses both names when the in-flight job was started by a caller without manage_aiflows (staff turn, toggle on), and the cores are not called", async () => {
    // Inline offers these tools only when editAiflowEnabled &&
    // canManageAiflows. The worker path used to check the toggle only,
    // so a staff teammate whose chat fell back could edit or undo
    // automations. The gate is the fail-closed bit snapshotted onto the
    // job at enqueue; false here means staff.
    vi.mocked(checkInFlightChatJobEditGate).mockResolvedValue({
      allowed: false,
      reason: "role"
    });
    for (const [name, toolArgs] of [
      ["dashboard_edit_aiflow", { flow: "x", instructions: "y" }],
      ["dashboard_undo_aiflow_edit", { flow: "x" }]
    ] as const) {
      const content = makeContent(name, toolArgs);
      vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
      const res = await POST(makeRequest(content));
      const body = await res.json();
      expect(body.detail, name).toBe("tool_disabled");
      expect(body.message, name).toContain("did not go through and was not applied");
      expect(body.message, name).toContain("manager or owner");
      expect(body.message, name).toContain("/dashboard/aiflows");
      expect(body.message, name).not.toContain("platform limitation");
      // The toggle was checked first and passed, so the refusal came
      // from the role gate, not the toggle.
      expect(vi.mocked(checkInFlightChatJobEditGate)).toHaveBeenCalledWith(BIZ);
    }
    expect(vi.mocked(editAiFlowTool)).not.toHaveBeenCalled();
    expect(vi.mocked(undoAiFlowEditTool)).not.toHaveBeenCalled();
  });

  it("refuses with honest fail-closed copy, not the role copy, for every non-role gate reason", async () => {
    // No job, a NULL bit, several jobs in flight, a stale claim, or a
    // read error: none of these says anything about who started the
    // chat, so the model must not be told the initiator lacks a role.
    // The next step is to try again, not to find a manager.
    for (const reason of ["no_job", "null_bit", "multiple_jobs", "stale_claim", "read_error"] as const) {
      vi.mocked(checkInFlightChatJobEditGate).mockResolvedValue({
        allowed: false,
        reason
      });
      for (const [name, toolArgs] of [
        ["dashboard_edit_aiflow", { flow: "x", instructions: "y" }],
        ["dashboard_undo_aiflow_edit", { flow: "x" }]
      ] as const) {
        const content = makeContent(name, toolArgs);
        vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
        const res = await POST(makeRequest(content));
        const body = await res.json();
        expect(body.detail, `${reason}/${name}`).toBe("tool_disabled");
        expect(body.message, `${reason}/${name}`).toContain(
          "did not go through and was not applied"
        );
        expect(body.message, `${reason}/${name}`).toContain("couldn't confirm permission");
        expect(body.message, `${reason}/${name}`).toContain("Please try again");
        expect(body.message, `${reason}/${name}`).toContain("/dashboard/aiflows");
        expect(body.message, `${reason}/${name}`).not.toContain("manager or owner");
        expect(body.message, `${reason}/${name}`).not.toContain("without that access");
        expect(body.message, `${reason}/${name}`).not.toContain("platform limitation");
      }
    }
    expect(vi.mocked(editAiFlowTool)).not.toHaveBeenCalled();
    expect(vi.mocked(undoAiFlowEditTool)).not.toHaveBeenCalled();
  });

  it("checks the in-flight job gate for an owner or manager turn (toggle on) and proceeds", async () => {
    vi.mocked(editAiFlowTool).mockResolvedValue({
      ok: true,
      staged: true,
      confirmationToken: "tok-1",
      flowId: "f1",
      flowName: "Clever Update Leads",
      risk: "wording",
      summary: ["Change the update note wording"],
      note: "NOTHING HAS CHANGED YET."
    } as never);
    const content = makeContent("dashboard_edit_aiflow", {
      flow: "Clever Update Leads",
      instructions: "Change the update note wording"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).ok).toBe(true);
    expect(vi.mocked(checkInFlightChatJobEditGate)).toHaveBeenCalledWith(BIZ);
    expect(vi.mocked(editAiFlowTool)).toHaveBeenCalled();
  });

  it("toggle off still refuses before the role gate is consulted", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(false);
    const content = makeContent("dashboard_edit_aiflow", { flow: "x", instructions: "y" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body.detail).toBe("tool_disabled");
    expect(body.message).toContain("did not go through and was not applied");
    expect(vi.mocked(checkInFlightChatJobEditGate)).not.toHaveBeenCalled();
    expect(vi.mocked(editAiFlowTool)).not.toHaveBeenCalled();
  });

  it("the BARE names stay unknown (customers must never reach these tools)", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    for (const name of ["edit_aiflow", "undo_aiflow_edit"]) {
      const content = makeContent(name, { flow: "x", instructions: "y" });
      vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
      const res = await POST(makeRequest(content));
      expect(await res.json(), name).toEqual({ ok: false, detail: "unknown_tool" });
    }
    expect(vi.mocked(editAiFlowTool)).not.toHaveBeenCalled();
    expect(vi.mocked(undoAiFlowEditTool)).not.toHaveBeenCalled();
  });
});

describe("POST /api/rowboat/tool-call edit gate with a jobId", () => {
  const JOB_ID = "55555555-5555-4555-8555-555555555555";
  const OTHER_JOB_ID = "66666666-6666-4666-8666-666666666666";

  function makeRequestWithJobId(content: string, jobId?: string): Request {
    return new Request("http://localhost/api/rowboat/tool-call", {
      method: "POST",
      headers: { "content-type": "application/json", "x-signature-jwt": "jwt" },
      body: JSON.stringify(
        jobId ? { requestId: "req-1", content, jobId } : { requestId: "req-1", content }
      )
    });
  }

  function editContent(): string {
    return makeContent("dashboard_edit_aiflow", {
      flow: "Clever Update Leads",
      instructions: "Change the update note wording"
    });
  }

  beforeEach(() => {
    vi.mocked(editAiFlowTool).mockResolvedValue({ ok: true } as never);
  });

  it("passes a JWT-verified jobId to the gate, so the edit resolves against that job", async () => {
    const content = editContent();
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content, { jobId: JOB_ID }));
    const res = await POST(makeRequestWithJobId(content, JOB_ID));
    expect((await res.json()).ok).toBe(true);
    expect(vi.mocked(checkInFlightChatJobEditGate)).toHaveBeenCalledWith(BIZ, undefined, {
      jobId: JOB_ID
    });
    expect(vi.mocked(editAiFlowTool)).toHaveBeenCalled();
  });

  it("ignores a body jobId the JWT does not carry, and gates exactly as today", async () => {
    // Pre-fork sender, or a body value nobody signed: unverified means
    // absent, the business-level lookup decides, no behavior change.
    const content = editContent();
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequestWithJobId(content, JOB_ID));
    expect((await res.json()).ok).toBe(true);
    expect(vi.mocked(checkInFlightChatJobEditGate)).toHaveBeenCalledWith(BIZ);
    expect(vi.mocked(editAiFlowTool)).toHaveBeenCalled();
  });

  it("ignores a body jobId that mismatches the signed claim", async () => {
    const content = editContent();
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(
      claimsFor(content, { jobId: OTHER_JOB_ID })
    );
    const res = await POST(makeRequestWithJobId(content, JOB_ID));
    expect((await res.json()).ok).toBe(true);
    expect(vi.mocked(checkInFlightChatJobEditGate)).toHaveBeenCalledWith(BIZ);
    expect(vi.mocked(editAiFlowTool)).toHaveBeenCalled();
  });

  it("ignores a claims-only jobId when the body carries none", async () => {
    const content = editContent();
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content, { jobId: JOB_ID }));
    const res = await POST(makeRequestWithJobId(content));
    expect((await res.json()).ok).toBe(true);
    expect(vi.mocked(checkInFlightChatJobEditGate)).toHaveBeenCalledWith(BIZ);
    expect(vi.mocked(editAiFlowTool)).toHaveBeenCalled();
  });

  it("a verified jobId on a non-edit tool never reaches the gate", async () => {
    vi.mocked(lookupCustomerByPhone).mockResolvedValue({ ok: true } as never);
    const content = makeContent("customer_lookup_by_phone", { phone: "+15551230000" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content, { jobId: JOB_ID }));
    const res = await POST(makeRequestWithJobId(content, JOB_ID));
    expect((await res.json()).ok).toBe(true);
    expect(vi.mocked(checkInFlightChatJobEditGate)).not.toHaveBeenCalled();
  });
});

describe("POST /api/rowboat/tool-call schedule_text (texting coworker)", () => {
  it("gated on its own sms toggle and dispatched to the core with the parsed args", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(scheduleTextTool).mockResolvedValue({
      ok: true,
      data: { sendAtLocal: "Monday, August 31, 2026 at 6:30 PM EDT" }
    });
    const content = makeContent("schedule_text", {
      phone: "+14168982100",
      sendAtIso: "2026-08-31T18:30:00-04:00",
      text: "Reminder: your call is in 30 minutes."
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toMatchObject({ ok: true });
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenLastCalledWith(BIZ, "sms", "schedule_text");
    // action defaults to schedule at the schema, so the core never has to
    // guess what an omitted action meant.
    expect(vi.mocked(scheduleTextTool)).toHaveBeenCalledWith(BIZ, {
      phone: "+14168982100",
      action: "schedule",
      sendAtIso: "2026-08-31T18:30:00-04:00",
      text: "Reminder: your call is in 30 minutes."
    });
  });

  it("rejects a non-E.164 phone before touching the core", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    const content = makeContent("schedule_text", { phone: "416-898-2100" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toMatch(/^invalid_args:/);
    expect(vi.mocked(scheduleTextTool)).not.toHaveBeenCalled();
  });

  it("the owner's Settings toggle switches it off", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(false);
    const content = makeContent("schedule_text", { phone: "+14168982100" });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toBe("tool_disabled");
    expect(vi.mocked(scheduleTextTool)).not.toHaveBeenCalled();
  });
});

describe("POST /api/rowboat/tool-call dashboard_schedule_text (OwnerCoworker fallback)", () => {
  it("gated on the dashboard toggle and dispatched to the same core", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(scheduleTextTool).mockResolvedValue({
      ok: true,
      data: { sendAtLocal: "Monday, August 31, 2026 at 6:30 PM EDT" }
    });
    const content = makeContent("dashboard_schedule_text", {
      phone: "+14168982100",
      sendAtIso: "2026-08-31T18:30:00-04:00",
      text: "Reminder: your call is in 30 minutes."
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toMatchObject({ ok: true });
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenLastCalledWith(
      BIZ,
      "dashboard",
      "schedule_text"
    );
    expect(vi.mocked(scheduleTextTool)).toHaveBeenCalledWith(BIZ, {
      phone: "+14168982100",
      action: "schedule",
      sendAtIso: "2026-08-31T18:30:00-04:00",
      text: "Reminder: your call is in 30 minutes."
    });
  });

  it("refuses a non-NANP recipient up front (a queued text must not die silently at dispatch)", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    const content = makeContent("dashboard_schedule_text", {
      phone: "+525512345678",
      sendAtIso: "2026-08-31T18:30:00-04:00",
      text: "hola"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body.detail).toBe("sms_unreachable_destination");
    expect(String(body.message)).toContain("US and Canada");
    expect(vi.mocked(scheduleTextTool)).not.toHaveBeenCalled();
  });

  it("cancel reaches a non-NANP number (a cancel sends nothing, so reachability must not block it)", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(scheduleTextTool).mockResolvedValue({ ok: true });
    const content = makeContent("dashboard_schedule_text", {
      phone: "+525512345678",
      action: "cancel"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toMatchObject({ ok: true });
    expect(vi.mocked(scheduleTextTool)).toHaveBeenCalledWith(BIZ, {
      phone: "+525512345678",
      action: "cancel"
    });
  });

  it("the bare texting-coworker name keeps NO reachability check of its own", async () => {
    // The customer surface is NANP by construction (the recipient is the
    // conversation); pinning that here so a future refactor does not
    // silently start refusing conversations the texting coworker is in.
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(scheduleTextTool).mockResolvedValue({ ok: true });
    const content = makeContent("schedule_text", {
      phone: "+525512345678",
      sendAtIso: "2026-08-31T18:30:00-04:00",
      text: "hola"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toMatchObject({ ok: true });
    expect(vi.mocked(scheduleTextTool)).toHaveBeenCalled();
  });
});

describe("POST /api/rowboat/tool-call start_aiflow_for_contact (texting coworker)", () => {
  it("gated on its own sms toggle and dispatched to the core with the parsed args", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(startAiFlowForContactTool).mockResolvedValue({
      ok: true,
      runId: "run-9",
      flowName: "Rebook follow-up",
      note: "running"
    });
    const content = makeContent("start_aiflow_for_contact", {
      flow: "Rebook follow-up",
      phone: "+17808039935",
      reason: "asked to rebook"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, runId: "run-9", flowName: "Rebook follow-up" });
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenLastCalledWith(
      BIZ,
      "sms",
      "start_aiflow_for_contact"
    );
    expect(vi.mocked(startAiFlowForContactTool)).toHaveBeenCalledWith(BIZ, {
      flow: "Rebook follow-up",
      phone: "+17808039935",
      reason: "asked to rebook"
    });
  });

  it("rejects a non-E.164 phone before touching the core", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    const content = makeContent("start_aiflow_for_contact", {
      flow: "Rebook follow-up",
      phone: "780-803-9935"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toMatch(/^invalid_args:/);
    expect(vi.mocked(startAiFlowForContactTool)).not.toHaveBeenCalled();
  });

  it("the owner's Settings toggle switches it off", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(false);
    const content = makeContent("start_aiflow_for_contact", {
      flow: "Rebook follow-up",
      phone: "+17808039935"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toBe("tool_disabled");
    expect(vi.mocked(startAiFlowForContactTool)).not.toHaveBeenCalled();
  });

  it("honest refusals from the core pass through to the model", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(startAiFlowForContactTool).mockResolvedValue({
      ok: false,
      message: 'This customer is already in "Rebook follow-up", do not enroll them again.'
    });
    const content = makeContent("start_aiflow_for_contact", {
      flow: "Rebook follow-up",
      phone: "+17808039935"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.message).toMatch(/already in/);
  });
});

describe("POST /api/rowboat/tool-call update_notification_preferences (texting coworker, enable-only)", () => {
  it("dispatches to the shared core with enableOnly, the SMS surface can never silence alerts", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(applyNotificationPreferenceToggles).mockResolvedValue({
      ok: true,
      data: {
        updated: { customer_reply_alerts: true },
        settings: { customer_reply_alerts: true } as never
      }
    });
    const content = makeContent("update_notification_preferences", {
      customer_reply_alerts: true
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenLastCalledWith(
      BIZ,
      "sms",
      "update_notification_preferences"
    );
    expect(vi.mocked(applyNotificationPreferenceToggles)).toHaveBeenCalledWith(
      BIZ,
      { customer_reply_alerts: true },
      { enableOnly: true }
    );
  });

  it("core refusals (enable-only, unknown toggles) pass through to the model", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(applyNotificationPreferenceToggles).mockResolvedValue({
      ok: false,
      detail: "enable_only_surface",
      message: "Turning alerts off is done from the dashboard."
    });
    const content = makeContent("update_notification_preferences", { sms_urgent: false });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.detail).toBe("enable_only_surface");
    expect(body.message).toMatch(/dashboard/i);
  });

  it("the owner's Settings toggle switches it off", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(false);
    const content = makeContent("update_notification_preferences", {
      customer_reply_alerts: true
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).detail).toBe("tool_disabled");
    expect(vi.mocked(applyNotificationPreferenceToggles)).not.toHaveBeenCalled();
  });
});

describe("POST /api/rowboat/tool-call customer_set_birthday", () => {
  it("dispatches on the sms toggle with the texter phone", async () => {
    vi.mocked(setCustomerBirthday).mockResolvedValue({
      ok: true,
      data: { updated: true, birthday: "1600-03-05" }
    });
    const content = makeContent("customer_set_birthday", {
      birthday: "March 5",
      phone: "+15551230000"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect((await res.json()).ok).toBe(true);
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenCalledWith(
      BIZ,
      "sms",
      "customer_set_birthday"
    );
    expect(vi.mocked(setCustomerBirthday)).toHaveBeenCalledWith(
      BIZ,
      "+15551230000",
      "March 5",
      "sms"
    );
  });

  it("refuses email-keyed and malformed phones at arg validation", async () => {
    for (const phone of ["email:jane@example.com", "5551230000"]) {
      const content = makeContent("customer_set_birthday", { birthday: "March 5", phone });
      vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
      const res = await POST(makeRequest(content));
      expect((await res.json()).detail).toMatch(/^invalid_args:/);
    }
    expect(vi.mocked(setCustomerBirthday)).not.toHaveBeenCalled();
  });

  it("has no dashboard_ twin (unknown tool, fails closed)", async () => {
    const content = makeContent("dashboard_customer_set_birthday", {
      birthday: "March 5",
      phone: "+15551230000"
    });
    vi.mocked(verifyRowboatWebhookJwt).mockReturnValue(claimsFor(content));
    const res = await POST(makeRequest(content));
    expect(await res.json()).toEqual({ ok: false, detail: "unknown_tool" });
    expect(vi.mocked(setCustomerBirthday)).not.toHaveBeenCalled();
  });
});
