import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/voice-tools/connections", () => ({
  resolveEmailConnection: vi.fn(),
  listMailCapableConnections: vi.fn(async () => []),
  providerFromKey: (key: string) => (key === "outlook" ? "microsoft" : "google")
}));

vi.mock("@/lib/workspace/proxy", () => ({
  workspaceProxyForBusiness: vi.fn()
}));

// The real owner-mailbox module runs in this suite, and it resolves the
// connection row for its metadata so the send can report its FROM address.
vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  getWorkspaceOAuthConnectionByNangoIds: vi.fn()
}));

vi.mock("@/lib/rowboat/gateway-token", () => ({
  verifyRowboatGatewayToken: vi.fn().mockReturnValue(true),
  verifyGatewayTokenForBusiness: vi.fn().mockResolvedValue(true)
}));

vi.mock("@/lib/db/agent-tool-settings", () => ({
  isAgentToolEnabled: vi.fn()
}));

vi.mock("@/lib/db/email-log", () => ({
  recordOutboundAssistantEmail: vi.fn()
}));

import { POST } from "@/app/api/voice/tools/email/route";
import { listMailCapableConnections, resolveEmailConnection } from "@/lib/voice-tools/connections";
import { workspaceProxyForBusiness } from "@/lib/workspace/proxy";
import { verifyGatewayTokenForBusiness } from "@/lib/rowboat/gateway-token";
import { isAgentToolEnabled } from "@/lib/db/agent-tool-settings";
import { recordOutboundAssistantEmail } from "@/lib/db/email-log";
import { getWorkspaceOAuthConnectionByNangoIds } from "@/lib/db/workspace-oauth-connections";

const businessId = "11111111-1111-4111-8111-111111111111";

function makeRequest(body: unknown, token = "gw") {
  return new Request("http://localhost/api/voice/tools/email", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify(body)
  });
}

