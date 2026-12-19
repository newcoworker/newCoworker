/**
 * Voice tool route brand wiring: knowledge and document-share receive
 * the server-resolved brand scope, sms / schedule-text / email swap a
 * primary booking link for the call brand's page, and a brand value in
 * model args is never trusted. The swap and resolution cores are
 * pinned in tests/voice-tools-call-brand.test.ts; here the routes are
 * checked for passing envelope identifiers only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/voice-tools/common", () => ({
  parseVoiceToolRequest: vi.fn(async (request: Request) => request.json()),
  gatewayBusinessGuard: vi.fn(async () => null),
  agentToolDisabledResponse: vi.fn(async () => null),
  voiceToolResponse: vi.fn(
    (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" }
      })
  ),
  voiceToolValidationError: vi.fn(
    (detail: string) =>
      new Response(JSON.stringify({ ok: false, detail }), { status: 400 })
  )
}));
vi.mock("@/lib/voice-tools/call-brand", () => ({
  resolveCallBrandScope: vi.fn(),
  swapVoiceToolBookingLink: vi.fn(
    async (
      _businessId: string,
      text: string,
      scope: { active: boolean; identity: { key: string } | null }
    ) =>
      scope.active && scope.identity
        ? text.replace("/book/example", "/book/brand-y")
        : text
  )
}));
vi.mock("@/lib/knowledge-tools/handlers", () => ({
  lookupBusinessKnowledge: vi.fn(async () => ({ ok: true, data: { answer: "a" } })),
  classifyGeminiError: vi.fn(() => "gemini_error")
}));
vi.mock("@/lib/documents/tool-handlers", () => ({
  shareDocumentTool: vi.fn(async () => ({ ok: true, data: { delivered: "sms" } }))
}));
vi.mock("@/lib/telnyx/messaging", () => ({
  getTelnyxMessagingForBusiness: vi.fn(async () => ({ fromE164: "+15550001111" })),
  sendTelnyxSms: vi.fn(async () => ({ id: "msg-1", channel: "sms" }))
}));
vi.mock("@/lib/sms/opt-outs", () => ({
  checkSmsOptOut: vi.fn(async () => ({ ok: true, optedOut: false }))
}));
vi.mock("@/lib/do-not-contact/guard", () => ({
  checkDoNotContactByPhone: vi.fn(async () => ({ ok: true, blocked: false, matchedBy: null }))
}));
vi.mock("@/lib/db/businesses", () => ({
  getSmsShorteningSettings: vi.fn(async () => ({
    shorteningEnabled: false,
    neverShortenDomains: []
  }))
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => ({
    from: () => ({
      insert: () => ({
        select: () => ({ single: async () => ({ data: { id: "log-1" }, error: null }) })
      })
    })
  }))
}));
vi.mock("../supabase/functions/_shared/sms_short_links", () => ({
  shortenSmsBodyUrls: vi.fn(async (_db: unknown, opts: { text: string }) => ({
    text: opts.text,
    links: []
  })),
  deleteShortLinks: vi.fn(async () => {}),
  linkSmsLinksToOutboundLog: vi.fn(async () => {})
}));
vi.mock("@/lib/sms/schedule-text", () => ({
  scheduleTextTool: vi.fn(async () => ({ ok: true, data: {} }))
}));
vi.mock("@/lib/email/coworker-send", () => ({
  sendCoworkerEmail: vi.fn(async () => ({
    ok: true,
    messageId: "em-1",
    provider: "google",
    fromEmail: "owner@example.com"
  }))
}));
vi.mock("@/lib/db/agent-tool-settings", () => ({
  isAgentToolEnabled: vi.fn(async () => true)
}));
vi.mock("@/lib/db/email-log", () => ({
  recordOutboundAssistantEmail: vi.fn(async () => {})
}));

import { POST as knowledgePost } from "@/app/api/voice/tools/knowledge/route";
import { POST as documentSharePost } from "@/app/api/voice/tools/document-share/route";
import { POST as smsPost } from "@/app/api/voice/tools/sms/route";
import { POST as scheduleTextPost } from "@/app/api/voice/tools/schedule-text/route";
import { POST as emailPost } from "@/app/api/voice/tools/email/route";
import { resolveCallBrandScope, swapVoiceToolBookingLink } from "@/lib/voice-tools/call-brand";
import { lookupBusinessKnowledge } from "@/lib/knowledge-tools/handlers";
import { shareDocumentTool } from "@/lib/documents/tool-handlers";
import { sendTelnyxSms } from "@/lib/telnyx/messaging";
import { scheduleTextTool } from "@/lib/sms/schedule-text";
import { sendCoworkerEmail } from "@/lib/email/coworker-send";
import { recordOutboundAssistantEmail } from "@/lib/db/email-log";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CALLER = "+15550002001";
const RESOLVED = {
  active: true,
  config: null,
  brandKey: "brandy",
  identity: { key: "brandy", displayName: "Brand Y" }
};
const UNRESOLVED = { active: true, config: null, brandKey: null, identity: null };
const INACTIVE = { active: false, config: null, brandKey: null, identity: null };

function req(path: string, args: Record<string, unknown>) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      businessId: BIZ,
      callControlId: "call-1",
      callerE164: CALLER,
      businessNumberE164: "+15550001002",
      direction: "outbound",
      args
    })
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveCallBrandScope).mockResolvedValue(RESOLVED as never);
});

describe("voice knowledge route brand scope", () => {
  it("passes the resolved scope and envelope identifiers only", async () => {
    const res = await knowledgePost(
      req("/api/voice/tools/knowledge", { question: "trial length?", brand: "brandx" })
    );
    expect(res.status).toBe(200);
    expect(resolveCallBrandScope).toHaveBeenCalledWith({
      businessId: BIZ,
      callControlId: "call-1",
      callerE164: CALLER,
      businessNumberE164: "+15550001002",
      direction: "outbound"
    });
    expect(lookupBusinessKnowledge).toHaveBeenCalledWith(BIZ, "trial length?", {
      callerE164: CALLER,
      brandScope: RESOLVED
    });
  });

  it("passes an unresolved active scope so the lookup fails closed", async () => {
    vi.mocked(resolveCallBrandScope).mockResolvedValue(UNRESOLVED as never);
    await knowledgePost(req("/api/voice/tools/knowledge", { question: "trial?" }));
    expect(lookupBusinessKnowledge).toHaveBeenCalledWith(BIZ, "trial?", {
      callerE164: CALLER,
      brandScope: UNRESOLVED
    });
  });

  it("inactive tenants keep the unscoped lookup", async () => {
    vi.mocked(resolveCallBrandScope).mockResolvedValue(INACTIVE as never);
    await knowledgePost(req("/api/voice/tools/knowledge", { question: "trial?" }));
    expect(lookupBusinessKnowledge).toHaveBeenCalledWith(BIZ, "trial?", {
      callerE164: CALLER
    });
  });
});

describe("voice document-share route brand scope", () => {
  it("passes the resolved scope to the share core", async () => {
    const res = await documentSharePost(
      req("/api/voice/tools/document-share", { document: "price sheet", brand: "brandx" })
    );
    expect(res.status).toBe(200);
    expect(resolveCallBrandScope).toHaveBeenCalledWith(
      expect.objectContaining({ direction: "outbound" })
    );
    expect(shareDocumentTool).toHaveBeenCalledWith(
      BIZ,
      { documentRef: "price sheet", phone: CALLER },
      "voice",
      { brandScope: RESOLVED }
    );
  });

  it("inactive tenants share unscoped", async () => {
    vi.mocked(resolveCallBrandScope).mockResolvedValue(INACTIVE as never);
    await documentSharePost(
      req("/api/voice/tools/document-share", { document: "price sheet" })
    );
    expect(shareDocumentTool).toHaveBeenCalledWith(
      BIZ,
      { documentRef: "price sheet", phone: CALLER },
      "voice",
      {}
    );
  });
});

describe("voice sms route booking link swap", () => {
  it("swaps the primary link for the resolved brand before sending", async () => {
    const res = await smsPost(
      req("/api/voice/tools/sms", {
        body: "Book here: https://www.example.com/book/example",
        brand: "brandx"
      })
    );
    expect(res.status).toBe(200);
    expect(resolveCallBrandScope).toHaveBeenCalledWith({
      businessId: BIZ,
      callControlId: "call-1",
      callerE164: CALLER,
      businessNumberE164: "+15550001002",
      direction: "outbound"
    });
    expect(sendTelnyxSms).toHaveBeenCalledWith(
      expect.anything(),
      CALLER,
      "Book here: https://www.example.com/book/brand-y",
      { meterBusinessId: BIZ }
    );
  });

  it("inactive and unresolved calls send the body unchanged", async () => {
    for (const scope of [INACTIVE, UNRESOLVED]) {
      vi.mocked(resolveCallBrandScope).mockResolvedValue(scope as never);
      await smsPost(
        req("/api/voice/tools/sms", { body: "Book: https://www.example.com/book/example" })
      );
    }
    for (const call of vi.mocked(sendTelnyxSms).mock.calls) {
      expect(call[2]).toBe("Book: https://www.example.com/book/example");
    }
  });
});

describe("voice schedule-text route booking link swap", () => {
  it("swaps the scheduled text link for the resolved brand", async () => {
    const res = await scheduleTextPost(
      req("/api/voice/tools/schedule-text", {
        sendAtIso: "2026-08-31T18:30:00-04:00",
        text: "Reminder, book: https://www.example.com/book/example",
        brand: "brandx"
      })
    );
    expect(res.status).toBe(200);
    expect(resolveCallBrandScope).toHaveBeenCalledWith(
      expect.objectContaining({ direction: "outbound" })
    );
    expect(scheduleTextTool).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        text: "Reminder, book: https://www.example.com/book/brand-y"
      })
    );
  });

  it("a cancel skips the brand read entirely", async () => {
    const res = await scheduleTextPost(
      req("/api/voice/tools/schedule-text", { action: "cancel", text: "/book/example" })
    );
    expect(res.status).toBe(200);
    expect(resolveCallBrandScope).not.toHaveBeenCalled();
    expect(swapVoiceToolBookingLink).not.toHaveBeenCalled();
  });
});

describe("voice email route booking link swap", () => {
  it("swaps the body link and logs the swapped body", async () => {
    const res = await emailPost(
      req("/api/voice/tools/email", {
        toEmail: "lead@example.com",
        subject: "Your booking link",
        bodyText: "Book here: https://www.example.com/book/example",
        brand: "brandx"
      })
    );
    expect(res.status).toBe(200);
    expect(resolveCallBrandScope).toHaveBeenCalledWith(
      expect.objectContaining({ direction: "outbound" })
    );
    expect(sendCoworkerEmail).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        bodyText: "Book here: https://www.example.com/book/brand-y"
      })
    );
    expect(recordOutboundAssistantEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        bodyText: "Book here: https://www.example.com/book/brand-y"
      })
    );
  });

  it("inactive calls send the body unchanged", async () => {
    vi.mocked(resolveCallBrandScope).mockResolvedValue(INACTIVE as never);
    await emailPost(
      req("/api/voice/tools/email", {
        toEmail: "lead@example.com",
        subject: "Your booking link",
        bodyText: "Book here: https://www.example.com/book/example"
      })
    );
    expect(sendCoworkerEmail).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        bodyText: "Book here: https://www.example.com/book/example"
      })
    );
  });
});