describe("POST /api/voice/tools/email", () => {
  const OLD = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...OLD, ROWBOAT_GATEWAY_TOKEN: "gw" };
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValue(true);
    // Registry default: voice send_follow_up_email is ON unless toggled off.
    vi.mocked(isAgentToolEnabled).mockResolvedValue(true);
    vi.mocked(getWorkspaceOAuthConnectionByNangoIds).mockResolvedValue({
      metadata: { provider_account_email: "owner@biz.com" }
    } as never);
  });

  afterEach(() => {
    process.env = OLD;
  });

  it("rejects requests without a gateway token", async () => {
    vi.mocked(verifyGatewayTokenForBusiness).mockResolvedValueOnce(false);
    const res = await POST(makeRequest({ businessId, args: { toEmail: "x@y.com", subject: "s", bodyText: "b" } }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, detail: "unauthorized" });
  });

  it("rejects malformed args with a zod detail", async () => {
    const res = await POST(makeRequest({ businessId, args: { toEmail: "not-an-email", subject: "s", bodyText: "b" } }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.detail).toMatch(/^invalid_args:/);
  });

  it("returns tool_disabled when the owner turned the voice email tool off in Settings → Coworker tools", async () => {
    vi.mocked(isAgentToolEnabled).mockResolvedValue(false);
    const res = await POST(
      makeRequest({
        businessId,
        args: { toEmail: "lead@example.com", subject: "Follow-up", bodyText: "Thanks." }
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, detail: "tool_disabled" });
    expect(vi.mocked(isAgentToolEnabled)).toHaveBeenCalledWith(
      businessId,
      "voice",
      "send_follow_up_email"
    );
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
  });

  it("returns email_not_connected when no usable mailbox connection exists", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue(null);
    const res = await POST(
      makeRequest({
        businessId,
        args: { toEmail: "lead@example.com", subject: "Follow-up", bodyText: "Thanks for calling" }
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, detail: "email_not_connected" });
    expect(workspaceProxyForBusiness).not.toHaveBeenCalled();
  });

  it("sends a base64url RFC2822 body via Gmail when Google is connected", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({
      data: { id: "gmail-abc" }
    } as never);

    const res = await POST(
      makeRequest({
        businessId,
        args: { toEmail: "lead@example.com", subject: "Follow-up", bodyText: "Thanks." }
      })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      ok: true,
      data: { messageId: "gmail-abc", provider: "google", fromEmail: "owner@biz.com" }
    });

    expect(workspaceProxyForBusiness).toHaveBeenCalledOnce();
    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    expect(call[0]).toBe(businessId);
    expect(call[1]).toEqual({ connectionId: "cx-1", providerConfigKey: "google-mail" });
    expect(call[2]).toMatchObject({ endpoint: "/gmail/v1/users/me/messages/send", method: "POST" });
    const payload = call[2] as { data: { raw: string } };
    expect(typeof payload.data.raw).toBe("string");
    // base64url, no '+' or '/' or '=' padding
    expect(payload.data.raw).not.toMatch(/[+/=]/);
    const decoded = Buffer.from(payload.data.raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    expect(decoded).toMatch(/To: lead@example.com/);
    expect(decoded).toMatch(/Subject: Follow-up/);
    expect(decoded).toMatch(/Thanks\./);
    expect(vi.mocked(recordOutboundAssistantEmail)).toHaveBeenCalledWith({
      businessId,
      toEmail: "lead@example.com",
      subject: "Follow-up",
      bodyText: "Thanks.",
      source: "voice_assistant",
      fromEmail: "owner@biz.com",
      providerMessageId: "gmail-abc",
      ccEmails: [],
      bccEmails: []
    });
  });

  it("falls back to Microsoft Graph sendMail for outlook connections", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "microsoft",
      providerConfigKey: "outlook",
      connectionId: "cx-ms"
    });
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: {} } as never);

    const res = await POST(
      makeRequest({
        businessId,
        args: { toEmail: "lead@example.com", subject: "Follow-up", bodyText: "Thanks." }
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      data: { messageId: null, provider: "microsoft", fromEmail: "owner@biz.com" }
    });

    const call = vi.mocked(workspaceProxyForBusiness).mock.calls[0];
    expect(call[2]).toMatchObject({ endpoint: "/v1.0/me/sendMail", method: "POST" });
    const msg = (call[2] as { data: { message: { toRecipients: Array<{ emailAddress: { address: string } }> } } }).data.message;
    expect(msg.toRecipients[0].emailAddress.address).toBe("lead@example.com");
  });

  it("sends from the named mailbox and refuses an unknown one without invalid_args", async () => {
    vi.mocked(listMailCapableConnections).mockResolvedValue([
      {
        provider_config_key: "google-mail",
        connection_id: "cx-quinn",
        metadata: { provider_account_email: "bafitnessmarketing@gmail.com" }
      }
    ] as never);
    vi.mocked(workspaceProxyForBusiness).mockResolvedValue({ data: { id: "gmail-q" } } as never);
    const res = await POST(
      makeRequest({
        businessId,
        args: {
          toEmail: "lead@example.com",
          subject: "Follow-up",
          bodyText: "Thanks.",
          fromAccount: "BAFitnessMarketing@gmail.com"
        }
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      data: { messageId: "gmail-q", provider: "google", fromEmail: "owner@biz.com" }
    });
    expect(resolveEmailConnection).not.toHaveBeenCalled();
    expect(vi.mocked(workspaceProxyForBusiness).mock.calls[0][1]).toEqual({
      connectionId: "cx-quinn",
      providerConfigKey: "google-mail"
    });

    vi.mocked(listMailCapableConnections).mockResolvedValue([]);
    const refused = await POST(
      makeRequest({
        businessId,
        args: {
          toEmail: "lead@example.com",
          subject: "Follow-up",
          bodyText: "Thanks.",
          fromAccount: "not-an-email"
        }
      })
    );
    expect(refused.status).toBe(200);
    expect(await refused.json()).toEqual({ ok: false, detail: "unknown_from_account:none" });
  });

  it("returns email_send_failed on upstream error", async () => {
    vi.mocked(resolveEmailConnection).mockResolvedValue({
      provider: "google",
      providerConfigKey: "google-mail",
      connectionId: "cx-1"
    });
    vi.mocked(workspaceProxyForBusiness).mockRejectedValue(new Error("boom"));

    const res = await POST(
      makeRequest({
        businessId,
        args: { toEmail: "lead@example.com", subject: "Follow-up", bodyText: "Thanks." }
      })
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, detail: "email_send_failed" });
  });
});
